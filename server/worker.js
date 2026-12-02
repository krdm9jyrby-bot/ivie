// ivie 唤醒服务 —— Cloudflare Worker。本文件是入口：定时唤醒、Web Push 与 HTTP 接口；Notion 相关逻辑在 notion.js。
//
// 作用：在 PWA 被关闭时，到点唤醒模型（一个有步数上限的工具循环），由模型自己决定是否发消息、是否使用工具；
//       如果模型发了消息或表情，通过 Web Push 通知设备。结果暂存于 outbox，App 打开后取回并删除。
//
// 需要的绑定（详见 server/README.md）：
//   KV 命名空间    IVIE
//   Secret         AUTH_TOKEN           客户端访问本服务的口令（自己生成的长随机串）
//   Secret         ANTHROPIC_API_KEY    仅保存在 Worker 中，客户端不会上传 Key
//   Cron Trigger   * * * * *            每分钟检查一次是否到点
//   Secret（可选） NOTION_TOKEN         Notion 内部集成的密钥；配置后 /notion/* 接口可用
// 可选变量：ALLOWED_ORIGIN（限制 CORS 来源）、VAPID_SUBJECT、ANTHROPIC_BASE_URL

import { runNotionTool, notionStatus, notionClient, discoverRoots, setRoot } from './notion.js';
import { isNotionTool } from '../js/notion-tools.js';
import { BUILD } from '../js/version.js'; // 这次部署对应的发布
// 唤醒的核心逻辑与客户端共用同一份（由 wrangler 打包进来）
import {
  fmtDate, eventTag, wakeNotice, runWakeLoop, outputsPreview, memoryLine, appendMemory, quietUntil, nextDayStart, clampMinutes,
  NOTION_READ_CAP, sameNotionId, applyNotionResult, mergeNotionRead, cleanNotionRead, notionReadBlock, withNotionRead,
  wakeLogList, wakeLogDetail,
  sweepMind, applyMindOp, replayMindOps, cleanMind, mindBlock,
} from '../js/wake-core.js';

// 一次唤醒里 Notion 操作的上限：免费版 Workers 每次调用最多 50 个子请求，要给模型调用和推送留出余量
const NOTION_CALLS_MAX = 10;
// 一次唤醒的总时长预算（运行锁 10 分钟后自动失效，要在那之前结束）
const WAKE_BUDGET_MS = 8 * 60000;


const enc = new TextEncoder();
const dec = new TextDecoder();
const STATE_KEY = 'state';
const MAX_BODY = 2 * 1024 * 1024;

// ---------- 编码 ----------

function b64u(bytes) {
  let s = '';
  const a = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64u(s) {
  const t = atob(String(s).replace(/-/g, '+').replace(/_/g, '/'));
  const a = new Uint8Array(t.length);
  for (let i = 0; i < t.length; i++) a[i] = t.charCodeAt(i);
  return a;
}

function concat(...arrs) {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

// ---------- 状态存储（KV 中只有一个键，内容用 AUTH_TOKEN 派生的密钥做 AES-GCM 加密） ----------

async function stateKey(env) {
  const raw = await crypto.subtle.importKey('raw', enc.encode(env.AUTH_TOKEN), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('ivie-wake-state-v1'), info: new Uint8Array(0) },
    raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// last：最近一次定时处理的时间与结论（只用于诊断）
// epoch：每次清除（DELETE /state）时换一个新值。一次唤醒开始时记下它，收尾时如果已经变了，
//        说明这期间数据被清除过（之后可能又重新开启了），这次唤醒的结果不能再写回去。
const emptyState = () => ({ vapid: null, snapshot: null, outbox: [], daily: null, origin: '', notion: null, last: null, epoch: '' });

// 加密 / 解密一个 KV 值。解不开（没有数据，或 AUTH_TOKEN 更换后的旧数据）时返回 null
async function unseal(env, raw) {
  if (!raw) return null;
  try {
    const bytes = unb64u(raw);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await stateKey(env), bytes.slice(12));
    return JSON.parse(dec.decode(plain));
  } catch {
    return null;
  }
}

async function seal(env, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await stateKey(env), enc.encode(JSON.stringify(obj)));
  return b64u(concat(iv, new Uint8Array(ct)));
}

async function load(env) {
  return { ...emptyState(), ...((await unseal(env, await env.IVIE.get(STATE_KEY))) || {}) }; // 解不开时视为空
}

// ---------- 唤醒日志（单独的键，同样加密） ----------
// 每次后台唤醒的完整记录：未发送的文本、按顺序的工具调用（名称、参数、结果）。
// 放在单独的键里：每分钟的定时检查只读 state，不必带着这些内容；只有唤醒收尾、手机取回结果、模型查询时才读。
const LOG_KEY = 'wakelog';
const LOG_MAX_ENTRIES = 20;
const LOG_MAX_CHARS = 100000; // 全部条目合计（按序列化后的长度）；超出时丢掉最早的

async function loadLog(env) {
  const v = await unseal(env, await env.IVIE.get(LOG_KEY));
  return v && Array.isArray(v.entries) ? v.entries : [];
}

async function appendLog(env, entry) {
  let entries = [...(await loadLog(env)), entry].slice(-LOG_MAX_ENTRIES);
  while (entries.length > 1 && JSON.stringify(entries).length > LOG_MAX_CHARS) entries = entries.slice(1);
  await env.IVIE.put(LOG_KEY, await seal(env, { entries }));
}

async function save(env, st) {
  delete st._dirty; // 仅用于标记「本次请求改动了状态」，不落盘
  const value = await seal(env, st);
  try {
    await env.IVIE.put(STATE_KEY, value);
  } catch {
    // KV 对同一个键限制每秒写入一次：稍等后重试一次
    await new Promise((r) => setTimeout(r, 1200));
    await env.IVIE.put(STATE_KEY, value);
  }
}

// 运行锁放在单独的键里（自动过期），避免一次唤醒对 state 键连续写两次
const LOCK_KEY = 'lock';
async function locked(env) {
  const v = Number(await env.IVIE.get(LOCK_KEY)) || 0;
  return v > 0 && Date.now() - v < 10 * 60000;
}
async function setLock(env, on) {
  try {
    if (on) await env.IVIE.put(LOCK_KEY, String(Date.now()), { expirationTtl: 600 });
    else await env.IVIE.put(LOCK_KEY, '0', { expirationTtl: 60 });
  } catch { /* 锁写入失败不影响主流程 */ }
}

// ---------- Web Push（RFC 8291 aes128gcm + RFC 8292 VAPID），纯 WebCrypto ----------

async function ensureVapid(st) {
  if (st.vapid) return false;
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  st.vapid = {
    publicKey: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)),
    privateJwk: await crypto.subtle.exportKey('jwk', kp.privateKey),
  };
  return true;
}

async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}

async function encryptPush(subscription, payload) {
  const uaPublic = unb64u(subscription.keys.p256dh);
  const auth = unb64u(subscription.keys.auth);
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(auth, shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(payload, new Uint8Array([2]))));
  const header = concat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPublic.length]), asPublic);
  return concat(header, ct);
}

async function vapidHeader(st, env, endpoint) {
  const aud = new URL(endpoint).origin;
  const sub = env.VAPID_SUBJECT || st.origin || 'https://example.invalid';
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub })));
  const key = await crypto.subtle.importKey('jwk', st.vapid.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${claims}`));
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${st.vapid.publicKey}`;
}

// 返回 'ok' | 'gone' | 'failed:<status>'
async function sendPush(st, env, data) {
  const sub = st.snapshot && st.snapshot.subscription;
  if (!sub || !sub.endpoint || !sub.keys) return 'none';
  const body = await encryptPush(sub, enc.encode(JSON.stringify(data)));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      authorization: await vapidHeader(st, env, sub.endpoint),
      'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '86400', urgency: 'high',
    },
    body,
  });
  if (res.status === 404 || res.status === 410) return 'gone';
  return res.ok ? 'ok' : 'failed:' + res.status;
}

// ---------- 定时唤醒 ----------

function newId() {
  return Date.now().toString(36) + b64u(crypto.getRandomValues(new Uint8Array(6)));
}

// system：本次唤醒实际使用的 system（快照里的 system 加上「已读的 Notion 页面」）；不传则用快照里的
async function callAnthropic(env, snap, messages, system) {
  const base = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
  const req = snap.request || {};
  const headers = {
    'content-type': 'application/json',
    'x-api-key': env.ANTHROPIC_API_KEY,
    'anthropic-version': req.version || '2026-10-21',
  };
  if (Array.isArray(req.betas) && req.betas.length) headers['anthropic-beta'] = req.betas.join(',');
  const res = await fetch(base + '/v1/messages', { method: 'POST', headers, body: JSON.stringify({ ...(req.body || {}), ...(system ? { system } : {}), messages }) });
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* 非 JSON */ }
  if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${(j && j.error && j.error.message) || text.slice(0, 200)}`);
  return j;
}

// state：手动唤醒时，请求里随附了最新的上下文，直接用它（已写进这个对象），不再从 KV 读——
// KV 是最终一致的，刚写进去的内容不保证马上读得到。
async function runDue(env, { force = false, state = null } = {}) {
  const st = state || await load(env);
  const snap = st.snapshot;
  if (!snap || (!snap.job && !force)) return { ran: false, reason: 'no_job' };
  const epoch = st.epoch || '';
  const now = Date.now();
  const cfg = snap.config || {};
  const tz = snap.tz || 'UTC';
  // 手动触发使用独立的 manual 任务，不消耗已有的预约
  const job = force ? { by: 'manual', setAt: now, note: '', convId: cfg.convId || '' } : snap.job;
  const today = fmtDate(now, tz);
  const usedToday = st.daily && st.daily.date === today ? st.daily.n : 0;
  if (!force) {
    if (job.dueAt > now) return { ran: false, reason: 'not_due' };
    if (await locked(env)) return { ran: false, reason: 'running' };
    const later = quietUntil(now, cfg.quietStart, cfg.quietEnd, tz);
    if (later) { snap.job = { ...job, dueAt: later }; st.last = { at: now, result: 'quiet' }; await save(env, st); return { ran: false, reason: 'quiet' }; }
    // 每日上限（0 = 不限）：顺延到第二天
    if (cfg.dailyCap > 0 && usedToday >= cfg.dailyCap) {
      snap.job = { ...job, dueAt: nextDayStart(now, tz) }; st.last = { at: now, result: 'daily_cap' }; await save(env, st); return { ran: false, reason: 'daily_cap' };
    }
  }

  await setLock(env, true);
  const convId = job.convId || cfg.convId || '';
  // outputs：按顺序要展示给用户的内容（文字 / 表情）；texts 是其中的文字，保留给旧版客户端；
  // tools：这次唤醒里调用过的其他工具；memories：模型保存的长期记忆，等手机取回后写入本机
  const item = { id: newId(), ts: now, convId, by: job.by || 'default', scheduledNote: job.note || '', texts: [], outputs: [], tools: [], memories: [], mindOps: [], note: '', next: null };
  let nextJob = force ? snap.job : null; // 手动触发时，原有预约保持不变，除非模型重新预约
  let failed = false;
  let calls = null; // 完整的工具调用记录：不放进 outbox（state），写入单独的唤醒日志
  let rounds = [];  // 逐轮记录（每一轮返回的普通文本与思考摘要）：同样只写入唤醒日志
  try {
    if (!env.ANTHROPIC_API_KEY) throw new Error('Worker 未配置 ANTHROPIC_API_KEY');
    const offered = ((snap.request && snap.request.body && snap.request.body.tools) || []).map((t) => t && t.name).filter(Boolean);
    const stickers = Array.isArray(cfg.stickers) ? cfg.stickers.map((x) => String(x).trim().toLowerCase()) : [];
    const messages = JSON.parse(JSON.stringify(snap.messages || []));
    // 念头池（客户端开启时上传了它那一份）：此刻的状态放进唤醒通知；模型在这次唤醒里的操作记在 item.mindOps 里，
    // 既更新快照里的这一份（之后的后台唤醒直接看到），也等手机取回后在本机重放
    let mind = snap.mind ? sweepMind(snap.mind, now) : null;
    const mindText = mind ? mindBlock(mind, { now, tz, since: mind.since || 0 }) : '';
    if (mindText) item.mindAt = now;
    const notice = { type: 'text', text: wakeNotice({ now, tz, lastMessageAt: snap.lastMessageAt || 0, job, pending: force ? snap.job : null, defaultMinutes: cfg.defaultMinutes, tools: offered, mind: mindText }) };
    const tail = messages[messages.length - 1];
    if (tail && tail.role === 'user' && Array.isArray(tail.content)) tail.content.push(notice);
    else messages.push({ role: 'user', content: [notice] });

    // 模型读过的 Notion 页面：客户端上传了它保存的那一份（没有开启时为 null）。放在 system 的最后提供给模型；
    // 这次唤醒里读到、写入的页面按同样的规则记下来，之后的后台唤醒直接带上，不需要等手机打开。
    const nr = snap.notionRead || null;
    let pages = nr ? nr.pages : [];
    const pagesBefore = pages;
    const system = nr ? withNotionRead(snap.request && snap.request.body && snap.request.body.system, notionReadBlock(pages, tz)) : '';

    // 后台能执行的工具：Notion（经本服务访问）、保存记忆（暂存，等手机取回）、发表情（只核对名称）。
    // 只执行客户端在快照里提供给模型的那些；完整的聊天记录和表情图片只在手机上，相关工具不在这里。
    let notionCalls = 0;
    let logCache = null;
    const exec = async (use) => {
      const input = use.input || {};
      if (!offered.includes(use.name)) return { content: `未知工具：${use.name}`, is_error: true };
      if (isNotionTool(use.name)) {
        if (++notionCalls > NOTION_CALLS_MAX) return { content: `本次唤醒的 Notion 操作已达上限（${NOTION_CALLS_MAX} 次）。`, is_error: true };
        const out = await runNotionTool(env, st, use.name, input, { tz, allowDelete: modelMayDelete(st), raw: !!nr });
        if (nr) pages = applyNotionResult(pages, use.name, input, out, { now: Date.now(), cap: nr.cap });
        return { content: out.content, is_error: out.is_error };
      }
      if (use.name === 'save_memory') {
        const text = String(input.content || '').trim().slice(0, 4000);
        if (!text) return { content: '工具执行失败：content 为空', is_error: true };
        item.memories.push({ content: text });
        return { content: `已保存（id: m_${item.id}_${item.memories.length}）` };
      }
      if (use.name === 'thought_pool') {
        if (!mind) return { content: '这个工具在后台唤醒时不可用：thought_pool', is_error: true };
        const k = item.mindOps.length + 1;
        const op = {
          // 时间一律晚于这次唤醒开始（也就是状态块生成）的时刻：下一次列「上次提供以来的变化」时按时间划界，不能漏掉
          op: `o_${item.id}_${k}`, at: Math.max(Date.now(), now + 1), action: String(input.action || ''), id: input.action === 'add' ? `t_${item.id}_${k}` : String(input.id || ''),
          text: input.text, drive: input.drive, basis: input.basis, where: 'wake',
        };
        const r = applyMindOp(mind, op);
        if (!r.is_error) { mind = r.mind; item.mindOps.push(op); }
        return { content: r.content, is_error: !!r.is_error };
      }
      if (use.name === 'read_wake_log') {
        // 后台只有唤醒服务自己保留的记录（最近若干次后台唤醒）；更早的和本机唤醒的记录在手机上
        const entries = (logCache || (logCache = await loadLog(env))).slice().reverse();
        if (input.id) {
          const hit = entries.find((e) => e.id === String(input.id));
          return hit ? { content: wakeLogDetail(hit, tz) } : { content: '工具执行失败：没有这个 id 的唤醒记录', is_error: true };
        }
        const n = Math.min(Math.max(Number(input.limit) || 10, 1), 30);
        return { content: wakeLogList(entries.slice(0, n), tz, { scope: '唤醒服务保留的最近几次后台唤醒的记录', total: entries.length }) };
      }
      if (use.name === 'send_sticker') {
        const name = String(input.name || '').trim();
        if (!stickers.includes(name.toLowerCase())) return { content: `工具执行失败：表情包库里没有名为「${name.slice(0, 40)}」的表情`, is_error: true };
        return { content: '已发送。', meta: { name } };
      }
      return { content: `这个工具在后台唤醒时不可用：${use.name}`, is_error: true };
    };

    const r = await runWakeLoop({ messages, call: (m) => callAnthropic(env, snap, m, system), exec, tz, minMinutes: cfg.minMinutes, deadline: now + WAKE_BUDGET_MS });
    if (pages !== pagesBefore) {
      // 只交付这次唤醒里变化的条目；手机取回后合并进本机的那一份
      item.pages = pages.filter((p) => !pagesBefore.includes(p));
      item.pagesRemoved = pagesBefore.filter((p) => !pages.some((x) => sameNotionId(x.id, p.id))).map((p) => p.id);
    }
    item.outputs = r.outputs.map((o) => (o.type === 'text' ? { type: 'text', text: o.text } : { type: 'sticker', name: o.name, id: o.id }));
    item.texts = r.outputs.filter((o) => o.type === 'text').map((o) => o.text);
    item.note = r.note;
    item.tools = r.tools;
    if (r.usage) item.usage = r.usage; // 各轮调用的 Token 用量合计
    if (r.usageList.length) item.usageList = r.usageList; // 同样的用量按实际应答的模型分开，手机取回后记入「用量」
    calls = r.calls;
    rounds = r.rounds;
    if (r.error) item.error = r.error; // 中途出错：已经产生的结果照常交给客户端，不重试
    const mk = (minutes, note, by) => ({ dueAt: Date.now() + Math.round(clampMinutes(minutes, cfg.minMinutes) * 60000), setAt: now, note, convId, by });
    if (r.next) nextJob = mk(r.next.minutes, r.next.note, 'model');
    else if (!force && cfg.defaultMinutes > 0) nextJob = mk(cfg.defaultMinutes, '', 'default');
    if (nextJob) item.next = { dueAt: nextJob.dueAt, note: nextJob.note };
  } catch (e) {
    failed = true;
    item.error = String((e && e.message) || e).slice(0, 300);
    const retries = (job.retries || 0) + 1;
    if (!force && retries <= 2) nextJob = { ...job, dueAt: now + 5 * 60000, retries };
  }
  const willRetry = failed && !force && nextJob && nextJob.retries;

  try {
    // 运行期间客户端可能已经上传了新的状态：重新读取后合并，并尽快写回
    const latest = await load(env);
    if ((latest.epoch || '') !== epoch) {
      // 这次唤醒开始之后，服务端的数据被清除过（关闭主动消息、清空数据；之后也可能已经重新开启）。
      // 它用的是清除之前的上下文：结果、日志、预约、推送都作废，不写回现在的状态。
      return { ran: true, discarded: true, sent: 0, push: 'none', error: '唤醒服务的数据在这次唤醒期间被清除，结果已丢弃', tools: [] };
    }
    const cur = state || latest;
    cur.last = { at: now, by: item.by, result: failed ? (willRetry ? 'retry' : 'error') : 'ran', sent: item.outputs.length };
    cur.daily = { date: today, n: (cur.daily && cur.daily.date === today ? cur.daily.n : 0) + 1 };
    if (cur.snapshot) {
      const before = snap.job;
      const clientChangedJob = cur.snapshot.updatedAt !== snap.updatedAt && cur.snapshot.job && (!before || cur.snapshot.job.setAt !== before.setAt);
      if (!clientChangedJob) cur.snapshot.job = nextJob;
      if (!failed) {
        // 结果压平进快照：一条事件标记 + 发出的文字。循环中间的工具调用不保留
        // （表情在快照里也不保留：唤醒请求不回传历史里的工具块，与手机上传的快照一致）
        const outcome = item.outputs.length ? 'message_sent' : item.error ? 'error' : 'no_message';
        const msgs = cur.snapshot.messages || (cur.snapshot.messages = []);
        const ev = { type: 'text', text: eventTag({ ts: now, tz, outcome, tools: item.tools }) };
        const tail = msgs[msgs.length - 1];
        if (tail && tail.role === 'user' && Array.isArray(tail.content)) tail.content.push(ev);
        else msgs.push({ role: 'user', content: [ev] });
        if (item.texts.length) msgs.push({ role: 'assistant', content: item.texts.map((t) => ({ type: 'text', text: t })) });
        if (item.outputs.length) cur.snapshot.lastMessageAt = now;
        // 模型保存的记忆：按客户端的格式追加到快照的 system 里，之后的唤醒就能看到；手机取回后会用同样的 id 写入本机
        const body = cur.snapshot.request && cur.snapshot.request.body;
        if (item.memories.length && body && (body.system == null || typeof body.system === 'string')) {
          item.memories.forEach((m, i) => { body.system = appendMemory(body.system, memoryLine(`m_${item.id}_${i + 1}`, now, tz, m.content)); });
        }
      }
    }
    if (st._dirty && st.notion) cur.notion = { ...(cur.notion || {}), root: st.notion.root }; // 唤醒期间首次确定了 Notion 的范围（权限设置以最新的为准）
    // 念头池：把这次唤醒里的操作应用到现在的快照上（它可能是唤醒期间手机新上传的，按操作 id 去重），并记下已经提供过状态
    if (cur.snapshot && cur.snapshot.mind && (item.mindOps.length || item.mindAt)) {
      cur.snapshot.mind = { ...replayMindOps(cur.snapshot.mind, item.mindOps), since: item.mindAt || cur.snapshot.mind.since || 0 };
    }
    if (cur.snapshot && cur.snapshot.notionRead && (item.pages || item.pagesRemoved)) {
      const cr = cur.snapshot.notionRead;
      cr.pages = mergeNotionRead(cr.pages, item.pages, item.pagesRemoved, cr.cap);
    }
    // 会重试的失败不进 outbox，只有最终结果才交给客户端
    if (!willRetry) cur.outbox = [...(cur.outbox || []), item].slice(-50);
    await save(env, cur);
    // 唤醒日志：id 与手机取回后写入的事件记录相同。写入失败不影响这次唤醒的结果
    if (!willRetry) {
      const outcome = item.outputs.length ? 'message_sent' : item.error ? 'error' : 'no_message';
      await appendLog(env, { id: 'e_' + item.id, ts: now, by: item.by, scheduledNote: item.scheduledNote, outcome, note: item.note, next: item.next, error: item.error || '', ...(calls ? { calls } : {}), rounds })
        .catch((e) => console.error('wake log failed', e));
    }

    let push = 'none';
    if (item.outputs.length) {
      try {
        push = await sendPush(cur, env, {
          title: cfg.title || 'ivie',
          body: cfg.notifyPreview === false ? '有一条新消息' : outputsPreview(item.outputs).slice(0, 300),
          convId, id: item.id,
        });
      } catch (e) { push = 'failed:' + String((e && e.message) || e).slice(0, 80); }
      if (push === 'gone') {
        const again = await load(env);
        if (again.snapshot) { again.snapshot.subscription = null; await save(env, again); }
      }
    }
    return { ran: true, sent: item.outputs.length, push, error: item.error || '', tools: item.tools };
  } finally {
    await setLock(env, false);
  }
}

// 模型能否把 Notion 页面移入回收站：只看服务端保存的设置（POST /notion/permissions 修改）。
// 工具调用的请求、上传的上下文里即使带着「允许删除」也不起作用。
const modelMayDelete = (st) => !!(st.notion && st.notion.allowDelete === true);

// ---------- HTTP 接口 ----------

function cors(env) {
  return {
    'access-control-allow-origin': env.ALLOWED_ORIGIN || '*',
    'access-control-allow-methods': 'GET,PUT,POST,DELETE,OPTIONS',
    'access-control-allow-headers': 'authorization,content-type',
    'access-control-max-age': '86400',
  };
}

function json(env, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors(env) },
  });
}

async function authorized(request, env) {
  if (!env.AUTH_TOKEN) return false;
  const got = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const [a, b] = await Promise.all([got, env.AUTH_TOKEN].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))));
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new Error('请求体过大');
  return text ? JSON.parse(text) : {};
}

function cleanJob(job) {
  if (!job || !Number.isFinite(Number(job.dueAt))) return null;
  return {
    dueAt: Number(job.dueAt), setAt: Number(job.setAt) || Date.now(),
    note: String(job.note || '').slice(0, 500), convId: String(job.convId || ''),
    by: job.by === 'model' ? 'model' : 'default',
  };
}

// 把客户端上传的上下文写进状态对象（PUT /state 与带上下文的 POST /run 共用）
function applySnapshot(st, b, origin) {
  const c = b.config || {};
  st.origin = origin;
  st.snapshot = {
    updatedAt: Date.now(),
    // keepJob：客户端手里的预约已过期、又没能与服务端对账时，保留服务端自己的预约
    job: b.keepJob ? ((st.snapshot && st.snapshot.job) || null) : cleanJob(b.job),
    request: {
      version: String((b.request && b.request.version) || '2026-10-21'),
      betas: Array.isArray(b.request && b.request.betas) ? b.request.betas.map(String) : [],
      body: (b.request && typeof b.request.body === 'object' && b.request.body) || {},
    },
    messages: Array.isArray(b.messages) ? b.messages : [],
    tz: String(b.tz || 'UTC'),
    lastMessageAt: Number(b.lastMessageAt) || 0,
    config: {
      defaultMinutes: Number(c.defaultMinutes) || 0, minMinutes: Number(c.minMinutes) || 1,
      dailyCap: Number(c.dailyCap) || 0, quietStart: String(c.quietStart || ''), quietEnd: String(c.quietEnd || ''),
      notifyPreview: c.notifyPreview !== false, title: String(c.title || 'ivie').slice(0, 60), convId: String(c.convId || ''),
      // 后台唤醒里发表情需要的名称清单（没有图片）
      stickers: Array.isArray(c.stickers) ? c.stickers.slice(0, 500).map((x) => String(x).slice(0, 80)) : [],
    },
    subscription: b.subscription && b.subscription.endpoint && /^https:\/\//.test(b.subscription.endpoint) ? b.subscription : null,
    // 模型读过的 Notion 页面（客户端保存的那一份；没有开启时为 null）
    notionRead: b.notionRead && Array.isArray(b.notionRead.pages) ? { cap: Number(b.notionRead.cap) || NOTION_READ_CAP, pages: cleanNotionRead(b.notionRead.pages) } : null,
    // 念头池（客户端保存的那一份；没有开启时为 null）
    mind: cleanMind(b.mind),
  };
  // 手机还没取回的后台结果里如果有对念头池的操作，在刚上传的这一份上重放：它还不知道它们
  if (st.snapshot.mind) {
    for (const it of st.outbox || []) {
      if (it.mindOps && it.mindOps.length) st.snapshot.mind = { ...replayMindOps(st.snapshot.mind, it.mindOps), since: st.snapshot.mind.since };
      if (it.mindAt && it.convId === st.snapshot.config.convId) st.snapshot.mind.since = Math.max(st.snapshot.mind.since || 0, it.mindAt);
    }
  }
  // 手机还没取回的后台结果里如果有页面变化，重新合并进来：刚上传的那一份还不知道它们
  if (st.snapshot.notionRead) {
    const cr = st.snapshot.notionRead;
    for (const it of st.outbox || []) if (it.pages || it.pagesRemoved) cr.pages = mergeNotionRead(cr.pages, it.pages, it.pagesRemoved, cr.cap);
  }
  delete st.snapshot.request.body.messages;
  // rev：这份上下文在手机上生成的时间（手机的时钟）。手机用它判断服务端是否已经知道某条本机预约
  st.snapshot.rev = Number(b.rev) || 0;
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
  if (path === '/' && request.method === 'GET') return json(env, { ok: true, service: 'ivie-wake' });
  if (!env.IVIE) return json(env, { error: 'Worker 未绑定 KV 命名空间 IVIE' }, 500);
  if (!env.AUTH_TOKEN) return json(env, { error: 'Worker 未配置 AUTH_TOKEN' }, 500);
  if (!(await authorized(request, env))) return json(env, { error: '口令错误' }, 401);

  const st = await load(env);
  const route = `${request.method} ${path}`;

  if (route === 'GET /status') {
    if (await ensureVapid(st)) await save(env, st);
    return json(env, {
      ok: true, build: BUILD, vapidPublicKey: st.vapid.publicKey, hasApiKey: !!env.ANTHROPIC_API_KEY, hasNotion: !!env.NOTION_TOKEN,
      hasSubscription: !!(st.snapshot && st.snapshot.subscription), job: (st.snapshot && st.snapshot.job) || null,
      pending: (st.outbox || []).length, wakesToday: st.daily ? st.daily.n : 0,
      // 诊断用：服务端实际收到的几项设置（只有数字与是否）、最后一次收到同步的时间、最近一次定时处理的结论
      config: st.snapshot ? (({ defaultMinutes, minMinutes, dailyCap, quietStart, quietEnd }) => ({ defaultMinutes, minMinutes, dailyCap, quiet: !!(quietStart && quietEnd) }))(st.snapshot.config || {}) : null,
      syncedAt: (st.snapshot && st.snapshot.updatedAt) || 0,
      last: st.last || null,
    });
  }

  if (route === 'PUT /state') {
    const b = await readJson(request);
    await ensureVapid(st);
    applySnapshot(st, b, url.origin);
    await save(env, st);
    return json(env, { ok: true, job: st.snapshot.job, rev: st.snapshot.rev });
  }

  if (route === 'GET /outbox') {
    // 把每次唤醒的工具调用记录和逐轮记录附上（它们存在单独的唤醒日志里；太早、已被挤出日志的就没有）
    let items = st.outbox || [];
    if (items.length) {
      const log = new Map((await loadLog(env)).map((e) => [e.id, e]));
      items = items.map((it) => { const e = log.get('e_' + it.id); return e ? { ...it, ...(e.calls ? { calls: e.calls } : {}), ...(Array.isArray(e.rounds) ? { rounds: e.rounds } : {}) } : it; });
    }
    return json(env, { items, job: (st.snapshot && st.snapshot.job) || null, rev: (st.snapshot && st.snapshot.rev) || 0 });
  }

  if (route === 'POST /ack') {
    const ids = new Set((await readJson(request)).ids || []);
    st.outbox = (st.outbox || []).filter((i) => !ids.has(i.id));
    await save(env, st);
    return json(env, { ok: true, pending: st.outbox.length });
  }

  if (route === 'DELETE /state') {
    st.snapshot = null; st.outbox = []; st.daily = null; st.last = null; // Notion 的范围与权限设置不是聊天数据，保留
    st.epoch = newId(); // 正在运行的唤醒据此发现数据已被清除，不再写回
    await save(env, st);
    await env.IVIE.put(LOG_KEY, ''); // 唤醒日志一并清除
    return json(env, { ok: true });
  }

  if (route === 'POST /test-push') {
    if (!st.snapshot || !st.snapshot.subscription) return json(env, { error: '尚未上传推送订阅' }, 400);
    const r = await sendPush(st, env, { title: (st.snapshot.config && st.snapshot.config.title) || 'ivie', body: '测试通知', test: true });
    return json(env, { ok: r === 'ok', result: r }, r === 'ok' ? 200 : 502);
  }

  // ---------- Notion ----------
  if (route === 'GET /notion/status') {
    const s = await notionStatus(env, st);
    if (st._dirty) await save(env, st);
    return json(env, { ...s, allowDelete: modelMayDelete(st) });
  }

  // 模型的 Notion 权限。目前只有一项：能否把页面移入回收站（默认不能）。
  if (route === 'POST /notion/permissions') {
    const b = await readJson(request);
    st.notion = { ...(st.notion || {}), allowDelete: b.allowDelete === true };
    await save(env, st);
    return json(env, { ok: true, allowDelete: modelMayDelete(st) });
  }

  // 用户自己在 Notion App 里把一页移入回收站。与模型的权限无关：模型的工具调用只会走 /notion/tool，到不了这里。
  if (route === 'POST /notion/trash') {
    const b = await readJson(request);
    const r = await runNotionTool(env, st, 'notion_delete', { page_id: b.page_id }, { tz: String(b.tz || 'UTC'), allowDelete: true, raw: true });
    if (st._dirty) await save(env, st);
    return json(env, r);
  }

  // 选定访问范围（集成能访问多个顶层页面或数据库时使用）。只能从实际可访问的候选中选择。
  if (route === 'POST /notion/root') {
    const b = await readJson(request);
    const notion = notionClient(env);
    const pick = (await discoverRoots(notion)).find((r) => r.id.replace(/-/g, '') === String(b.id || '').replace(/-/g, ''));
    if (!pick) return json(env, { error: '所选的页面或数据库不在这个集成可访问的范围内' }, 400);
    const root = await setRoot(notion, st, pick);
    await save(env, st);
    return json(env, { ok: true, root });
  }

  // 执行一个 Notion 工具：聊天回合中由客户端转发模型的调用，ivie 的 Notion App 界面（除移入回收站外）也走这里。
  // 是否允许 notion_delete 只取决于服务端保存的权限，请求里不能自带。
  if (route === 'POST /notion/tool') {
    const b = await readJson(request);
    const r = await runNotionTool(env, st, String(b.name || ''), b.input || {}, { tz: String(b.tz || 'UTC'), allowDelete: modelMayDelete(st), raw: b.raw === true });
    if (st._dirty) await save(env, st);
    return json(env, r);
  }

  if (route === 'POST /run') {
    // 请求里带着最新的上下文时直接用它；旧版客户端不带，则用已保存的
    const b = await readJson(request);
    let state = null;
    if (b && b.snapshot && typeof b.snapshot === 'object') {
      await ensureVapid(st);
      applySnapshot(st, b.snapshot, url.origin);
      state = st;
    }
    const out = await runDue(env, { force: true, state });
    return json(env, state ? { ...out, rev: st.snapshot ? st.snapshot.rev : 0 } : out);
  }

  return json(env, { error: 'not found' }, 404);
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (e) {
      return json(env, { error: String((e && e.message) || e) }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDue(env).catch((e) => console.error('wake failed', e)));
  },
};
