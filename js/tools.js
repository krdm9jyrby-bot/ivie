// 工具注册表：原生 Tool Use。新增工具只需 registerTool({...})。
// 工具描述只说明能力，不规定何时使用。
import { db, uid } from './db.js';
import { S } from './settings.js';
import { fmtTime, recordText, transcript } from './context.js';
import { setWake, clearWake, getWake } from './wake-state.js';
import { webSearchTool } from './anthropic.js';
import { emit } from './bus.js';

const registry = new Map();

// def: { name, description, input_schema, enabled?(settings), handler(input, ctx) -> string }
export function registerTool(def) {
  registry.set(def.name, def);
}

export function clientTools() {
  return [...registry.values()].filter((t) => !t.wakeOnly && (!t.enabled || t.enabled(S.all)));
}

const schemaOf = (t) => ({ name: t.name, description: t.description, input_schema: t.input_schema });

// 普通聊天回合的 tools 数组
export function chatToolDefs() {
  const defs = clientTools().map(schemaOf);
  if (S.get('api.webSearch')) defs.push(webSearchTool(S.get('api.model')));
  return defs;
}

// 定时唤醒回合的 tools 数组
export function wakeToolDefs() {
  return ['send_message', 'schedule_wake'].map((n) => schemaOf(registry.get(n)));
}

export async function runTool(use, ctx) {
  const t = registry.get(use.name);
  const result = { type: 'tool_result', tool_use_id: use.id, content: '' };
  if (!t || !t.handler) {
    return { ...result, content: `未知工具：${use.name}`, is_error: true };
  }
  if (use._invalid) {
    return { ...result, content: '工具参数不是合法的 JSON', is_error: true };
  }
  try {
    const out = await t.handler(use.input || {}, ctx);
    return { ...result, content: typeof out === 'string' ? out : JSON.stringify(out) };
  } catch (e) {
    return { ...result, content: '工具执行失败：' + (e?.message || e), is_error: true };
  }
}

// ---------- 内置工具 ----------

registerTool({
  name: 'save_memory',
  description: '把一条信息写入长期记忆。长期记忆跨会话保存，之后的每次对话都会提供给你；用户可以在客户端查看、编辑和删除它们。',
  input_schema: {
    type: 'object',
    properties: { content: { type: 'string', description: '要保存的内容，一条独立完整的陈述。' } },
    required: ['content'],
  },
  enabled: (s) => s.context.memory,
  async handler({ content }, ctx) {
    const text = String(content || '').trim();
    if (!text) throw new Error('content 为空');
    const now = Date.now();
    const m = { id: uid('m'), content: text, createdAt: now, updatedAt: now, source: 'model', convId: ctx?.convId || '' };
    await db.put('memories', m);
    emit('memories-changed');
    return `已保存（id: ${m.id}）`;
  },
});

registerTool({
  name: 'search_history',
  description: '按关键词检索本客户端保存的全部聊天记录（包括其他会话）。返回匹配的消息片段及其时间和所属会话。',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '关键词，多个词以空格分隔（需全部命中）。' },
      limit: { type: 'integer', description: '最多返回多少条，默认 10。' },
    },
    required: ['query'],
  },
  enabled: (s) => s.context.historyTools,
  async handler({ query, limit }) {
    const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) throw new Error('query 为空');
    const max = Math.min(Math.max(Number(limit) || 10, 1), 50);
    const convs = new Map((await db.all('conversations')).map((c) => [c.id, c]));
    const all = (await db.all('messages')).sort((a, b) => b.ts - a.ts);
    const hits = [];
    for (const r of all) {
      const t = recordText(r);
      if (!t) continue;
      const low = t.toLowerCase();
      if (!terms.every((w) => low.includes(w))) continue;
      const c = convs.get(r.convId);
      hits.push(`[会话 ${r.convId}「${c?.title || '未命名'}」] [${fmtTime(r.ts)}] ${r.role === 'user' ? '用户' : '模型'}：${t.length > 400 ? t.slice(0, 400) + '…' : t}`);
      if (hits.length >= max) break;
    }
    return hits.length ? hits.join('\n') : '没有匹配的记录。';
  },
});

registerTool({
  name: 'read_history',
  description: '读取某个会话中保存的原始聊天记录（按时间顺序的最后若干条）。会话 id 见 other_conversations 列表或 search_history 的结果。',
  input_schema: {
    type: 'object',
    properties: {
      conversation_id: { type: 'string' },
      limit: { type: 'integer', description: '读取最后多少条消息，默认 30。' },
    },
    required: ['conversation_id'],
  },
  enabled: (s) => s.context.historyTools,
  async handler({ conversation_id, limit }) {
    const conv = await db.get('conversations', String(conversation_id || ''));
    if (!conv) throw new Error('会话不存在');
    const max = Math.min(Math.max(Number(limit) || 30, 1), 200);
    const recs = (await db.convMessages(conv.id)).filter((r) => recordText(r)).slice(-max);
    const text = transcript(recs);
    return `会话「${conv.title || '未命名'}」\n` + (text.length > 20000 ? '…' + text.slice(-20000) : text || '（空）');
  },
});

registerTool({
  name: 'schedule_wake',
  description: '预约一次定时唤醒。到达时间后，客户端会在用户没有发消息的情况下调用你一次；届时你可以向用户发送消息，也可以不发送。同一时间只保留一条预约，新的预约会覆盖尚未触发的旧预约。',
  input_schema: {
    type: 'object',
    properties: {
      delay_minutes: { type: 'number', description: '从现在起多少分钟后唤醒。' },
      note: { type: 'string', description: '可选。留给届时的备注，唤醒时会原样提供给你。' },
    },
    required: ['delay_minutes'],
  },
  enabled: (s) => s.proactive.enabled,
  async handler({ delay_minutes, note }, ctx) {
    const w = await setWake({ minutes: delay_minutes, note, convId: ctx?.convId || '', by: 'model' });
    return `已预约：将在 ${fmtTime(w.dueAt)} 唤醒。`;
  },
});

registerTool({
  name: 'cancel_wake',
  description: '取消尚未触发的定时唤醒预约。',
  input_schema: { type: 'object', properties: {} },
  enabled: (s) => s.proactive.enabled,
  async handler() {
    const w = await getWake();
    if (!w) return '当前没有预约。';
    await clearWake();
    return '已取消。';
  },
});

// 仅在定时唤醒回合中提供
registerTool({
  name: 'send_message',
  description: '向用户发送一条消息。消息会出现在对话中，并在用户设备上触发通知。',
  input_schema: {
    type: 'object',
    properties: { text: { type: 'string', description: '消息内容。' } },
    required: ['text'],
  },
  wakeOnly: true,
});
