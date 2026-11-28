// 纯逻辑的单元测试（不需要浏览器）。运行：node tests/unit.test.mjs
import assert from 'node:assert/strict';
import { renderMarkdown } from '../js/markdown.js';
import { fmtGap, fmtTime, quietUntil, parseWake, wakeNotice, clampMinutes } from '../js/wake-core.js';
import { buildMessages, cleanAssistantContent, tzOffset, metaTag } from '../js/context.js';
import { speakable } from '../js/tts.js';

let n = 0;
const ok = (name) => console.log(`  ✓ ${String(++n).padStart(2, '0')} ${name}`);

// ---- Markdown：安全与基本语法 ----
{
  const x = renderMarkdown('<script>alert(1)</script> <img src=x onerror=alert(1)>');
  assert.ok(!x.includes('<script') && !x.includes('<img'), 'HTML 必须被转义');
  const l = renderMarkdown('[a](javascript:alert(1)) [b](https://example.com/x?y=1&z=2)');
  assert.ok(!/href="javascript/i.test(l));
  assert.match(l, /<a href="https:\/\/example\.com\/x\?y=1&amp;z=2" target="_blank" rel="noopener noreferrer">b<\/a>/);
  const q = renderMarkdown('[x](https://a.com/"onmouseover="alert(1))');
  assert.ok(!q.includes('"onmouseover') && !q.includes('" onmouseover'), '链接属性不能被注入（引号必须保持转义）');
  const c = renderMarkdown('前文\n```js\nconst a = "<b>";\n```\n后文 `x<y`');
  assert.match(c, /<pre class="md-code" data-lang="js"><code>const a = &quot;&lt;b&gt;&quot;;\n?<\/code><\/pre>/);
  assert.match(c, /<code>x&lt;y<\/code>/);
  assert.match(renderMarkdown('```\n未闭合的代码'), /<pre class="md-code"><code>未闭合的代码/);
  assert.match(renderMarkdown('# 标题\n\n- a\n- b\n\n1. x\n2. y'), /<h3>标题<\/h3><ul><li>a<\/li><li>b<\/li><\/ul><ol><li>x<\/li><li>y<\/li><\/ol>/);
  assert.match(renderMarkdown('**粗** *斜* ~~删~~'), /<strong>粗<\/strong> <em>斜<\/em> <del>删<\/del>/);
  assert.match(renderMarkdown('一行\n二行'), /<p>一行<br>二行<\/p>/);
  assert.match(renderMarkdown('| a | b |\n|---|---|\n| 1 | 2 |'), /<table><thead><tr><th>a<\/th><th>b<\/th><\/tr><\/thead><tbody><tr><td>1<\/td><td>2<\/td><\/tr>/);
  ok('Markdown 渲染安全（转义 HTML、过滤危险链接）且语法正确');
}

// ---- 时间 ----
{
  const ts = Date.UTC(2026, 10, 28, 8, 40);
  assert.equal(fmtTime(ts, 'Asia/Shanghai'), '2026-11-28 16:40 星期六');
  assert.equal(fmtTime(ts, 'America/New_York'), '2026-11-28 03:40 星期六');
  assert.equal(tzOffset(ts, 'Asia/Shanghai'), 'UTC+08:00');
  assert.equal(tzOffset(ts, 'America/New_York'), 'UTC-05:00');
  assert.equal(tzOffset(ts, 'Asia/Kolkata'), 'UTC+05:30');
  assert.equal(fmtGap(20000), '不到 1 分钟');
  assert.equal(fmtGap(59 * 60000), '59 分钟');
  assert.equal(fmtGap(192 * 60000), '3 小时 12 分钟');
  assert.equal(fmtGap(2 * 3600000), '2 小时');
  assert.equal(fmtGap(51 * 3600000), '2 天 3 小时');
  assert.match(metaTag(ts, ts - 192 * 60000), /^<meta time="[^"]+" since_last_message="3 小时 12 分钟"\/>$/);
  assert.ok(!metaTag(ts, 0).includes('since_last_message'));
  ok('时间、时区偏移与间隔的格式化');
}

// ---- 免打扰 ----
{
  const at = (h, m) => Date.UTC(2026, 10, 28, h - 8, m); // 上海时间
  const tz = 'Asia/Shanghai';
  assert.equal(quietUntil(at(12, 0), '23:00', '07:00', tz), 0);
  assert.equal(quietUntil(at(23, 30), '23:00', '07:00', tz), at(23, 30) + 450 * 60000);
  assert.equal(quietUntil(at(6, 59), '23:00', '07:00', tz), at(6, 59) + 60000);
  assert.equal(quietUntil(at(7, 0), '23:00', '07:00', tz), 0);
  assert.equal(quietUntil(at(13, 0), '12:00', '14:00', tz), at(14, 0));
  assert.equal(quietUntil(at(13, 0), '', '', tz), 0);
  assert.equal(clampMinutes(0.1, 5), 5);
  assert.equal(clampMinutes(1e9, 5), 43200);
  assert.equal(clampMinutes('abc', 5), 5);
  ok('免打扰时段（含跨午夜）与间隔限幅');
}

// ---- 唤醒通知与结果解析 ----
{
  const now = Date.UTC(2026, 10, 28, 8, 40);
  const text = wakeNotice({ now, tz: 'Asia/Shanghai', lastMessageAt: now - 3 * 3600000, job: { by: 'default' } });
  assert.match(text, /当前时间：2026-11-28 16:40 星期六\n距上一条消息：3 小时\n本次唤醒来自客户端设置的默认唤醒间隔。/);
  for (const banned of ['想念', '关心', '应该', '请主动', '温柔', '角色', '人设', '语气']) assert.ok(!text.includes(banned), `唤醒通知不应包含引导性词语：${banned}`);
  assert.deepEqual(parseWake([{ type: 'text', text: ' 备注 ' }, { type: 'tool_use', name: 'send_message', input: { text: ' 嗨 ' } }, { type: 'tool_use', name: 'schedule_wake', input: { delay_minutes: '30', note: 'n' } }]),
    { texts: ['嗨'], next: { minutes: 30, note: 'n' }, note: '备注' });
  assert.deepEqual(parseWake([{ type: 'text', text: '不发' }]), { texts: [], next: null, note: '不发' });
  assert.deepEqual(parseWake([{ type: 'tool_use', name: 'send_message', input: { text: '  ' } }, { type: 'tool_use', name: 'schedule_wake', input: {} }]), { texts: [], next: null, note: '' });
  ok('唤醒通知只含客观信息；回复解析正确');
}

// ---- 上下文构建 ----
{
  const u = (id, ts, text, extra = {}) => ({ id, ts, role: 'user', content: [{ type: 'text', text }], metaText: `<meta time="t${ts}"/>`, ...extra });
  const a = (id, ts, content, extra = {}) => ({ id, ts, role: 'assistant', content, ...extra });
  const tr = (id, ts, useId) => ({ id, ts, role: 'user', toolResult: true, content: [{ type: 'tool_result', tool_use_id: useId, content: 'ok' }] });

  // thinking 被移除；事件与随后的用户消息合并；tool_result 排在最前
  let msgs = buildMessages([
    u('1', 1, '你好'),
    a('2', 2, [{ type: 'thinking', thinking: '…', signature: 's' }, { type: 'text', text: '在' }, { type: 'tool_use', id: 'x', name: 'save_memory', input: {} }]),
    tr('3', 3, 'x'),
    a('4', 4, [{ type: 'text', text: '好了' }]),
    { id: '5', ts: 5, role: 'event', eventText: '<system_event/>', content: [] },
    u('6', 6, '回来了'),
  ]);
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user']);
  assert.deepEqual(msgs[1].content.map((b) => b.type), ['text', 'tool_use']);
  assert.deepEqual(msgs[4].content.map((b) => b.text), ['<system_event/>', '<meta time="t6"/>', '回来了']);

  // 孤立的 tool_use（被中断或结果被删除）会被修复
  msgs = buildMessages([u('1', 1, 'a'), a('2', 2, [{ type: 'text', text: 'b' }, { type: 'tool_use', id: 'x', name: 't', input: {} }]), u('3', 3, 'c')]);
  assert.deepEqual(msgs[1].content.map((b) => b.type), ['text']);
  msgs = buildMessages([u('1', 1, 'a'), tr('2', 2, 'gone'), u('3', 3, 'c')]);
  assert.equal(msgs.length, 1);
  assert.ok(!JSON.stringify(msgs).includes('tool_result'));

  // 只有 tool_use 的助手消息被清空后整条丢弃，相邻用户消息合并
  msgs = buildMessages([u('1', 1, 'a'), a('2', 2, [{ type: 'tool_use', id: 'x', name: 't', input: {} }]), u('3', 3, 'c')]);
  assert.deepEqual(msgs.map((m) => m.role), ['user']);

  // 窗口截断后必须从真实用户消息开始
  const many = [];
  for (let i = 0; i < 10; i++) { many.push(u('u' + i, i * 2 + 1, 'q' + i)); many.push(a('a' + i, i * 2 + 2, [{ type: 'text', text: 'r' + i }])); }
  msgs = buildMessages(many, { maxMessages: 5 });
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[0].content.at(-1).text, 'q8');
  assert.equal(buildMessages(many, { maxMessages: 0 }).length, 20);

  // 图片在上传到唤醒服务时被替换
  msgs = buildMessages([{ id: '1', ts: 1, role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }, { type: 'text', text: '看' }] }], { stripImages: true });
  assert.deepEqual(msgs[0].content, [{ type: 'text', text: '[图片]' }, { type: 'text', text: '看' }]);

  // fallback 块之前的 thinking / tool_use 省略，fallback 保持原位
  const cleaned = cleanAssistantContent([
    { type: 'thinking', thinking: 'a', signature: '1' }, { type: 'tool_use', id: 'old', name: 't', input: {} }, { type: 'text', text: '半句' },
    { type: 'fallback', from: { model: 'x' }, to: { model: 'y' } },
    { type: 'thinking', thinking: 'b', signature: '2' }, { type: 'text', text: '' }, { type: 'tool_use', id: 'new', name: 't', input: {}, _invalid: true },
  ], { keepThinking: true });
  assert.deepEqual(cleaned.map((b) => b.type), ['text', 'fallback', 'thinking', 'tool_use']);
  assert.ok(!('_invalid' in cleaned[3]));
  ok('上下文构建：角色交替、工具配对修复、窗口截断、thinking / fallback 规则');
}

// ---- TTS 文本清理 ----
{
  assert.equal(speakable('# 标题\n**你好**，看 `code` 和 [链接](https://a.b)\n```js\nx()\n```\n结束'), '标题\n你好，看 code 和 链接\n \n结束');
  ok('朗读文本去除 Markdown 记号与代码块');
}

// ---- Service Worker 预缓存清单完整 ----
{
  const { readFile, readdir } = await import('node:fs/promises');
  const sw = await readFile(new URL('../sw.js', import.meta.url), 'utf8');
  const listed = new Set([...sw.matchAll(/'\.\/([^']+)'/g)].map((m) => m[1]));
  const files = [];
  for (const dir of ['js', 'js/apps', 'css']) {
    for (const f of await readdir(new URL(`../${dir}/`, import.meta.url))) if (/\.(js|css)$/.test(f)) files.push(`${dir}/${f}`);
  }
  const missing = files.filter((f) => !listed.has(f));
  assert.deepEqual(missing, [], 'sw.js 的 SHELL 清单缺少文件');
  for (const f of listed) if (f.includes('.')) await readFile(new URL('../' + f, import.meta.url));
  ok('Service Worker 预缓存清单与实际文件一致');
}

console.log(`\nunit: ${n} 项全部通过`);
