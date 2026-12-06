// 唤醒服务（server/worker.js）的测试：在 Node 中直接运行 Worker，
// 用独立的 node:crypto 实现解密 Web Push 载荷、校验 VAPID 签名。
// 运行：node tests/worker.test.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import worker from '../server/worker.js';

let n = 0;
const ok = (name) => console.log(`  ✓ ${String(++n).padStart(2, '0')} ${name}`);
const b64u = (buf) => Buffer.from(buf).toString('base64url');

// ---- 唤醒核心只有一份：Worker 直接 import js/wake-core.js ----
{
  const src = await readFile(new URL('../server/worker.js', import.meta.url), 'utf8');
  assert.match(src, /from '\.\.\/js\/wake-core\.js'/);
  assert.ok(!/function (wakeNotice|eventTag|quietUntil|clampMinutes)\b/.test(src), 'worker.js 里不应再有唤醒核心的副本');
  ok('唤醒核心与客户端共用同一份代码');
}

// ---- 测试环境 ----
function makeEnv(extra = {}) {
  const store = new Map();
  return {
    IVIE: { get: async (k) => (store.has(k) ? store.get(k) : null), put: async (k, v) => { store.set(k, v); }, store },
    AUTH_TOKEN: 'a-long-random-token', ANTHROPIC_API_KEY: 'sk-ant-server', ANTHROPIC_BASE_URL: 'https://anthropic.test', ...extra,
  };
}

const calls = { anthropic: [], push: [] };
let anthropicReply = () => ({ status: 200, body: { content: [], stop_reason: 'end_turn' } });
let pushStatus = 201;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith('https://anthropic.test/')) {
    const body = JSON.parse(init.body);
    calls.anthropic.push({ url: u, headers: init.headers, body });
    const r = await anthropicReply(body); // 可以是异步的：用来模拟「模型调用期间发生了别的事」
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }
  if (u.startsWith('https://push.test/')) {
    calls.push.push({ url: u, headers: init.headers, body: Buffer.from(init.body) });
    return new Response('', { status: pushStatus });
  }
  return realFetch(url, init);
};

const call = async (env, method, path, body, token = env.AUTH_TOKEN) => {
  const res = await worker.fetch(new Request('https://wake.example.workers.dev' + path, {
    method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
};

const tick = async (env) => {
  const tasks = [];
  await worker.scheduled({}, env, { waitUntil: (p) => tasks.push(p) });
  await Promise.all(tasks);
};

// 浏览器一侧的推送订阅（密钥由 node:crypto 生成）
const ua = crypto.createECDH('prime256v1');
ua.generateKeys();
const authSecret = crypto.randomBytes(16);
const subscription = { endpoint: 'https://push.test/send/abc123', keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(authSecret) } };

// RFC 8291 解密（与 Worker 的 WebCrypto 实现相互独立）
function decryptPush(body) {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  assert.equal(rs, 4096);
  assert.equal(idlen, 65);
  const shared = ua.computeSecret(asPublic);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2, '最后一条记录的填充分隔符应为 0x02');
  return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8'));
}

function verifyVapid(header, publicKeyB64u) {
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
  assert.ok(m, 'Authorization 头格式应为 vapid t=…, k=…');
  assert.equal(m[4], publicKeyB64u);
  const raw = Buffer.from(m[4], 'base64url');
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) } });
  const valid = crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3], 'base64url'));
  assert.ok(valid, 'VAPID JWT 签名应有效');
  return { header: JSON.parse(Buffer.from(m[1], 'base64url')), claims: JSON.parse(Buffer.from(m[2], 'base64url')) };
}

const WAKE_TOOLS = [{ name: 'send_message', description: 'x', input_schema: { type: 'object' } }, { name: 'schedule_wake', description: 'x', input_schema: { type: 'object' } }];
const snapshot = (over = {}) => ({
  job: { dueAt: Date.now() - 1000, setAt: Date.now() - 3600000, note: '到点看看', convId: 'c1', by: 'model' },
  request: { baseUrl: 'https://evil.example', version: '2026-10-21', betas: ['server-side-fallback-2026-07-01'], body: { model: 'claude-opus-5-5', max_tokens: 16000, system: '私密的系统内容 SECRET-SYS', tools: WAKE_TOOLS, fallbacks: 'default' } },
  messages: [
    { role: 'user', content: [{ type: 'text', text: '私密消息 SECRET-MSG' }] },
    { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
  ],
  tz: 'Asia/Shanghai', lastMessageAt: Date.now() - 7200000,
  config: { defaultMinutes: 0, minMinutes: 5, dailyCap: 12, quietStart: '', quietEnd: '', notifyPreview: true, title: 'ivie', convId: 'c1' },
  subscription,
  ...over,
});

// 模型的回复：第一轮给出 first；收到工具结果后的下一轮正常结束
const END = { content: [{ type: 'text', text: '好了。' }], stop_reason: 'end_turn' };
const gotResults = (body) => { const c = body.messages.at(-1).content; return Array.isArray(c) && c.some((b) => b.type === 'tool_result'); };
const then = (first, last = END) => (body) => ({ status: 200, body: gotResults(body) ? last : first });

const SEND = { content: [
  { type: 'text', text: '想了想还是说一声。' },
  { type: 'tool_use', id: 't1', name: 'send_message', input: { text: '主动消息正文' } },
  { type: 'tool_use', id: 't2', name: 'schedule_wake', input: { delay_minutes: 45, note: '再看看' } },
], stop_reason: 'tool_use' };
// 同样的回复，但模型提出还要继续（continue: true）：执行后带着结果再调用一次
const SEND_MORE = { ...SEND, content: SEND.content.map((b) => (b.name === 'send_message' ? { ...b, input: { ...b.input, continue: true } } : b)) };

// ---- 鉴权与 CORS ----
{
  const env = makeEnv();
  assert.equal((await call(env, 'GET', '/')).json.ok, true);
  assert.equal((await call(env, 'GET', '/status', undefined, '')).status, 401);
  assert.equal((await call(env, 'GET', '/status', undefined, 'wrong')).status, 401);
  assert.equal((await call(env, 'PUT', '/state', snapshot(), 'wrong')).status, 401);
  const pre = await worker.fetch(new Request('https://w.dev/state', { method: 'OPTIONS' }), env);
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get('access-control-allow-headers'), /authorization/);
  assert.equal((await call(makeEnv({ AUTH_TOKEN: '' }), 'GET', '/status')).status, 500);
  ok('未授权请求被拒绝，CORS 预检正常');
}

// ---- 到点唤醒：调用 API、推送、outbox、下一次预约 ----
{
  const env = makeEnv();
  const st = (await call(env, 'GET', '/status')).json;
  assert.ok(st.vapidPublicKey.length > 80);
  assert.equal((await call(env, 'PUT', '/state', snapshot())).status, 200);

  const rawKv = env.IVIE.store.get('state');
  assert.ok(!rawKv.includes('SECRET') && !Buffer.from(rawKv, 'base64url').toString('latin1').includes('SECRET'), 'KV 中的数据应为密文');
  ok('KV 中的状态经过加密，不含明文上下文');

  anthropicReply = then(SEND_MORE);
  await tick(env);
  assert.equal(calls.anthropic.length, 2, '模型提出继续（continue: true）：执行后带着结果再调用一次');
  const a = calls.anthropic[0];
  assert.equal(a.url, 'https://anthropic.test/v1/messages', 'API 地址只取自 Worker 自身配置，忽略客户端上传的 baseUrl');
  assert.equal(a.headers['x-api-key'], 'sk-ant-server');
  assert.equal(a.headers['anthropic-version'], '2026-10-21');
  assert.equal(a.headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
  assert.equal(a.body.system, '私密的系统内容 SECRET-SYS');
  assert.deepEqual(a.body.tools.map((t) => t.name), ['send_message', 'schedule_wake']);
  assert.deepEqual(a.body.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  const notice = a.body.messages[2].content[0].text;
  assert.match(notice, /^<system_event type="scheduled_wake">\n当前时间：\d{4}-\d\d-\d\d \d\d:\d\d 星期.\n距上一条消息：2 小时\n本次唤醒由你在 .* 通过 schedule_wake 预约。备注：到点看看\n/);
  assert.match(notice, /可用的操作：send_message 向用户发送消息并触发通知；schedule_wake 预约下一次唤醒。本回合最多 6 轮/);
  assert.match(notice, /一轮里调用的工具只有 send_message、schedule_wake 且都成功时，本回合到此结束；其中任一调用带 continue: true 时进入下一轮。是否使用、如何使用由你决定。\n<\/system_event>$/);
  // 第二轮：上一轮的回复原样回传，两个工具各有一条结果
  const second = calls.anthropic[1].body.messages;
  assert.deepEqual(second.slice(-2).map((m) => m.role), ['assistant', 'user']);
  assert.deepEqual(second.at(-2).content, SEND_MORE.content);
  assert.deepEqual(second.at(-1).content.map((b) => [b.type, b.tool_use_id]), [['tool_result', 't1'], ['tool_result', 't2']]);
  assert.equal(second.at(-1).content[0].content, '已发送，用户已收到。无需在最终回复中重复已发送的内容，可直接结束回合。');
  assert.match(second.at(-1).content[1].content, /^已预约：将在 .+ 唤醒。$/);
  ok('到点后携带客观的唤醒通知调用 Anthropic API');

  assert.equal(calls.push.length, 1);
  const p = calls.push[0];
  assert.equal(p.url, subscription.endpoint);
  assert.equal(p.headers['content-encoding'], 'aes128gcm');
  const jwt = verifyVapid(p.headers.authorization, st.vapidPublicKey);
  assert.equal(jwt.header.alg, 'ES256');
  assert.equal(jwt.claims.aud, 'https://push.test');
  assert.ok(jwt.claims.exp > Date.now() / 1000 && jwt.claims.exp <= Date.now() / 1000 + 24 * 3600);
  assert.match(jwt.claims.sub, /^https:\/\/wake\.example\.workers\.dev$/);
  const payload = decryptPush(p.body);
  assert.equal(payload.title, 'ivie');
  assert.equal(payload.body, '主动消息正文');
  assert.equal(payload.convId, 'c1');
  ok('Web Push：载荷可被独立实现解密，VAPID 签名有效');

  const box = (await call(env, 'GET', '/outbox')).json;
  assert.equal(box.items.length, 1);
  assert.deepEqual(box.items[0].texts, ['主动消息正文']);
  assert.deepEqual(box.items[0].outputs, [{ type: 'text', text: '主动消息正文' }]);
  assert.deepEqual([box.items[0].tools, box.items[0].memories], [[], []]);
  assert.equal(box.items[0].note, '想了想还是说一声。\n好了。');
  assert.equal(box.job.by, 'model');
  assert.equal(box.job.note, '再看看');
  assert.ok(Math.abs(box.job.dueAt - Date.now() - 45 * 60000) < 5000);
  ok('结果进入 outbox，模型预约的下一次唤醒已保存');

  // 未到点时不调用
  await tick(env);
  assert.equal(calls.anthropic.length, 2);

  // 确认后清空
  assert.equal((await call(env, 'POST', '/ack', { ids: box.items.map((i) => i.id) })).json.pending, 0);
  assert.equal((await call(env, 'GET', '/outbox')).json.items.length, 0);
  ok('未到点不触发；/ack 后 outbox 清空');

  // 下一次唤醒时，服务端快照里已包含上一次的事件与消息
  anthropicReply = () => ({ status: 200, body: { content: [{ type: 'text', text: '这次不发。' }], stop_reason: 'end_turn' } });
  const forced = (await call(env, 'POST', '/run', {})).json;
  assert.equal(forced.ran, true);
  assert.equal(forced.sent, 0);
  const b = calls.anthropic[2].body;
  assert.deepEqual(b.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user']);
  assert.match(b.messages[2].content[0].text, /^<system_event type="scheduled_wake" time="[^"]+" outcome="message_sent"\/>$/);
  assert.equal(b.messages[3].content[0].text, '主动消息正文');
  assert.equal(calls.push.length, 1, '模型不发送消息时不推送');
  assert.match(b.messages[4].content.at(-1).text, /本次唤醒由用户在客户端手动触发/);
  const box2 = (await call(env, 'GET', '/outbox')).json;
  assert.deepEqual(box2.items[0].texts, []);
  assert.equal(box2.items[0].by, 'manual');
  assert.equal(box2.job.note, '再看看', '手动触发不消耗已有的预约');
  ok('模型选择不发送：不推送，事件被记录；手动触发不影响已有预约');

  // keepJob：客户端的预约已过期且未能对账时，服务端保留自己的预约
  await call(env, 'PUT', '/state', { ...snapshot(), job: null, keepJob: true });
  assert.equal((await call(env, 'GET', '/outbox')).json.job.note, '再看看');
  await call(env, 'PUT', '/state', { ...snapshot(), job: null });
  assert.equal((await call(env, 'GET', '/outbox')).json.job, null);
  ok('keepJob 保留服务端预约；否则以客户端上传的为准');

  // 模型不发消息，但自己预约了下一次：不推送，预约生效
  const pushesBefore = calls.push.length;
  anthropicReply = then({ content: [{ type: 'text', text: '先不打扰。' }, { type: 'tool_use', id: 't9', name: 'schedule_wake', input: { delay_minutes: 90, note: '晚点再看' } }], stop_reason: 'tool_use' }, { content: [], stop_reason: 'end_turn' });
  await call(env, 'PUT', '/state', snapshot());
  await tick(env);
  const quiet = (await call(env, 'GET', '/outbox')).json;
  assert.deepEqual(quiet.items.at(-1).texts, []);
  assert.equal(quiet.items.at(-1).note, '先不打扰。');
  assert.equal(quiet.job.by, 'model');
  assert.equal(quiet.job.note, '晚点再看');
  assert.ok(Math.abs(quiet.job.dueAt - Date.now() - 90 * 60000) < 5000);
  assert.equal(calls.push.length, pushesBefore, '不发送消息时不推送');
  const quietNotice = calls.anthropic.at(-1).body.messages.at(-1).content.at(-1).text; // 只预约的一轮之后不再调用：这就是唯一的一次请求
  assert.match(quietNotice, /之后的唤醒：目前没有预约，客户端也没有设置默认间隔/);
  assert.match(quietNotice, /是否使用、如何使用由你决定。/);
  ok('模型可以不发消息而只预约下一次唤醒');
  anthropicReply = () => ({ status: 200, body: { content: [{ type: 'text', text: '这次不发。' }], stop_reason: 'end_turn' } });

  // 到点、模型不发送也不预约、没有默认间隔 → 不再唤醒
  await call(env, 'PUT', '/state', snapshot());
  await tick(env);
  assert.equal((await call(env, 'GET', '/outbox')).json.job, null);
  ok('没有预约也没有默认间隔时不再唤醒');
}

// ---- 默认间隔、免打扰、每日上限 ----
{
  calls.anthropic.length = 0;
  const env = makeEnv();
  anthropicReply = () => ({ status: 200, body: { content: [], stop_reason: 'end_turn' } });
  await call(env, 'PUT', '/state', snapshot({ config: { ...snapshot().config, defaultMinutes: 120, dailyCap: 2 } }));
  await tick(env);
  let job = (await call(env, 'GET', '/outbox')).json.job;
  assert.equal(job.by, 'default');
  assert.ok(Math.abs(job.dueAt - Date.now() - 120 * 60000) < 5000);
  ok('模型未预约时按默认间隔安排下一次');

  // 免打扰：覆盖当前时刻的时段
  const hm = (d) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
  const qs = hm(new Date(Date.now() - 30 * 60000));
  const qe = hm(new Date(Date.now() + 30 * 60000));
  await call(env, 'PUT', '/state', snapshot({ config: { ...snapshot().config, quietStart: qs, quietEnd: qe } }));
  await tick(env);
  assert.equal(calls.anthropic.length, 1, '免打扰时段内不调用 API');
  job = (await call(env, 'GET', '/outbox')).json.job;
  assert.ok(job.dueAt > Date.now() + 25 * 60000 && job.dueAt < Date.now() + 32 * 60000, '预约顺延到免打扰结束');
  ok('免打扰时段内顺延');

  // 每日上限
  await call(env, 'PUT', '/state', snapshot({ config: { ...snapshot().config, dailyCap: 2 } }));
  await tick(env);
  assert.equal(calls.anthropic.length, 2);
  await call(env, 'PUT', '/state', snapshot({ config: { ...snapshot().config, dailyCap: 2 } }));
  await tick(env);
  assert.equal(calls.anthropic.length, 2, '达到每日上限后不再调用');
  job = (await call(env, 'GET', '/outbox')).json.job;
  assert.ok(job && job.dueAt > Date.now() && job.dueAt <= Date.now() + 24 * 3600000, '预约顺延到第二天');
  assert.equal(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(job.dueAt), '00:00');

  // 上限为 0 表示不限
  const envU = makeEnv();
  for (let i = 0; i < 3; i++) { await call(envU, 'PUT', '/state', snapshot({ config: { ...snapshot().config, dailyCap: 0 } })); await tick(envU); }
  assert.equal(calls.anthropic.length, 5);
  ok('每日唤醒上限生效（达到后顺延到次日；0 为不限）');
}

// ---- API 失败重试、推送失效、清除 ----
{
  calls.anthropic.length = 0; calls.push.length = 0;
  const env = makeEnv();
  anthropicReply = () => ({ status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } });
  await call(env, 'PUT', '/state', snapshot());
  await tick(env);
  let box = (await call(env, 'GET', '/outbox')).json;
  assert.equal(box.items.length, 0, '会重试的失败不进入 outbox');
  assert.equal(box.job.retries, 1);
  assert.ok(Math.abs(box.job.dueAt - Date.now() - 5 * 60000) < 5000);
  ok('API 失败时 5 分钟后重试');

  // 把时钟前移，让重试到点；第三次失败后放弃
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 6 * 60000;
    await tick(env);
    assert.equal((await call(env, 'GET', '/outbox')).json.job.retries, 2);
    Date.now = () => realNow() + 12 * 60000;
    await tick(env);
  } finally {
    Date.now = realNow;
  }
  box = (await call(env, 'GET', '/outbox')).json;
  assert.equal(calls.anthropic.length, 3);
  assert.equal(box.job, null);
  assert.equal(box.items.length, 1);
  assert.match(box.items[0].error, /Anthropic API 529: Overloaded/);
  assert.equal(calls.push.length, 0);

  const env2 = makeEnv({ ANTHROPIC_API_KEY: '' });
  await call(env2, 'PUT', '/state', snapshot());
  assert.match((await call(env2, 'POST', '/run', {})).json.error, /未配置 ANTHROPIC_API_KEY/);
  ok('多次失败后放弃，并把错误写入 outbox');

  // 推送订阅失效（410）→ 清除订阅
  const env3 = makeEnv();
  anthropicReply = () => ({ status: 200, body: SEND });
  pushStatus = 410;
  await call(env3, 'PUT', '/state', snapshot());
  await tick(env3);
  assert.equal((await call(env3, 'GET', '/status')).json.hasSubscription, false);
  pushStatus = 201;
  ok('推送订阅失效时自动清除');

  // 测试推送与清除
  await call(env3, 'PUT', '/state', snapshot());
  calls.push.length = 0;
  assert.equal((await call(env3, 'POST', '/test-push', {})).json.ok, true);
  assert.equal(decryptPush(calls.push[0].body).body, '测试通知');
  assert.equal((await call(env3, 'DELETE', '/state')).json.ok, true);
  const after = (await call(env3, 'GET', '/status')).json;
  assert.equal(after.job, null);
  assert.equal(after.hasSubscription, false);
  assert.equal(after.pending, 0);
  ok('测试推送可用；DELETE /state 清除服务端数据');

  // KV 写入限速（同一个键每秒一次）时自动重试
  const env5 = makeEnv();
  const realPut = env5.IVIE.put;
  let fails = 1;
  env5.IVIE.put = async (k, v, o) => { if (k === 'state' && fails-- > 0) throw new Error('KV PUT failed: 429 Too Many Requests'); return realPut(k, v, o); };
  assert.equal((await call(env5, 'PUT', '/state', snapshot())).status, 200);
  assert.ok((await call(env5, 'GET', '/status')).json.job);
  ok('KV 写入被限速时自动重试');

  // 口令更换后旧数据不可读
  const env4 = makeEnv();
  await call(env4, 'PUT', '/state', snapshot());
  env4.AUTH_TOKEN = 'another-token';
  assert.equal((await call(env4, 'GET', '/status')).json.job, null);
  ok('更换 AUTH_TOKEN 后旧数据无法解密');
}

// ---- Notion：范围、读写、权限（模拟的 Notion 按真实 API 的实测行为编写） ----
{
  const { createFakeNotion } = await import('./fake-notion.mjs');
  const fake = createFakeNotion();
  const stubbed = globalThis.fetch;
  globalThis.fetch = async (url, init) => (await fake.fetch(url, init)) || stubbed(url, init);
  const a1 = fake.addPage({ title: '第一篇随笔', markdown: '我今天<b>很高兴</b>。\n\n这是第二段。' });
  const a2 = fake.addPage({ title: '第二篇随笔', markdown: '长文'.repeat(4000) });
  fake.addPage({ title: '模板', template: true });
  const outside = fake.addPage({ title: '别处的页面', markdown: '不该被读到', parent: { type: 'data_source_id', data_source_id: fake.OTHER_DS } });
  const nested = fake.addPage({ title: '随笔里的子页面', markdown: '子页面内容', parent: { type: 'page_id', page_id: a1 } });

  const env = makeEnv({ NOTION_TOKEN: 'ntn_test' });
  const tool = async (name, input, extra = {}) => (await call(env, 'POST', '/notion/tool', { name, input, tz: 'Asia/Shanghai', ...extra })).json;

  assert.equal((await call(env, 'GET', '/notion/status', undefined, 'wrong')).status, 401);
  assert.equal((await call(makeEnv(), 'GET', '/notion/status')).json.configured, false);
  assert.match((await call(makeEnv(), 'POST', '/notion/tool', { name: 'notion_list', input: {} })).json.content, /没有配置 NOTION_TOKEN/);
  const bad = await call(makeEnv({ NOTION_TOKEN: 'ntn_wrong' }), 'POST', '/notion/tool', { name: 'notion_list', input: {} });
  assert.equal(bad.json.is_error, true);
  assert.match(bad.json.content, /NOTION_TOKEN 无效/);

  // 只有一个可访问的数据库时自动作为范围，并保存在加密的状态里
  fake.calls.length = 0;
  const stt = (await call(env, 'GET', '/notion/status')).json;
  assert.equal(stt.configured, true);
  assert.deepEqual([stt.root.kind, stt.root.id, stt.root.title, stt.root.icon, stt.root.titleProp], ['data_source', fake.DS, '随笔', '🗝️', '名称']);
  assert.ok(!env.IVIE.store.get('state').includes('随笔'));
  assert.equal(fake.calls.at(-1).version, '2026-03-11');
  assert.ok(fake.calls.every((c) => c.auth === 'Bearer ntn_test'));
  ok('Notion：鉴权、token 缺失或无效时的说明、自动识别范围');

  // 列出：只含数据库里的条目，不含模板，按最后编辑时间从新到旧
  let r = await tool('notion_list', {});
  assert.match(r.content, /^随笔库「随笔」中的页面：\n- 第二篇随笔（id: [0-9a-f-]{36}，创建 2026-11-28 \d\d:\d\d 星期六，最后编辑 [^）]+）\n- 第一篇随笔（/);
  assert.ok(!r.content.includes('模板') && !r.content.includes('别处') && !r.content.includes('子页面'));
  assert.ok(!('pages' in r), '给模型的结果不带原始页面对象');
  assert.equal((await tool('notion_list', {}, { raw: true })).pages.length, 2);
  r = await tool('notion_list', { limit: 1 });
  assert.match(r.content, /用 cursor="1" 继续/);
  assert.match((await tool('notion_list', { limit: 1, cursor: '1' })).content, /第一篇随笔/);
  // 界面用的原始结果：带续页标记和范围信息；给模型的结果里没有这些字段
  r = await tool('notion_list', { limit: 1 }, { raw: true });
  assert.deepEqual([r.pages.length, r.next, r.root], [1, '1', { kind: 'data_source', title: '随笔', icon: '🗝️' }]);
  r = await tool('notion_list', { limit: 1, cursor: '1' }, { raw: true });
  assert.deepEqual([r.pages[0].title, r.next], ['第一篇随笔', '']);
  r = await tool('notion_list', { limit: 1 });
  assert.ok(!('next' in r) && !('root' in r));

  // 读取：原文逐字返回，长页面分段，附带「之后只保留引用」用的说明
  r = await tool('notion_read', { page_id: a1 });
  assert.match(r.content, /^页面「第一篇随笔」（id: [0-9a-f-]{36}），最后编辑 [^，]+，全文 22 字符。以下是原文：\n\n我今天<b>很高兴<\/b>。\n\n这是第二段。$/);
  assert.equal(r.meta.stub, `[此前在这里读取过页面「第一篇随笔」（id: ${a1}）；读取结果不在对话记录中重复保留。]`);
  // raw：附带全文、这次返回的是哪一段、页面对象（界面与「已读页面」的副本使用；给模型的结果里没有）
  r = await tool('notion_read', { page_id: a2 }, { raw: true });
  assert.deepEqual([r.markdown.length, r.range, r.page.title], [8000, [0, 6000], '第二篇随笔']);
  assert.deepEqual((await tool('notion_read', { page_id: a2, offset: 6000 }, { raw: true })).range, [6000, 8000]);
  assert.ok(!('range' in (await tool('notion_read', { page_id: a2 }))));
  r = await tool('notion_read', { page_id: a2 });
  assert.match(r.content, /全文 8000 字符。以下是原文：/);
  assert.match(r.content, /（还有 2000 个字符，用 offset=6000 继续读取）$/);
  r = await tool('notion_read', { page_id: a2, offset: 6000 });
  assert.match(r.content, /从第 6000 个字符开始/);
  assert.ok(!/还有 \d+ 个字符/.test(r.content));
  assert.equal((await tool('notion_read', { page_id: a1.replace(/-/g, '') })).is_error, undefined, '不带连字符的 id 也接受');
  ok('Notion：列出条目（不含模板）、分页、逐字读取与分段');

  // 范围：数据库条目里的子页面在范围内；别的数据库不在（即使集成被多共享了也一样）
  assert.match((await tool('notion_read', { page_id: nested })).content, /子页面内容/);
  r = await tool('notion_read', { page_id: outside });
  assert.equal(r.is_error, true);
  assert.match(r.content, /页面不存在，或没有授权/);
  fake.shareOther = true; // 集成被额外共享了另一个数据库
  assert.deepEqual((await call(env, 'POST', '/notion/permissions', { allowDelete: true })).json, { ok: true, allowDelete: true }); // 开着删除权限，范围之外的页面也不能动
  for (const [name, input] of [['notion_read', { page_id: outside }], ['notion_append', { page_id: outside, content: 'x' }], ['notion_edit', { page_id: outside, old_text: '不该', new_text: 'x' }], ['notion_delete', { page_id: outside }]]) {
    r = await tool(name, input);
    assert.equal(r.is_error, true, name);
    assert.match(r.content, /不在已授权的随笔范围之内/, name);
  }
  r = (await call(env, 'POST', '/notion/trash', { page_id: outside })).json;
  assert.match(r.content, /不在已授权的随笔范围之内/, '用户自己的移入回收站同样限制在范围之内');
  await call(env, 'POST', '/notion/permissions', { allowDelete: false });
  assert.equal(fake.pages.get(outside).markdown, '不该被读到');
  assert.ok(!(await tool('notion_search', { query: '别处' })).content.includes('别处的页面（'), '搜索结果也按范围过滤');
  assert.equal((await tool('notion_read', { page_id: 'abc' })).content, 'page_id 不是有效的页面 id');
  ok('Notion：范围之外的页面一律拒绝读写，即使集成本身能访问');

  // 多个候选时不自动选择；只能从实际可访问的候选里选
  const env2 = makeEnv({ NOTION_TOKEN: 'ntn_test' });
  const multi = (await call(env2, 'GET', '/notion/status')).json;
  assert.equal(multi.root, null);
  assert.equal(multi.roots.length, 2);
  assert.match((await call(env2, 'POST', '/notion/tool', { name: 'notion_list', input: {} })).json.content, /可以访问 2 个顶层页面或数据库，请先在 ivie 的 Notion 设置里选定/);
  assert.equal((await call(env2, 'POST', '/notion/root', { id: '99999999-9999-4999-8999-999999999999' })).status, 400);
  assert.equal((await call(env2, 'POST', '/notion/root', { id: fake.DS })).json.root.title, '随笔');
  assert.match((await call(env2, 'POST', '/notion/tool', { name: 'notion_list', input: {} })).json.content, /第一篇随笔/);
  fake.shareOther = false;
  ok('Notion：多个候选时需要明确选择范围');

  // 新建：内容原样写入；开头的一级标题与页面标题不同时垫空段落保住它
  r = await tool('notion_create', { title: '新的一篇', content: '我想记下这件事。\n\n**重点**在这里。' }, { raw: true });
  const created = r.page.id;
  assert.match(r.content, /^已新建页面「新的一篇」（id: /);
  assert.equal(fake.pages.get(created).parent.data_source_id, fake.DS);
  assert.equal(fake.pages.get(created).markdown, '我想记下这件事。\n\n<b>重点</b>在这里。');
  const sent = fake.calls.filter((c) => c.path === '/v1/pages' && c.method === 'POST').at(-1).body;
  assert.equal(sent.markdown, '我想记下这件事。\n\n**重点**在这里。', '发给 Notion 的正文与模型写的逐字一致');
  assert.deepEqual(sent.properties, { 名称: { title: [{ text: { content: '新的一篇' } }] } });
  r = await tool('notion_create', { title: '带标题的', content: '# 另一个标题\n\n正文。' }, { raw: true });
  assert.equal(fake.pages.get(r.page.id).markdown, '<p />\n\n# 另一个标题\n\n正文。');
  r = await tool('notion_create', { title: '同名标题', content: '# 同名标题\n\n正文。' }, { raw: true });
  assert.equal(fake.pages.get(r.page.id).markdown, '正文。', '与页面标题相同的开头标题自然合并');
  assert.equal((await tool('notion_create', { title: '', content: 'x' })).is_error, true);
  assert.equal((await tool('notion_create', { title: 'x', content: '  ' })).is_error, true);
  assert.match((await tool('notion_create', { title: 'x', content: '长'.repeat(30001) })).content, /过长/);

  // 追加与定点修改：其余内容不变
  r = await tool('notion_append', { page_id: created, content: '后来又想到一点。' });
  assert.equal(r.content, '已追加到页面「新的一篇」的末尾。');
  assert.equal(fake.pages.get(created).markdown, '我想记下这件事。\n\n<b>重点</b>在这里。\n\n后来又想到一点。');
  r = await tool('notion_edit', { page_id: created, old_text: '<b>重点</b>在这里。', new_text: '重点改到了这里。', title: '改过名的一篇' });
  assert.equal(r.content, '页面「改过名的一篇」：正文已修改；标题已改为「改过名的一篇」。');
  assert.equal(fake.pages.get(created).markdown, '我想记下这件事。\n\n重点改到了这里。\n\n后来又想到一点。');
  const upd = fake.calls.filter((c) => c.path.endsWith('/markdown') && c.method === 'PATCH').at(-1).body;
  assert.ok(!('allow_deleting_content' in upd.update_content), '不允许会删除子页面的修改');
  // 现有的随笔同样可以追加和修改
  assert.equal((await tool('notion_edit', { page_id: a1, old_text: '这是第二段。', new_text: '这是改过的第二段。' })).is_error, undefined);
  assert.equal(fake.pages.get(a1).markdown, '我今天<b>很高兴</b>。\n\n这是改过的第二段。');
  r = await tool('notion_edit', { page_id: a1, old_text: '不存在的话', new_text: 'x' });
  assert.equal(r.is_error, true);
  assert.match(r.content, /找不到 old_text 这段原文/);
  await tool('notion_append', { page_id: a1, content: '重复。\n\n重复。' });
  assert.match((await tool('notion_edit', { page_id: a1, old_text: '重复。', new_text: 'x' })).content, /出现了不止一次/);
  assert.match((await tool('notion_edit', { page_id: a1 })).content, /需要提供 old_text 与 new_text，或者 title/);
  ok('Notion：新建、追加、定点修改逐字生效，出错时给出可操作的说明');

  // 删除默认关闭；开启后移入回收站，之后不可读、不在列表里
  r = await tool('notion_delete', { page_id: created });
  assert.equal(r.is_error, true);
  assert.equal(r.content, '删除权限没有开启');
  assert.equal(fake.pages.get(created).in_trash, false);
  // 权限保存在服务端：工具调用的请求里自带「允许删除」不起作用
  assert.equal((await call(env, 'GET', '/notion/status')).json.allowDelete, false);
  r = await tool('notion_delete', { page_id: created }, { allowDelete: true });
  assert.equal(r.content, '删除权限没有开启', '请求方不能自己给自己授权');
  r = await tool('notion_delete', { page_id: created, allowDelete: true });
  assert.equal(r.content, '删除权限没有开启', '写在工具参数里也一样');
  assert.equal(fake.pages.get(created).in_trash, false);
  assert.equal((await call(env, 'POST', '/notion/permissions', { allowDelete: true }, 'wrong-token')).status, 401, '修改权限同样需要口令');
  // 通过专门的接口开启之后才可以；设置会保存下来
  assert.deepEqual((await call(env, 'POST', '/notion/permissions', { allowDelete: true })).json, { ok: true, allowDelete: true });
  assert.equal((await call(env, 'GET', '/notion/status')).json.allowDelete, true);
  r = await tool('notion_delete', { page_id: created });
  assert.match(r.content, /已把页面「改过名的一篇」移入回收站/);
  assert.equal(fake.pages.get(created).in_trash, true);
  await call(env, 'POST', '/notion/permissions', { allowDelete: false });
  assert.equal((await tool('notion_delete', { page_id: a1 })).content, '删除权限没有开启', '关掉之后立即生效');
  // 用户自己在 Notion App 里移入回收站：单独的接口，不受模型权限的影响
  fake.pages.get(created).in_trash = false;
  r = (await call(env, 'POST', '/notion/trash', { page_id: created })).json;
  assert.match(r.content, /已把页面「改过名的一篇」移入回收站/);
  assert.equal(fake.pages.get(created).in_trash, true);
  assert.equal((await call(env, 'POST', '/notion/trash', { page_id: created }, 'wrong-token')).status, 401);
  assert.match((await tool('notion_read', { page_id: created })).content, /已在回收站中/);
  assert.ok(!(await tool('notion_list', {})).content.includes('改过名的一篇'));
  assert.match((await tool('notion_unknown', {})).content, /未知的 Notion 工具/);
  // 清除唤醒数据（关闭主动消息时会触发）不影响已选定的 Notion 范围
  await call(env2, 'DELETE', '/state');
  fake.shareOther = true;
  assert.equal((await call(env2, 'GET', '/notion/status')).json.root.title, '随笔');
  fake.shareOther = false;
  ok('Notion：删除权限默认关闭，开启后只是移入回收站');

  globalThis.fetch = stubbed;
}

// ---- 后台唤醒的工具循环：Notion、记忆、表情 ----
{
  const { createFakeNotion } = await import('./fake-notion.mjs');
  const { notionToolDefs } = await import('../js/notion-tools.js');
  const fake = createFakeNotion();
  const stubbed = globalThis.fetch;
  globalThis.fetch = async (url, init) => (await fake.fetch(url, init)) || stubbed(url, init);
  const p1 = fake.addPage({ title: '第一篇随笔', markdown: '我今天<b>很高兴</b>。' });
  const outside = fake.addPage({ title: '别处的页面', markdown: '不该被读到', parent: { type: 'data_source_id', data_source_id: fake.OTHER_DS } });
  const def = (name) => ({ name, description: 'x', input_schema: { type: 'object' } });
  const tools = (...extra) => [...WAKE_TOOLS, def('save_memory'), def('send_sticker'), ...notionToolDefs(), ...extra];
  const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
  const lastResults = () => calls.anthropic.at(-1).body.messages.at(-1).content;
  // 按轮次给出回复；之后的轮次正常结束
  const rounds = (...list) => { let i = 0; return () => ({ status: 200, body: list[i++] || END }); };
  const withTools = (over = {}, cfg = {}) => {
    const b = snapshot(over);
    b.request.body = { ...b.request.body, tools: over.tools || tools(), system: '自定义提示词\n\n<long_term_memory>\n以下是跨会话保存的长期记忆条目（方括号内为条目 id）。\n- [m_a] 2026-11-01 旧的一条\n</long_term_memory>' };
    b.config = { ...b.config, stickers: ['开心', '晚安'], ...cfg };
    delete b.tools;
    return b;
  };

  // 查询 → 阅读 → 追加，然后发消息、发表情、保存记忆
  const env = makeEnv({ NOTION_TOKEN: 'ntn_test' });
  calls.anthropic.length = 0; calls.push.length = 0; pushStatus = 201;
  await call(env, 'PUT', '/state', withTools());
  const think = { type: 'thinking', thinking: '', signature: 'sig-wake' };
  anthropicReply = rounds(
    { stop_reason: 'tool_use', content: [think, use('n1', 'notion_list', {})] },
    { stop_reason: 'tool_use', content: [use('n2', 'notion_read', { page_id: p1 })] },
    { stop_reason: 'tool_use', content: [use('n3', 'notion_append', { page_id: p1, content: '夜里我又想了想。' }), use('m1', 'save_memory', { content: '用户喜欢喝乌龙茶' })] },
    { stop_reason: 'tool_use', content: [use('s1', 'send_message', { text: '我在随笔里补了一段。' }), use('k1', 'send_sticker', { name: '晚安' }), use('k2', 'send_sticker', { name: '不存在' }), use('w1', 'schedule_wake', { delay_minutes: 60 })] },
  );
  await tick(env);
  assert.equal(calls.anthropic.length, 5);
  const m2 = calls.anthropic[1].body.messages;
  assert.deepEqual(m2.at(-2).content[0], think, '循环内 thinking 块原样回传');
  assert.match(m2.at(-1).content[0].content, /^随笔库「随笔」中的页面：\n- 第一篇随笔（id: /);
  assert.match(calls.anthropic[2].body.messages.at(-1).content[0].content, /以下是原文：\n\n我今天<b>很高兴<\/b>。$/);
  assert.deepEqual(calls.anthropic[3].body.messages.at(-1).content.map((b) => b.content), ['已追加到页面「第一篇随笔」的末尾。', calls.anthropic[3].body.messages.at(-1).content[1].content]);
  assert.match(calls.anthropic[3].body.messages.at(-1).content[1].content, /^已保存（id: m_[\w-]+_1）$/);
  assert.deepEqual(lastResults().map((b) => [b.tool_use_id, !!b.is_error]), [['s1', false], ['k1', false], ['k2', true], ['w1', false]]);
  assert.match(lastResults()[2].content, /表情包库里没有名为「不存在」的表情/);
  assert.equal(fake.pages.get(p1).markdown, '我今天<b>很高兴</b>。\n\n夜里我又想了想。', '模型在后台追加的内容原样进入 Notion');
  assert.ok(calls.anthropic.every((c) => c.body.tools.length === tools().length && c.body.system.includes('旧的一条')));

  let box = (await call(env, 'GET', '/outbox')).json;
  const it = box.items[0];
  assert.deepEqual(it.outputs, [{ type: 'text', text: '我在随笔里补了一段。' }, { type: 'sticker', name: '晚安', id: 'k1' }]);
  assert.deepEqual(it.texts, ['我在随笔里补了一段。']);
  assert.deepEqual(it.tools, ['notion_list', 'notion_read', 'notion_append', 'save_memory']);
  assert.deepEqual(it.memories, [{ content: '用户喜欢喝乌龙茶' }]);
  assert.equal(box.job.by, 'model');
  assert.equal(decryptPush(calls.push[0].body).body, '我在随笔里补了一段。\n[表情]');
  ok('后台唤醒：多步循环里查询、阅读、追加 Notion，并发消息、发表情、保存记忆');

  // 压平：下一次唤醒看到的是事件标记（记下用过的工具）和发出的文字，没有中间的工具块；保存的记忆已在 system 里
  anthropicReply = rounds();
  await call(env, 'POST', '/run', {});
  const nextReq = calls.anthropic.at(-1).body;
  assert.ok(!JSON.stringify(nextReq.messages).includes('tool_use') && !JSON.stringify(nextReq.messages).includes('很高兴'), '快照里不保留工具调用和读到的原文');
  assert.match(nextReq.messages.at(-3).content.at(-1).text, /^<system_event type="scheduled_wake" time="[^"]+" outcome="message_sent" tools="notion_list,notion_read,notion_append,save_memory"\/>$/);
  assert.deepEqual(nextReq.messages.at(-2), { role: 'assistant', content: [{ type: 'text', text: '我在随笔里补了一段。' }] });
  assert.match(nextReq.system, new RegExp(`- \\[m_a\\] 2026-11-01 旧的一条\\n- \\[m_${it.id}_1\\] \\d{4}-\\d\\d-\\d\\d 用户喜欢喝乌龙茶\\n</long_term_memory>$`));
  ok('后台唤醒的结果压平进快照；保存的记忆在后续唤醒中可见');

  // 只有表情：推送正文是「[表情]」
  calls.push.length = 0;
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('k3', 'send_sticker', { name: ' 开心 ' })] });
  await call(env, 'PUT', '/state', withTools());
  await tick(env);
  assert.equal(decryptPush(calls.push[0].body).body, '[表情]');
  box = (await call(env, 'GET', '/outbox')).json;
  assert.deepEqual(box.items.at(-1).outputs, [{ type: 'sticker', name: '开心', id: 'k3' }]);

  // 范围与权限照常生效：范围外的页面读不到；删除要同时满足「工具被提供」和「允许删除」；没提供给模型的工具不执行
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('o1', 'notion_read', { page_id: outside }), use('d1', 'notion_delete', { page_id: p1 }), use('h1', 'search_history', { query: 'x' })] });
  await call(env, 'PUT', '/state', withTools());
  await tick(env);
  assert.deepEqual(lastResults().map((b) => !!b.is_error), [true, true, true]);
  assert.match(lastResults()[0].content, /页面不存在，或没有授权/);
  assert.match(lastResults()[1].content, /未知工具：notion_delete/);
  assert.match(lastResults()[2].content, /未知工具：search_history/);
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('d2', 'notion_delete', { page_id: p1 }), use('h2', 'search_history', { query: 'x' })] });
  await call(env, 'PUT', '/state', withTools({ tools: tools(def('notion_delete'), def('search_history')) }));
  await tick(env);
  assert.match(lastResults()[0].content, /删除权限没有开启/);
  assert.match(lastResults()[1].content, /这个工具在后台唤醒时不可用：search_history/);
  assert.equal(fake.pages.get(p1).in_trash, false);
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('d3', 'notion_delete', { page_id: p1 })] });
  // 上传的上下文里带着「允许删除」也不起作用：后台唤醒同样只看服务端保存的权限
  await call(env, 'PUT', '/state', withTools({ tools: tools(def('notion_delete')) }, { notionDelete: true }));
  await tick(env);
  assert.match(lastResults()[0].content, /删除权限没有开启/);
  assert.equal(fake.pages.get(p1).in_trash, false);
  await call(env, 'POST', '/notion/permissions', { allowDelete: true });
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('d4', 'notion_delete', { page_id: p1 })] });
  await call(env, 'PUT', '/state', withTools({ tools: tools(def('notion_delete')) }));
  await tick(env);
  assert.match(lastResults()[0].content, /已把页面「第一篇随笔」移入回收站/);
  assert.equal(fake.pages.get(p1).in_trash, true);
  fake.pages.get(p1).in_trash = false;
  await call(env, 'POST', '/notion/permissions', { allowDelete: false });
  ok('后台唤醒：只有表情时的推送正文；Notion 的范围与删除权限照常生效；未提供的工具不执行');

  // 上限：最多 6 轮；一次唤醒里的 Notion 操作不超过 10 次
  calls.anthropic.length = 0;
  let k = 0;
  anthropicReply = () => ({ status: 200, body: { stop_reason: 'tool_use', content: [use('a' + k++, 'notion_list', {}), use('a' + k++, 'notion_list', {}), use('a' + k++, 'notion_list', {})] } });
  await call(env, 'PUT', '/state', withTools());
  await tick(env);
  assert.equal(calls.anthropic.length, 6);
  const seen = calls.anthropic.at(-1).body.messages.filter((m) => m.role === 'user').flatMap((m) => m.content).filter((b) => b.type === 'tool_result');
  assert.equal(seen.length, 15);
  assert.deepEqual(seen.map((b) => !!b.is_error), [...Array(10).fill(false), ...Array(5).fill(true)]);
  assert.match(seen.at(-1).content, /本次唤醒的 Notion 操作已达上限（10 次）/);
  box = (await call(env, 'GET', '/outbox')).json;
  assert.deepEqual([box.items.at(-1).outputs, box.items.at(-1).tools, box.items.at(-1).error], [[], ['notion_list'], undefined]);
  ok('后台唤醒：轮数上限与 Notion 操作次数上限');

  // 中途失败：已经产生的结果照常交付，不重试（否则会重复写入 Notion）
  calls.anthropic.length = 0; calls.push.length = 0;
  let round = 0;
  anthropicReply = () => (round++ === 0
    ? { status: 200, body: { stop_reason: 'tool_use', content: [use('s9', 'send_message', { text: '先说一句' }), use('n9', 'notion_append', { page_id: p1, content: '只写一次。' })] } }
    : { status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } });
  await call(env, 'PUT', '/state', withTools());
  await tick(env);
  box = (await call(env, 'GET', '/outbox')).json;
  assert.deepEqual(box.items.at(-1).texts, ['先说一句']);
  assert.match(box.items.at(-1).error, /Anthropic API 529/);
  assert.equal(box.job, null, '不安排重试');
  assert.equal(calls.push.length, 1);
  assert.equal(fake.pages.get(p1).markdown.split('只写一次。').length, 2);
  ok('后台唤醒：中途失败时保留已产生的结果，不重复执行');

  // ---- 模型读过的 Notion 页面：后台唤醒之间直接继承，不依赖手机 ----
  const { notionReadBlock } = await import('../js/wake-core.js');
  const env3 = makeEnv({ NOTION_TOKEN: 'ntn_test' });
  const p2 = fake.addPage({ title: '第二篇随笔', markdown: '很长的原文。'.repeat(2000) });
  const sysOf = (i) => calls.anthropic.at(i).body.system;
  const readState = (pages = []) => ({ notionRead: { cap: 20000, pages } });
  calls.anthropic.length = 0;
  await call(env3, 'PUT', '/state', { ...withTools(), ...readState() });
  anthropicReply = rounds(
    { stop_reason: 'tool_use', content: [use('r1', 'notion_read', { page_id: p1 }), use('r2', 'notion_read', { page_id: p2 })] },
    { stop_reason: 'tool_use', content: [use('r3', 'notion_append', { page_id: p1, content: '后台又补了一句。' }), use('r4', 'notion_create', { title: '后台新建的一页', content: '这是我在后台写的。' })] },
  );
  await tick(env3);
  assert.ok(!sysOf(0).includes('<notion_pages_read>'), '还没有读过任何页面时不加这一块');
  assert.equal(sysOf(0), sysOf(2), '同一次唤醒内 system 不变');
  assert.ok(!('markdown' in lastResults()[0]) && typeof lastResults()[0].content === 'string', '给模型的工具结果不带额外字段');
  box = (await call(env3, 'GET', '/outbox')).json;
  const got = box.items.at(-1).pages;
  assert.deepEqual(got.map((x) => [x.title, x.text.length, x.total]).sort(), [['后台新建的一页', 9, 9], ['第一篇随笔', fake.pages.get(p1).markdown.length, fake.pages.get(p1).markdown.length], ['第二篇随笔', 6000, 12000]].sort());
  assert.ok(got.find((x) => x.title === '第一篇随笔').text.endsWith('后台又补了一句。'), '模型写入之后，副本是写入后的全文');
  assert.deepEqual(box.items.at(-1).pagesRemoved, []);

  // 手机没有打开：下一次后台唤醒的 system 里已经有这三页（读了一部分的那页标明只读到哪里）
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('r5', 'notion_read', { page_id: p2, offset: 6000 })] });
  await call(env3, 'POST', '/run', {});
  const s1 = sysOf(-2);
  assert.match(s1, /<notion_pages_read>\n你此前读取或新建过的 Notion 随笔库页面，客户端保存一份，在每次对话和唤醒时提供。每页是 as_of 时刻的原文，last_edited 是当时的最后编辑时间；之后可能已被修改，notion_read 读取当前内容。带 read_chars 的页面只含已读到的开头部分。\n<notion_page id="/);
  assert.match(s1, new RegExp(`<notion_page id="${p1}" title="第一篇随笔" as_of="[^"]+" last_edited="[^"]+">\\n[\\s\\S]*后台又补了一句。\\n</notion_page>`));
  assert.match(s1, new RegExp(`<notion_page id="${p2}" title="第二篇随笔" as_of="[^"]+" last_edited="[^"]+" read_chars="6000" total_chars="12000">`));
  assert.match(s1, /title="后台新建的一页"[^>]*>\n这是我在后台写的。\n<\/notion_page>/);
  assert.ok(s1.endsWith('</notion_pages_read>') && s1.startsWith('自定义提示词\n\n<long_term_memory>'), '这一块放在 system 的最后，其余内容不变');
  for (const banned of ['应该', '建议', '最好', '尽量', '不必', '无需', '请重新', '请先']) assert.ok(!notionReadBlock(got, 'UTC').includes(banned), `不应包含引导性词语：${banned}`);
  // 接着读完第二篇：再下一次唤醒里就是全文，不再标 read_chars
  anthropicReply = rounds();
  await call(env3, 'POST', '/run', {});
  assert.match(sysOf(-1), new RegExp(`<notion_page id="${p2}" title="第二篇随笔" as_of="[^"]+" last_edited="[^"]+">\\n(很长的原文。){2000}\\n</notion_page>`));
  ok('已读的 Notion 页面：后台读到、写入、新建的页面直接进入之后的后台唤醒');

  // 手机上传了还不知道这些变化的新快照（outbox 尚未取回）：服务端把待取回的变化重新合并进去
  await call(env3, 'PUT', '/state', { ...withTools(), ...readState() });
  await call(env3, 'POST', '/run', {});
  assert.ok(sysOf(-1).includes('后台又补了一句。') && sysOf(-1).includes('(很长的原文。'.slice(1, 4)));
  // 取回并确认之后，以手机上传的为准；页面移入回收站时，副本一并移除
  box = (await call(env3, 'GET', '/outbox')).json;
  await call(env3, 'POST', '/ack', { ids: box.items.map((i) => i.id) });
  const phone = box.items.flatMap((i) => i.pages || []).filter((x) => x.title === '第一篇随笔').slice(-1);
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('r6', 'notion_delete', { page_id: p1 })] });
  await call(env3, 'POST', '/notion/permissions', { allowDelete: true });
  await call(env3, 'PUT', '/state', { ...withTools({ tools: tools(def('notion_delete')) }), ...readState(phone) });
  await tick(env3);
  await call(env3, 'POST', '/notion/permissions', { allowDelete: false });
  assert.ok(sysOf(-2).includes('第一篇随笔') && !sysOf(-2).includes('后台新建的一页'));
  box = (await call(env3, 'GET', '/outbox')).json;
  assert.deepEqual([box.items.at(-1).pages, box.items.at(-1).pagesRemoved], [[], [p1]]);
  fake.pages.get(p1).in_trash = false;
  // 没有开启时（客户端不上传这一项）：不加这一块，也不记录
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('r7', 'notion_read', { page_id: p1 })] });
  await call(env3, 'PUT', '/state', withTools());
  await tick(env3);
  assert.ok(!sysOf(-1).includes('<notion_pages_read>'));
  assert.equal((await call(env3, 'GET', '/outbox')).json.items.at(-1).pages, undefined);
  ok('已读的 Notion 页面：与手机上传的快照合并；移入回收站时移除；未开启时不保存');

  // ---- 唤醒日志：完整的工具调用记录；模型在后台可以查询 ----
  const env4 = makeEnv({ NOTION_TOKEN: 'ntn_test' });
  const logTools = (...extra) => tools(def('read_wake_log'), ...extra);
  calls.anthropic.length = 0;
  await call(env4, 'PUT', '/state', withTools({ tools: logTools() }));
  anthropicReply = rounds(
    { stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: 'SECRET-THOUGHT 先想一想。', signature: 'sig_log' }, { type: 'text', text: '先读一下。' }, use('g1', 'notion_read', { page_id: p1 }), use('g2', 'read_wake_log', {})] },
    { stop_reason: 'tool_use', content: [use('g3', 'notion_append', { page_id: p1, content: '日志里要有这一句。' }), use('g4', 'notion_read', { page_id: outside }), use('g5', 'send_message', { text: '写好了' })] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'SECRET-NOTE 没说出口的话。' }] },
  );
  await tick(env4);
  assert.equal(calls.anthropic[1].body.messages.at(-1).content[1].content, '唤醒服务保留的最近几次后台唤醒的记录：还没有唤醒记录。');
  box = (await call(env4, 'GET', '/outbox')).json;
  const logged = box.items[0].calls;
  assert.deepEqual(logged.map((c) => [c.name, !!c.is_error]), [['notion_read', false], ['read_wake_log', false], ['notion_append', false], ['notion_read', true], ['send_message', false]]);
  assert.deepEqual(logged[0].input, { page_id: p1 });
  assert.match(logged[0].result, /^页面「第一篇随笔」（id: [0-9a-f-]{36}），[\s\S]*以下是原文：\n\n我今天<b>很高兴<\/b>。/, '返回结果保留全文');
  assert.deepEqual([logged[2].input.content, logged[2].result], ['日志里要有这一句。', '已追加到页面「第一篇随笔」的末尾。']);
  assert.deepEqual([logged[4].input, logged[4].result], [{ text: '写好了' }, '已发送，用户已收到。无需在最终回复中重复已发送的内容，可直接结束回合。']);
  // 逐轮记录：每一轮返回的思考摘要与普通文本，随结果交付；没有返回的那一轮是空的，不是缺失
  assert.deepEqual(box.items[0].rounds, [
    { thinking: ['SECRET-THOUGHT 先想一想。'], text: ['先读一下。'], thought: true, tools: ['notion_read', 'read_wake_log'] },
    { thinking: [], text: [], thought: false, tools: ['notion_append', 'notion_read', 'send_message'] },
    { thinking: [], text: ['SECRET-NOTE 没说出口的话。'], thought: false, tools: [] },
  ]);
  assert.equal(calls.anthropic[1].body.messages.at(-2).content[0].type, 'thinking', '同一次唤醒内思考块仍然原样回传');
  assert.ok(!JSON.stringify(calls.anthropic.at(-1).body).includes('SECRET-NOTE'));
  // 日志存在单独的键里（加密），state 里没有；每分钟的定时检查不读它
  for (const key of ['state', 'wakelog']) {
    const raw = env4.IVIE.store.get(key);
    assert.ok(raw && !raw.includes('SECRET') && !Buffer.from(raw, 'base64url').toString('latin1').includes('SECRET-NOTE'), `${key} 应为密文`);
  }
  const reads = [];
  const realGet = env4.IVIE.get;
  env4.IVIE.get = async (k) => { reads.push(k); return realGet(k); };
  await tick(env4);
  assert.ok(reads.includes('state') && !reads.includes('wakelog'));
  env4.IVIE.get = realGet;
  const envQ = makeEnv(); // 用单独的环境，不影响下面对 env4 日志条数的检查
  // 没有发消息、没有用工具的唤醒：文本和思考摘要照样保存并交付；之后的唤醒里看不到它们（不进入上下文）
  await call(envQ, 'PUT', '/state', snapshot());
  anthropicReply = () => ({ status: 200, body: { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '这次不打扰。', signature: 's2' }, { type: 'text', text: '不发了。' }] } });
  await tick(envQ);
  let quiet = (await call(envQ, 'GET', '/outbox')).json.items.at(-1);
  assert.deepEqual([quiet.outputs, quiet.note, quiet.rounds, quiet.calls], [[], '不发了。', [{ thinking: ['这次不打扰。'], text: ['不发了。'], thought: true, tools: [] }], []]);
  await call(envQ, 'PUT', '/state', snapshot());
  calls.anthropic.length = 0;
  anthropicReply = () => ({ status: 200, body: END });
  await tick(envQ);
  assert.ok(!JSON.stringify(calls.anthropic[0].body).includes('这次不打扰') && !JSON.stringify(calls.anthropic[0].body).includes('不发了'), '思考摘要与未发送的文本不进入之后的上下文');
  // 第一次调用就失败、不再重试的唤醒：逐轮记录是空的（模型没有返回内容），而不是缺失
  await call(envQ, 'PUT', '/state', snapshot());
  anthropicReply = () => ({ status: 500, body: { error: { message: 'boom' } } });
  await call(envQ, 'POST', '/run', {});
  quiet = (await call(envQ, 'GET', '/outbox')).json.items.at(-1);
  assert.deepEqual([quiet.rounds, /Anthropic API 500/.test(quiet.error)], [[], true]);
  ok('唤醒日志：后台唤醒的完整调用记录与逐轮记录（普通文本、思考摘要）随结果交付，加密存放在单独的键里');

  // 下一次后台唤醒里，模型查询列表，再查看那一次的完整记录（手机没有参与，结果也还没确认取回）
  const firstId = 'e_' + box.items[0].id;
  anthropicReply = rounds(
    { stop_reason: 'tool_use', content: [use('g6', 'read_wake_log', {})] },
    { stop_reason: 'tool_use', content: [use('g7', 'read_wake_log', { id: firstId }), use('g8', 'read_wake_log', { id: 'e_none' })] },
  );
  await call(env4, 'POST', '/run', {});
  const listed = calls.anthropic.at(-2).body.messages.at(-1).content[0].content;
  assert.match(listed, new RegExp(`^唤醒服务保留的最近几次后台唤醒的记录（共 1 次，以下是最近 1 次，最近的在前；用 id 查看其中一次的完整记录）：\\n- \\[${firstId}\\] \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d 星期. · 来源：模型预约 · 结果：发送了消息 · 工具调用 5 次（notion_read、read_wake_log、notion_append、send_message）$`));
  const shown = lastResults();
  assert.match(shown[0].content, new RegExp(`^唤醒记录 \\[${firstId}\\]\\n时间：[^\\n]+\\n来源：模型预约（预约时的备注：到点看看）\\n结果：发送了消息\\n当时没有预约下一次唤醒\\n\\n没有发送给用户的文本：\\n先读一下。\\nSECRET-NOTE 没说出口的话。\\n\\n工具调用（按顺序，共 5 次）：\\n\\[1\\] notion_read\\n参数：\\{"page_id":"${p1}"\\}\\n结果：页面「第一篇随笔」`));
  assert.match(shown[0].content, /\[4\] notion_read\n参数：\{"page_id":"[0-9a-f-]{36}"\}\n结果（出错）：页面不存在，或没有授权给这个集成\n\n\[5\] send_message\n参数：\{"text":"写好了"\}\n结果：已发送，用户已收到。无需在最终回复中重复已发送的内容，可直接结束回合。$/);
  assert.deepEqual([shown[1].is_error, shown[1].content], [true, '工具执行失败：没有这个 id 的唤醒记录']);
  assert.ok(!JSON.stringify(calls.anthropic.at(-3).body).includes('没说出口的话'), '日志不会自动进入上下文，只有查询时才返回');
  // 没有提供这个工具时不执行；确认取回后日志仍在（供之后的后台查询）；清除服务端数据时一并清除
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('g9', 'read_wake_log', {})] });
  await call(env4, 'PUT', '/state', withTools());
  await tick(env4);
  assert.match(lastResults()[0].content, /未知工具：read_wake_log/);
  box = (await call(env4, 'GET', '/outbox')).json;
  assert.ok(box.items.every((i) => Array.isArray(i.calls)));
  await call(env4, 'POST', '/ack', { ids: box.items.map((i) => i.id) });
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('g10', 'read_wake_log', {})] });
  await call(env4, 'PUT', '/state', withTools({ tools: logTools() }));
  await tick(env4);
  assert.match(lastResults()[0].content, /（共 3 次，以下是最近 3 次/);
  await call(env4, 'DELETE', '/state');
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('g11', 'read_wake_log', {})] });
  await call(env4, 'PUT', '/state', withTools({ tools: logTools() }));
  await tick(env4);
  assert.match(lastResults()[0].content, /还没有唤醒记录。$/);
  // 容量：最多 20 次；合计超过上限时丢掉最早的
  anthropicReply = () => ({ status: 200, body: END });
  for (let i = 0; i < 22; i++) await call(env4, 'POST', '/run', {});
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('g12', 'read_wake_log', { limit: 30 })] });
  await call(env4, 'POST', '/run', {});
  assert.match(lastResults()[0].content, /（共 20 次，以下是最近 20 次/);
  ok('唤醒日志：模型在后台可以列出并查看完整记录；不自动进入上下文；可清除，有容量上限');

  // ---- 手动唤醒随请求带上下文；诊断信息；Token 用量 ----
  const env5 = makeEnv();
  calls.anthropic.length = 0; calls.push.length = 0;
  let stat = (await call(env5, 'GET', '/status')).json;
  assert.deepEqual([stat.config, stat.syncedAt, stat.last, stat.job], [null, 0, null, null], '还没有收到过上下文');
  assert.equal(stat.build, (await import('../js/version.js')).BUILD, '状态接口给出这次部署对应的构建号');
  // 服务端此前什么都没有：直接 POST /run，上下文在同一个请求里，不依赖先 PUT 再读回
  const jobSoon = { dueAt: Date.now() + 5 * 60000, setAt: Date.now() - 1000, note: '', convId: 'c1', by: 'default' };
  anthropicReply = () => ({ status: 200, body: { ...END, model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 42, cache_read_input_tokens: 30, cache_creation_input_tokens: 7 } } });
  let ranNow = (await call(env5, 'POST', '/run', { snapshot: { ...snapshot({ job: jobSoon, config: { ...snapshot().config, defaultMinutes: 5 } }), rev: 1234567 } })).json;
  assert.deepEqual([ranNow.ran, ranNow.error, ranNow.rev], [true, '', 1234567]);
  assert.equal(calls.anthropic.at(-1).body.system, '私密的系统内容 SECRET-SYS', '使用了请求里带来的上下文');
  assert.match(calls.anthropic.at(-1).body.messages.at(-1).content.at(-1).text, /本次唤醒由用户在客户端手动触发。\n之后的唤醒：已有一条预约/);
  stat = (await call(env5, 'GET', '/status')).json;
  assert.deepEqual([stat.job.dueAt, stat.job.by], [jobSoon.dueAt, 'default'], '手动唤醒不消耗、也不丢掉随请求带来的预约');
  assert.deepEqual(stat.config, { defaultMinutes: 5, minMinutes: 5, dailyCap: 12, quiet: false });
  assert.ok(Date.now() - stat.syncedAt < 5000);
  assert.deepEqual([stat.last.result, stat.last.by, stat.last.sent], ['ran', 'manual', 0]);
  box = (await call(env5, 'GET', '/outbox')).json;
  assert.equal(box.rev, 1234567);
  assert.deepEqual(box.items[0].usage, { calls: 1, input_tokens: 100, output_tokens: 42, cache_read_input_tokens: 30, cache_creation_input_tokens: 7 });
  assert.deepEqual(box.items[0].usageList, [{ model: 'claude-opus-5-5', big: false, cont: false, in: 100, out: 42, cr: 30, cw5: 7, cw1: 0, ws: 0, n: 1 }], '按实际应答的模型给出用量，供手机估算费用；只有一轮时全部是首轮');
  assert.equal((await call(env5, 'PUT', '/state', { ...snapshot(), rev: 2000000 })).json.rev, 2000000);
  // 多轮调用的用量合计
  anthropicReply = rounds(
    { ...SEND_MORE, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000 } },
    { ...END, model: 'claude-opus-5', usage: { input_tokens: 20, output_tokens: 6, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 300 }, server_tool_use: { web_search_requests: 1 } } },
  );
  await tick(env5);
  box = (await call(env5, 'GET', '/outbox')).json;
  assert.deepEqual(box.items.at(-1).usage, { calls: 2, input_tokens: 30, output_tokens: 11, cache_read_input_tokens: 1000, cache_creation_input_tokens: 300 });
  assert.deepEqual(box.items.at(-1).usageList, [
    { model: 'claude-opus-5-5', big: false, cont: false, in: 10, out: 5, cr: 1000, cw5: 0, cw1: 0, ws: 0, n: 1 },
    { model: 'claude-opus-5', big: false, cont: true, in: 20, out: 6, cr: 0, cw5: 0, cw1: 300, ws: 1, n: 1 },
  ], '第一轮记为首轮、之后的记为工具续轮；同一次唤醒里换了模型（例如服务端回退）时也分开记');
  assert.deepEqual([(await call(env5, 'GET', '/status')).json.last.result, (await call(env5, 'GET', '/status')).json.last.by], ['ran', 'model']);
  // 旧版客户端不带上下文：照旧使用已保存的
  anthropicReply = () => ({ status: 200, body: END });
  assert.equal((await call(env5, 'POST', '/run', {})).json.ran, true);
  // 免打扰顺延也会留下记录
  const hm2 = (d) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
  await call(env5, 'PUT', '/state', snapshot({ config: { ...snapshot().config, quietStart: hm2(new Date(Date.now() - 30 * 60000)), quietEnd: hm2(new Date(Date.now() + 30 * 60000)) } }));
  await tick(env5);
  stat = (await call(env5, 'GET', '/status')).json;
  assert.deepEqual([stat.last.result, stat.config.quiet], ['quiet', true]);
  ok('手动唤醒随请求带上下文；状态接口给出诊断信息；Token 用量逐轮累加');

  // ---- 清除服务端数据之后，仍在运行的旧唤醒不再写回任何东西 ----
  const raw = (e, k) => e.IVIE.store.get(k);
  // during：模型第一次被调用期间要发生的事；之后模型照常发消息并预约
  const during = (fn) => { let k = 0; return async (body) => { if (k++ === 0) await fn(); return { status: 200, body: gotResults(body) ? END : SEND }; }; };

  // 一、唤醒运行期间关闭了主动消息（DELETE /state）
  const env6 = makeEnv();
  await call(env6, 'PUT', '/state', snapshot());
  calls.push.length = 0;
  anthropicReply = during(() => call(env6, 'DELETE', '/state'));
  await tick(env6);
  stat = (await call(env6, 'GET', '/status')).json;
  assert.deepEqual([stat.pending, stat.job, stat.hasSubscription, stat.syncedAt, stat.last, stat.wakesToday], [0, null, false, 0, null, 0], '旧唤醒的结果、预约、计数都没有写回');
  assert.deepEqual((await call(env6, 'GET', '/outbox')).json.items, []);
  assert.equal(raw(env6, 'wakelog'), '', '唤醒日志也没有被重新写入');
  assert.equal(calls.push.length, 0, '不再推送');
  // 没有清除时照常：同样的回复会留下结果（确认上面的空不是因为别的原因）
  await call(env6, 'PUT', '/state', snapshot());
  anthropicReply = during(async () => {});
  await tick(env6);
  assert.equal((await call(env6, 'GET', '/status')).json.pending, 1);
  assert.equal(calls.push.length, 1);

  // 二、清除之后立刻重新开启（上传了新的上下文）：旧唤醒不能往新状态里写
  const env7 = makeEnv();
  await call(env7, 'PUT', '/state', snapshot());
  const fresh = snapshot({ job: { dueAt: Date.now() + 3600000, setAt: Date.now(), note: '新的预约', convId: 'c2', by: 'model' }, messages: [{ role: 'user', content: [{ type: 'text', text: '重新开启之后的消息' }] }], rev: 777 });
  calls.push.length = 0;
  anthropicReply = during(async () => { await call(env7, 'DELETE', '/state'); await call(env7, 'PUT', '/state', fresh); });
  await tick(env7);
  stat = (await call(env7, 'GET', '/status')).json;
  assert.deepEqual([stat.pending, stat.job.note, stat.job.dueAt, stat.last, stat.wakesToday], [0, '新的预约', fresh.job.dueAt, null, 0], '新状态里的预约没有被旧唤醒改掉，也没有多出结果');
  assert.equal(calls.push.length, 0);
  assert.equal(raw(env7, 'wakelog'), '');
  // 新的上下文原样还在：没有被追加旧唤醒的事件标记和消息
  anthropicReply = () => ({ status: 200, body: END });
  await call(env7, 'POST', '/run', {});
  const sent = calls.anthropic.at(-1).body.messages;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content[0].text, '重新开启之后的消息');
  assert.ok(!JSON.stringify(sent).includes('主动消息正文') && !JSON.stringify(sent).includes('私密消息 SECRET-MSG'));
  // 重新开启之后开始的唤醒不受影响
  await call(env7, 'PUT', '/state', { ...fresh, job: { ...fresh.job, dueAt: Date.now() - 1000 } });
  anthropicReply = during(async () => {});
  await tick(env7);
  assert.equal((await call(env7, 'GET', '/outbox')).json.items.at(-1).texts[0], '主动消息正文');

  // 三、手动唤醒（上下文随请求带来）运行期间被清除：同样作废，随请求带来的上下文也不保存
  const env8 = makeEnv();
  anthropicReply = during(() => call(env8, 'DELETE', '/state'));
  ranNow = (await call(env8, 'POST', '/run', { snapshot: snapshot() })).json;
  assert.deepEqual([ranNow.ran, ranNow.discarded, ranNow.sent], [true, true, 0]);
  assert.match(ranNow.error, /结果已丢弃/);
  stat = (await call(env8, 'GET', '/status')).json;
  assert.deepEqual([stat.pending, stat.syncedAt, stat.hasSubscription], [0, 0, false]);
  ok('清除服务端数据后，仍在运行的旧唤醒不写回：结果、日志、预约、推送都作废；重新开启后的新状态不受影响');

  globalThis.fetch = stubbed;
}

// ---- 只发了消息 / 预约的一轮之后不再调用模型；continue: true 时照常继续 ----
{
  const env = makeEnv();
  calls.anthropic.length = 0; calls.push.length = 0; pushStatus = 201;
  await call(env, 'PUT', '/state', snapshot());
  anthropicReply = then(SEND); // 第一轮发消息并预约；如果还有第二轮，会得到「好了。」
  await tick(env);
  assert.equal(calls.anthropic.length, 1, '结果只有「已发送」「已预约」：不为了把它们交回去再调用一次');
  let box = (await call(env, 'GET', '/outbox')).json;
  let it = box.items[0];
  assert.deepEqual([it.texts, it.note], [['主动消息正文'], '想了想还是说一声。']);
  assert.deepEqual([box.job.by, box.job.note], ['model', '再看看']);
  assert.equal(calls.push.length, 1, '消息照常推送');
  assert.deepEqual(it.calls.map((c) => [c.name, c.result.slice(0, 3)]), [['send_message', '已发送'], ['schedule_wake', '已预约']], '完整的调用记录照常保存');

  // 有一次调用没成功（空消息）：照常进入下一轮，模型看得到错误
  calls.anthropic.length = 0;
  await call(env, 'PUT', '/state', snapshot());
  anthropicReply = then({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'e1', name: 'send_message', input: { text: '   ' } }] });
  await tick(env);
  assert.equal(calls.anthropic.length, 2);
  assert.equal(calls.anthropic[1].body.messages.at(-1).content[0].is_error, true);

  // 模型带了 continue: true：照常进入下一轮，接着发了第二条
  calls.anthropic.length = 0;
  await call(env, 'PUT', '/state', snapshot());
  let k = 0;
  anthropicReply = () => ({ status: 200, body: [SEND_MORE, { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't3', name: 'send_message', input: { text: '第二条' } }] }, END][k++] });
  await tick(env);
  assert.equal(calls.anthropic.length, 2, '第二轮只发了消息、没有带 continue：到此结束');
  it = (await call(env, 'GET', '/outbox')).json.items.at(-1);
  assert.deepEqual([it.texts, it.note], [['主动消息正文', '第二条'], '想了想还是说一声。']);
  ok('后台唤醒：只发消息 / 预约的一轮之后不再续轮；出错或带 continue: true 时照常继续');
}

// ---- 念头池：后台唤醒时提供状态、执行 thought_pool；操作交给手机重放，并留在快照里给之后的后台唤醒 ----
{
  const { emptyMind, applyMindOp, replayMindOps } = await import('../js/wake-core.js');
  const def = (name) => ({ name, description: 'x', input_schema: { type: 'object' } });
  const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
  const rounds = (...list) => { let i = 0; return () => ({ status: 200, body: list[i++] || END }); };
  const noticeOf = (c) => c.body.messages.at(-1).content.at(-1).text;
  const T = Date.now() - 3600000;
  const local = applyMindOp(emptyMind(), { op: 'o_local', at: T, action: 'add', id: 't_local', text: '想知道她面试的结果', drive: '好奇', basis: '她说周五要去面试' }).mind;
  const snap = (over = {}) => { const b = snapshot(over); b.request.body = { ...b.request.body, tools: [...WAKE_TOOLS, def('thought_pool')] }; return b; };

  const env = makeEnv();
  calls.anthropic.length = 0;
  await call(env, 'PUT', '/state', snap({ mind: { ...local, since: T + 60000, junk: 1 } }));
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [
    use('a', 'thought_pool', { action: 'add', text: '想把刚想到的事告诉她', drive: '分享欲', basis: '唤醒通知里的时间已经是晚上' }),
    use('b', 'thought_pool', { action: 'update', id: 't_local', basis: '距上一条消息已经一个小时' }),
    use('c', 'thought_pool', { action: 'settle', id: '没有这条', basis: 'x' }),
    use('d', 'thought_pool', { action: 'add', text: '没有依据的一条', drive: '不满' }),
  ] });
  // 把时钟停住：模型调用与工具执行都落在唤醒开始的同一毫秒（真实环境里几乎不会，但消息时间戳可能略超前于时钟）
  const realNow = Date.now;
  const frozen = realNow();
  Date.now = () => frozen;
  try { await tick(env); } finally { Date.now = realNow; }
  assert.equal(calls.anthropic.length, 2);
  const notice = noticeOf(calls.anthropic[0]);
  assert.match(notice, /\n<mind time="[^"]+">\n六个维度此刻的数值（0–1）：好奇 0\.36 · 困惑 0\.00 · 不满 0\.00 · 分享欲 0\.00 · 想念 0\.00 · 想要 0\.00\n念头池（方括号内为 id）：\n- \[t_local\] 好奇 · 强度 0\.36 · 提及 1 次 · [^\n]+：想知道她面试的结果（依据：她说周五要去面试）\n上次提供以来的变化：没有新增、修改、了却或淡出；数值的变化来自各念头的强度随时间衰减。\n<\/mind>\n这不是用户发来的消息/, '唤醒通知里带着念头池此刻的状态（数值在服务端按当时的时间计算）');
  const results = calls.anthropic[1].body.messages.at(-1).content;
  assert.deepEqual(results.map((b) => !!b.is_error), [false, false, true, true]);
  assert.match(results[0].content, /^已新增念头 \[t_[\w-]+_1\]。分享欲 0\.00 → 0\.40。$/);
  assert.match(results[1].content, /^已修改念头 \[t_local\]（记为再次提及，共 2 次）。好奇 0\.36 → 0\.56。$/);
  assert.match(results[2].content, /没有这个 id 的念头/);
  assert.match(results[3].content, /basis 为空，没有执行/);

  let box = (await call(env, 'GET', '/outbox')).json;
  const it = box.items[0];
  assert.deepEqual(it.mindOps.map((o) => [o.action, o.where, o.id === 't_local' || /^t_[\w-]+_1$/.test(o.id)]), [['add', 'wake', true], ['update', 'wake', true]], '只有成功的操作交给手机');
  assert.equal(it.mindAt, it.ts, '记下这次唤醒向模型提供过状态');
  assert.ok(it.mindOps.every((o) => o.at > it.mindAt), '操作的时间一律晚于状态块生成的时刻（模拟的模型调用在同一毫秒内返回时也一样），下一次才列得出这些变化');
  assert.deepEqual(it.tools, ['thought_pool']);
  // 手机取回后用同样的规则重放：得到与服务端相同的结果；重放两次不变
  const phone = replayMindOps(local, it.mindOps);
  assert.deepEqual(phone.thoughts.map((t) => [t.id === 't_local', t.hits, t.drive]), [[true, 2, 'curiosity'], [false, 1, 'share']]);
  assert.deepEqual(replayMindOps(phone, it.mindOps), phone);

  // 接下来的后台唤醒（手机一直没打开）：直接看到上一次的操作，变化从上一次提供之后算起
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('e', 'thought_pool', { action: 'settle', id: it.mindOps[0].id, basis: '已经在上一次唤醒里说过了' })] });
  await call(env, 'POST', '/run', {});
  const n2 = noticeOf(calls.anthropic.at(-2));
  assert.match(n2, /好奇 0\.5\d · 困惑 0\.00 · 不满 0\.00 · 分享欲 0\.40 · 想念 0\.00 · 想要 0\.00\n/);
  assert.match(n2, /\n- \[t_local\] 好奇 · 强度 0\.5\d · 提及 2 次 /);
  assert.match(n2, /\n上次提供以来的变化：\n- [^\n]+ 新增 \[t_[\w-]+_1\]「想把刚想到的事告诉她」（依据：唤醒通知里的时间已经是晚上）：分享欲 0\.00 → 0\.40\n- [^\n]+ 修改 \[t_local\]「想知道她面试的结果」（依据：距上一条消息已经一个小时）：好奇 0\.36 → 0\.56\n/);
  assert.match(calls.anthropic.at(-1).body.messages.at(-1).content[0].content, /^已了却念头 \[t_[\w-]+_1\]，它已移出念头池。分享欲 0\.40 → 0\.00。$/);

  // 手机还没取回就上传了新的快照（它那一份还不知道后台的操作）：服务端在新的一份上重放，不丢
  await call(env, 'PUT', '/state', snap({ mind: { ...local, since: T + 60000 }, job: null }));
  anthropicReply = rounds();
  await call(env, 'POST', '/run', {});
  const n3 = noticeOf(calls.anthropic.at(-1));
  assert.match(n3, /\n- \[t_local\] 好奇 · 强度 0\.5\d · 提及 2 次 /, '后台的修改仍在');
  assert.ok(!n3.includes('想把刚想到的事告诉她（依据') && /了却 \[t_[\w-]+_1\]/.test(n3), '后台了却的念头不会因为手机上传而回来');
  box = (await call(env, 'GET', '/outbox')).json;
  assert.deepEqual(box.items.map((x) => (x.mindOps || []).length), [2, 1, 0]);

  // 没有开启（快照里没有念头池）：通知里没有状态块；工具没有提供给模型时不执行
  const env2 = makeEnv();
  calls.anthropic.length = 0;
  await call(env2, 'PUT', '/state', snapshot());
  anthropicReply = rounds({ stop_reason: 'tool_use', content: [use('f', 'thought_pool', { action: 'add', text: 'x', drive: '好奇', basis: 'y' })] });
  await tick(env2);
  assert.ok(!noticeOf(calls.anthropic[0]).includes('<mind'));
  assert.match(calls.anthropic[1].body.messages.at(-1).content[0].content, /^未知工具：thought_pool$/);
  const it2 = (await call(env2, 'GET', '/outbox')).json.items[0];
  assert.deepEqual([it2.mindOps, 'mindAt' in it2], [[], false]);
  // 念头池存在加密的状态里，KV 中看不到明文
  assert.ok(![...env.IVIE.store.values()].some((v) => String(v).includes('面试')), 'KV 里不应出现念头的明文');
  ok('念头池：后台唤醒提供状态并执行 thought_pool；操作交给手机重放、留给之后的后台唤醒，手机上传新快照时不丢');
}

console.log(`\nworker: ${n} 项全部通过`);
