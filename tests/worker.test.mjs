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

// ---- 两份 wake-core 必须逐字一致 ----
{
  const region = (s) => s.slice(s.indexOf('// <wake-core>'), s.indexOf('// </wake-core>'));
  const a = region(await readFile(new URL('../js/wake-core.js', import.meta.url), 'utf8'));
  const b = region(await readFile(new URL('../server/worker.js', import.meta.url), 'utf8'));
  assert.ok(a.length > 1000);
  assert.equal(a, b);
  ok('js/wake-core.js 与 worker.js 中的副本一致');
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
    const r = anthropicReply(body);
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

const SEND = { content: [
  { type: 'text', text: '想了想还是说一声。' },
  { type: 'tool_use', id: 't1', name: 'send_message', input: { text: '主动消息正文' } },
  { type: 'tool_use', id: 't2', name: 'schedule_wake', input: { delay_minutes: 45, note: '再看看' } },
], stop_reason: 'tool_use' };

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

  anthropicReply = () => ({ status: 200, body: SEND });
  await tick(env);
  assert.equal(calls.anthropic.length, 1);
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
  assert.equal(box.items[0].note, '想了想还是说一声。');
  assert.equal(box.job.by, 'model');
  assert.equal(box.job.note, '再看看');
  assert.ok(Math.abs(box.job.dueAt - Date.now() - 45 * 60000) < 5000);
  ok('结果进入 outbox，模型预约的下一次唤醒已保存');

  // 未到点时不调用
  await tick(env);
  assert.equal(calls.anthropic.length, 1);

  // 确认后清空
  assert.equal((await call(env, 'POST', '/ack', { ids: box.items.map((i) => i.id) })).json.pending, 0);
  assert.equal((await call(env, 'GET', '/outbox')).json.items.length, 0);
  ok('未到点不触发；/ack 后 outbox 清空');

  // 下一次唤醒时，服务端快照里已包含上一次的事件与消息
  anthropicReply = () => ({ status: 200, body: { content: [{ type: 'text', text: '这次不发。' }], stop_reason: 'end_turn' } });
  const forced = (await call(env, 'POST', '/run', {})).json;
  assert.equal(forced.ran, true);
  assert.equal(forced.sent, 0);
  const b = calls.anthropic[1].body;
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
  anthropicReply = () => ({ status: 200, body: { content: [{ type: 'text', text: '先不打扰。' }, { type: 'tool_use', id: 't9', name: 'schedule_wake', input: { delay_minutes: 90, note: '晚点再看' } }], stop_reason: 'tool_use' } });
  await call(env, 'PUT', '/state', snapshot());
  await tick(env);
  const quiet = (await call(env, 'GET', '/outbox')).json;
  assert.deepEqual(quiet.items.at(-1).texts, []);
  assert.equal(quiet.items.at(-1).note, '先不打扰。');
  assert.equal(quiet.job.by, 'model');
  assert.equal(quiet.job.note, '晚点再看');
  assert.ok(Math.abs(quiet.job.dueAt - Date.now() - 90 * 60000) < 5000);
  assert.equal(calls.push.length, pushesBefore, '不发送消息时不推送');
  const quietNotice = calls.anthropic.at(-1).body.messages.at(-1).content.at(-1).text;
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

console.log(`\nworker: ${n} 项全部通过`);
