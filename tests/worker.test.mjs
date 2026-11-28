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
  assert.equal(r.meta.stub, `[此前读取过页面「第一篇随笔」（id: ${a1}），原文未保留在对话中；需要时请用 notion_read 重新读取。]`);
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
  for (const [name, input] of [['notion_read', { page_id: outside }], ['notion_append', { page_id: outside, content: 'x' }], ['notion_edit', { page_id: outside, old_text: '不该', new_text: 'x' }], ['notion_delete', { page_id: outside }]]) {
    r = await tool(name, input, { allowDelete: true });
    assert.equal(r.is_error, true, name);
    assert.match(r.content, /不在已授权的随笔范围之内/, name);
  }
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
  r = await tool('notion_delete', { page_id: created }, { allowDelete: true });
  assert.match(r.content, /已把页面「改过名的一篇」移入回收站/);
  assert.equal(fake.pages.get(created).in_trash, true);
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

console.log(`\nworker: ${n} 项全部通过`);
