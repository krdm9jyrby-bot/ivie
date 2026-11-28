// ivie 唤醒服务 —— Cloudflare Worker。本文件是入口：定时唤醒、Web Push 与 HTTP 接口；Notion 相关逻辑在 notion.js。
//
// 作用：在 PWA 被关闭时，到点调用一次 Anthropic API（定时唤醒），由模型自己决定是否发消息；
//       如果模型发了消息，通过 Web Push 通知设备。结果暂存于 outbox，App 打开后取回并删除。
//
// 需要的绑定（详见 server/README.md）：
//   KV 命名空间    IVIE
//   Secret         AUTH_TOKEN           客户端访问本服务的口令（自己生成的长随机串）
//   Secret         ANTHROPIC_API_KEY    仅保存在 Worker 中，客户端不会上传 Key
//   Cron Trigger   * * * * *            每分钟检查一次是否到点
//   Secret（可选） NOTION_TOKEN         Notion 内部集成的密钥；配置后 /notion/* 接口可用
// 可选变量：ALLOWED_ORIGIN（限制 CORS 来源）、VAPID_SUBJECT、ANTHROPIC_BASE_URL

import { runNotionTool, notionStatus, notionClient, discoverRoots, setRoot } from './notion.js';

// <wake-core>
const WEEKDAYS = { Sun: '星期日', Mon: '星期一', Tue: '星期二', Wed: '星期三', Thu: '星期四', Fri: '星期五', Sat: '星期六' };

// 只向 Intl 取数字与英文星期缩写，再自行映射：不依赖运行环境是否带有中文区域数据（Workers 上可能没有）
function timeParts(ts, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  });
  const o = {};
  for (const p of f.formatToParts(new Date(ts))) o[p.type] = p.value;
  o.weekday = WEEKDAYS[o.weekday] || o.weekday;
  return o;
}

// "2026-11-28 16:40 星期六"
function fmtTime(ts, tz) {
  const p = timeParts(ts, tz);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.weekday}`;
}

function fmtDate(ts, tz) {
  const p = timeParts(ts, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

// "3 小时 12 分钟"
function fmtGap(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return '不到 1 分钟';
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} 小时 ${m % 60} 分钟` : `${h} 小时`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} 天 ${h % 24} 小时` : `${d} 天`;
}

function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

// 写入历史的唤醒事件标记（客观记录：时间与结果）
function eventTag({ ts, tz, outcome, note }) {
  const n = note ? ` note="${escAttr(note)}"` : '';
  return `<system_event type="scheduled_wake" time="${fmtTime(ts, tz)}"${n} outcome="${outcome}"/>`;
}

// 唤醒时发给模型的通知。只包含事实与可用操作的说明：既不要求发送，也不暗示保持沉默。
// pending：本次唤醒之外仍然有效的预约（仅手动触发时可能存在）；defaultMinutes：客户端的默认唤醒间隔。
function wakeNotice({ now, tz, lastMessageAt, job, pending, defaultMinutes }) {
  const lines = ['<system_event type="scheduled_wake">', `当前时间：${fmtTime(now, tz)}`];
  if (lastMessageAt) lines.push(`距上一条消息：${fmtGap(now - lastMessageAt)}`);
  if (job && job.by === 'model') {
    lines.push(`本次唤醒由你在 ${fmtTime(job.setAt, tz)} 通过 schedule_wake 预约。` + (job.note ? `备注：${job.note}` : ''));
  } else if (job && job.by === 'manual') {
    lines.push('本次唤醒由用户在客户端手动触发。');
  } else {
    lines.push('本次唤醒来自客户端设置的默认唤醒间隔。');
  }
  // 之后的唤醒安排：让模型在知道后果的前提下自行决定是否预约
  const mins = Number(defaultMinutes) || 0;
  if (pending && pending.dueAt > now) {
    lines.push(`之后的唤醒：已有一条预约，时间为 ${fmtTime(pending.dueAt, tz)}。`);
  } else if (mins > 0) {
    lines.push(`之后的唤醒：目前没有预约；客户端设置了 ${fmtGap(mins * 60000)}的默认间隔，本回合不预约时会按它再次唤醒。`);
  } else {
    lines.push('之后的唤醒：目前没有预约，客户端也没有设置默认间隔；本回合不预约的话，之后不会再有定时唤醒（之后的对话中仍可预约）。');
  }
  lines.push('这不是用户发来的消息，本回合的普通文本不会展示给用户。可用的操作：send_message 向用户发送消息并触发通知；schedule_wake 预约下一次唤醒。是否使用、如何使用由你决定。');
  lines.push('</system_event>');
  return lines.join('\n');
}

// 解析唤醒回合的回复：要发送的消息、下一次预约、未展示的普通文本
function parseWake(content) {
  const texts = [];
  let next = null;
  const notes = [];
  for (const b of content || []) {
    if (b.type === 'text' && b.text && b.text.trim()) notes.push(b.text.trim());
    if (b.type !== 'tool_use') continue;
    const input = b.input || {};
    if (b.name === 'send_message' && typeof input.text === 'string' && input.text.trim()) texts.push(input.text.trim());
    if (b.name === 'schedule_wake' && Number.isFinite(Number(input.delay_minutes))) {
      next = { minutes: Number(input.delay_minutes), note: typeof input.note === 'string' ? input.note.slice(0, 500) : '' };
    }
  }
  return { texts, next, note: notes.join('\n') };
}

// 'HH:MM' 免打扰时段。返回需要推迟到的时间戳，不在时段内则返回 0。
function quietUntil(now, start, end, tz) {
  const re = /^(\d{1,2}):(\d{2})$/;
  const a = re.exec(start || '');
  const b = re.exec(end || '');
  if (!a || !b) return 0;
  const s = +a[1] * 60 + +a[2];
  const e = +b[1] * 60 + +b[2];
  if (s === e) return 0;
  const p = timeParts(now, tz);
  const cur = +p.hour * 60 + +p.minute;
  const inside = s < e ? cur >= s && cur < e : cur >= s || cur < e;
  if (!inside) return 0;
  const wait = (e - cur + 1440) % 1440 || 1440;
  return now + wait * 60000;
}

// 用户所在时区的下一个零点（达到每日上限时把预约顺延到这里）
function nextDayStart(now, tz) {
  const p = timeParts(now, tz);
  const left = 1440 - (+p.hour * 60 + +p.minute);
  return (Math.floor(now / 60000) + left) * 60000;
}

function clampMinutes(minutes, min) {
  let m = Number(minutes);
  const lo = Math.max(1, Number(min) || 1);
  if (!Number.isFinite(m)) m = lo;
  return Math.min(Math.max(m, lo), 60 * 24 * 30);
}
// </wake-core>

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

const emptyState = () => ({ vapid: null, snapshot: null, outbox: [], daily: null, origin: '', notion: null });

async function load(env) {
  const raw = await env.IVIE.get(STATE_KEY);
  if (!raw) return emptyState();
  try {
    const bytes = unb64u(raw);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await stateKey(env), bytes.slice(12));
    return { ...emptyState(), ...JSON.parse(dec.decode(plain)) };
  } catch {
    return emptyState(); // AUTH_TOKEN 更换后旧数据无法解密，视为空
  }
}

async function save(env, st) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  delete st._dirty; // 仅用于标记「本次请求改动了状态」，不落盘
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await stateKey(env), enc.encode(JSON.stringify(st)));
  const value = b64u(concat(iv, new Uint8Array(ct)));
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

async function callAnthropic(env, snap, messages) {
  const base = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
  const req = snap.request || {};
  const headers = {
    'content-type': 'application/json',
    'x-api-key': env.ANTHROPIC_API_KEY,
    'anthropic-version': req.version || '2026-10-21',
  };
  if (Array.isArray(req.betas) && req.betas.length) headers['anthropic-beta'] = req.betas.join(',');
  const res = await fetch(base + '/v1/messages', { method: 'POST', headers, body: JSON.stringify({ ...(req.body || {}), messages }) });
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* 非 JSON */ }
  if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${(j && j.error && j.error.message) || text.slice(0, 200)}`);
  return j;
}

async function runDue(env, { force = false } = {}) {
  const st = await load(env);
  const snap = st.snapshot;
  if (!snap || (!snap.job && !force)) return { ran: false, reason: 'no_job' };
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
    if (later) { snap.job = { ...job, dueAt: later }; await save(env, st); return { ran: false, reason: 'quiet' }; }
    // 每日上限（0 = 不限）：顺延到第二天
    if (cfg.dailyCap > 0 && usedToday >= cfg.dailyCap) {
      snap.job = { ...job, dueAt: nextDayStart(now, tz) }; await save(env, st); return { ran: false, reason: 'daily_cap' };
    }
  }

  await setLock(env, true);
  const convId = job.convId || cfg.convId || '';
  const item = { id: newId(), ts: now, convId, by: job.by || 'default', scheduledNote: job.note || '', texts: [], note: '', next: null };
  let nextJob = force ? snap.job : null; // 手动触发时，原有预约保持不变，除非模型重新预约
  let failed = false;
  try {
    if (!env.ANTHROPIC_API_KEY) throw new Error('Worker 未配置 ANTHROPIC_API_KEY');
    const messages = JSON.parse(JSON.stringify(snap.messages || []));
    const notice = { type: 'text', text: wakeNotice({ now, tz, lastMessageAt: snap.lastMessageAt || 0, job, pending: force ? snap.job : null, defaultMinutes: cfg.defaultMinutes }) };
    const tail = messages[messages.length - 1];
    if (tail && tail.role === 'user' && Array.isArray(tail.content)) tail.content.push(notice);
    else messages.push({ role: 'user', content: [notice] });
    const msg = await callAnthropic(env, snap, messages);
    const r = parseWake(msg.content);
    item.texts = r.texts;
    item.note = r.note;
    const mk = (minutes, note, by) => ({ dueAt: now + Math.round(clampMinutes(minutes, cfg.minMinutes) * 60000), setAt: now, note, convId, by });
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
    const cur = await load(env);
    cur.daily = { date: today, n: (cur.daily && cur.daily.date === today ? cur.daily.n : 0) + 1 };
    if (cur.snapshot) {
      const before = snap.job;
      const clientChangedJob = cur.snapshot.updatedAt !== snap.updatedAt && cur.snapshot.job && (!before || cur.snapshot.job.setAt !== before.setAt);
      if (!clientChangedJob) cur.snapshot.job = nextJob;
      if (!failed) {
        const outcome = item.texts.length ? 'message_sent' : 'no_message';
        const msgs = cur.snapshot.messages || (cur.snapshot.messages = []);
        const ev = { type: 'text', text: eventTag({ ts: now, tz, outcome }) };
        const tail = msgs[msgs.length - 1];
        if (tail && tail.role === 'user' && Array.isArray(tail.content)) tail.content.push(ev);
        else msgs.push({ role: 'user', content: [ev] });
        if (item.texts.length) {
          msgs.push({ role: 'assistant', content: item.texts.map((t) => ({ type: 'text', text: t })) });
          cur.snapshot.lastMessageAt = now;
        }
      }
    }
    // 会重试的失败不进 outbox，只有最终结果才交给客户端
    if (!willRetry) cur.outbox = [...(cur.outbox || []), item].slice(-50);
    await save(env, cur);

    let push = 'none';
    if (item.texts.length) {
      try {
        push = await sendPush(cur, env, {
          title: cfg.title || 'ivie',
          body: cfg.notifyPreview === false ? '有一条新消息' : item.texts.join('\n').slice(0, 300),
          convId, id: item.id,
        });
      } catch (e) { push = 'failed:' + String((e && e.message) || e).slice(0, 80); }
      if (push === 'gone') {
        const again = await load(env);
        if (again.snapshot) { again.snapshot.subscription = null; await save(env, again); }
      }
    }
    return { ran: true, sent: item.texts.length, push, error: item.error || '' };
  } finally {
    await setLock(env, false);
  }
}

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
      ok: true, vapidPublicKey: st.vapid.publicKey, hasApiKey: !!env.ANTHROPIC_API_KEY, hasNotion: !!env.NOTION_TOKEN,
      hasSubscription: !!(st.snapshot && st.snapshot.subscription), job: (st.snapshot && st.snapshot.job) || null,
      pending: (st.outbox || []).length, wakesToday: st.daily ? st.daily.n : 0,
    });
  }

  if (route === 'PUT /state') {
    const b = await readJson(request);
    await ensureVapid(st);
    const c = b.config || {};
    st.origin = url.origin;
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
      },
      subscription: b.subscription && b.subscription.endpoint && /^https:\/\//.test(b.subscription.endpoint) ? b.subscription : null,
    };
    delete st.snapshot.request.body.messages;
    await save(env, st);
    return json(env, { ok: true, job: st.snapshot.job });
  }

  if (route === 'GET /outbox') {
    return json(env, { items: st.outbox || [], job: (st.snapshot && st.snapshot.job) || null });
  }

  if (route === 'POST /ack') {
    const ids = new Set((await readJson(request)).ids || []);
    st.outbox = (st.outbox || []).filter((i) => !ids.has(i.id));
    await save(env, st);
    return json(env, { ok: true, pending: st.outbox.length });
  }

  if (route === 'DELETE /state') {
    st.snapshot = null; st.outbox = []; st.daily = null; // Notion 的范围设置不是聊天数据，保留
    await save(env, st);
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
    return json(env, s);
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

  // 执行一个 Notion 工具：聊天回合中由客户端转发模型的调用，ivie 的 Notion App 界面也走这里
  if (route === 'POST /notion/tool') {
    const b = await readJson(request);
    const r = await runNotionTool(env, st, String(b.name || ''), b.input || {}, { tz: String(b.tz || 'UTC'), allowDelete: b.allowDelete === true, raw: b.raw === true });
    if (st._dirty) await save(env, st);
    return json(env, r);
  }

  if (route === 'POST /run') {
    return json(env, await runDue(env, { force: true }));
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
