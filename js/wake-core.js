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

// 一次唤醒里最多调用模型多少次（每次可以使用多个工具）
const WAKE_MAX_STEPS = 6;
// 这三个工具的效果直接体现在唤醒的结果里（发出的内容、下一次预约），不另外记入事件标记
const WAKE_OUTPUT_TOOLS = ['send_message', 'schedule_wake', 'send_sticker'];

// 唤醒时发给模型的通知。只包含事实与可用操作的说明：既不要求发送，也不暗示保持沉默。
// pending：本次唤醒之外仍然有效的预约（仅手动触发时可能存在）；defaultMinutes：客户端的默认唤醒间隔；
// tools：本回合提供的工具名称；maxSteps：本回合最多调用模型几轮。
function wakeNotice({ now, tz, lastMessageAt, job, pending, defaultMinutes, tools, maxSteps = WAKE_MAX_STEPS }) {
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
  const names = Array.isArray(tools) ? tools : [];
  const ops = ['send_message 向用户发送消息并触发通知', 'schedule_wake 预约下一次唤醒'];
  if (names.includes('send_sticker')) ops.push('send_sticker 向用户发送一张表情');
  const rest = names.filter((x) => !WAKE_OUTPUT_TOOLS.includes(x));
  if (rest.length) ops.push(`其余工具（${rest.join('、')}）与普通对话中相同`);
  lines.push(`这不是用户发来的消息，本回合的普通文本不会展示给用户。可用的操作：${ops.join('；')}。本回合最多 ${maxSteps} 轮：每一轮可以使用多个工具并在下一轮看到结果，最后一轮的工具仍会执行。是否使用、如何使用由你决定。`);
  lines.push('</system_event>');
  return lines.join('\n');
}

// 唤醒回合的工具循环（本机唤醒与唤醒服务共用）。
//   call(messages)  调用一次模型，返回 API 的响应消息
//   exec(use)       执行 send_message / schedule_wake 之外的工具，返回 { content, is_error?, meta? }
//   live(content)   可选：把响应内容整理成可以原样回传的形式（thinking 块必须保留）
// 返回 { outputs, next, note, tools, steps, error }：
//   outputs  按顺序要展示给用户的内容：{ type: 'text', text } 或 { type: 'sticker', name, id, stickerId }
//   next     模型预约的下一次唤醒 { minutes, note }，没有预约则为 null
//   note     模型没有发送给用户的普通文本
//   tools    调用过的其他工具的名称（去重，按首次调用的顺序）
// 第一次调用就失败时直接抛出（什么都还没发生，可以整体重试）；
// 之后的调用失败时停止并在 error 里说明，此前已经产生的结果照常返回（不能重试，否则会重复写入）。
async function runWakeLoop({ messages, call, exec, tz, minMinutes, maxSteps = WAKE_MAX_STEPS, live, deadline }) {
  const msgs = messages.slice();
  const out = { outputs: [], next: null, note: '', tools: [], steps: 0, error: '' };
  const notes = [];
  for (let step = 0; step < maxSteps; step++) {
    if (deadline && Date.now() > deadline) break;
    let msg;
    try {
      msg = await call(msgs);
    } catch (e) {
      if (!out.steps) throw e;
      out.error = String((e && e.message) || e).slice(0, 300);
      break;
    }
    out.steps++;
    const content = Array.isArray(msg && msg.content) ? msg.content : [];
    for (const b of content) if (b && b.type === 'text' && b.text && b.text.trim()) notes.push(b.text.trim());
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
        if (text) { out.outputs.push({ type: 'text', text }); r = { content: '已发送。' }; } else r = { content: 'text 为空，没有发送。', is_error: true };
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
    }
    if (msg.stop_reason !== 'tool_use') break;
    msgs.push({ role: 'assistant', content: live ? live(content) : content }, { role: 'user', content: results });
  }
  out.note = notes.join('\n');
  return out;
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
  return '<long_term_memory>\n以下是跨会话保存的长期记忆条目（方括号内为条目 id）。\n' + lines.join('\n') + '\n</long_term_memory>';
}

function appendMemory(system, line) {
  const s = String(system || '');
  const end = s.lastIndexOf('\n</long_term_memory>');
  if (end >= 0) return s.slice(0, end) + '\n' + line + s.slice(end);
  return (s ? s + '\n\n' : '') + memoryBlock([line]);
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
  timeParts, fmtTime, fmtDate, fmtGap, escAttr, eventTag, wakeNotice, runWakeLoop, outputsPreview,
  memoryLine, memoryBlock, appendMemory, quietUntil, nextDayStart, clampMinutes, WAKE_MAX_STEPS, WAKE_OUTPUT_TOOLS,
};
