// 长期记忆与总结。总结和记忆都是附加数据，永远不会改写或删除原始聊天记录。
import { db, uid } from './db.js';
import { S, DEFAULT_EXTRACT_PROMPT, DEFAULT_SUMMARY_PROMPT } from './settings.js';
import { complete } from './anthropic.js';
import { transcript, recordText, fmtDate } from './context.js';
import { emit, on } from './bus.js';

export async function listMemories() {
  return (await db.all('memories')).sort((a, b) => b.createdAt - a.createdAt);
}

// srcFrom：自动提取时，这条记忆所依据的那一批消息里最早一条的时间（用来判断这些消息是否还在请求的窗口里）
export async function saveMemory({ id, content, source = 'manual', convId = '', srcFrom }) {
  const now = Date.now();
  const old = id ? await db.get('memories', id) : null;
  const m = old
    ? { ...old, content, updatedAt: now }
    : { id: uid('m'), content, createdAt: now, updatedAt: now, source, convId, ...(srcFrom != null ? { srcFrom } : {}) };
  await db.put('memories', m);
  emit('memories-changed');
  return m;
}

export async function deleteMemory(id) {
  await db.del('memories', id);
  emit('memories-changed');
}

function parseJsonLoose(text) {
  try { return JSON.parse(text); } catch { /* 继续尝试 */ }
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(text.slice(a, b + 1)); } catch { /* 放弃 */ }
  }
  return null;
}

const EXTRACT_SCHEMA = {
  type: 'object',
  properties: {
    add: { type: 'array', items: { type: 'object', properties: { content: { type: 'string' } }, required: ['content'], additionalProperties: false } },
    update: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, content: { type: 'string' } }, required: ['id', 'content'], additionalProperties: false } },
  },
  required: ['add', 'update'],
  additionalProperties: false,
};

const extracting = new Set();

// 从会话中尚未处理过的消息里提取长期记忆。返回 { added, updated }。
export async function extractMemories(convId, { force = false } = {}) {
  if (extracting.has(convId)) return { added: 0, updated: 0 };
  const conv = await db.get('conversations', convId);
  if (!conv) return { added: 0, updated: 0 };
  const recs = (await db.convMessages(convId)).filter((r) => recordText(r));
  const fresh = recs.filter((r) => r.ts > (conv.memCursor || 0));
  const every = Math.max(2, Number(S.get('memory.every')) || 12);
  if (!fresh.length || (!force && fresh.length < every)) return { added: 0, updated: 0 };
  extracting.add(convId);
  try {
    const batch = fresh.slice(-120);
    const existing = await listMemories();
    const user =
      '<existing_memories>\n' +
      (existing.length ? existing.map((m) => `- [${m.id}] ${m.content}`).join('\n') : '（无）') +
      '\n</existing_memories>\n\n<conversation>\n' + transcript(batch) + '\n</conversation>';
    const text = await complete({
      system: S.get('memory.extractPrompt') || DEFAULT_EXTRACT_PROMPT,
      user, model: S.get('memory.model') || undefined, jsonSchema: EXTRACT_SCHEMA,
    });
    const data = parseJsonLoose(text) || {};
    let added = 0;
    let updated = 0;
    for (const a of Array.isArray(data.add) ? data.add : []) {
      const c = String(a?.content || '').trim();
      if (!c) continue;
      await saveMemory({ content: c, source: 'auto', convId, srcFrom: batch[0].ts });
      added++;
    }
    const ids = new Set(existing.map((m) => m.id));
    for (const u of Array.isArray(data.update) ? data.update : []) {
      const c = String(u?.content || '').trim();
      if (!c || !ids.has(u.id)) continue;
      await saveMemory({ id: u.id, content: c });
      updated++;
    }
    const c2 = await db.get('conversations', convId);
    if (c2) { c2.memCursor = batch.at(-1).ts; await db.put('conversations', c2); }
    return { added, updated };
  } finally {
    extracting.delete(convId);
  }
}

// ---------- 总结 ----------

export async function listSummaries(convId) {
  const all = convId ? await db.byIndex('summaries', 'conv', convId) : await db.all('summaries');
  return all.sort((a, b) => a.createdAt - b.createdAt);
}

// 手动总结：覆盖范围是上一条总结之后的全部消息（没有总结则为整个会话）。
export async function summarizeConversation(convId) {
  const conv = await db.get('conversations', convId);
  if (!conv) throw new Error('会话不存在');
  const prev = (await listSummaries(convId)).at(-1);
  const recs = (await db.convMessages(convId)).filter((r) => recordText(r) && r.ts > (prev?.toTs || 0));
  if (!recs.length) throw new Error('没有新的内容需要总结');
  let body = transcript(recs);
  if (body.length > 400000) body = body.slice(-400000);
  const user = (prev ? `<previous_summary>\n${prev.content}\n</previous_summary>\n\n` : '') +
    `<conversation>\n${body}\n</conversation>`;
  const text = (await complete({
    system: S.get('memory.summaryPrompt') || DEFAULT_SUMMARY_PROMPT,
    user, model: S.get('memory.model') || undefined,
  })).trim();
  if (!text) throw new Error('模型没有返回总结内容');
  const s = {
    id: uid('s'), convId, content: text, createdAt: Date.now(),
    fromTs: recs[0].ts, toTs: recs.at(-1).ts, count: recs.length,
  };
  await db.put('summaries', s);
  emit('summaries-changed');
  return s;
}

export async function saveSummary(id, content) {
  const s = await db.get('summaries', id);
  if (!s) return;
  s.content = content;
  s.editedAt = Date.now();
  await db.put('summaries', s);
  emit('summaries-changed');
}

export async function deleteSummary(id) {
  await db.del('summaries', id);
  emit('summaries-changed');
}

export const summaryRange = (s) => `${fmtDate(s.fromTs || s.createdAt)} ~ ${fmtDate(s.toTs || s.createdAt)} · ${s.count || '?'} 条消息`;

// 每个回合结束后检查是否需要自动提取
export function initMemory() {
  on('turn-end', ({ convId, error }) => {
    if (error || !S.get('memory.auto') || !S.get('context.memory')) return;
    extractMemories(convId).catch((e) => console.warn('[memory] 自动提取失败', e));
  });
}
