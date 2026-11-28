// 聊天记录搜索：基于只含文字的索引表（msgtext），界面搜索和模型的 search_history 工具共用。
import { db } from './db.js';
import { on } from './bus.js';

let cache = null; // 本次会话内的索引缓存，消息变化时失效
const invalidate = () => { cache = null; };
for (const ev of ['message-saved', 'message-deleted', 'messages-reset', 'conversations-changed']) on(ev, invalidate);

async function rows() {
  if (!cache) cache = (await db.all('msgtext')).sort((a, b) => b.ts - a.ts);
  return cache;
}

export const parseTerms = (query) => String(query || '').toLowerCase().split(/\s+/).filter(Boolean);

// 以第一个命中的关键词为中心截取一段上下文
export function snippet(text, terms, radius = 36) {
  const low = text.toLowerCase();
  let at = -1;
  for (const t of terms) { const i = low.indexOf(t); if (i >= 0 && (at < 0 || i < at)) at = i; }
  if (at < 0) return text.slice(0, radius * 2);
  const start = Math.max(0, at - radius);
  const end = Math.min(text.length, at + radius * 2);
  return (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') + (end < text.length ? '…' : '');
}

// 多个关键词需全部命中（不区分大小写）。结果按时间从新到旧。
export async function searchMessages(query, { convId = '', limit = 50 } = {}) {
  const terms = parseTerms(query);
  if (!terms.length) return [];
  const out = [];
  for (const r of await rows()) {
    if (convId && r.convId !== convId) continue;
    const low = r.text.toLowerCase();
    if (!terms.every((t) => low.includes(t))) continue;
    out.push(r);
    if (out.length >= limit) break;
  }
  return out;
}
