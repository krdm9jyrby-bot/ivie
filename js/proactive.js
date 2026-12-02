// 主动消息：定时唤醒模型，由模型自己决定是否发消息、发什么、何时再被唤醒。
// local 模式：仅在 App 处于打开状态时由本地定时器触发。
// server 模式：由用户自建的唤醒服务（server/worker.js）在后台触发并通过 Web Push 通知。
import { db } from './db.js';
import { S, secureUrl } from './settings.js';
import { toast } from './ui.js';
import { on, emit } from './bus.js';
import { streamMessage, API_VERSION } from './anthropic.js';
import { tzName, eventTag, lastMessageTs, cleanAssistantContent } from './context.js';
import { wakeNotice, runWakeLoop, outputsPreview, quietUntil, nextDayStart, usageEntry } from './wake-core.js';
import { getWake, setWake, putWake, clearWake, wakeCountToday, bumpWakeCount } from './wake-state.js';
import {
  buildRequest, addAssistantMessage, addToolResults, addEvent, createConversation, listConversations, isRunning, anyRunning,
} from './engine.js';
import { runTool } from './tools.js';
import { allStickers, stickerByName } from './stickers.js';
import { notionReadState, notionReadMerge } from './notion.js';
import { recordUsage } from './usage.js';
import { mindForWake, mindSince, mindState, mindReplay, markMindShown } from './mind.js';

const cfg = () => S.all.proactive;
let waking = false;

// create: false —— 一个会话都没有时返回 ''，不新建（组装上传给唤醒服务的上下文时用：同步不应该凭空多出一个会话）
async function targetConversation(wake, { create = true } = {}) {
  if (wake?.convId && await db.get('conversations', wake.convId)) return wake.convId;
  const list = await listConversations();
  if (list.length) return list[0].id;
  return create ? (await createConversation('')).id : '';
}

async function notify(title, body, data) {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await reg.showNotification(title, { body, data, tag: 'ivie-message', icon: 'img/icon-192.png' });
  } catch (e) { console.warn('[notify]', e); }
}

export const notifyTitle = () => S.get('appearance.displayName') || 'ivie';

// 把一次唤醒的结果写入本地历史：一条事件记录，加上模型发出的内容（文字 / 表情）。循环中间的工具调用不保存。
// outputs：[{ type: 'text', text } | { type: 'sticker', name, id, stickerId? }]；tools：调用过的其他工具的名称。
// key 存在时记录 id 由它派生：重复写入会覆盖而不是产生重复消息。
async function recordWake(convId, { ts, outputs = [], note, job, next, error, key, tools = [], calls, rounds, usage }) {
  const outcome = outputs.length ? 'message_sent' : error ? 'error' : 'no_message';
  const base = ts || undefined;
  await addEvent(convId, {
    ...(key ? { id: 'e_' + key } : {}),
    ...(base ? { ts: base } : {}),
    eventText: eventTag({ ts: base || Date.now(), outcome, tools }),
    // calls：完整的工具调用记录（名称、参数、结果）。只保存在这条事件记录里，不会发给模型；可在事件详情里查看，模型可用 read_wake_log 查询
    // rounds：逐轮记录（每一轮返回的普通文本与思考摘要）。同样只保存在这里，只在事件详情里显示，不会发给模型
    wake: { outcome, note, by: job?.by || 'default', scheduledNote: job?.note || '', next: next || null, error: error || '', tools, ...(calls ? { calls } : {}), ...(rounds ? { rounds } : {}), ...(usage ? { usage } : {}) },
  });
  let i = 1;
  for (const o of outputs) {
    const at = base ? { ts: base + 2 * i - 1 } : {};
    if (o.type === 'sticker') {
      // 与普通聊天里发表情的记录形状相同：一条带 tool_use 的助手消息 + 对应的 tool_result
      const st = (o.stickerId && allStickers().find((x) => x.id === o.stickerId)) || stickerByName(o.name);
      const useId = o.id || `toolu_wake_${key || Date.now().toString(36)}_${i}`;
      await addAssistantMessage(convId, { content: [{ type: 'tool_use', id: useId, name: 'send_sticker', input: { name: o.name } }] }, {
        proactive: true, toolMeta: { [useId]: { stickerId: st ? st.id : '', name: st ? st.name : o.name } },
        ...(key ? { id: `a_${key}_${i}` } : {}), ...at,
      });
      await addToolResults(convId, [{ type: 'tool_result', tool_use_id: useId, content: '已发送。' }], {
        ...(key ? { id: `t_${key}_${i}` } : {}), ...(base ? { ts: base + 2 * i } : {}),
      });
    } else {
      await addAssistantMessage(convId, { content: [{ type: 'text', text: o.text }] }, { proactive: true, ...(key ? { id: `a_${key}_${i}` } : {}), ...at });
    }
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
    const offered = (body.tools || []).map((t) => t.name);
    // 念头池此刻的状态（开启时）：放在唤醒通知里
    const mind = await mindForWake(now, await mindSince(convId)).catch(() => '');
    const notice = { role: 'user', content: [{ type: 'text', text: wakeNotice({
      now, tz: tzName(), lastMessageAt: last, job,
      pending: manual ? stored : null, defaultMinutes: cfg().enabled ? cfg().defaultMinutes : 0,
      tools: offered, mind,
    }) }] };
    const tail = body.messages.at(-1);
    if (tail && tail.role === 'user') tail.content.push(...notice.content);
    else body.messages.push(notice);
    await bumpWakeCount();
    let result;
    let rounds = 0; // 第一轮之后的调用记为工具续轮
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), WAKE_TIMEOUT);
    try {
      // 有步数上限的工具循环：send_message / schedule_wake 由循环自己处理，其余工具和普通聊天一样在本机执行
      result = await runWakeLoop({
        messages: body.messages,
        call: (messages) => streamMessage({ body: { ...body, messages }, betas, signal: ac.signal, kind: 'wake', cont: rounds++ > 0 }),
        exec: async (use) => {
          if (!offered.includes(use.name)) return { content: `未知工具：${use.name}`, is_error: true }; // 只执行本回合提供的工具
          const x = await runTool(use, { convId, wake: true });
          return { content: x.result.content, is_error: x.result.is_error, meta: x.meta };
        },
        tz: tzName(), minMinutes: cfg().minMinutes,
        live: (content) => cleanAssistantContent(content, { keepThinking: true }),
      });
    } catch (e) {
      // 第一次调用就失败（什么都还没发生）时保留预约：5 分钟后重试，最多两次；之后放弃并记录错误
      const retries = (stored?.retries || 0) + 1;
      if (!manual && stored && retries <= 2) {
        await putWake({ ...stored, dueAt: Date.now() + 5 * 60000, retries }, '本机唤醒失败，5 分钟后重试');
      } else {
        if (!manual) { await clearWake('本机唤醒多次失败，放弃'); await applyDefault(convId); }
        await recordWake(convId, { job, rounds: [], error: e.name === 'AbortError' ? '请求超时' : (e.message || String(e)) });
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
    result.texts = result.outputs.filter((o) => o.type === 'text').map((o) => o.text);
    if (mind) await markMindShown(convId, now);
    let next = null;
    if (result.next) {
      const w = await setWake({ minutes: result.next.minutes, note: result.next.note, convId, by: 'model', why: '模型在本机唤醒时预约' });
      next = { dueAt: w.dueAt, note: w.note };
    } else if (!manual) {
      await clearWake('本机唤醒已执行，模型没有预约');
      await applyDefault(convId);
    }
    await recordWake(convId, { outputs: result.outputs, note: result.note, job, next, tools: result.tools, calls: result.calls, rounds: result.rounds, usage: result.usage, error: result.error });
    if (result.outputs.length && document.visibilityState !== 'visible') {
      await notify(notifyTitle(), cfg().notifyPreview ? outputsPreview(result.outputs).slice(0, 200) : '有一条新消息', { convId });
    }
    emit('wake-done', { convId, sent: result.outputs.length > 0 });
    return result;
  } finally {
    waking = false;
  }
}

// 「默认唤醒间隔」或开关变了：立刻按新值排上（或撤掉）默认预约，不必等下一次对话结束。模型自己的预约不动。
async function refreshDefault(why = '设置变更') {
  const cur = await getWake();
  if (cur && cur.by === 'model' && cur.dueAt > Date.now()) return;
  const mins = Number(cfg().defaultMinutes) || 0;
  if (cfg().enabled && mins > 0) {
    await setWake({ minutes: mins, convId: cur?.convId || (await listConversations())[0]?.id || '', by: 'default', why: `${why}，按默认间隔` });
  } else if (cur && cur.by !== 'model') {
    await clearWake(`${why}：默认间隔为 0 或已停用`);
  }
}

// 模型没有预约时，按设置的默认间隔安排下一次唤醒。在一轮聊天结束、或一次本机唤醒执行完之后调用。
// chat：这次是由普通聊天引起的。开着「聊天不推迟默认唤醒」时，已经排好的唤醒（无论来源、是否已经到点）时间不变，
//       只有当前没有任何预约时才排上一条——于是默认唤醒的节奏只由「上一次唤醒执行完」决定。
async function applyDefault(convId, { chat = false } = {}) {
  const mins = Number(cfg().defaultMinutes) || 0;
  if (!cfg().enabled || mins <= 0) return;
  const cur = await getWake();
  if (cur && cur.by === 'model' && cur.dueAt > Date.now()) return;
  if (chat && cfg().keepOnChat && cur) {
    // 时间不动；默认唤醒仍然跟到最近聊天的那个会话（和原来「每轮聊天后重排」时的去向一致）。模型自己的预约不碰
    if (cur.by !== 'model' && convId && cur.convId !== convId) await putWake({ ...cur, convId }, '聊天换了会话：默认唤醒跟到这个会话，时间不变');
    return;
  }
  await setWake({ minutes: mins, convId, by: 'default', why: '对话或唤醒结束，按默认间隔' });
}

// 启动时：开着默认间隔却没有任何预约，就排上一条（例如预约在别处丢失之后）
async function ensureDefault() {
  if (!(await getWake())) await refreshDefault('启动时没有预约');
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
  if (later) { await putWake({ ...wake, dueAt: later }, '免打扰时段，顺延'); return; }
  // 每日上限（0 = 不限）：达到后顺延到第二天
  const cap = Number(c.dailyCap) || 0;
  if (cap > 0 && (await wakeCountToday()) >= cap) { await putWake({ ...wake, dueAt: nextDayStart(Date.now(), tzName()) }, '达到每日上限，顺延到明天'); return; }
  const run = () => runWake().catch((e) => console.warn('[wake] 失败', e));
  // 多个标签页同时打开时只允许一个执行
  if (navigator.locks) await navigator.locks.request('ivie-wake', { ifAvailable: true }, (lock) => (lock ? run() : null));
  else await run();
}

// ---------- 唤醒服务（server 模式） ----------

const serverOn = () => cfg().enabled && cfg().mode === 'server' && cfg().serverUrl && cfg().serverToken;

async function api(path, { method = 'GET', body, link } = {}) {
  const { url: base, token } = link || { url: cfg().serverUrl, token: cfg().serverToken };
  const url = secureUrl(base, '唤醒服务地址') + path; // 口令随请求发出，只允许 HTTPS
  const res = await fetch(url, {
    method,
    headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = null;
  try { j = await res.json(); } catch { /* 非 JSON */ }
  if (!res.ok) throw Object.assign(new Error(j?.error || `唤醒服务返回 ${res.status}`), { status: res.status });
  return j;
}

// 记住最近一次成功同步所用的服务地址与口令。之后如果关闭主动消息、改回仅本机、更换服务或清空数据，
// 用它通知原来的服务删除快照与预约——否则服务端会继续按旧预约调用 API 并推送。
const sameLink = (a, b) => !!a && !!b && a.url === b.url && a.token === b.token;
const currentLink = () => ({ url: (cfg().serverUrl || '').trim(), token: cfg().serverToken || '' });

// 通知原来的服务删除它保存的数据。返回 true：服务端已经没有需要清除的东西；false：没能清除。
// 没能清除时保留这条记录，之后在启动、回到前台、改动设置时再试——
// 先删记录再发请求的话，一旦请求失败就再也无从清除，服务端会一直留着数据并按旧预约运行。
export async function disconnectServer() {
  const link = await db.get('kv', 'serverLink');
  if (!link) return true;
  let reachable = true;
  try { secureUrl(link.url); } catch { reachable = false; } // 不合要求的旧地址：不向它发送口令，记录直接作废
  if (reachable) {
    try {
      await api('/state', { method: 'DELETE', link });
    } catch (e) {
      // 401：服务端已经换了口令。它的数据是用旧口令加密的，换过之后无法解密，等同于已经清除
      if (e.status !== 401) { console.warn('[server] 断开失败', e); return false; }
    }
  }
  // 这期间如果已经连上了另一个服务，记录已被换成新的，不能删
  if (sameLink(await db.get('kv', 'serverLink'), link)) await db.del('kv', 'serverLink');
  return true;
}

// 本机记着的服务已经不该再用（关闭了主动消息、改回仅本机、换了地址或口令）：让它清除数据。
// quiet：后台重试时不打扰；由用户刚才的设置变更引起时，没能清除要说明。
async function reconcileLink({ quiet = true } = {}) {
  const link = await db.get('kv', 'serverLink');
  if (!link || (serverOn() && sameLink(link, currentLink()))) return true;
  const ok = await disconnectServer();
  if (!ok && !quiet) toast('唤醒服务上的数据还没有清除（现在连不上它）。之后打开 App 时会自动再试。', 5000);
  return ok;
}

export const serverHealth = () => api('/status');
export const serverTestPush = () => api('/test-push', { method: 'POST', body: {} });
export const serverWipe = () => api('/state', { method: 'DELETE' });

let syncTimer = null;
export function scheduleSync(delay = 1500) {
  if (!serverOn()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncServer().catch((e) => console.warn('[sync]', e)), delay);
}

// 服务端手里的快照是手机在什么时候上传的（手机的时钟）。用来判断服务端是否已经知道本机的某条预约。
let serverRev = null;
// 本机这条预约是在服务端最后一次收到上传之后才排的：服务端还不知道它，不能用服务端的状态覆盖它。
// 从服务端取回的预约（fromServer）不在此列。
const unseenByServer = (job) => !!job && !job.fromServer && serverRev != null && job.setAt > serverRev;

// 组装上传给唤醒服务的内容：唤醒所需的最小上下文。范围见 server/README.md；API Key 不会上传。
async function buildSnapshot() {
  const c = cfg();
  let job = await getWake();
  let keepJob = false;
  if (job && job.dueAt <= Date.now()) {
    // 手里的预约已经到点：先与服务端对账。
    try { await pullOutbox({ reconcile: true }); } catch { /* 忽略，下面兜底 */ }
    job = await getWake();
    // 仍然到点：如果服务端已经知道这条预约（它可能已经执行过），就让服务端保留它自己的预约，
    // 不把过期的旧预约传回去，否则会被再次触发；如果服务端从没见过它（上传没送到），照常上传，让它现在执行。
    if (job && job.dueAt <= Date.now() && !unseenByServer(job)) { keepJob = true; job = null; }
  }
  const rev = Date.now();
  const convId = await targetConversation(job, { create: false });
  const { body, betas } = await buildRequest(convId, { wake: true, server: true, maxMessages: Number(c.serverMessages) || 30, stripImages: true });
  const { messages, ...params } = body;
  return {
    link: currentLink(),
    payload: {
      job, keepJob, rev,
      request: { version: API_VERSION, betas, body: params },
      messages,
      tz: tzName(),
      lastMessageAt: await lastMessageTs(),
      config: {
        defaultMinutes: Number(c.defaultMinutes) || 0, minMinutes: Number(c.minMinutes) || 1,
        dailyCap: Number(c.dailyCap) || 0, quietStart: c.quietStart, quietEnd: c.quietEnd,
        notifyPreview: !!c.notifyPreview, title: notifyTitle(), convId,
        // 后台唤醒里发表情需要的名称清单（图片不上传）。模型能否把 Notion 页面移入回收站不在这里：那由唤醒服务自己保存的权限决定
        stickers: S.get('context.stickers') ? allStickers().map((x) => x.name) : [],
      },
      subscription: (await db.get('kv', 'pushSubscription')) || null,
      // 模型读过的 Notion 页面（没有开启时为 null）：唤醒服务把它拼在 system 的最后，并在后台唤醒之后自己更新
      notionRead: await notionReadState(),
      // 念头池（没有开启时为 null）：唤醒服务用它生成唤醒通知里的状态块，并执行模型在后台的 thought_pool 调用
      mind: await mindState(await mindSince(convId)),
    },
  };
}

async function uploaded(link, out) {
  await db.put('kv', link, 'serverLink');
  if (out && out.rev != null) serverRev = out.rev;
}

export async function syncServer() {
  if (!serverOn()) return null;
  const { link, payload } = await buildSnapshot();
  const out = await api('/state', { method: 'PUT', body: payload });
  await uploaded(link, out);
  emit('server-synced', out);
  // 组装和上传期间如果已经关闭了主动消息或换了服务，这次上传就不该留在那里
  if (!serverOn() || !sameLink(link, currentLink())) reconcileLink().catch(() => {});
  return out;
}

// 立即在服务端执行一次唤醒。当前的上下文随同一个请求送去，服务端直接使用，不依赖此前的上传是否已经生效。
export async function serverRun() {
  const { link, payload } = await buildSnapshot();
  const out = await api('/run', { method: 'POST', body: { snapshot: payload } });
  await uploaded(link, out);
  return out;
}

// 只有合计数字的用量：不带调用次数，也不归入首轮或续轮
function legacyUsage(usage) {
  const e = usageEntry({ model: S.get('api.model'), usage });
  if (!e) return null;
  const { cont, n, ...rest } = e;
  return rest;
}

const sameJob = (a, b) => (!a && !b) || (!!a && !!b && a.dueAt === b.dueAt && a.setAt === b.setAt);

let pulling = false;
// 取回服务端在后台产生的唤醒结果并写入本地历史。
// reconcile：即使没有新结果，只要本地预约已到点，也采用服务端当前的预约。
// adoptIfEmpty：本机没有预约时也采用服务端的（只在启动时用：避免把用户刚取消的预约又取回来）。
export async function pullOutbox({ reconcile = false, adoptIfEmpty = false } = {}) {
  if (!serverOn() || pulling) return 0;
  pulling = true;
  try {
    const { items = [], job, rev } = await api('/outbox');
    if (rev != null) serverRev = rev;
    // 先对账预约，再写入结果：以服务端为准，除非本机这条预约服务端还没见过（那就保留它，稍后上传）。
    const local = await getWake();
    const unseen = unseenByServer(local);
    const adopt = async () => { if (!unseen && !sameJob(local, job)) await putWake(job ? { ...job, fromServer: true } : null, job ? '与唤醒服务对账：采用服务端的预约' : '与唤醒服务对账：服务端没有预约'); };
    if (!items.length) {
      if (reconcile && ((local && local.dueAt <= Date.now()) || (!local && adoptIfEmpty))) await adopt();
      if (unseen) scheduleSync();
      return 0;
    }
    await adopt();
    let savedMemory = false;
    for (const it of items) {
      const convId = (it.convId && await db.get('conversations', it.convId)) ? it.convId : await targetConversation(null);
      await recordWake(convId, {
        key: it.id, ts: it.ts, note: it.note || '', tools: it.tools || [], calls: Array.isArray(it.calls) ? it.calls : undefined, rounds: Array.isArray(it.rounds) ? it.rounds : undefined, usage: it.usage || undefined,
        outputs: it.outputs || (it.texts || []).map((text) => ({ type: 'text', text })),
        job: { by: it.by, note: it.scheduledNote }, next: it.next, error: it.error,
      });
      // 后台唤醒的用量：记入「用量」（按 outbox 的 id 去重，重复取回不会重复入账）。
      // usageList 按实际应答的模型、首轮 / 续轮分开；更早的唤醒服务只给合计，那就按当前设置的模型估算（不知道几次调用、哪些是续轮）
      await recordUsage('wake', it.usageList || [legacyUsage(it.usage)], { ts: it.ts, key: it.id })
        .catch((e) => console.warn('[usage]', e));
      // 模型在后台读到、写入的 Notion 页面：合并进本机保存的那一份
      if ((it.pages && it.pages.length) || (it.pagesRemoved && it.pagesRemoved.length)) await notionReadMerge(it.pages || [], it.pagesRemoved || []);
      // 模型在后台对念头池的操作：在本机重放（按操作 id 去重）；并记下那次唤醒已经向模型提供过状态
      if (Array.isArray(it.mindOps) && it.mindOps.length) await mindReplay(it.mindOps);
      if (it.mindAt) await markMindShown(convId, it.mindAt);
      // 模型在后台保存的长期记忆：写入本机（id 由 outbox 条目派生，重复取回不会重复写入）
      let k = 1;
      for (const m of it.memories || []) {
        const content = String(m?.content || '').trim();
        if (content) await db.put('memories', { id: `m_${it.id}_${k}`, content, createdAt: it.ts, updatedAt: it.ts, source: 'model', convId });
        k++;
        savedMemory = true;
      }
    }
    if (savedMemory) emit('memories-changed');
    await api('/ack', { method: 'POST', body: { ids: items.map((i) => i.id) } });
    emit('wake-done', { convId: items.at(-1).convId, sent: true });
    scheduleSync(); // 新写入的记录要进入服务端的上下文快照；服务端还没见过的预约也在这时上传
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
    reconcileLink().catch(() => {}); // 上次没能清除的服务端数据：回到前台时再试
  });
  navigator.serviceWorker?.addEventListener('message', (e) => {
    if (e.data?.type === 'ivie-push') pullOutbox().catch(() => {});
  });
  on('turn-end', async ({ convId, error }) => {
    if (error) return;
    await applyDefault(convId, { chat: true }).catch(() => {});
    scheduleSync();
  });
  on('wake-changed', () => scheduleSync());
  on('history-changed', () => scheduleSync()); // 编辑、删除消息后，服务端的上下文快照也要更新
  // 记忆、总结、表情包都在上传给唤醒服务的 system 里：在设置里改动之后也要同步
  for (const name of ['memories-changed', 'summaries-changed', 'stickers-changed', 'notion-read-changed', 'mind-changed']) on(name, () => scheduleSync());
  S.onChange((path) => {
    if (path.startsWith('context') || path.startsWith('notion') || path.startsWith('mind')) scheduleSync(3000); // 这些开关决定上传给唤醒服务的 system、工具与已读页面
    if (!path.startsWith('proactive') && path !== '*') return;
    if (['proactive.defaultMinutes', 'proactive.enabled', 'proactive.mode', '*'].includes(path)) refreshDefault('设置变更').catch((e) => console.warn('[wake] 默认间隔', e));
    reconcileLink({ quiet: false }).catch(() => {});
    scheduleSync(3000);
  });
  // 启动：先处理到点的预约、取回后台结果并与服务端对账，然后确认默认预约在不在
  setTimeout(async () => {
    await reconcileLink().catch(() => {}); // 上次没能清除的服务端数据：启动时再试
    await tick().catch(() => {});
    await pullOutbox({ reconcile: true, adoptIfEmpty: true }).catch((e) => console.warn('[outbox]', e));
    await ensureDefault().catch((e) => console.warn('[wake] 默认间隔', e));
  }, 1500);
}
