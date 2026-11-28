// 时间格式化与定时唤醒的纯函数。
// 标记之间的代码在 server/worker.js 中有一份逐字相同的副本（Worker 需要保持单文件），
// tests/worker.test.mjs 会校验两份是否一致。修改时请同步。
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

export { timeParts, fmtTime, fmtDate, fmtGap, escAttr, eventTag, wakeNotice, parseWake, quietUntil, nextDayStart, clampMinutes };
