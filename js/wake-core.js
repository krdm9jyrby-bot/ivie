// 时间格式化与定时唤醒的纯函数。客户端与唤醒服务（server/worker.js 直接 import 本文件）共用，
// 保证本机唤醒和后台唤醒的行为一致。这里不能依赖 DOM、IndexedDB 或任何只在一侧存在的东西。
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

// 写入历史的唤醒事件标记（客观记录：时间、结果，以及这次唤醒里调用过的其他工具）
function eventTag({ ts, tz, outcome, note, tools }) {
  const n = note ? ` note="${escAttr(note)}"` : '';
  const t = tools && tools.length ? ` tools="${escAttr(tools.join(','))}"` : '';
  return `<system_event type="scheduled_wake" time="${fmtTime(ts, tz)}"${n} outcome="${outcome}"${t}/>`;
}

// ---------- Token 用量：API 每次调用返回的数字，原样累加 ----------
// 输入（没有命中缓存、也没有写入缓存的部分）、输出、缓存读取、缓存写入；calls 是合计了几次调用。
const USAGE_KEYS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];

function addUsage(total, u) {
  if (!u || typeof u !== 'object') return total || null;
  const t = total ? { ...total } : { calls: 0 };
  for (const k of USAGE_KEYS) t[k] = (t[k] || 0) + (Number(u[k]) || 0);
  t.calls = (t.calls || 0) + (Number(u.calls) || 1);
  return t;
}

function usageText(u) {
  if (!u) return '';
  const n = (k) => (Number(u[k]) || 0).toLocaleString('en-US');
  return `输入 ${n('input_tokens')} · 输出 ${n('output_tokens')} · 缓存读取 ${n('cache_read_input_tokens')} · 缓存写入 ${n('cache_creation_input_tokens')}` + (u.calls > 1 ? `（${u.calls} 次调用合计）` : '');
}

// ---------- 用量条目：把一次 API 响应的 usage 整理成记账用的一行（「用量」App 用；客户端与唤醒服务共用） ----------
// { model, big, cont, in, out, cr, cw5, cw1, ws, n }：
//   cont   这次调用是不是「工具续轮」：同一个回合（或同一次唤醒）里第一次调用之后的调用，也就是把工具结果交回去的那些
//   n      调用次数（一次响应记 1）
//   model  实际应答的模型（响应里的 model）
//   big    这次请求的提示词（输入 + 缓存读取 + 缓存写入）超过 10 万 token。个别模型对这样的请求另有价格，只能按请求记下来
//   in / out / cr  输入、输出、缓存读取；cw5 / cw1  5 分钟 / 1 小时的缓存写入；ws  联网搜索次数
const USAGE_FIELDS = ['in', 'out', 'cr', 'cw5', 'cw1', 'ws', 'n'];

// long：这次请求用的是 1 小时的缓存。响应里按时长的细分（usage.cache_creation）不完整或缺失时，
//       没有归属的写入量据此算作 1 小时的（否则算 5 分钟的）——1 小时的写入更贵，不能按便宜的价格低估。
function usageEntry(msg, { long = false, cont = false } = {}) {
  const u = msg && msg.usage;
  if (!u || typeof u !== 'object') return null;
  const n = (v) => Math.max(0, Number(v) || 0);
  const cc = (u.cache_creation && typeof u.cache_creation === 'object') ? u.cache_creation : {};
  let cw5 = n(cc.ephemeral_5m_input_tokens);
  let cw1 = n(cc.ephemeral_1h_input_tokens);
  // 写入总量以 cache_creation_input_tokens 为准；细分加起来不够的部分，按这次请求实际使用的缓存时长归类
  const rest = Math.max(0, n(u.cache_creation_input_tokens) - cw5 - cw1);
  if (long) cw1 += rest; else cw5 += rest;
  const e = {
    model: String(msg.model || ''), big: false, cont: !!cont,
    in: n(u.input_tokens), out: n(u.output_tokens), cr: n(u.cache_read_input_tokens), cw5, cw1,
    ws: n(u.server_tool_use && u.server_tool_use.web_search_requests),
    n: 1,
  };
  e.big = e.in + e.cr + e.cw5 + e.cw1 > 100000;
  return e;
}

// 把一个条目并进列表：模型、big、首轮 / 续轮都相同的合成一行
// （没有 cont 的是更新之前的唤醒服务给出的条目：不知道是首轮还是续轮，单独成行）
function addUsageEntry(list, e) {
  if (!e) return list;
  const hit = list.find((x) => x.model === e.model && !!x.big === !!e.big && x.cont === e.cont);
  if (!hit) { list.push({ ...e }); return list; }
  for (const k of USAGE_FIELDS) hit[k] = (Number(hit[k]) || 0) + (Number(e[k]) || 0);
  return list;
}

// 一次唤醒里最多调用模型多少次（每次可以使用多个工具）
const WAKE_MAX_STEPS = 6;
// 这三个工具的效果直接体现在唤醒的结果里（发出的内容、下一次预约），不另外记入事件标记
const WAKE_OUTPUT_TOOLS = ['send_message', 'schedule_wake', 'send_sticker'];

// 唤醒时发给模型的通知。只包含事实与可用操作的说明：既不要求发送，也不暗示保持沉默。
// pending：本次唤醒之外仍然有效的预约（仅手动触发时可能存在）；defaultMinutes：客户端的默认唤醒间隔；
// tools：本回合提供的工具名称；maxSteps：本回合最多调用模型几轮。
// mind：念头池当前的状态块（见 mindBlock；没有开启或没有内容时为空）。
// send_message 成功时交回给模型的结果（聊天与唤醒相同）。工具调用之后怎么结束回合由 system 里的全局说明交代（context.js 的 TOOL_END_NOTE）。
// 收到后模型可以接着调用工具、补充新内容，或以空文本结束回合：空的回复不显示，之后的请求里也会被略过（context.js 的 mergeAdjacent）
const MESSAGE_SENT = '已发送。';

function wakeNotice({ now, tz, lastMessageAt, job, pending, defaultMinutes, tools, maxSteps = WAKE_MAX_STEPS, mind = '' }) {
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
  if (mind) lines.push(mind);
  const names = Array.isArray(tools) ? tools : [];
  const ops = ['send_message 向用户发送消息并触发通知', 'schedule_wake 预约下一次唤醒'];
  if (names.includes('send_sticker')) ops.push('send_sticker 向用户发送一张表情');
  const rest = names.filter((x) => !WAKE_OUTPUT_TOOLS.includes(x));
  if (rest.length) ops.push(`其余工具（${rest.join('、')}）与普通对话中相同`);
  // 只调用了这几个工具的一轮之后不再调用模型（见 runWakeLoop）：这是模型安排步骤需要知道的事实
  const quiet = WAKE_OUTPUT_TOOLS.filter((x) => x !== 'send_sticker' || names.includes('send_sticker'));
  lines.push(`这不是用户发来的消息，本回合的普通文本不会展示给用户。可用的操作：${ops.join('；')}。本回合最多 ${maxSteps} 轮：每一轮可以使用多个工具并在下一轮看到结果，最后一轮的工具仍会执行。一轮里调用的工具只有 ${quiet.join('、')} 且都成功时，本回合到此结束；其中任一调用带 continue: true 时进入下一轮。是否使用、如何使用由你决定。`);
  lines.push('</system_event>');
  return lines.join('\n');
}

// 唤醒回合的工具循环（本机唤醒与唤醒服务共用）。
//   call(messages)  调用一次模型，返回 API 的响应消息
//   exec(use)       执行 send_message / schedule_wake 之外的工具，返回 { content, is_error?, meta? }
//   live(content)   可选：把响应内容整理成可以原样回传的形式（thinking 块必须保留）
// 返回 { outputs, next, note, tools, calls, usage, steps, error }：
//   outputs  按顺序要展示给用户的内容：{ type: 'text', text } 或 { type: 'sticker', name, id, stickerId }
//   next     模型预约的下一次唤醒 { minutes, note }，没有预约则为 null
//   note     模型没有发送给用户的普通文本
//   tools    调用过的其他工具的名称（去重，按首次调用的顺序）
//   usage    各轮调用的 Token 用量合计（API 返回的数字）
//   usageList 同样的用量，按实际应答的模型、首轮 / 工具续轮分开（见 usageEntry），用于按模型的价格估算费用
//   calls   完整的工具调用记录，按调用顺序：{ name, input, result, is_error? }（只留给用户和模型事后查看，不进入上下文）
//   rounds  逐轮记录：每一轮 API 返回的普通文本与思考摘要（见 roundOf；只留给用户在事件详情里查看，不进入上下文）
// 一轮里只调用了 send_message / schedule_wake / send_sticker 且都成功时到此结束，不再调用模型；其中任一调用带 continue: true 时照常继续。
// 第一次调用就失败时直接抛出（什么都还没发生，可以整体重试）；
// 之后的调用失败时停止并在 error 里说明，此前已经产生的结果照常返回（不能重试，否则会重复写入）。
// 一轮响应的记录：{ thinking, text, thought, tools, partial? }
//   thinking  思考摘要（API 返回的思考块里的文字，按顺序）；text  普通文本（文字块，按顺序）
//   thought   这一轮有思考块（即使其中没有文字——思考摘要没有返回，和根本没有思考是两回事）
//   tools     这一轮调用的工具名称（按顺序，对应 calls 里接下来的若干条）
//   partial   这一轮中途中断，记下的只是已经收到的部分（其中的工具调用没有执行）
function roundOf(content, { partial = false } = {}) {
  const r = { thinking: [], text: [], thought: false, tools: [] };
  for (const b of Array.isArray(content) ? content : []) {
    if (!b) continue;
    if (b.type === 'text') { if (b.text && b.text.trim()) r.text.push(b.text.trim()); }
    else if (b.type === 'thinking' || b.type === 'redacted_thinking') { r.thought = true; if (b.thinking && String(b.thinking).trim()) r.thinking.push(String(b.thinking).trim()); }
    else if (b.type === 'tool_use' && !partial) r.tools.push(String(b.name || ''));
  }
  if (partial) r.partial = true;
  return r;
}

async function runWakeLoop({ messages, call, exec, tz, minMinutes, maxSteps = WAKE_MAX_STEPS, live, deadline }) {
  const msgs = messages.slice();
  const out = { outputs: [], next: null, note: '', tools: [], calls: [], rounds: [], usage: null, usageList: [], steps: 0, error: '' };
  const notes = [];
  for (let step = 0; step < maxSteps; step++) {
    if (deadline && Date.now() > deadline) break;
    let msg;
    try {
      msg = await call(msgs);
    } catch (e) {
      if (!out.steps) throw e;
      out.error = String((e && e.message) || e).slice(0, 300);
      // 流式响应中途断开时，已经收到的部分也记下来（只进逐轮记录，标明是中断的）
      if (e && e.partial && Array.isArray(e.partial.content)) out.rounds.push(roundOf(e.partial.content, { partial: true }));
      break;
    }
    out.steps++;
    out.usage = addUsage(out.usage, msg && msg.usage);
    addUsageEntry(out.usageList, usageEntry(msg, { cont: out.steps > 1 })); // 第一轮是首轮，之后的都是工具续轮
    const content = Array.isArray(msg && msg.content) ? msg.content : [];
    const round = roundOf(content);
    out.rounds.push(round);
    notes.push(...round.text);
    const uses = content.filter((b) => b && b.type === 'tool_use');
    if (!uses.length) break;
    const results = [];
    for (const u of uses) {
      const input = u.input || {};
      let r;
      if (u._invalid) {
        r = { content: '工具参数不是合法的 JSON', is_error: true };
      } else if (u.name === 'send_message') {
        const text = typeof input.text === 'string' ? input.text.trim() : '';
        if (text) { out.outputs.push({ type: 'text', text }); r = { content: MESSAGE_SENT }; } else r = { content: 'text 为空，没有发送。', is_error: true };
      } else if (u.name === 'schedule_wake') {
        const m = Number(input.delay_minutes);
        if (input.delay_minutes != null && Number.isFinite(m)) {
          out.next = { minutes: m, note: typeof input.note === 'string' ? input.note.slice(0, 500) : '' };
          r = { content: `已预约：将在 ${fmtTime(Date.now() + Math.round(clampMinutes(m, minMinutes) * 60000), tz)} 唤醒。` };
        } else r = { content: 'delay_minutes 不是有效的数字', is_error: true };
      } else {
        if (u.name !== 'send_sticker' && !out.tools.includes(u.name)) out.tools.push(u.name);
        try {
          r = (await exec(u)) || { content: '' };
        } catch (e) {
          r = { content: '工具执行失败：' + String((e && e.message) || e), is_error: true };
        }
        if (u.name === 'send_sticker' && !r.is_error) {
          out.outputs.push({ type: 'sticker', name: String((r.meta && r.meta.name) || input.name || ''), id: u.id, stickerId: (r.meta && r.meta.stickerId) || '' });
        }
      }
      results.push({ type: 'tool_result', tool_use_id: u.id, content: r.content, ...(r.is_error ? { is_error: true } : {}) });
      out.calls.push({ name: u.name, input, result: toolResultText(r.content), ...(r.is_error ? { is_error: true } : {}) });
    }
    if (msg.stop_reason !== 'tool_use') break;
    // 这一轮只调用了发消息 / 预约 / 发表情且都成功：结果只有「已发送」「已预约」，不为了把它们交回去再调用一次模型。
    // 其中任一调用带 continue: true 时照常进入下一轮（由模型自己提出）。
    if (uses.every((u) => WAKE_OUTPUT_TOOLS.includes(u.name)) && results.every((r) => !r.is_error) && !uses.some((u) => u.input && u.input.continue === true)) break;
    msgs.push({ role: 'assistant', content: live ? live(content) : content }, { role: 'user', content: results });
  }
  out.note = notes.join('\n');
  return out;
}

// ---------- 唤醒日志：每次唤醒的完整记录，供用户在事件详情里查看、供模型用 read_wake_log 查询 ----------
// 条目：{ id, ts, by, scheduledNote, outcome, note, next, error, calls }。不会自动进入上下文。

// 工具结果的文字形式（图片不保存，只留占位）
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  return content.map((b) => (b && b.type === 'text' ? b.text : b && b.type === 'image' ? '[图片]' : `[${(b && b.type) || '未知内容'}]`)).join('\n');
}

// 逐轮记录的文字形式（事件详情用）。每一轮都写明思考摘要与普通文本；没有返回时明确标注，
// 这样「模型没有生成」和「记录没有保存」（整段逐轮记录缺失）不会混在一起。
function wakeRoundsText(rounds) {
  let n = 0; // 工具调用记录里的序号
  return (rounds || []).map((r, i) => {
    const tools = r.tools || [];
    const range = tools.length ? (tools.length > 1 ? `[${n + 1}]–[${n + tools.length}]` : `[${n + 1}]`) : '';
    n += tools.length;
    const thinking = (r.thinking || []).join('\n');
    const text = (r.text || []).join('\n');
    return [
      `【第 ${i + 1} 轮】` + (r.partial ? '（这一轮中途中断，以下是已经收到的部分）' : ''),
      thinking ? `思考摘要：\n${thinking}` : '思考摘要：无思考摘要' + (r.thought ? '（这一轮有思考，但 API 没有返回摘要文字）' : ''),
      text ? `普通文本：\n${text}` : '普通文本：无普通文本',
      r.partial ? '' : tools.length ? `调用的工具：${tools.join('、')}（见工具调用记录 ${range}）` : '调用的工具：无',
    ].filter(Boolean).join('\n');
  }).join('\n\n');
}

const WAKE_BY = { model: '模型预约', manual: '用户手动触发', default: '默认间隔' };
const WAKE_OUTCOME = { message_sent: '发送了消息', no_message: '没有发送消息', error: '出错' };

// 工具调用记录的文字形式（事件详情与 read_wake_log 共用）
function wakeCallsText(calls) {
  return (calls || []).map((c, i) => `[${i + 1}] ${c.name}\n参数：${JSON.stringify(c.input || {})}\n${c.is_error ? '结果（出错）' : '结果'}：${c.result}`).join('\n\n');
}

function wakeLogLine(e, tz) {
  const names = (e.calls || []).map((c) => c.name);
  const calls = e.calls ? (names.length ? `工具调用 ${names.length} 次（${[...new Set(names)].join('、')}）` : '没有调用工具') : '没有保存工具调用记录';
  return `- [${e.id}] ${fmtTime(e.ts, tz)} · 来源：${WAKE_BY[e.by] || WAKE_BY.default} · 结果：${WAKE_OUTCOME[e.outcome] || e.outcome} · ${calls}`;
}

// 列表：最近的在前。scope 说明这些记录来自哪里（本机保存的全部，或唤醒服务保留的最近若干次）
function wakeLogList(entries, tz, { scope, total }) {
  if (!entries.length) return `${scope}：还没有唤醒记录。`;
  return `${scope}（共 ${total} 次，以下是最近 ${entries.length} 次，最近的在前；用 id 查看其中一次的完整记录）：\n` + entries.map((e) => wakeLogLine(e, tz)).join('\n');
}

function wakeLogDetail(e, tz) {
  return [
    `唤醒记录 [${e.id}]`,
    `时间：${fmtTime(e.ts, tz)}`,
    `来源：${WAKE_BY[e.by] || WAKE_BY.default}` + (e.scheduledNote ? `（预约时的备注：${e.scheduledNote}）` : ''),
    `结果：${WAKE_OUTCOME[e.outcome] || e.outcome}` + (e.error ? `（${e.error}）` : ''),
    e.next ? `当时预约的下一次唤醒：${fmtTime(e.next.dueAt, tz)}` + (e.next.note ? `（备注：${e.next.note}）` : '') : '当时没有预约下一次唤醒',
    '',
    e.note ? `没有发送给用户的文本：\n${e.note}` : '没有发送给用户的文本：（无）',
    '',
    !e.calls ? '工具调用：这次唤醒没有保存工具调用记录。' : e.calls.length ? `工具调用（按顺序，共 ${e.calls.length} 次）：\n${wakeCallsText(e.calls)}` : '工具调用：（无）',
  ].join('\n');
}

// 通知正文 / 列表预览用：发出的内容的纯文字形式
function outputsPreview(outputs) {
  return (outputs || []).map((o) => (o.type === 'text' ? o.text : '[表情]')).join('\n');
}

// ---------- 长期记忆在 system 里的格式（客户端构建；唤醒服务在后台保存记忆时按同样的格式追加） ----------

function memoryLine(id, ts, tz, content) {
  return `- [${id}] ${fmtDate(ts, tz)} ${content}`;
}

function memoryBlock(lines) {
  return '<long_term_memory>\n跨会话保存的长期记忆（方括号内为条目 id）。\n' + lines.join('\n') + '\n</long_term_memory>';
}

function appendMemory(system, line) {
  const s = String(system || '');
  const end = s.lastIndexOf('\n</long_term_memory>');
  if (end >= 0) return s.slice(0, end) + '\n' + line + s.slice(end);
  return (s ? s + '\n\n' : '') + memoryBlock([line]);
}

// ---------- 模型读过的 Notion 页面 ----------
// 客户端在本机保存一份，随 system 提供给之后的对话、新会话和唤醒；唤醒服务在后台按同样的规则维护它手里的那一份。
// 条目：{ id, title, edited, at, text, total, dropped? }
//   text     页面开头已读到的部分（原文）；total 是当时全文的长度，text.length < total 表示没有读完
//   at       这份内容的时间（读取、写入或刷新的时刻）；edited 是当时页面的最后编辑时间
//   dropped  超出长度上限而被移出：只留标题引用，text 为空

const NOTION_READ_CAP = 20000; // 全部页面的原文合计上限（字符），可在设置里调整
const NOTION_READ_REFS = 30;   // 最多保留多少条「只有引用」的条目

const sameNotionId = (a, b) => !!a && !!b && String(a).replace(/-/g, '').toLowerCase() === String(b).replace(/-/g, '').toLowerCase();

// 按长度上限整理：最近的优先保留；放不下的整页移出，只留引用；单独一页就超过上限时只留开头
function pruneNotionRead(pages, cap) {
  const max = Math.max(1000, Number(cap) || NOTION_READ_CAP);
  const kept = [];
  const refs = [];
  let used = 0;
  for (const p of pages.slice().sort((x, y) => y.at - x.at)) {
    if (p.dropped) { refs.push(p); continue; }
    const text = !kept.length && p.text.length > max ? p.text.slice(0, max) : p.text;
    if (used + text.length > max) refs.push({ id: p.id, title: p.title, edited: p.edited, at: p.at, text: '', total: p.total, dropped: true });
    else { used += text.length; kept.push(text === p.text ? p : { ...p, text }); }
  }
  return [...kept, ...refs.slice(0, NOTION_READ_REFS)].sort((x, y) => x.at - y.at);
}

// 页面有了新的全文（模型写入之后，或用户在 Notion App 里打开 / 编辑之后）：更新已有的条目。
// 原来读完了的换成新的全文；原来只读了开头的，仍然只保留同样长度的开头。
function freshNotionEntry(old, base, markdown) {
  const full = old.text.length >= old.total;
  return { ...base, text: full ? markdown : markdown.slice(0, old.text.length), total: markdown.length };
}

// 根据一次 Notion 工具调用的结果更新条目。r 是唤醒服务带 raw 返回的结果（含 page、markdown、range）。
// 没有变化时返回原数组本身。
function applyNotionResult(pages, name, input, r, { now, cap }) {
  if (!r) return pages;
  if (r.is_error) {
    // 读取时发现页面已经不在了：移除它的条目
    const id = input && input.page_id;
    if (name === 'notion_read' && /回收站|页面不存在/.test(String(r.content || '')) && pages.some((x) => sameNotionId(x.id, id))) return pages.filter((x) => !sameNotionId(x.id, id));
    return pages;
  }
  const p = r.page;
  if (!p || !p.id) return pages;
  const old = pages.find((x) => sameNotionId(x.id, p.id)) || null;
  const rest = pages.filter((x) => x !== old);
  const base = { id: p.id, title: p.title, edited: p.edited, at: now };
  const md = typeof r.markdown === 'string' ? r.markdown : null;
  let next;
  if (name === 'notion_delete') return old ? rest : pages;
  if (name === 'notion_read') {
    if (md == null || !Array.isArray(r.range)) return pages;
    const [from, to] = r.range;
    const part = md.slice(from, to);
    if (from === 0) {
      // 页面没有变、而此前读得更远：保留已经读到的部分
      const keep = old && !old.dropped && old.edited === p.edited && old.total === md.length && old.text.length > part.length && old.text.startsWith(part);
      next = { ...base, text: keep ? old.text : part, total: md.length };
    } else if (old && !old.dropped && old.text.length >= from) {
      next = { ...base, text: old.text.slice(0, from) + part, total: md.length };
    } else return pages; // 从中间开始读、而开头不在副本里：不保存
  } else if (name === 'notion_create') {
    if (md == null) return pages;
    next = { ...base, text: md, total: md.length }; // 模型自己新建的页面视为读过
  } else if (name === 'notion_append' || name === 'notion_edit') {
    if (!old || old.dropped) return pages; // 没读过的页面不因为写入而进入副本
    next = md == null ? { ...old, title: p.title } : freshNotionEntry(old, { ...base, edited: now }, md);
  } else return pages;
  return pruneNotionRead([...rest, next], cap);
}

// 用户在 Notion App 里读到了某一页的当前全文：已有条目的话刷新它
function refreshNotionRead(pages, page, markdown, { now, cap }) {
  const old = pages.find((x) => sameNotionId(x.id, page.id));
  if (!old || old.dropped || typeof markdown !== 'string') return pages;
  if (old.title === page.title && old.total === markdown.length && markdown.startsWith(old.text)) return pages; // 没有变化
  return pruneNotionRead([...pages.filter((x) => x !== old), freshNotionEntry(old, { id: page.id, title: page.title, edited: page.edited, at: now }, markdown)], cap);
}

// 合并另一侧的变化（手机取回后台唤醒的结果；唤醒服务收到新的快照）：同一页以时间较新的为准
function mergeNotionRead(pages, incoming, removed, cap) {
  let out = pages.filter((x) => !(removed || []).some((id) => sameNotionId(id, x.id)));
  for (const e of incoming || []) {
    if (!e || !e.id) continue;
    const old = out.find((x) => sameNotionId(x.id, e.id));
    if (old && old.at > e.at) continue;
    out = [...out.filter((x) => x !== old), e];
  }
  return pruneNotionRead(out, cap);
}

function cleanNotionRead(pages) {
  return (Array.isArray(pages) ? pages : []).filter((p) => p && p.id).slice(0, 200).map((p) => ({
    id: String(p.id), title: String(p.title || '').slice(0, 300), edited: Number(p.edited) || 0, at: Number(p.at) || 0,
    text: p.dropped ? '' : String(p.text || ''), total: Number(p.total) || 0, ...(p.dropped ? { dropped: true } : {}),
  }));
}

// system 里的块。只陈述事实：这是什么、是什么时候的内容、之后可能有变化、可以怎样读到当前内容。
function notionReadBlock(pages, tz) {
  const list = (pages || []).filter((p) => p && p.id);
  if (!list.length) return '';
  const lines = ['<notion_pages_read>',
    '你此前读取或新建过的 Notion 随笔库页面，客户端保存一份，在每次对话和唤醒时提供。每页是 as_of 时刻的原文，last_edited 是当时的最后编辑时间；之后可能已被修改，notion_read 读取当前内容。带 read_chars 的页面只含已读到的开头部分。'];
  for (const p of list.filter((x) => !x.dropped)) {
    const partial = p.text.length < p.total ? ` read_chars="${p.text.length}" total_chars="${p.total}"` : '';
    lines.push(`<notion_page id="${p.id}" title="${escAttr(p.title)}" as_of="${fmtTime(p.at, tz)}" last_edited="${fmtTime(p.edited, tz)}"${partial}>`, p.text, '</notion_page>');
  }
  const refs = list.filter((x) => x.dropped);
  if (refs.length) lines.push('以下页面也读取过，因长度上限没有附上原文：', ...refs.map((p) => `- ${p.title}（id: ${p.id}，${fmtTime(p.at, tz)}）`));
  lines.push('</notion_pages_read>');
  return lines.join('\n');
}

// 这个块总是放在 system 的最后（客户端与唤醒服务拼出来的文字因此相同）
function withNotionRead(system, block) {
  const s = typeof system === 'string' ? system : '';
  return block ? (s ? s + '\n\n' : '') + block : s;
}

// ---------- 念头池与各个维度 ----------
// 念头由模型通过 thought_pool 工具新增、修改、了却；开启「念头整理」时，另一次独立的模型调用（js/mind-agent.js）也按同样的规则写入。
// 客户端只负责保存、计次、衰减和合成数值。
// 状态：{ thoughts, log, done, since? }
//   thoughts  尚在池中的念头 { id, text, drive, basis, base, at, hits, createdAt, by?, refs?, lastBasis?, lastRefs?, lastAt?, lastWhere? }
//             basis / refs 是新增时的依据与原始消息 id（起因，之后不变）；by: 'agent' 表示由念头整理新增；
//             last* 是最近一次修改的依据、原始消息 id、时间和来源（修改过才有），说明念头当前内容的背景
//             base 是最近一次提及时的强度，at 是那一刻；此刻的强度 = base × 0.5^(经过的时间 / 半衰期)
//   log       变化记录（新增 / 修改 / 了却 / 淡出），每条带着当时受影响维度的数值前后对比；where 是发生在聊天、唤醒还是念头整理，
//             念头整理的那些带着所依据的原始消息 id（refs）
//   done      已经应用过的操作 id：同一个操作重复应用（手机取回后台唤醒的结果时）不会重复生效
//   since     上一次把状态提供给模型的时间（只在上传给唤醒服务的那一份里用）
// 每个维度的数值只由它名下的念头合成：没有念头就是 0，不存在与念头无关的数值变化。
const MIND_DRIVES = [['curiosity', '好奇'], ['confusion', '困惑'], ['discontent', '不满'], ['share', '分享欲'], ['miss', '想念'], ['want', '想要']];
// 维度的个数（中文数字）：给模型和界面的文字里用，增减维度时不用逐处改
const MIND_COUNT = '零一二三四五六七八九十'[MIND_DRIVES.length] || String(MIND_DRIVES.length);
const MIND = {
  add: 0.4,          // 新增念头的强度
  touch: 0.2,        // 每次修改（再次提及）增加的强度
  min: 0.02,         // 低于它时淡出
  halfLifeH: 6,      // 半衰期（小时）
  slowHalfLifeH: 72, // 提及满 slowHits 次之后的半衰期
  slowHits: 3,
  maxThoughts: 50, maxText: 300, maxBasis: 400, maxLog: 300, maxDone: 200,
  maxRefs: 8,        // 一次变化最多关联几条原始消息
};
const MIND_ACTIONS = { add: '新增', update: '修改', settle: '了却', fade: '淡出' };

const emptyMind = () => ({ thoughts: [], log: [], done: [] });
const mindLabel = (key) => (MIND_DRIVES.find((d) => d[0] === key) || [])[1] || String(key || '');
// 维度可以用内部的键或中文名称给出
const mindDriveKey = (v) => { const x = String(v == null ? '' : v).trim(); return (MIND_DRIVES.find((d) => d[0] === x || d[1] === x) || [])[0] || ''; };
const mindSlow = (t) => (Number(t.hits) || 0) >= MIND.slowHits;
const mindHalfLifeMs = (t) => (mindSlow(t) ? MIND.slowHalfLifeH : MIND.halfLifeH) * 3600000;
const mindNum = (v) => (Math.round(v * 100) / 100).toFixed(2);
// 发生在哪里：聊天回合、唤醒回合，或念头整理
const mindWhere = (v) => (v === 'wake' || v === 'agent' ? v : 'chat');
// 原始消息 id 的列表：去重、限制条数和长度
const mindRefs = (v) => [...new Set((Array.isArray(v) ? v : []).map((x) => String(x == null ? '' : x).trim().slice(0, 80)).filter(Boolean))].slice(0, MIND.maxRefs);

function mindStrength(t, now) {
  const dt = Math.max(0, now - (Number(t.at) || 0));
  return Math.min(1, Math.max(0, Number(t.base) || 0)) * Math.pow(0.5, dt / mindHalfLifeMs(t));
}

// 各个维度此刻的数值：1 − ∏(1 − 强度)。几条念头并存时数值更高，但不会超过 1。
function mindValues(mind, now) {
  const out = {};
  for (const [k] of MIND_DRIVES) out[k] = 0;
  for (const t of (mind && mind.thoughts) || []) if (t.drive in out) out[t.drive] = 1 - (1 - out[t.drive]) * (1 - mindStrength(t, now));
  return out;
}

const mindLogPush = (log, e) => [...log, e].sort((a, b) => a.at - b.at).slice(-MIND.maxLog);

// 把强度已经衰减到下限以下的念头移出，并记下它是在什么时候越过下限的。没有变化时返回原对象。
function sweepMind(mind, now) {
  const m = mind || emptyMind();
  const gone = (m.thoughts || []).filter((t) => mindStrength(t, now) < MIND.min);
  if (!gone.length) return m;
  let thoughts = m.thoughts;
  let log = m.log || [];
  for (const t of gone.sort((a, b) => a.at - b.at)) {
    const base = Math.max(MIND.min, Number(t.base) || 0);
    const at = Math.min(now, Math.round(t.at + mindHalfLifeMs(t) * Math.log2(base / MIND.min)));
    const from = mindValues({ thoughts }, at)[t.drive];
    thoughts = thoughts.filter((x) => x !== t);
    log = mindLogPush(log, { at, kind: 'fade', id: t.id, drive: t.drive, text: t.text, basis: '', changes: [{ drive: t.drive, from, to: mindValues({ thoughts }, at)[t.drive] }] });
  }
  return { ...m, thoughts, log };
}

const mindChangeText = (changes) => (changes || []).map((c) => `${mindLabel(c.drive)} ${mindNum(c.from)} → ${mindNum(c.to)}`).join('，');

// 应用一次操作。op：{ op, at, action, id, text?, drive?, basis?, where?, refs? }
//   op      这次操作的 id（去重用）；at 发生的时间；where 发生在聊天回合、唤醒回合还是念头整理（'chat' | 'wake' | 'agent'）
//   refs    所依据的原始消息 id（念头整理给出），随变化记录保存；新增时也记在念头上
//   add     id 是新念头的 id（由调用方生成）；update / settle 的 id 是已有念头的 id
// 返回 { mind, content, is_error? }。出错时状态不变。纯函数：客户端、唤醒服务、取回结果时的重放都用它。
function applyMindOp(mind, op) {
  const at = Number(op && op.at) || 0;
  let m = sweepMind(mind || emptyMind(), at);
  const fail = (content) => ({ mind: m, content, is_error: true });
  if (!op || !op.op) return fail('操作无效');
  if ((m.done || []).includes(op.op)) return { mind: m, content: '', dup: true };
  const text = typeof op.text === 'string' ? op.text.trim().slice(0, MIND.maxText) : '';
  const basis = typeof op.basis === 'string' ? op.basis.trim().slice(0, MIND.maxBasis) : '';
  const drive = mindDriveKey(op.drive);
  const where = mindWhere(op.where);
  const refs = mindRefs(op.refs);
  const names = MIND_DRIVES.map((d) => d[1]).join('、');
  const before = mindValues(m, at);
  let thoughts = m.thoughts || [];
  let entry;
  if (!['add', 'update', 'settle'].includes(op.action)) return fail('action 需要是 add、update、settle 之一');
  // 每一次变化都要对应一件具体发生过的事：没有依据的操作不执行
  if (!basis) return fail('basis 为空，没有执行：每次新增、修改、了却都要给出它所依据的具体事件');
  if (op.action === 'add') {
    if (!text) return fail('text 为空，没有新增');
    if (!drive) return fail(`drive 需要是这${MIND_COUNT}个之一：${names}`);
    if (thoughts.length >= MIND.maxThoughts) return fail(`念头池已满（${MIND.maxThoughts} 条），没有新增`);
    const id = String(op.id || '');
    if (!id || thoughts.some((t) => t.id === id)) return fail('操作无效');
    thoughts = [...thoughts, { id, text, drive, basis, base: MIND.add, at, hits: 1, createdAt: at, ...(where === 'agent' ? { by: 'agent' } : {}), ...(refs.length ? { refs } : {}) }];
    entry = { id, drive, text, affected: [drive] };
  } else {
    const old = thoughts.find((t) => t.id === String(op.id || ''));
    if (!old) return fail('没有这个 id 的念头（它可能已经了却或淡出）');
    if (op.action === 'settle') {
      thoughts = thoughts.filter((t) => t !== old);
      entry = { id: old.id, drive: old.drive, text: old.text, affected: [old.drive] };
    } else {
      if (op.drive != null && String(op.drive).trim() && !drive) return fail(`drive 需要是这${MIND_COUNT}个之一：${names}`);
      const { lastRefs, ...keep } = old;
      const next = {
        ...keep, text: text || old.text, drive: drive || old.drive, // basis 保留新增时的那一条（起因）
        base: Math.min(1, mindStrength(old, at) + MIND.touch), at: Math.max(at, Number(old.at) || 0), hits: (Number(old.hits) || 0) + 1,
        // 最近一次修改的依据（也记在变化记录里）：念头当前的内容是因为什么改成这样的
        lastBasis: basis, lastAt: at, lastWhere: where, ...(refs.length ? { lastRefs: refs } : {}),
      };
      thoughts = thoughts.map((t) => (t === old ? next : t));
      entry = { id: old.id, drive: next.drive, text: next.text, affected: old.drive === next.drive ? [next.drive] : [old.drive, next.drive], ...(old.drive !== next.drive ? { fromDrive: old.drive } : {}) };
    }
  }
  const after = mindValues({ thoughts }, at);
  const changes = entry.affected.map((d) => ({ drive: d, from: before[d], to: after[d] }));
  const { affected, ...rest } = entry;
  const log = mindLogPush(m.log || [], { at, kind: op.action, ...rest, basis, where, ...(refs.length ? { refs } : {}), changes });
  m = { ...m, thoughts, log, done: [...(m.done || []), op.op].slice(-MIND.maxDone) };
  const head = op.action === 'add' ? `已新增念头 [${entry.id}]` : op.action === 'settle' ? `已了却念头 [${entry.id}]，它已移出念头池` : `已修改念头 [${entry.id}]（记为再次提及，共 ${thoughts.find((t) => t.id === entry.id).hits} 次）`;
  return { mind: m, content: `${head}。${mindChangeText(changes)}。` };
}

// 依次应用一组操作（手机取回后台唤醒的结果；唤醒服务收到新的快照时重放还没被取回的操作）。出错的跳过。
function replayMindOps(mind, ops) {
  let m = mind || emptyMind();
  for (const op of Array.isArray(ops) ? ops : []) { const r = applyMindOp(m, op); if (!r.is_error) m = r.mind; }
  return m;
}

// 客户端上传的状态：只保留需要的字段并限制长度
function cleanMind(m) {
  if (!m || typeof m !== 'object') return null;
  const str = (v, n) => String(v == null ? '' : v).slice(0, n);
  const changes = (list) => (Array.isArray(list) ? list : []).slice(0, 2).map((c) => ({ drive: mindDriveKey(c && c.drive), from: Number(c && c.from) || 0, to: Number(c && c.to) || 0 })).filter((c) => c.drive);
  return {
    thoughts: (Array.isArray(m.thoughts) ? m.thoughts : []).filter((t) => t && t.id && mindDriveKey(t.drive)).slice(0, MIND.maxThoughts).map((t) => ({
      id: str(t.id, 80), text: str(t.text, MIND.maxText), drive: mindDriveKey(t.drive), basis: str(t.basis, MIND.maxBasis),
      base: Math.min(1, Math.max(0, Number(t.base) || 0)), at: Number(t.at) || 0, hits: Math.max(1, Number(t.hits) || 1), createdAt: Number(t.createdAt) || 0,
      ...(t.by === 'agent' ? { by: 'agent' } : {}), ...(mindRefs(t.refs).length ? { refs: mindRefs(t.refs) } : {}),
      ...(t.lastBasis ? { lastBasis: str(t.lastBasis, MIND.maxBasis), lastAt: Number(t.lastAt) || 0, lastWhere: mindWhere(t.lastWhere), ...(mindRefs(t.lastRefs).length ? { lastRefs: mindRefs(t.lastRefs) } : {}) } : {}),
    })),
    log: (Array.isArray(m.log) ? m.log : []).filter((e) => e && e.id && MIND_ACTIONS[e.kind]).slice(-30).map((e) => ({
      at: Number(e.at) || 0, kind: e.kind, id: str(e.id, 80), drive: mindDriveKey(e.drive), text: str(e.text, MIND.maxText), basis: str(e.basis, MIND.maxBasis),
      where: mindWhere(e.where), ...(mindRefs(e.refs).length ? { refs: mindRefs(e.refs) } : {}), changes: changes(e.changes), ...(mindDriveKey(e.fromDrive) ? { fromDrive: mindDriveKey(e.fromDrive) } : {}),
    })),
    done: (Array.isArray(m.done) ? m.done : []).slice(-MIND.maxDone).map((x) => str(x, 80)),
    since: Number(m.since) || 0,
  };
}

// 提供给模型的状态块。只陈述事实：此刻的数值、池中的念头、上次提供以来发生了什么。
// since：上一次在这个会话里提供状态的时间（0 = 还没有提供过，这时列出最近一天的变化）。池是空的且没有变化时返回 ''。
const MIND_BLOCK_CHANGES = 8;
// 括号里的说明：依据，以及（念头整理写入的）所依据的原始消息 id
const mindWhy = (basis, refs) => [basis ? `依据：${basis}` : '', mindRefs(refs).length ? `原始消息：${mindRefs(refs).join('、')}` : ''].filter(Boolean).join('；');
// 一条念头的依据：没修改过时只有起因；修改过时起因与最近一次修改的依据都列出（后者说明当前内容的背景）
function mindThoughtWhy(t) {
  const origin = mindWhy(t.basis, t.refs);
  if (!t.lastBasis) return origin ? `（${origin}）` : '';
  return (origin ? `（起因——${origin}）` : '') + `（最近一次修改${t.lastWhere === 'agent' ? '，由念头整理' : ''}——${mindWhy(t.lastBasis, t.lastRefs)}）`;
}
function mindBlock(mind, { now, tz, since = 0 }) {
  const m = mind || emptyMind();
  const thoughts = (m.thoughts || []).slice().sort((a, b) => mindStrength(b, now) - mindStrength(a, now));
  const from = since > 0 ? since : now - 86400000;
  const recent = (m.log || []).filter((e) => e.at > from && e.at <= now);
  if (!thoughts.length && !recent.length) return '';
  const v = mindValues(m, now);
  const lines = [`<mind time="${fmtTime(now, tz)}">`, `${MIND_COUNT}个维度此刻的数值（0–1）：` + MIND_DRIVES.map(([k, name]) => `${name} ${mindNum(v[k])}`).join(' · ')];
  if (thoughts.length) {
    lines.push('念头池（方括号内为 id）：');
    for (const t of thoughts) lines.push(`- [${t.id}] ${mindLabel(t.drive)} · 强度 ${mindNum(mindStrength(t, now))} · 提及 ${t.hits} 次 · 最近提及 ${fmtTime(t.at, tz)}` + (t.by === 'agent' ? ' · 由念头整理新增' : '') + `：${t.text}` + mindThoughtWhy(t));
  } else lines.push('念头池：空。');
  const head = since > 0 ? '上次提供以来的变化' : '最近一天的变化';
  if (recent.length) {
    lines.push(`${head}：`);
    for (const e of recent.slice(-MIND_BLOCK_CHANGES)) {
      const why = e.kind === 'fade' ? '强度随时间衰减到下限以下' : mindWhy(e.basis, e.refs);
      lines.push(`- ${fmtTime(e.at, tz)} ${e.where === 'agent' && e.kind !== 'fade' ? '念头整理' : ''}${MIND_ACTIONS[e.kind]} [${e.id}]「${e.text.length > 40 ? e.text.slice(0, 40) + '…' : e.text}」` + (why ? `（${why}）` : '') + `：${mindChangeText(e.changes)}`);
    }
    if (recent.length > MIND_BLOCK_CHANGES) lines.push(`（更早的 ${recent.length - MIND_BLOCK_CHANGES} 条变化没有列出）`);
    if (thoughts.length) lines.push('数值的其余变化来自各念头的强度随时间衰减。');
  } else lines.push(`${head}：没有新增、修改、了却或淡出；数值的变化来自各念头的强度随时间衰减。`);
  lines.push('</mind>');
  return lines.join('\n');
}

// 普通聊天里要不要在这条用户消息上附带状态块：上次提供以来发生过变化、数值因衰减而移动了 0.05 以上、
// 或者距上次提供已经超过一小时。连着聊且什么都没变时不重复附带。
function mindDue(mind, { now, since = 0 }) {
  const m = mind || emptyMind();
  const thoughts = m.thoughts || [];
  if (!(since > 0)) return thoughts.length > 0 || (m.log || []).some((e) => e.at > now - 86400000);
  if ((m.log || []).some((e) => e.at > since)) return true;
  if (!thoughts.length) return false;
  if (now - since >= 3600000) return true;
  const a = mindValues(m, since);
  const b = mindValues(m, now);
  return MIND_DRIVES.some(([k]) => Math.abs(a[k] - b[k]) >= 0.05);
}

// system 里的说明：<mind> 标签是什么、数值按什么规则得出。
// agent：开启了念头整理（js/mind-agent.js）——说明池里的念头还有这一个来源、怎么区分、依据的原文怎么查
function mindNote({ agent = false } = {}) {
  return `<mind> 由客户端生成，出现在用户消息或唤醒通知里，是念头池在该时刻的状态：各条念头及其强度，以及${MIND_DRIVES.map((d) => d[1]).join('、')}${MIND_COUNT}个维度的数值。` +
    (agent ? '念头有两个来源：你通过 thought_pool 写入的，和念头整理写入的。念头整理：每累计设定条数的新消息，客户端另外调用一次模型，读这段对话和当时的念头池，以你的视角新增、修改或了却念头。<mind> 标出念头整理新增的念头和它做的变化；修改过的念头列出起因和最近一次修改的依据。依据附带原始消息 id（你在聊天中做的变化，附带当时最近一条用户消息的 id），可用 read_messages 读取原文。每条念头你都能通过 thought_pool 修改或了却；念头整理读取念头池之后被你修改或了却的念头，它不再改动。' : '') +
    `规则：新增的念头强度为 ${MIND.add}；每次修改记为再次提及，强度加 ${MIND.touch}（上限 1）；强度按半衰期衰减（${MIND.halfLifeH} 小时；提及满 ${MIND.slowHits} 次后为 ${MIND.slowHalfLifeH} 小时），低于 ${MIND.min} 时移出念头池；每个维度的数值只由它名下各念头的强度合成（1 − ∏(1 − 强度)），没有念头时为 0。`;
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

export {
  timeParts, fmtTime, fmtDate, fmtGap, escAttr, eventTag, wakeNotice, runWakeLoop, outputsPreview, MESSAGE_SENT,
  memoryLine, memoryBlock, appendMemory, quietUntil, nextDayStart, clampMinutes, WAKE_MAX_STEPS, WAKE_OUTPUT_TOOLS,
  toolResultText, wakeCallsText, wakeRoundsText, wakeLogList, wakeLogDetail, addUsage, usageText, usageEntry, addUsageEntry, USAGE_FIELDS,
  NOTION_READ_CAP, sameNotionId, pruneNotionRead, applyNotionResult, refreshNotionRead, mergeNotionRead, cleanNotionRead, notionReadBlock, withNotionRead,
  MIND, MIND_DRIVES, MIND_COUNT, MIND_ACTIONS, emptyMind, mindLabel, mindDriveKey, mindSlow, mindNum, mindStrength, mindValues, sweepMind, applyMindOp, replayMindOps, cleanMind, mindBlock, mindDue, mindNote, mindChangeText, mindWhere, mindRefs, mindWhy, mindThoughtWhy,
};
