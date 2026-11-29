// 定时唤醒的预约状态（唯一的一条待触发预约）。
import { db } from './db.js';
import { S } from './settings.js';
import { emit } from './bus.js';
import { fmtDate, tzName } from './context.js';
import { clampMinutes } from './wake-core.js';

export async function getWake() {
  return (await db.get('kv', 'wake')) || null;
}

// 预约的变动记录（最近 20 条）：什么时候、因为什么排上或清掉。只有时间、来源与原因，没有任何内容。
// 只用于诊断（设置 → 主动消息 → 检查服务状态），不进备份，也不发给模型。
async function trail(action, why, wake) {
  try {
    const list = (await db.get('kv', 'wakeTrail')) || [];
    list.push({ at: Date.now(), action, why: String(why || ''), by: wake?.by || '', dueAt: wake?.dueAt || 0 });
    await db.put('kv', list.slice(-20), 'wakeTrail');
  } catch { /* 记录失败不影响预约本身 */ }
}
export const wakeTrail = async () => (await db.get('kv', 'wakeTrail')) || [];

export async function setWake({ minutes, note = '', convId = '', by = 'model', why = '' }) {
  const m = clampMinutes(minutes, S.get('proactive.minMinutes'));
  const now = Date.now();
  const wake = { dueAt: now + Math.round(m * 60000), setAt: now, note: String(note || '').slice(0, 500), convId, by };
  await db.put('kv', wake, 'wake');
  await trail('set', why, wake);
  emit('wake-changed', wake);
  return wake;
}

export async function putWake(wake, why = '') {
  if (wake) await db.put('kv', wake, 'wake');
  else await db.del('kv', 'wake');
  await trail(wake ? 'set' : 'clear', why, wake);
  emit('wake-changed', wake || null);
}

export async function clearWake(why = '') {
  await db.del('kv', 'wake');
  await trail('clear', why, null);
  emit('wake-changed', null);
}

// 每日唤醒次数上限
export async function wakeCountToday() {
  const c = await db.get('kv', 'wakeCount');
  const today = fmtDate(Date.now(), tzName());
  return c && c.date === today ? c.n : 0;
}

export async function bumpWakeCount() {
  const today = fmtDate(Date.now(), tzName());
  const n = (await wakeCountToday()) + 1;
  await db.put('kv', { date: today, n }, 'wakeCount');
  return n;
}
