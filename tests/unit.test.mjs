// 纯逻辑的单元测试（不需要浏览器）。运行：node tests/unit.test.mjs
import assert from 'node:assert/strict';
import { renderMarkdown } from '../js/markdown.js';
import { fmtGap, fmtTime, quietUntil, runWakeLoop, wakeNotice, eventTag, appendMemory, memoryLine, outputsPreview, clampMinutes, nextDayStart, wakeCallsText, wakeLogList, wakeLogDetail, wakeRoundsText, toolResultText, addUsage, usageText, usageEntry, addUsageEntry } from '../js/wake-core.js';
import { entryCost } from '../js/pricing.js';
import { S } from '../js/settings.js';
import { buildMessages, cleanAssistantContent, tzOffset, metaTag, quoteTag } from '../js/context.js';
import { recordText, textRow } from '../js/text.js';
import { snippet, parseTerms } from '../js/search.js';
import { textRuns, splitBubbles, sentText, turnLogText } from '../js/engine.js';
import { chatToolDefs, wakeToolDefs, isOutputTool } from '../js/tools.js';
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
  assert.doesNotThrow(() => renderMarkdown('坏数据 \u00005\u0000 `ok`'));
  assert.match(renderMarkdown('坏数据 \u00005\u0000 `ok`'), /<code>ok<\/code>/);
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
  for (const [d, name] of [[22, '星期日'], [23, '星期一'], [24, '星期二'], [25, '星期三'], [26, '星期四'], [27, '星期五'], [28, '星期六']]) {
    assert.ok(fmtTime(Date.UTC(2026, 10, d, 4), 'Asia/Shanghai').endsWith(name));
  }
  assert.equal(fmtTime(Date.UTC(2026, 10, 28, 16, 5), 'Asia/Shanghai'), '2026-11-29 00:05 星期日', '零点显示为 00 而不是 24');
  assert.equal(nextDayStart(Date.UTC(2026, 10, 28, 8, 40, 30), 'Asia/Shanghai'), Date.UTC(2026, 10, 28, 16, 0));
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
  for (const banned of ['想念', '关心', '应该', '请主动', '温柔', '角色', '人设', '语气', '可以不', '不必', '无需', '建议', '最好', '尽量', '打扰']) assert.ok(!text.includes(banned), `唤醒通知不应包含引导性词语：${banned}`);
  // 操作对称列出，决定权交给模型：不要求发送，也不暗示沉默
  assert.match(text, /可用的操作：send_message 向用户发送消息并触发通知；schedule_wake 预约下一次唤醒。本回合最多 6 轮：每一轮可以使用多个工具并在下一轮看到结果，最后一轮的工具仍会执行。是否使用、如何使用由你决定。/);
  // 其余工具只按名称列出，不说明何时该用
  const full = wakeNotice({ now, tz: 'Asia/Shanghai', job: { by: 'default' }, tools: ['send_message', 'schedule_wake', 'save_memory', 'send_sticker', 'notion_list', 'notion_read'] });
  assert.match(full, /可用的操作：send_message 向用户发送消息并触发通知；schedule_wake 预约下一次唤醒；send_sticker 向用户发送一张表情；其余工具（save_memory、notion_list、notion_read）与普通对话中相同。本回合最多 6 轮/);
  for (const banned of ['想念', '关心', '应该', '请主动', '温柔', '角色', '人设', '语气', '可以不', '不必', '无需', '建议', '最好', '尽量', '打扰']) assert.ok(!full.includes(banned), `唤醒通知不应包含引导性词语：${banned}`);
  // 之后的唤醒安排是客观状态，三种情况
  assert.match(text, /之后的唤醒：目前没有预约，客户端也没有设置默认间隔；本回合不预约的话，之后不会再有定时唤醒/);
  assert.match(wakeNotice({ now, tz: 'Asia/Shanghai', job: { by: 'default' }, defaultMinutes: 120 }), /之后的唤醒：目前没有预约；客户端设置了 2 小时的默认间隔，本回合不预约时会按它再次唤醒。/);
  assert.match(wakeNotice({ now, tz: 'Asia/Shanghai', job: { by: 'manual' }, pending: { dueAt: now + 3600000 }, defaultMinutes: 120 }), /之后的唤醒：已有一条预约，时间为 2026-11-28 17:40 星期六。/);
  assert.ok(!wakeNotice({ now, tz: 'Asia/Shanghai', job: { by: 'manual' }, pending: { dueAt: now - 1 } }).includes('已有一条预约'), '已过期的预约不算');
  ok('唤醒通知只含客观信息，工具只按名称列出');
}

// ---- 唤醒回合的工具循环 ----
{
  const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
  // 按顺序给出每一轮的回复；记录每一轮收到的 messages
  const script = (replies) => { const seen = []; return { seen, call: async (m) => { seen.push(structuredClone(m)); const r = replies[seen.length - 1]; if (r instanceof Error) throw r; return r; } }; };
  const base = [{ role: 'user', content: [{ type: 'text', text: '通知' }] }];
  const noExec = async () => { throw new Error('不应执行'); };

  // 单轮：不发消息但预约；发消息；什么都不做 —— 互不依赖
  let s = script([{ stop_reason: 'tool_use', content: [use('a', 'schedule_wake', { delay_minutes: 90, note: '晚点' })] }, { stop_reason: 'end_turn', content: [{ type: 'text', text: '好' }] }]);
  let r = await runWakeLoop({ messages: base, call: s.call, exec: noExec, tz: 'Asia/Shanghai', minMinutes: 5 });
  assert.deepEqual([r.outputs, r.next, r.note, r.tools, r.steps, r.error], [[], { minutes: 90, note: '晚点' }, '好', [], 2, '']);
  assert.deepEqual(r.calls.map((c) => [c.name, c.input]), [['schedule_wake', { delay_minutes: 90, note: '晚点' }]]);
  assert.match(s.seen[1][2].content[0].content, /^已预约：将在 \d{4}-\d\d-\d\d \d\d:\d\d 星期. 唤醒。$/);
  s = script([{ stop_reason: 'end_turn', content: [{ type: 'text', text: '不发' }] }]);
  r = await runWakeLoop({ messages: base, call: s.call, exec: noExec, tz: 'UTC' });
  assert.deepEqual([r.outputs, r.next, r.note, r.steps], [[], null, '不发', 1]);
  assert.equal(base.length, 1, '不改动传入的 messages');

  // 多轮：查询 → 阅读 → 追加，再发消息和表情；thinking 块原样回传；工具结果逐个配对
  const think = { type: 'thinking', thinking: '', signature: 'sig-1' };
  s = script([
    { stop_reason: 'tool_use', content: [think, { type: 'text', text: '先看看。' }, use('t1', 'notion_list', {})] },
    { stop_reason: 'tool_use', content: [use('t2', 'notion_read', { page_id: 'p' }), use('t3', 'notion_read', { page_id: 'q' })] },
    { stop_reason: 'tool_use', content: [use('t4', 'send_message', { text: ' 写好了 ' }), use('t5', 'send_sticker', { name: '猫' }), use('t6', 'send_sticker', { name: '没有' }), use('t7', 'send_message', { text: '  ' }), use('t8', 'schedule_wake', {})] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: '结束。' }] },
  ]);
  const ran = [];
  r = await runWakeLoop({
    messages: base, call: s.call, tz: 'UTC',
    exec: async (u) => {
      ran.push(u.name);
      if (u.name === 'send_sticker') return u.input.name === '猫' ? { content: '已发送。', meta: { name: '猫', stickerId: 's1' } } : { content: '没有这张', is_error: true };
      if (u.input.page_id === 'q') throw new Error('读不到');
      return { content: '结果 ' + u.id, meta: { stub: 'x' } };
    },
  });
  assert.deepEqual(r.outputs, [{ type: 'text', text: '写好了' }, { type: 'sticker', name: '猫', id: 't5', stickerId: 's1' }]);
  assert.deepEqual([r.tools, r.steps, r.next, r.note, r.error], [['notion_list', 'notion_read'], 4, null, '先看看。\n结束。', '']);
  assert.deepEqual(ran, ['notion_list', 'notion_read', 'notion_read', 'send_sticker', 'send_sticker']);
  assert.deepEqual(s.seen[1][1].content[0], think, 'thinking 块原样回传');
  assert.deepEqual(s.seen[2][4].content, [{ type: 'tool_result', tool_use_id: 't2', content: '结果 t2' }, { type: 'tool_result', tool_use_id: 't3', content: '工具执行失败：读不到', is_error: true }]);
  assert.deepEqual(s.seen[3][6].content.map((b) => [b.tool_use_id, !!b.is_error]), [['t4', false], ['t5', false], ['t6', true], ['t7', true], ['t8', true]]);
  assert.equal(outputsPreview(r.outputs), '写好了\n[表情]');
  // 完整的调用记录：全部工具、按调用顺序、带参数和结果；失败的也记下
  assert.deepEqual(r.calls.map((c) => [c.name, !!c.is_error]), [['notion_list', false], ['notion_read', false], ['notion_read', true], ['send_message', false], ['send_sticker', false], ['send_sticker', true], ['send_message', true], ['schedule_wake', true]]);
  assert.deepEqual(r.calls[1], { name: 'notion_read', input: { page_id: 'p' }, result: '结果 t2' });
  assert.deepEqual(r.calls[2], { name: 'notion_read', input: { page_id: 'q' }, result: '工具执行失败：读不到', is_error: true });
  assert.equal(toolResultText([{ type: 'image', source: { data: 'AAAA' } }, { type: 'text', text: '表情「猫」' }]), '[图片]\n表情「猫」', '图片不进日志');
  assert.equal(wakeCallsText(r.calls.slice(1, 3)), '[1] notion_read\n参数：{"page_id":"p"}\n结果：结果 t2\n\n[2] notion_read\n参数：{"page_id":"q"}\n结果（出错）：工具执行失败：读不到');
  const entry = { id: 'e_1', ts: Date.UTC(2026, 10, 28, 8, 40), by: 'model', scheduledNote: '到点看看', outcome: 'message_sent', note: r.note, next: { dueAt: Date.UTC(2026, 10, 28, 10, 40), note: '再看' }, error: '', calls: r.calls };
  assert.equal(wakeLogList([entry, { id: 'e_0', ts: Date.UTC(2026, 10, 27, 8, 40), by: 'default', outcome: 'no_message' }], 'Asia/Shanghai', { scope: '本机保存的唤醒记录', total: 5 }),
    '本机保存的唤醒记录（共 5 次，以下是最近 2 次，最近的在前；用 id 查看其中一次的完整记录）：\n- [e_1] 2026-11-28 16:40 星期六 · 来源：模型预约 · 结果：发送了消息 · 工具调用 8 次（notion_list、notion_read、send_message、send_sticker、schedule_wake）\n- [e_0] 2026-11-27 16:40 星期五 · 来源：默认间隔 · 结果：没有发送消息 · 没有保存工具调用记录');
  assert.equal(wakeLogList([], 'UTC', { scope: '本机保存的唤醒记录', total: 0 }), '本机保存的唤醒记录：还没有唤醒记录。');
  const detail = wakeLogDetail(entry, 'Asia/Shanghai');
  assert.match(detail, /^唤醒记录 \[e_1\]\n时间：2026-11-28 16:40 星期六\n来源：模型预约（预约时的备注：到点看看）\n结果：发送了消息\n当时预约的下一次唤醒：2026-11-28 18:40 星期六（备注：再看）\n\n没有发送给用户的文本：\n先看看。\n结束。\n\n工具调用（按顺序，共 8 次）：\n\[1\] notion_list\n参数：\{\}\n结果：结果 t1\n\n\[2\] notion_read/);

  // 步数上限：到上限即结束，最后一轮的工具仍然执行
  s = script(Array.from({ length: 10 }, (_, i) => ({ stop_reason: 'tool_use', content: [use('x' + i, 'save_memory', { content: 'm' + i })] })));
  ran.length = 0;
  r = await runWakeLoop({ messages: base, call: s.call, exec: async (u) => { ran.push(u.input.content); return { content: 'ok' }; }, tz: 'UTC', maxSteps: 3 });
  assert.deepEqual([r.steps, s.seen.length, ran], [3, 3, ['m0', 'm1', 'm2']]);

  // 第一次调用失败：抛出（可以整体重试）；之后失败：保留已经产生的结果，不抛出
  await assert.rejects(runWakeLoop({ messages: base, call: script([new Error('网络错误')]).call, exec: noExec, tz: 'UTC' }), /网络错误/);
  s = script([{ stop_reason: 'tool_use', content: [use('m', 'send_message', { text: '先说一句' })] }, new Error('第二轮断了')]);
  r = await runWakeLoop({ messages: base, call: s.call, exec: noExec, tz: 'UTC' });
  assert.deepEqual([r.outputs, r.steps, r.error], [[{ type: 'text', text: '先说一句' }], 1, '第二轮断了']);

  // 逐轮记录：每一轮返回的思考摘要与普通文本都记下来，无论有没有发消息；没有返回的明确标注
  const thought = (text) => ({ type: 'thinking', thinking: text, signature: 'sig' });
  s = script([
    { stop_reason: 'tool_use', content: [thought('先想想要不要说。'), { type: 'text', text: ' 先看看。 ' }, use('a', 'save_memory', { content: 'x' }), use('b', 'send_message', { text: '你好' })] },
    { stop_reason: 'tool_use', content: [thought(''), use('c', 'schedule_wake', { delay_minutes: 30 })] },
    { stop_reason: 'tool_use', content: [{ type: 'text', text: '第三轮只有文本和工具' }, { type: 'text', text: '   ' }, use('d', 'save_memory', { content: 'y' })] },
    { stop_reason: 'end_turn', content: [] },
  ]);
  r = await runWakeLoop({ messages: base, call: s.call, exec: async () => ({ content: 'ok' }), tz: 'UTC' });
  assert.deepEqual(r.rounds, [
    { thinking: ['先想想要不要说。'], text: ['先看看。'], thought: true, tools: ['save_memory', 'send_message'] },
    { thinking: [], text: [], thought: true, tools: ['schedule_wake'] },
    { thinking: [], text: ['第三轮只有文本和工具'], thought: false, tools: ['save_memory'] },
    { thinking: [], text: [], thought: false, tools: [] },
  ]);
  assert.equal(r.note, '先看看。\n第三轮只有文本和工具', '合并保存的那份文本与逐轮记录一致');
  assert.equal(wakeRoundsText(r.rounds), [
    '【第 1 轮】\n思考摘要：\n先想想要不要说。\n普通文本：\n先看看。\n调用的工具：save_memory、send_message（见工具调用记录 [1]–[2]）',
    '【第 2 轮】\n思考摘要：无思考摘要（这一轮有思考，但 API 没有返回摘要文字）\n普通文本：无普通文本\n调用的工具：schedule_wake（见工具调用记录 [3]）',
    '【第 3 轮】\n思考摘要：无思考摘要\n普通文本：\n第三轮只有文本和工具\n调用的工具：save_memory（见工具调用记录 [4]）',
    '【第 4 轮】\n思考摘要：无思考摘要\n普通文本：无普通文本\n调用的工具：无',
  ].join('\n\n'));
  // 没有调用 send_message、也没有任何工具：文本和思考摘要照样保存
  s = script([{ stop_reason: 'end_turn', content: [thought('这次不打扰。'), { type: 'text', text: '不发了。' }] }]);
  r = await runWakeLoop({ messages: base, call: s.call, exec: noExec, tz: 'UTC' });
  assert.deepEqual([r.outputs, r.note, r.rounds], [[], '不发了。', [{ thinking: ['这次不打扰。'], text: ['不发了。'], thought: true, tools: [] }]]);
  // 某一轮的流式响应中途断开：已经收到的部分也记下，标明中断；其中的工具调用没有执行，也不计入「未发送的文本」
  const cut = Object.assign(new Error('连接中断'), { partial: { content: [thought('想到一半'), { type: 'text', text: '说到一半就' }, use('z', 'send_message', { text: '没发出去' })] } });
  s = script([{ stop_reason: 'tool_use', content: [use('m', 'send_message', { text: '先说一句' })] }, cut]);
  r = await runWakeLoop({ messages: base, call: s.call, exec: noExec, tz: 'UTC' });
  assert.deepEqual([r.outputs.length, r.note, r.error, r.calls.length], [1, '', '连接中断', 1]);
  assert.deepEqual(r.rounds[1], { thinking: ['想到一半'], text: ['说到一半就'], thought: true, tools: [], partial: true });
  assert.match(wakeRoundsText(r.rounds), /【第 2 轮】（这一轮中途中断，以下是已经收到的部分）\n思考摘要：\n想到一半\n普通文本：\n说到一半就$/);
  assert.equal(wakeRoundsText([]), '');
  // 模型用 read_wake_log 查到的内容不变：没有思考摘要
  assert.ok(!wakeLogDetail({ id: 'e_x', ts: 1, by: 'model', outcome: 'no_message', note: '不发了。', calls: [], rounds: [{ thinking: ['只给用户看的思考摘要'], text: ['不发了。'], thought: true, tools: [] }] }, 'UTC').includes('只给用户看的思考摘要'));

  // Token 用量：各轮调用返回的数字原样累加；没有返回用量的调用不计
  s = script([
    { stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 3000, cache_creation_input_tokens: 500 }, content: [use('u1', 'send_message', { text: '一' })] },
    { stop_reason: 'tool_use', usage: { input_tokens: 40, output_tokens: 10, cache_read_input_tokens: 3500 }, content: [use('u2', 'send_message', { text: '二' })] },
    { stop_reason: 'end_turn', content: [] },
  ]);
  r = await runWakeLoop({ messages: base, call: s.call, exec: noExec, tz: 'UTC' });
  assert.deepEqual(r.usage, { calls: 2, input_tokens: 140, output_tokens: 30, cache_read_input_tokens: 6500, cache_creation_input_tokens: 500 });
  assert.equal(usageText(r.usage), '输入 140 · 输出 30 · 缓存读取 6,500 · 缓存写入 500（2 次调用合计）');
  assert.equal(usageText(addUsage(null, { input_tokens: 12, output_tokens: 3 })), '输入 12 · 输出 3 · 缓存读取 0 · 缓存写入 0');
  assert.deepEqual(addUsage(addUsage(null, r.usage), { input_tokens: 1 }), { calls: 3, input_tokens: 141, output_tokens: 30, cache_read_input_tokens: 6500, cache_creation_input_tokens: 500 }, '已经合计过的用量可以继续累加');
  assert.equal(addUsage(null, null), null);
  assert.equal(usageText(null), '');

  // 事件标记与记忆行
  assert.equal(eventTag({ ts: Date.UTC(2026, 10, 28, 8, 40), tz: 'Asia/Shanghai', outcome: 'no_message', tools: ['notion_read', 'notion_append'] }),
    '<system_event type="scheduled_wake" time="2026-11-28 16:40 星期六" outcome="no_message" tools="notion_read,notion_append"/>');
  assert.ok(!eventTag({ ts: 0, tz: 'UTC', outcome: 'no_message', tools: [] }).includes('tools='));
  const line = memoryLine('m_1', Date.UTC(2026, 10, 28, 8, 40), 'Asia/Shanghai', '用户喜欢乌龙茶');
  assert.equal(line, '- [m_1] 2026-11-28 用户喜欢乌龙茶');
  assert.equal(appendMemory('自定义提示词', line), '自定义提示词\n\n<long_term_memory>\n以下是跨会话保存的长期记忆条目（方括号内为条目 id）。\n- [m_1] 2026-11-28 用户喜欢乌龙茶\n</long_term_memory>');
  assert.equal(appendMemory('前\n\n<long_term_memory>\n说明\n- [a] x\n</long_term_memory>\n\n<stickers>\n…\n</stickers>', line),
    '前\n\n<long_term_memory>\n说明\n- [a] x\n- [m_1] 2026-11-28 用户喜欢乌龙茶\n</long_term_memory>\n\n<stickers>\n…\n</stickers>');
  ok('唤醒的工具循环：多轮调用、thinking 原样回传、步数上限、中途失败保留已有结果；完整的调用记录与逐轮记录');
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

  // 窗口分段前移：超过上限后，每攒够四分之一才整体前移一次。携带的条数在「上限 ~ 上限 × 1.25」之间，只多不少；
  // 相邻两轮的开头因此保持不变（提示缓存按前缀匹配，开头一变就全部失效）
  const long = [];
  for (let i = 0; i < 60; i++) { long.push(u('u' + i, i * 2 + 1, 'q' + i)); long.push(a('a' + i, i * 2 + 2, [{ type: 'text', text: 'r' + i }])); }
  const firstOf = (n, opts) => buildMessages(long.slice(0, n), { maxMessages: 40, ...opts })[0].content.at(-1).text;
  const sizeOf = (n, opts) => buildMessages(long.slice(0, n), { maxMessages: 40, ...opts }).length;
  assert.deepEqual([40, 41, 49, 50, 51, 59, 60].map((n) => firstOf(n)), ['q0', 'q0', 'q0', 'q5', 'q5', 'q5', 'q10'], '窗口每 10 条才前移一次');
  for (let n = 40; n <= 120; n++) assert.ok(sizeOf(n) >= 40 && sizeOf(n) <= 50, `携带 ${sizeOf(n)} 条，应在 40 ~ 50 之间`);
  assert.deepEqual([41, 42, 43].map((n) => firstOf(n, { steady: false })), ['q1', 'q1', 'q2'], '上传给唤醒服务的快照仍然精确截取最近的若干条');

  // 普通聊天的窗口跟着缓存走（chatWindow）：缓存有效时只增不移，过期后裁剪回设置的条数，最多累积到 2 倍
  const { chatWindow, cacheTtlMs } = await import('../js/context.js');
  assert.deepEqual([cacheTtlMs('5m'), cacheTtlMs('1h'), cacheTtlMs(undefined)], [300000, 3600000, 300000]);
  const NOW = 10_000_000;
  const win = (n, state, opts = {}) => chatWindow(long.slice(0, n), state, { limit: 40, ttl: '5m', now: NOW, ...opts });
  const tsAt = (k) => long[k].ts;
  const st = (over = {}) => ({ from: tsAt(10), at: NOW - 60000, ttl: '5m', limit: 40, ...over });
  // 没有超过条数：全部携带
  assert.deepEqual(win(40, null), { from: 0, reason: 'all' });
  assert.deepEqual(win(40, st()), { from: 0, reason: 'all' });
  // 没有状态（第一次，或上一次是很久以前）：裁剪到设置的条数
  assert.deepEqual(win(70, null), { from: tsAt(30), reason: 'trim' });
  // 缓存有效：开头不动，无论又多了多少条（到上限为止）
  assert.deepEqual([51, 60, 75, 90].map((n) => win(n, st())), Array(4).fill({ from: tsAt(10), reason: 'keep' }));
  assert.deepEqual(win(90, st({ from: 0 }), { limit: 60 }), { from: tsAt(30), reason: 'trim' }, '条数设置变了：按新的条数裁剪');
  assert.deepEqual(win(61, st({ from: 0, limit: 60 }), { limit: 60 }), { from: 0, reason: 'keep' }, '上一次还没超过条数（from = 0），缓存有效时同样不动');
  // 上限是设置条数的 2 倍：正好 2 倍时保留，超过才强制裁剪回设置的条数
  assert.deepEqual(win(90, st()), { from: tsAt(10), reason: 'keep' }, '窗口里 80 条 = 2 倍');
  assert.deepEqual(win(91, st()), { from: tsAt(51), reason: 'cap' }, '窗口里 81 条：裁剪回 40 条');
  // 缓存过期：5 分钟
  assert.equal(win(70, st({ at: NOW - 299000 })).reason, 'keep');
  assert.deepEqual(win(70, st({ at: NOW - 300000 })), { from: tsAt(30), reason: 'trim' });
  // 1 小时缓存：5 分钟以上、1 小时以内仍然有效
  const h = { ttl: '1h' };
  assert.equal(win(70, st({ ...h, at: NOW - 301000 }), h).reason, 'keep');
  assert.equal(win(70, st({ ...h, at: NOW - 3599000 }), h).reason, 'keep');
  assert.equal(win(70, st({ ...h, at: NOW - 3600000 }), h).reason, 'trim');
  // 两次请求之间换了缓存时长：上一次的缓存用不上，按过期处理
  assert.equal(win(70, st({ at: NOW - 1000 }), h).reason, 'trim');
  assert.equal(win(70, st({ ...h, at: NOW - 1000 })).reason, 'trim');
  // 残缺的状态不出错
  assert.equal(win(70, {}).reason, 'trim');
  assert.equal(win(70, { from: tsAt(10), ttl: '5m', limit: 40 }).reason, 'trim', '没有上一次请求的时间');
  // 条数为 0：全部携带
  assert.deepEqual(chatWindow(long, st(), { limit: 0, ttl: '5m', now: NOW }), { from: 0, reason: 'all' });
  // buildMessages 按窗口的起点取记录；起点落在助手消息上时，从其后的第一条用户消息开始
  assert.equal(buildMessages(long, { fromTs: tsAt(10) })[0].content.at(-1).text, 'q5');
  assert.equal(buildMessages(long, { fromTs: tsAt(11) })[0].content.at(-1).text, 'q6');
  assert.equal(buildMessages(long, { fromTs: 0, maxMessages: 40 }).length, 120, '给出起点时不再按条数截取');
  // 模拟一段连着聊的对话（缓存一直有效）：从 40 条聊到 120 条。超过 40 条时不裁剪，一直累积到 80 条；
  // 第 82 条时才强制裁剪回 40 条——整段对话里窗口的开头只动了这一次
  let state = null;
  const starts = [];
  for (let n = 40; n <= 120; n += 2) {
    const w = chatWindow(long.slice(0, n), state, { limit: 40, ttl: '5m', now: NOW });
    state = { from: w.from, at: NOW, ttl: '5m', limit: 40 };
    if (starts.at(-1) !== w.from) starts.push(w.from);
    const carried = long.slice(0, n).filter((r) => r.ts >= w.from).length;
    assert.ok(carried >= Math.min(n, 40) && carried <= 80, `携带 ${carried} 条，应在 40 ~ 80 之间`);
  }
  assert.deepEqual(starts, [0, tsAt(42)], '开头只在累积超过 2 倍时才动');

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
  // 只含空白的文本块不回传
  msgs = buildMessages([u('1', 1, 'a'), a('2', 2, [{ type: 'text', text: '\n\n' }, { type: 'text', text: '答' }])]);
  assert.deepEqual(msgs[1].content, [{ type: 'text', text: '答' }]);

  // 请求不带 tools 时，历史里的工具块（含服务端工具）全部去掉，文本保留
  msgs = buildMessages([
    u('1', 1, '查一下'),
    a('2', 2, [{ type: 'text', text: '我查查' }, { type: 'tool_use', id: 'x', name: 'save_memory', input: {} }, { type: 'server_tool_use', id: 's', name: 'web_search', input: {} }, { type: 'web_search_tool_result', tool_use_id: 's', content: [] }]),
    tr('3', 3, 'x'),
    a('4', 4, [{ type: 'text', text: '查到了' }]),
    u('5', 5, '好'),
  ], { stripTools: true });
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(msgs[1].content.map((b) => b.text), ['我查查', '查到了']);
  assert.ok(!/tool/.test(JSON.stringify(msgs)));

  // 请求未启用 fallback 时不回传 fallback 块
  assert.deepEqual(cleanAssistantContent([{ type: 'text', text: 'a' }, { type: 'fallback', from: {}, to: {} }, { type: 'text', text: 'b' }], { stripFallback: true }).map((b) => b.type), ['text', 'text']);
  ok('上下文构建：角色交替、工具配对修复、窗口截断、thinking / fallback 规则');
}

// ---- 引用、编辑分段、搜索 ----
{
  const ts = Date.UTC(2026, 10, 28, 8, 40);
  assert.match(quoteTag({ role: 'assistant', ts, text: '原话' }), /^<quote from="assistant" time="2026-11-28 \d\d:40 星期."?[^>]*>原话<\/quote>$/);
  assert.equal(quoteTag({ role: 'user', ts: 0, text: 'a</quote><b>' }), '<quote from="user">a< /quote><b></quote>', '被引用内容不能提前闭合标签');
  // 引用块位于时间标签之后、正文之前
  const msgs = buildMessages([{ id: '1', ts: 1, role: 'user', metaText: '<meta/>', quoteText: '<quote from="assistant">旧</quote>', content: [{ type: 'text', text: '新' }] }]);
  assert.deepEqual(msgs[0].content.map((b) => b.text), ['<meta/>', '<quote from="assistant">旧</quote>', '新']);

  const content = [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }, { type: 'tool_use', id: 'x' }, { type: 'text', text: 'c' }];
  assert.deepEqual(textRuns(content), [[0, 2], [3, 4]]);
  assert.deepEqual(textRuns([{ type: 'image' }]), []);

  assert.equal(recordText({ role: 'user', content: [{ type: 'image' }, { type: 'text', text: ' 看 ' }] }), '[图片] 看');
  assert.equal(textRow({ id: 't', role: 'user', toolResult: true, content: [{ type: 'tool_result', content: 'x' }] }), null, '工具结果不进入搜索索引');
  assert.equal(textRow({ id: 'e', role: 'event', content: [] }), null);
  assert.deepEqual(textRow({ id: 'm', convId: 'c', ts: 5, role: 'assistant', content: [{ type: 'thinking', thinking: '想' }, { type: 'text', text: '答' }] }), { id: 'm', convId: 'c', ts: 5, role: 'assistant', text: '答' });

  assert.deepEqual(parseTerms('  乌龙茶  TEA '), ['乌龙茶', 'tea']);
  const long = '前'.repeat(100) + '关键词' + '后'.repeat(100);
  const sn = snippet(long, ['关键词']);
  assert.ok(sn.startsWith('…') && sn.endsWith('…') && sn.includes('关键词') && sn.length < 130);
  ok('引用标记、文字分段、搜索索引与摘录');
}

// ---- 分多条发送：send_message 的定义、一次响应拆成多条记录 ----
{
  const say = (id, text) => ({ type: 'tool_use', id, name: 'send_message', input: { text } });
  const think = { type: 'thinking', thinking: '想', signature: 's' };
  assert.equal(sentText(say('a', '  你好 ')), '你好');
  assert.equal(sentText(say('a', '   ')), '');
  assert.equal(sentText({ ...say('a', '半截'), _invalid: true }), '', '参数没有收完的调用不算发出');
  assert.equal(sentText({ type: 'tool_use', id: 'b', name: 'send_message', input: {} }), '');
  assert.equal(sentText({ type: 'tool_use', id: 'c', name: 'send_sticker', input: { text: 'x' } }), '');
  assert.equal(sentText({ type: 'text', text: 'x' }), '');

  // 没有 send_message：原样一条
  const plain = [think, { type: 'text', text: '只有一段' }];
  assert.deepEqual(splitBubbles(plain), [plain]);
  // 思考 + 普通文本 + 三条：普通文本和思考在第一条，之后一条消息一条
  assert.deepEqual(splitBubbles([think, { type: 'text', text: '先说' }, { type: 'text', text: '\n\n' }, say('1', ' 一 '), say('2', '二'), say('3', '三')]),
    [[think, { type: 'text', text: '先说' }], [{ type: 'text', text: '一' }], [{ type: 'text', text: '二' }], [{ type: 'text', text: '三' }]]);
  // 开头只有思考：并进第一条消息
  assert.deepEqual(splitBubbles([think, say('1', '一'), say('2', '二')]), [[think, { type: 'text', text: '一' }], [{ type: 'text', text: '二' }]]);
  // 与其他工具、普通文本穿插：顺序不变，其他块留在原位；无效的 send_message 仍是工具调用
  const sticker = { type: 'tool_use', id: 's', name: 'send_sticker', input: { name: '猫' } };
  const empty = say('x', ' ');
  assert.deepEqual(splitBubbles([say('1', '一'), sticker, empty, { type: 'text', text: '中间' }, say('2', '二'), { type: 'text', text: '末尾' }]),
    [[{ type: 'text', text: '一' }], [sticker, empty, { type: 'text', text: '中间' }], [{ type: 'text', text: '二' }], [{ type: 'text', text: '末尾' }]]);
  assert.deepEqual(splitBubbles(null), [[]]);

  // 工具定义：聊天里由开关决定是否提供，用的是聊天的描述；唤醒回合始终提供且只有一份，用唤醒的描述
  const chatDef = () => chatToolDefs().find((t) => t.name === 'send_message');
  const wakeNames = () => wakeToolDefs().map((t) => t.name);
  assert.equal(S.get('chat.multiMessage'), true, '默认开启');
  assert.equal(S.get('chat.replyDelay'), 0, '默认不等待');
  const desc = chatDef().description;
  assert.deepEqual(Object.keys(chatDef()), ['name', 'description', 'input_schema']);
  assert.match(desc, /^向用户发送一条消息：它会作为一条独立的消息（一个气泡）出现在对话中。/);
  assert.match(desc, /普通文本同样会展示给用户/);
  assert.match(desc, /同一次响应里可以并列调用多次/);
  assert.match(desc, /一次响应里调用的工具只有 send_message、send_sticker 时，客户端不会为了返回它们的结果再次调用你，本回合到此结束。/);
  // 把后果写明：模型一次只调用一条、指望下一轮再发下一条时，后面的发不出去（5.18）
  assert.match(desc, /所以要发出多条消息，这些调用要在同一次响应里一并给出；只给出一次时，这次响应之后不会再有机会发后面的几条。$/);
  // 只说明能力与客户端的行为，不说何时该用、该写什么
  for (const banned of ['应该', '请', '建议', '最好', '尽量', '不必', '无需', '适合', '自然', '像', '聊天习惯', '简短', '语气', '角色', '人设', '必须', '务必', '一定', '记得', '不要']) assert.ok(!desc.includes(banned), `send_message 的描述不应包含引导性词语：${banned}`);
  assert.deepEqual(wakeNames().slice(0, 2), ['send_message', 'schedule_wake']);
  assert.equal(wakeNames().filter((x) => x === 'send_message').length, 1);
  assert.equal(wakeToolDefs()[0].description, '向用户发送一条消息。消息会出现在对话中，并在用户设备上触发通知。');
  S.all.chat.multiMessage = false;
  assert.equal(chatDef(), undefined, '关闭后聊天里不提供');
  assert.equal(wakeNames().filter((x) => x === 'send_message').length, 1, '唤醒回合不受开关影响');
  S.all.chat.multiMessage = true;
  assert.ok(isOutputTool('send_message') && isOutputTool('send_sticker'));
  assert.ok(!isOutputTool('save_memory') && !isOutputTool('schedule_wake') && !isOutputTool('没有这个工具'));
  ok('分多条发送：工具定义与开关、一次响应按 send_message 拆成多条记录');
}

// ---- 消息详情里的工具调用记录：模型每一次被调用时用了哪些工具、回合怎么结束 ----
{
  const u = (id, ts, text) => ({ id, ts, role: 'user', content: [{ type: 'text', text }] });
  const a = (id, ts, text, extra = {}) => ({ id, ts, role: 'assistant', stop: 'tool_use', content: text == null ? [] : [{ type: 'text', text }], ...extra });
  const call = (id, text) => ({ id, name: 'send_message', input: { text }, sent: true });
  // 一次响应里调用了三次 send_message：三条消息，不再回调
  let all = [u('u1', 1, '发 1、2、3'),
    a('a1', 2, '1', { more: true, noCallback: true, calls: [call('t1', '1'), call('t2', '2'), call('t3', '3')] }),
    a('a2', 3, '2', { more: true, part: 'a1' }), a('a3', 4, '3', { part: 'a1' }), u('u2', 9, '下一回合')];
  const three = turnLogText(all, 'a3');
  assert.equal(three, [
    '所在回合的模型调用：共 1 次。', '',
    '【第 1 次】结束原因：tool_use · 保存为 3 条消息',
    '工具调用（按顺序，共 3 次）：',
    '[1] send_message\n参数：{"text":"1"}\n结果：已发送。（显示为一条独立的消息）', '',
    '[2] send_message\n参数：{"text":"2"}\n结果：已发送。（显示为一条独立的消息）', '',
    '[3] send_message\n参数：{"text":"3"}\n结果：已发送。（显示为一条独立的消息）',
    '之后没有再次调用模型：这一次只发了消息 / 表情，客户端不为了返回「已发送」再调用一次（设置 → 聊天 → 分多条发送）。回合到此结束。',
  ].join('\n'));
  assert.equal(turnLogText(all, 'a1'), three, '同一次响应的每一条消息看到的是同一份记录');
  // 模型只调用了一次：记录里只有一次调用，并说明回合为什么到此结束
  all = [u('u1', 1, '发 1、2、3'), a('a1', 2, '1', { noCallback: true, calls: [call('t1', '1')] })];
  const once = turnLogText(all, 'a1');
  assert.match(once, /工具调用（按顺序，共 1 次）：\n\[1\] send_message\n参数：\{"text":"1"\}/);
  assert.match(once, /之后没有再次调用模型：这一次只发了消息 \/ 表情/);
  // 这项记录出现之前保存的消息：能确定的如实说明
  all = [u('u1', 1, '发 1、2、3'), a('a1', 2, '1')];
  const old = turnLogText(all, 'a1');
  assert.match(old, /这次响应保存时还没有记下完整的工具调用/);
  assert.match(old, /可以确定：这次响应里模型只调用了一次 send_message（就是这一条消息），没有其他工具调用。\n之后没有再次调用模型/);
  all = [u('u1', 1, 'x'), a('a1', 2, '先说', { more: true }), a('a2', 3, '一', { more: true, part: 'a1' }), a('a3', 4, '二', { part: 'a1' })];
  assert.match(turnLogText(all, 'a2'), /这 3 条消息里，由 send_message 发出的是 2 或 3 条（第一条可能是普通文本）。/);
  // 与其他工具一起用：两次调用，结果取自保存的工具结果；出错的标明
  const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
  all = [u('u1', 1, 'x'),
    a('a1', 2, '我记一下', { more: true, calls: [call('t1', '我记一下'), { id: 't2', name: 'save_memory', input: { content: 'c' } }, { id: 't3', name: 'send_sticker', input: { name: '没有' } }] }),
    { id: 'a2', ts: 3, role: 'assistant', stop: 'tool_use', part: 'a1', content: [use('t2', 'save_memory', { content: 'c' }), use('t3', 'send_sticker', { name: '没有' })] },
    { id: 'r1', ts: 4, role: 'user', toolResult: true, content: [{ type: 'tool_result', tool_use_id: 't2', content: '已保存（id: m1）' }, { type: 'tool_result', tool_use_id: 't3', content: '工具执行失败：没有这张表情', is_error: true }] },
    { id: 'a3', ts: 5, role: 'assistant', stop: 'end_turn', content: [{ type: 'text', text: '好了' }] }];
  const mixed = turnLogText(all, 'a3');
  assert.match(mixed, /^所在回合的模型调用：共 2 次，这条消息出自第 2 次。\n\n【第 1 次】结束原因：tool_use · 保存为 2 条消息\n工具调用（按顺序，共 3 次）：/);
  assert.match(mixed, /\[2\] save_memory\n参数：\{"content":"c"\}\n结果：已保存（id: m1）\n\n\[3\] send_sticker\n参数：\{"name":"没有"\}\n结果（出错）：工具执行失败：没有这张表情\n\n【第 2 次】结束原因：end_turn\n没有调用工具。$/);
  // 更早的消息（没有 calls 字段、工具调用块都还在）：按保存的块列出，不加多余的说明
  all = [u('u1', 1, 'x'), { id: 'a1', ts: 2, role: 'assistant', stop: 'tool_use', content: [use('t9', 'save_memory', { content: 'c' })] },
    { id: 'r1', ts: 3, role: 'user', toolResult: true, content: [{ type: 'tool_result', tool_use_id: 't9', content: '已保存' }] }, a('a2', 4, '好', { stop: 'end_turn' })];
  assert.equal(turnLogText(all, 'a1'), '所在回合的模型调用：共 2 次，这条消息出自第 1 次。\n\n【第 1 次】结束原因：tool_use\n工具调用（按顺序，共 1 次）：\n[1] save_memory\n参数：{"content":"c"}\n结果：已保存\n\n【第 2 次】结束原因：end_turn\n没有调用工具。');
  // 第一条被删掉了；唤醒时发出的消息、用户消息没有这份记录
  all = [u('u1', 1, 'x'), a('a2', 3, '二', { part: 'a1' })];
  assert.match(turnLogText(all, 'a2'), /这次响应的第一条消息已被删除，工具调用记录随它一起删掉了。/);
  assert.equal(turnLogText([u('u1', 1, 'x'), a('p1', 2, '主动', { proactive: true })], 'p1'), '');
  assert.equal(turnLogText([u('u1', 1, 'x')], 'u1'), '');
  ok('消息详情里的工具调用记录：每次调用的名称、参数、结果，回合如何结束；旧消息如实说明');
}

// ---- 设置合并：损坏或类型不符的值被忽略 ----
{
  // replace() 会写库；这里只验证合并结果，写库失败可以忽略
  await S.replace({ context: null, api: { maxTokens: '32000', model: 123, models: 'x', key: 'k' }, proactive: { enabled: 'yes', dailyCap: 5 }, extra: { a: 1 } }).catch(() => {});
  assert.equal(S.get('context.time'), true, 'null 不能覆盖整个分组');
  assert.equal(S.get('api.maxTokens'), 32000);
  assert.equal(S.get('api.model'), 'claude-opus-5-5', '类型不符的值保留默认');
  assert.deepEqual(S.get('api.models'), []);
  assert.equal(S.get('api.key'), 'k');
  assert.equal(S.get('proactive.enabled'), false);
  assert.equal(S.get('proactive.dailyCap'), 5);
  await S.replace({}).catch(() => {});
  assert.equal(S.get('systemPrompt'), '');
  ok('设置合并对损坏数据有防护；System Prompt 默认为空');
}

// ---- TTS 文本清理 ----
{
  assert.equal(speakable('# 标题\n**你好**，看 `code` 和 [链接](https://a.b)\n```js\nx()\n```\n结束'), '标题\n你好，看 code 和 链接\n \n结束');
  ok('朗读文本去除 Markdown 记号与代码块');
}

// ---- Notion 风格 Markdown：解析、原文位置、定点替换的范围 ----
{
  const { parseBlocks, parseInline, inlineText, uniqueSpan, safeHref, pageIdFromUrl } = await import('../js/notion-md.js');
  const md = [
    '我今天<b>很高兴</b>。', '', '<p />', '', '# 今天', '',
    '- 一', '\t- 二 **粗** `c<d`', '- [x] 完成', '1. 第一', '',
    '> 引用', '> 第二行', '', '```javascript', 'const a = 1;', '```', '',
    '<callout icon="💡" color="yellow_bg">', '提示的标题', '', '- 子项', '</callout>', '',
    '| a | b |', '|---|---|', '| 1 | 2 |', '',
    '<page url="https://www.notion.so/x-0123456789abcdef0123456789abcdef">子页</page>', '',
    '<table-of-contents />', '', '---', '', '重复', '', '重复',
  ].join('\n');
  const bs = parseBlocks(md);
  assert.deepEqual(bs.map((b) => b.type), ['p', 'empty', 'h', 'li', 'li', 'li', 'li', 'quote', 'code', 'box', 'table', 'leaf', 'leaf', 'hr', 'p', 'p']);
  // 每个块的位置都能从原文里逐字取回
  const src = (b) => md.slice(b.s, b.e);
  assert.equal(src(bs[0]), '我今天<b>很高兴</b>。');
  assert.equal(src(bs[2]), '# 今天');
  assert.equal(src(bs[4]), '- 二 **粗** `c<d`', '嵌套的列表项不带缩进');
  assert.deepEqual([bs[3].depth, bs[4].depth, bs[5].depth], [0, 1, 0]);
  assert.deepEqual([bs[5].checked, bs[6].ordered, bs[6].num], [true, true, 1]);
  assert.equal(src(bs[7]), '> 引用\n> 第二行');
  assert.deepEqual([bs[8].lang, bs[8].code], ['javascript', 'const a = 1;']);
  assert.equal(src(bs[8]), '```javascript\nconst a = 1;\n```');
  assert.deepEqual([bs[9].tag, bs[9].attrs.icon, bs[9].children.map(src)], ['callout', '💡', ['提示的标题', '- 子项']]);
  assert.deepEqual(bs[10].rows.map((r) => r.map(inlineText)), [['a', 'b'], ['1', '2']]);
  assert.deepEqual([bs[11].tag, bs[11].text, pageIdFromUrl(bs[11].attrs.url)], ['page', '子页', '0123456789abcdef0123456789abcdef']);
  // 行内：Notion 的标签与常规 Markdown 都认；认不出的标签按原文保留
  assert.deepEqual(parseInline('a<b>粗<i>斜</i></b> <code>x<y</code> <span color="red">红</span>'),
    ['a', { t: 'b', c: ['粗', { t: 'i', c: ['斜'] }] }, ' ', { t: 'code', c: ['x<y'] }, ' ', { t: 'span', color: 'red', c: ['红'] }]);
  assert.deepEqual(parseInline('**粗** *斜* ~~删~~ `码` [链](https://a.b/c_(d)) \\*不是斜体\\*'),
    [{ t: 'b', c: ['粗'] }, ' ', { t: 'i', c: ['斜'] }, ' ', { t: 's', c: ['删'] }, ' ', { t: 'code', c: ['码'] }, ' ', { t: 'a', href: 'https://a.b/c_(d)', c: ['链'] }, ' *不是斜体*']);
  assert.deepEqual(parseInline('<script>alert(1)</script><img src=x onerror=alert(1)>'), ['<script>alert(1)</script><img src=x onerror=alert(1)>']);
  assert.equal(parseInline('[x](javascript:alert(1))')[0].href, '', '不安全的链接不可点击');
  assert.deepEqual([safeHref('https://a.b'), safeHref('mailto:a@b.c'), safeHref('data:text/html,x'), safeHref(' JavaScript:1')], ['https://a.b', 'mailto:a@b.c', '', '']);
  assert.equal(inlineText(parseInline('花了 $5 和 $10，a_b_c，2 * 3 * 4')), '花了 $5 和 $10，a_b_c，2 * 3 * 4', '普通文字不被当成格式');
  assert.equal(inlineText(parseInline('&lt;tag&gt; &amp; 第一行<br>第二行')), '<tag> & 第一行\n第二行');
  // 未闭合的标签、未闭合的代码块不会丢内容
  assert.equal(parseBlocks('<callout>\n没有结束标签')[0].type, 'p');
  assert.equal(parseBlocks('```\n没有结束')[0].code, '没有结束');
  // 定点替换的范围：片段唯一时就是它自己；不唯一时带上相邻的行，直到唯一
  const first = bs.at(-2);
  const last = bs.at(-1);
  assert.deepEqual(uniqueSpan(md, bs[0].s, bs[0].e), { s: bs[0].s, e: bs[0].e });
  assert.equal(md.slice(...Object.values(uniqueSpan(md, last.s, last.e))), '重复\n\n重复');
  assert.equal(md.slice(...Object.values(uniqueSpan(md, first.s, first.e))), '重复\n\n重复');
  const three = '甲\n\n同\n\n同\n\n同';
  for (const at of [3, 6, 9]) {
    const sp = uniqueSpan(three, at, at + 1);
    const old = three.slice(sp.s, sp.e);
    assert.equal(three.split(old).length, 2, 'old_text 在全文中只出现一次');
    assert.equal(three.replace(old, three.slice(sp.s, at) + '改' + three.slice(at + 1, sp.e)), three.slice(0, at) + '改' + three.slice(at + 1));
  }
  ok('Notion 风格 Markdown：块与原文位置、行内标记、不执行任何标签、定点替换的唯一范围');
}

// ---- 模型读过的 Notion 页面：保存规则 ----
{
  const { applyNotionResult, refreshNotionRead, mergeNotionRead, pruneNotionRead, notionReadBlock, withNotionRead } = await import('../js/wake-core.js');
  const pg = (id, title, edited = 100) => ({ id, title, edited });
  const o = (now, cap = 20000) => ({ now, cap });
  const long = 'x'.repeat(12000);
  let pages = [];
  // 分段读取：只保存读到的开头，接着读则拼上
  pages = applyNotionResult(pages, 'notion_read', { page_id: 'a' }, { page: pg('a', '甲'), markdown: long, range: [0, 6000] }, o(1));
  assert.deepEqual([pages[0].text.length, pages[0].total, pages[0].at], [6000, 12000, 1]);
  pages = applyNotionResult(pages, 'notion_read', { page_id: 'a', offset: 6000 }, { page: pg('a', '甲'), markdown: long, range: [6000, 12000] }, o(2));
  assert.deepEqual([pages.length, pages[0].text.length, pages[0].at], [1, 12000, 2]);
  // 页面没变时重读开头，不丢掉已经读到的后半部分；从中间开始读而没有开头时不保存
  assert.equal(applyNotionResult(pages, 'notion_read', {}, { page: pg('a', '甲'), markdown: long, range: [0, 6000] }, o(3))[0].text.length, 12000);
  assert.equal(applyNotionResult([], 'notion_read', {}, { page: pg('z', '乙'), markdown: long, range: [6000, 12000] }, o(3)).length, 0);
  // 新建的页面视为读过；追加 / 修改只更新已有的副本，没读过的页面不因写入而加入
  pages = applyNotionResult(pages, 'notion_create', {}, { page: pg('b', '乙'), markdown: '我写的。' }, o(4));
  const same = applyNotionResult(pages, 'notion_append', {}, { page: pg('c', '丙'), markdown: '没读过的全文' }, o(5));
  assert.equal(same, pages, '没有变化时返回原数组');
  pages = applyNotionResult(pages, 'notion_append', {}, { page: pg('b', '乙'), markdown: '我写的。\n\n又一句。' }, o(6));
  assert.deepEqual(pages.map((x) => [x.id, x.text.length, x.total, x.at]), [['a', 12000, 12000, 2], ['b', 10, 10, 6]]);
  pages = applyNotionResult(pages, 'notion_edit', { title: '乙二' }, { page: pg('b', '乙二') }, o(7));
  assert.deepEqual([pages[1].title, pages[1].text, pages[1].at], ['乙二', '我写的。\n\n又一句。', 6], '只改标题不改内容的时间');
  // 只读了开头的页面被改动后，仍然只保留同样长度的开头
  let part = applyNotionResult([], 'notion_read', {}, { page: pg('d', '丁'), markdown: long, range: [0, 6000] }, o(1));
  part = applyNotionResult(part, 'notion_append', {}, { page: pg('d', '丁'), markdown: long + '\n\n尾巴' }, o(2));
  assert.deepEqual([part[0].text.length, part[0].total], [6000, 12004]);
  // 用户在 Notion App 里打开：只刷新已有的副本
  assert.equal(refreshNotionRead(pages, pg('q', '没读过'), '全文', o(8)), pages);
  assert.equal(refreshNotionRead(pages, pg('b', '乙二'), '我写的。\n\n又一句。', o(8)), pages, '内容没变时不动');
  const fresh = refreshNotionRead(pages, pg('b', '乙二', 500), '用户改过的全文', o(8));
  assert.deepEqual([fresh.at(-1).text, fresh.at(-1).edited, fresh.at(-1).at], ['用户改过的全文', 500, 8]);
  // 删除、读取时发现页面不在了：移除
  assert.deepEqual(applyNotionResult(pages, 'notion_delete', {}, { page: pg('b', '乙二') }, o(9)).map((x) => x.id), ['a']);
  assert.deepEqual(applyNotionResult(pages, 'notion_read', { page_id: 'A' }, { is_error: true, content: '这个页面已在回收站中' }, o(9)).map((x) => x.id), ['b']);
  assert.equal(applyNotionResult(pages, 'notion_read', { page_id: 'a' }, { is_error: true, content: 'Notion 请求过于频繁，请稍后再试' }, o(9)), pages, '临时性的错误不移除');
  // 长度上限：最近的优先；放不下的整页只留引用；单独一页超过上限时只留开头
  const capped = pruneNotionRead([{ id: 'a', title: '甲', edited: 1, at: 1, text: 'x'.repeat(3000), total: 3000 }, { id: 'b', title: '乙', edited: 1, at: 2, text: 'y'.repeat(3000), total: 3000 }, { id: 'c', title: '丙', edited: 1, at: 3, text: 'z'.repeat(3000), total: 3000 }], 7000);
  assert.deepEqual(capped.map((x) => [x.id, x.text.length, !!x.dropped]), [['a', 0, true], ['b', 3000, false], ['c', 3000, false]]);
  assert.deepEqual(pruneNotionRead([{ id: 'a', title: '甲', edited: 1, at: 1, text: 'x'.repeat(9000), total: 9000 }], 5000).map((x) => [x.text.length, x.total]), [[5000, 9000]]);
  // 合并：同一页以时间较新的为准；移除的一并移除
  const merged = mergeNotionRead(pages, [{ id: 'a', title: '甲', edited: 1, at: 1, text: '旧', total: 1 }, { id: 'e', title: '戊', edited: 1, at: 9, text: '新', total: 1 }], ['b'], 20000);
  assert.deepEqual(merged.map((x) => [x.id, x.text.length]), [['a', 12000], ['e', 1]]);
  // system 里的块：放在最后；没有条目时不加
  assert.equal(notionReadBlock([], 'UTC'), '');
  assert.equal(withNotionRead('前文', ''), '前文');
  const block = notionReadBlock(capped, 'Asia/Shanghai');
  assert.match(block, /^<notion_pages_read>\n以下是 Notion 随笔库中你此前读取过或新建过的页面/);
  assert.match(block, /以下页面此前也读取过，因长度上限没有附上原文：\n- 甲（id: a，1970-01-01 08:00 星期四）\n<\/notion_pages_read>$/);
  assert.equal(withNotionRead('前文', block), '前文\n\n' + block);
  assert.equal(withNotionRead(undefined, block), block);
  ok('已读的 Notion 页面：分段读取、写入后更新、刷新、移除、长度上限、合并与 system 中的格式');
}

// ---- 缓存断点的时长 ----
{
  const { cacheMark, buildParams } = await import('../js/anthropic.js');
  assert.deepEqual(cacheMark(), { type: 'ephemeral' });
  assert.deepEqual(cacheMark(true), { type: 'ephemeral', ttl: '1h' });
  assert.deepEqual(buildParams({}).params.cache_control, { type: 'ephemeral' }, '默认 5 分钟');
  assert.deepEqual(buildParams({ longCache: true }).params.cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.ok(!('cache_control' in buildParams({ utility: true, longCache: true }).params), '一次性调用不带缓存');
  // 1 小时写入的价格是输入价的 2 倍，5 分钟是 1.25 倍
  const cost = (o) => entryCost({ model: 'claude-opus-4-6', big: false, in: 0, out: 0, cr: 0, cw5: 0, cw1: 0, ws: 0, ...o });
  assert.ok(Math.abs(cost({ cw5: 1e6 }) - 6.25) < 1e-9 && Math.abs(cost({ cw1: 1e6 }) - 10) < 1e-9 && Math.abs(cost({ cr: 1e6 }) - 0.5) < 1e-9);
  ok('缓存断点：默认 5 分钟，可选 1 小时；两种写入各按自己的价格估算');
}

// ---- 带密钥的地址只允许 HTTPS ----
{
  const { secureUrl } = await import('../js/settings.js');
  assert.equal(secureUrl('https://api.anthropic.com/'), 'https://api.anthropic.com');
  assert.equal(secureUrl('  https://ivie.example.workers.dev//  '), 'https://ivie.example.workers.dev');
  assert.equal(secureUrl('https://relay.example/v1'), 'https://relay.example/v1');
  // 本机回环地址可以用 http（本地调试）
  assert.equal(secureUrl('http://localhost:8787'), 'http://localhost:8787');
  assert.equal(secureUrl('http://127.0.0.1:8081/'), 'http://127.0.0.1:8081');
  for (const bad of ['http://example.com', 'http://192.168.1.5:8080', 'http://127.0.0.1.example.com', 'http://localhost.example.com', 'ws://localhost:1', 'ftp://example.com', 'javascript:alert(1)', 'example.com', '', null]) {
    assert.throws(() => secureUrl(bad, 'API 地址'), /^Error: API 地址(必须以 https:\/\/ 开头|不是有效的网址)/, String(bad));
  }
  ok('带密钥的地址只允许 HTTPS，本机回环地址除外');
}

// ---- 用量条目与费用估算 ----
{
  const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}：${a} ≠ ${b}`);
  // 一次响应 → 一个条目：缓存写入按时长分开，联网搜索记次数
  const e = usageEntry({ model: 'claude-opus-5-5', usage: {
    input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 20000, cache_creation_input_tokens: 3000,
    cache_creation: { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: 1000 }, server_tool_use: { web_search_requests: 2 },
  } });
  assert.deepEqual(e, { model: 'claude-opus-5-5', big: false, in: 1000, out: 500, cr: 20000, cw5: 2000, cw1: 1000, ws: 2 });
  // Opus 5.5：输入 4、输出 20、缓存读取 0.20、5 分钟写入 5、1 小时写入 8（美元 / 百万）；搜索每次 0.01
  close(entryCost(e), (1000 * 4 + 500 * 20 + 20000 * 0.2 + 2000 * 5 + 1000 * 8) / 1e6 + 0.02, 'Opus 5.5 的费用');
  // 没有按时长的细分时，缓存写入全部算作 5 分钟
  assert.equal(usageEntry({ model: 'm', usage: { cache_creation_input_tokens: 700 } }).cw5, 700);
  // 这次请求用的是 1 小时缓存、而响应里没有细分：全部算作 1 小时的写入（更贵的那个价格），不低估
  const pick = (e) => [e.cw5, e.cw1];
  assert.deepEqual(pick(usageEntry({ model: 'm', usage: { cache_creation_input_tokens: 700 } }, { long: true })), [0, 700]);
  assert.deepEqual(pick(usageEntry({ model: 'm', usage: { cache_creation_input_tokens: 700, cache_creation: null } }, { long: true })), [0, 700]);
  // 细分不完整：没有归属的部分按这次请求的缓存时长归类；写入总量始终等于 cache_creation_input_tokens
  assert.deepEqual(pick(usageEntry({ model: 'm', usage: { cache_creation_input_tokens: 700, cache_creation: { ephemeral_1h_input_tokens: 500 } } }, { long: true })), [0, 700]);
  assert.deepEqual(pick(usageEntry({ model: 'm', usage: { cache_creation_input_tokens: 700, cache_creation: { ephemeral_5m_input_tokens: 100 } } }, { long: true })), [100, 600]);
  assert.deepEqual(pick(usageEntry({ model: 'm', usage: { cache_creation_input_tokens: 700, cache_creation: { ephemeral_5m_input_tokens: 100 } } })), [700, 0]);
  // 细分完整时以它为准，与请求用的时长无关（例如联网搜索自动插入的 5 分钟写入）
  assert.deepEqual(pick(usageEntry({ model: 'm', usage: { cache_creation_input_tokens: 700, cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 500 } } }, { long: true })), [200, 500]);
  assert.deepEqual(pick(usageEntry({ model: 'm', usage: { cache_creation_input_tokens: 700, cache_creation: { ephemeral_5m_input_tokens: 700, ephemeral_1h_input_tokens: 0 } } }, { long: true })), [700, 0]);
  // 只有细分、没有总量时也不丢
  assert.deepEqual(pick(usageEntry({ model: 'm', usage: { cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 2 } } })), [1, 2]);
  assert.equal(usageEntry({ model: 'm' }), null);
  assert.equal(usageEntry({ model: 'm', usage: null }), null);
  // 各模型的价格（与官方定价页逐项核对过的几个代表）
  const one = (model, big = false) => entryCost({ model, big, in: 1e6, out: 1e6, cr: 1e6, cw5: 1e6, cw1: 1e6, ws: 0 });
  close(one('claude-fable-5-2'), 8 + 40 + 0.2 + 10 + 16, 'Fable 5.2');
  close(one('claude-mythos-5-1'), 10 + 50 + 0.25 + 12.5 + 20, 'Mythos 5.1');
  close(one('claude-fable-5'), 10 + 50 + 1 + 12.5 + 20, 'Fable 5');
  close(one('claude-opus-5'), 5 + 25 + 0.5 + 6.25 + 10, 'Opus 5');
  close(one('claude-opus-4-1-20250805'), 15 + 75 + 1.5 + 18.75 + 30, 'Opus 4.1（带日期后缀）');
  close(one('claude-sonnet-5-5'), 2 + 10 + 0.1 + 2.5 + 4, 'Sonnet 5.5');
  close(one('claude-sonnet-5'), 2 + 10 + 0.2 + 2.5 + 4, 'Sonnet 5');
  close(one('claude-sonnet-4-6'), 3 + 15 + 0.3 + 3.75 + 6, 'Sonnet 4.6');
  close(one('claude-haiku-4-5-20251001'), 1 + 5 + 0.1 + 1.25 + 2, 'Haiku 4.5');
  // Haiku 5.5：提示词超过 10 万 token 的请求按第二档
  close(one('claude-haiku-5-5'), 0.1 + 0.5 + 0.01 + 0.125 + 0.2, 'Haiku 5.5');
  close(one('claude-haiku-5-5', true), 0.5 + 2.5 + 0.05 + 0.625 + 1, 'Haiku 5.5（长提示词）');
  close(one('claude-opus-5-5', true), one('claude-opus-5-5'), '其他模型没有第二档');
  assert.equal(usageEntry({ model: 'claude-haiku-5-5', usage: { input_tokens: 500, cache_read_input_tokens: 99600 } }).big, true, '提示词长度包含缓存读取与写入');
  assert.equal(usageEntry({ model: 'claude-haiku-5-5', usage: { input_tokens: 400, cache_read_input_tokens: 99600 } }).big, false);
  // 没有收录的模型不估价（不按相近的模型猜）
  assert.equal(one('claude-fable-5-3'), null);
  assert.equal(one('some-other-model'), null);
  assert.equal(one(''), null);
  // 合并：模型与档位都相同的合成一行
  const list = [];
  addUsageEntry(list, { model: 'a', big: false, in: 1, out: 2, cr: 3, cw5: 4, cw1: 5, ws: 6 });
  addUsageEntry(list, { model: 'a', big: false, in: 10, out: 20, cr: 30, cw5: 40, cw1: 50, ws: 60 });
  addUsageEntry(list, { model: 'a', big: true, in: 1, out: 0, cr: 0, cw5: 0, cw1: 0, ws: 0 });
  addUsageEntry(list, { model: 'b', big: false, in: 7, out: 0, cr: 0, cw5: 0, cw1: 0, ws: 0 });
  addUsageEntry(list, null);
  assert.deepEqual(list.map((x) => [x.model, x.big, x.in, x.ws]), [['a', false, 11, 66], ['a', true, 1, 0], ['b', false, 7, 0]]);
  // 唤醒的工具循环按实际应答的模型分开给出用量
  const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
  const replies = [
    { model: 'claude-opus-5-5', stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 20 }, content: [use('u1', 'send_message', { text: '一' })] },
    { model: 'claude-opus-5', stop_reason: 'tool_use', usage: { input_tokens: 40, output_tokens: 10 }, content: [use('u2', 'send_message', { text: '二' })] },
    { model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 1 }, content: [] },
  ];
  const r = await runWakeLoop({ messages: [], call: async () => replies.shift(), exec: async () => ({ content: '' }), tz: 'UTC', minMinutes: 5 });
  assert.deepEqual(r.usageList.map((x) => [x.model, x.in, x.out]), [['claude-opus-5-5', 105, 21], ['claude-opus-5', 40, 10]]);
  ok('用量条目：整理、按模型合并、各模型的价格与 Haiku 5.5 的两档');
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
  // 构建号与缓存名一致：发布时两处一起递增，客户端据此发现新版本
  const { BUILD } = await import('../js/version.js');
  assert.match(sw, new RegExp(`const CACHE = 'ivie-v${BUILD}';`), 'js/version.js 的 BUILD 应与 sw.js 的缓存名一致');
  for (const f of listed) if (f.includes('.')) await readFile(new URL('../' + f, import.meta.url));
  ok('Service Worker 预缓存清单与实际文件一致');
}

console.log(`\nunit: ${n} 项全部通过`);
