// 主动消息：定时唤醒模型，由模型自己决定是否发消息、发什么、何时再被唤醒。
// local 模式：仅在 App 处于打开状态时由本地定时器触发。
// server 模式：由用户自建的唤醒服务（server/worker.js）在后台触发并通过 Web Push 通知。
import { db } from './db.js';
import { S } from './settings.js';
import { on, emit } from './bus.js';
import { streamMessage, API_VERSION } from './anthropic.js';
import { tzName, eventTag, lastMessageTs } from './context.js';
import { wakeNotice, parseWake, quietUntil, nextDayStart } from './wake-core.js';
import { getWake, setWake, putWake, clearWake, wakeCountToday, bumpWakeCount } from './wake-state.js';
import {
  buildRequest, addAssistantMessage, addEvent, createConversation, listConversations, isRunning, anyRunning,
} from './engine.js';

const cfg = () => S.all.proactive;
let waking = false;

async function targetConversation(wake) {
  if (wake?.convId && await db.get('conversations', wake.convId)) return wake.convId;
  const list = await listConversations();
  if (list.length) return list[0].id;
  return (await createConversation('')).id;
}

async function notify(title, body, data) {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await reg.showNotification(title, { body, data, tag: 'ivie-message', icon: 'img/icon-192.png' });
  } catch (e) { console.warn('[notify]', e); }
}

export const notifyTitle = () => S.get('appearance.displayName') || 'ivie';

// 把一次唤醒的结果写入本地历史。key 存在时记录 id 由它派生：重复写入会覆盖而不是产生重复消息。
async function recordWake(convId, { ts, texts, note, job, next, error, key }) {
  const outcome = error ? 'error' : texts.length ? 'message_sent' : 'no_message';
  const base = ts || undefined;
  await addEvent(convId, {
    ...(key ? { id: 'e_' + key } : {}),
    ...(base ? { ts: base } : {}),
    eventText: eventTag({ ts: base || Date.now(), outcome }),
    wake: { outcome, note, by: job?.by || 'default', scheduledNote: job?.note || '', next: next || null, error: error || '' },
  });
  let i = 1;
  for (const text of texts) {
    await addAssistantMessage(convId, { content: [{ type: 'text', text }] }, {
      proactive: true, ...(key ? { id: `a_${key}_${i}` } : {}), ...(base ? { ts: base + i } : {}),
    });
    i++;
  }
}

const WAKE_TIMEOUT = 5 * 60000;

// 在本机执行一次唤醒。manual = 用户在设置里手动触发（不消耗已有的预约）。
// 返回 null 表示当前正忙（已有唤醒或对话在进行）。
export async function runWake({ manual = false } = {}) {
  if (waking) return null;
  waking = true;
  try {
    const stored = await getWake();
    const job = manual ? { by: 'manual', setAt: Date.now(), note: '', convId: stored?.convId || '' } : stored;
    const convId = await targetConversation(job);
    if (isRunning(convId)) return null;
    const now = Date.now();
    const last = await lastMessageTs();
    const { body, betas } = await buildRequest(convId, { wake: true });
    const notice = { role: 'user', content: [{ type: 'text', text: wakeNotice({
      now, tz: tzName(), lastMessageAt: last, job,
      pending: manual ? stored : null, defaultMinutes: cfg().enabled ? cfg().defaultMinutes : 0,
    }) }] };
    const tail = body.messages.at(-1);
    if (tail && tail.role === 'user') tail.content.push(...notice.content);
    else body.messages.push(notice);
    await bumpWakeCount();
    let result;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), WAKE_TIMEOUT);
    try {
      const msg = await streamMessage({ body, betas, signal: ac.signal });
      result = parseWake(msg.content);
    } catch (e) {
      // 失败时保留预约：5 分钟后重试，最多两次；之后放弃并记录错误
      const retries = (stored?.retries || 0) + 1;
      if (!manual && stored && retries <= 2) {
        await putWake({ ...stored, dueAt: Date.now() + 5 * 60000, retries });
      } else {
        if (!manual) { await clearWake(); await applyDefault(convId); }
        await recordWake(convId, { texts: [], note: '', job, error: e.name === 'AbortError' ? '请求超时' : (e.message || String(e)) });
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
    let next = null;
    if (result.next) {
      const w = await setWake({ minutes: result.next.minutes, note: result.next.note, convId, by: 'model' });
      next = { dueAt: w.dueAt, note: w.note };
    } else if (!manual) {
      await clearWake();
      await applyDefault(convId);
    }
    await recordWake(convId, { texts: result.texts, note: result.note, job, next });
    if (result.texts.length && document.visibilityState !== 'visible') {
      await notify(notifyTitle(), cfg().notifyPreview ? result.texts.join('\n').slice(0, 200) : '有一条新消息', { convId });
    }
    emit('wake-done', { convId, sent: result.texts.length > 0 });
    return result;
  } finally {
    waking = false;
  }
}

// 模型没有预约时，按设置的默认间隔安排下一次唤醒
async function applyDefault(convId) {
  const mins = Number(cfg().defaultMinutes) || 0;
  if (!cfg().enabled || mins <= 0) return;
  const cur = await getWake();
  if (cur && cur.by === 'model' && cur.dueAt > Date.now()) return;
  await setWake({ minutes: mins, convId, by: 'default' });
}

async function tick() {
  const c = cfg();
  if (!c.enabled) return;
  const wake = await getWake();
  if (c.mode === 'server') {
    // 服务端负责触发。本地预约已到点说明服务端应当处理过：取回结果并与服务端的预约对账
    if (serverOn() && wake && Date.now() - wake.dueAt > 5000 && document.visibilityState === 'visible') await pullOutbox({ reconcile: true });
    return;
  }
  if (waking || anyRunning()) return;
  if (!wake || wake.dueAt > Date.now()) return;
  const later = quietUntil(Date.now(), c.quietStart, c.quietEnd, tzName());
  if (later) { await putWake({ ...wake, dueAt: later }); return; }
  // 每日上限（0 = 不限）：达到后顺延到第二天
  const cap = Number(c.dailyCap) || 0;
  if (cap > 0 && (await wakeCountToday()) >= cap) { await putWake({ ...wake, dueAt: nextDayStart(Date.now(), tzName()) }); return; }
  const run = () => runWake().catch((e) => console.warn('[wake] 失败', e));
  // 多个标签页同时打开时只允许一个执行
  if (navigator.locks) await navigator.locks.request('ivie-wake', { ifAvailable: true }, (lock) => (lock ? run() : null));
  else await run();
}

// ---------- 唤醒服务（server 模式） ----------

const serverOn = () => cfg().enabled && cfg().mode === 'server' && cfg().serverUrl && cfg().serverToken;

async function api(path, { method = 'GET', body, link } = {}) {
  const { url: base, token } = link || { url: cfg().serverUrl, token: cfg().serverToken };
  const url = String(base).trim().replace(/\/+$/, '') + path;
  const res = await fetch(url, {
    method,
    headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = null;
  try { j = await res.json(); } catch { /* 非 JSON */ }
  if (!res.ok) throw new Error(j?.error || `唤醒服务返回 ${res.status}`);
  return j;
}

// 记住最近一次成功同步所用的服务地址与口令。之后如果关闭主动消息、改回仅本机、更换服务或清空数据，
// 用它通知原来的服务删除快照与预约——否则服务端会继续按旧预约调用 API 并推送。
const sameLink = (a, b) => !!a && !!b && a.url === b.url && a.token === b.token;
const currentLink = () => ({ url: (cfg().serverUrl || '').trim(), token: cfg().serverToken || '' });

export async function disconnectServer() {
  const link = await db.get('kv', 'serverLink');
  if (!link) return false;
  await db.del('kv', 'serverLink');
  try { await api('/state', { method: 'DELETE', link }); return true; } catch (e) { console.warn('[server] 断开失败', e); return false; }
}

async function reconcileLink() {
  const link = await db.get('kv', 'serverLink');
  if (link && (!serverOn() || !sameLink(link, currentLink()))) await disconnectServer();
}

export const serverHealth = () => api('/status');
export const serverTestPush = () => api('/test-push', { method: 'POST', body: {} });
export const serverWipe = () => api('/state', { method: 'DELETE' });
export const serverRun = () => api('/run', { method: 'POST', body: {} });

let syncTimer = null;
export function scheduleSync(delay = 1500) {
  if (!serverOn()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncServer().catch((e) => console.warn('[sync]', e)), delay);
}

// 上传唤醒所需的最小上下文。范围见 server/README.md；API Key 不会上传。
export async function syncServer() {
  if (!serverOn()) return null;
  const c = cfg();
  let job = await getWake();
  let keepJob = false;
  if (job && job.dueAt <= Date.now()) {
    // 手里的预约已经到点：以服务端为准，先对账；对不上（如离线）就让服务端保留它自己的预约，
    // 绝不把过期的旧预约传回去，否则会被再次触发
    try { await pullOutbox({ reconcile: true }); } catch { /* 忽略，下面用 keepJob 兜底 */ }
    job = await getWake();
    if (job && job.dueAt <= Date.now()) { keepJob = true; job = null; }
  }
  const convId = await targetConversation(job);
  const { body, betas } = await buildRequest(convId, { wake: true, maxMessages: Number(c.serverMessages) || 30, stripImages: true });
  const { messages, ...params } = body;
  const link = currentLink();
  const out = await api('/state', {
    method: 'PUT',
    body: {
      job, keepJob,
      request: { version: API_VERSION, betas, body: params },
      messages,
      tz: tzName(),
      lastMessageAt: await lastMessageTs(),
      config: {
        defaultMinutes: Number(c.defaultMinutes) || 0, minMinutes: Number(c.minMinutes) || 1,
        dailyCap: Number(c.dailyCap) || 0, quietStart: c.quietStart, quietEnd: c.quietEnd,
        notifyPreview: !!c.notifyPreview, title: notifyTitle(), convId,
      },
      subscription: (await db.get('kv', 'pushSubscription')) || null,
    },
  });
  await db.put('kv', link, 'serverLink');
  emit('server-synced', out);
  return out;
}

const sameJob = (a, b) => (!a && !b) || (!!a && !!b && a.dueAt === b.dueAt && a.setAt === b.setAt);

let pulling = false;
// 取回服务端在后台产生的唤醒结果并写入本地历史。
// reconcile：即使没有新结果，只要本地预约已到点，也采用服务端当前的预约。
export async function pullOutbox({ reconcile = false } = {}) {
  if (!serverOn() || pulling) return 0;
  pulling = true;
  try {
    const { items = [], job } = await api('/outbox');
    const local = await getWake();
    if (!items.length) {
      if (reconcile && local && local.dueAt <= Date.now() && !sameJob(local, job)) await putWake(job || null);
      return 0;
    }
    for (const it of items) {
      const convId = (it.convId && await db.get('conversations', it.convId)) ? it.convId : await targetConversation(null);
      await recordWake(convId, {
        key: it.id, ts: it.ts, texts: it.texts || [], note: it.note || '',
        job: { by: it.by, note: it.scheduledNote }, next: it.next, error: it.error,
      });
    }
    await api('/ack', { method: 'POST', body: { ids: items.map((i) => i.id) } });
    if (!sameJob(local, job)) await putWake(job || null); // 服务端的预约状态为准
    emit('wake-done', { convId: items.at(-1).convId, sent: true });
    return items.length;
  } finally {
    pulling = false;
  }
}

// ---------- 通知权限与 Web Push 订阅 ----------

const b64uToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export async function enableNotifications() {
  if (typeof Notification === 'undefined') throw new Error('当前环境不支持通知。iPhone 上需要先把本应用「添加到主屏幕」并从主屏幕打开。');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('通知权限未被授予');
  return perm;
}

export async function subscribePush() {
  await enableNotifications();
  const reg = await navigator.serviceWorker.ready;
  if (!reg.pushManager) throw new Error('当前环境不支持 Web Push');
  const { vapidPublicKey } = await serverHealth();
  if (!vapidPublicKey) throw new Error('唤醒服务没有返回 VAPID 公钥');
  const old = await reg.pushManager.getSubscription();
  if (old) await old.unsubscribe().catch(() => {});
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(vapidPublicKey) });
  await db.put('kv', sub.toJSON(), 'pushSubscription');
  await syncServer();
  return sub;
}

export async function unsubscribePush() {
  const reg = await navigator.serviceWorker?.getRegistration();
  const sub = await reg?.pushManager?.getSubscription();
  if (sub) await sub.unsubscribe().catch(() => {});
  await db.del('kv', 'pushSubscription');
}

export function initProactive() {
  setInterval(() => tick().catch(() => {}), 20000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    tick().catch(() => {});
    pullOutbox().catch((e) => console.warn('[outbox]', e));
  });
  navigator.serviceWorker?.addEventListener('message', (e) => {
    if (e.data?.type === 'ivie-push') pullOutbox().catch(() => {});
  });
  on('turn-end', async ({ convId, error }) => {
    if (error) return;
    await applyDefault(convId).catch(() => {});
    scheduleSync();
  });
  on('wake-changed', () => scheduleSync());
  on('history-changed', () => scheduleSync()); // 编辑、删除消息后，服务端的上下文快照也要更新
  S.onChange((path) => {
    if (!path.startsWith('proactive') && path !== '*') return;
    reconcileLink().catch(() => {});
    scheduleSync(3000);
  });
  setTimeout(() => { tick().catch(() => {}); pullOutbox().catch((e) => console.warn('[outbox]', e)); }, 1500);
}
