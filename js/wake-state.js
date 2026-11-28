// 定时唤醒的预约状态（唯一的一条待触发预约）。
import { db } from './db.js';
import { S } from './settings.js';
import { emit } from './bus.js';
import { fmtDate, tzName } from './context.js';
import { clampMinutes } from './wake-core.js';

export async function getWake() {
  return (await db.get('kv', 'wake')) || null;
}

export async function setWake({ minutes, note = '', convId = '', by = 'model' }) {
  const m = clampMinutes(minutes, S.get('proactive.minMinutes'));
  const now = Date.now();
  const wake = { dueAt: now + Math.round(m * 60000), setAt: now, note: String(note || '').slice(0, 500), convId, by };
  await db.put('kv', wake, 'wake');
  emit('wake-changed', wake);
  return wake;
}

export async function putWake(wake) {
  if (wake) await db.put('kv', wake, 'wake');
  else await db.del('kv', 'wake');
  emit('wake-changed', wake || null);
}

export async function clearWake() {
  await db.del('kv', 'wake');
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
