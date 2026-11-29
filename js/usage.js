// Token 用量的记账与汇总。数字全部来自 API 响应里的 usage，不为统计另外调用模型。
// 存储：usage 表按「日期 | 类别 | 模型」累加，只存 token 数；费用在显示时按 pricing.js 的价格计算。
// 这张表独立于聊天记录：删除、重新生成消息不影响已经记下的用量。不进备份。
import { db } from './db.js';
import { emit } from './bus.js';
import { usageEntry, addUsageEntry, USAGE_FIELDS } from './wake-core.js';
import { entryCost } from './pricing.js';

// chat：普通聊天（含回合里的工具循环）；wake：主动唤醒（本机与后台）；memory：记忆提取与总结
export const KINDS = ['chat', 'wake', 'memory'];

// 本机时区的日期，YYYY-MM-DD
export function dayOf(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 记下一批用量条目。key：这笔用量的唯一标识，同一个 key 只入账一次。
export async function recordUsage(kind, entries, { ts = Date.now(), key } = {}) {
  const list = [];
  for (const e of entries || []) addUsageEntry(list, e); // 同一模型的先合成一行
  if (!list.length) return false;
  const day = dayOf(ts);
  const rows = list.map((e) => ({ ...e, big: !!e.big, id: `${day}|${kind}|${e.model}|${e.big ? 1 : 0}`, day, kind }));
  const added = await db.addUsage(rows, USAGE_FIELDS, key);
  if (added) emit('usage-changed');
  return added;
}

// 记下一次 API 响应的用量。记账出错不影响请求本身。
// long：这次请求用的是 1 小时的缓存（响应里没有按时长的细分时，写入量据此计价）
export async function recordMessage(kind, msg, { long = false } = {}) {
  try { return await recordUsage(kind, [usageEntry(msg, { long })]); } catch (e) { console.warn('[usage]', e); return false; }
}

const blank = () => ({
  cost: 0, tokens: 0, unpriced: 0,
  in: 0, out: 0, cr: 0, cw: 0,
  kinds: Object.fromEntries(KINDS.map((k) => [k, { cost: 0, tokens: 0 }])),
});

// 今日 / 本月 / 累计的汇总。unpriced：没有收录价格的模型用掉的 token（不计入费用）；since：最早一条记录的日期。
export async function usageSummary(now = Date.now()) {
  const today = dayOf(now);
  const out = { today: blank(), month: blank(), all: blank(), since: '' };
  for (const r of await db.all('usage')) {
    if (!out.since || r.day < out.since) out.since = r.day;
    const tokens = r.in + r.out + r.cr + r.cw5 + r.cw1;
    const cost = entryCost(r);
    const spans = [out.all, r.day.slice(0, 7) === today.slice(0, 7) && out.month, r.day === today && out.today];
    for (const s of spans) {
      if (!s) continue;
      s.tokens += tokens;
      s.in += r.in; s.out += r.out; s.cr += r.cr; s.cw += r.cw5 + r.cw1;
      if (cost == null) s.unpriced += tokens; else s.cost += cost;
      const k = s.kinds[r.kind];
      if (k) { k.tokens += tokens; k.cost += cost || 0; }
    }
  }
  return out;
}
