// 工具注册表：原生 Tool Use。新增工具只需 registerTool({...})。
// 工具定义描述能力及必要的使用方式（CLAUDE.md 设计原则 4）。
import { db, uid } from './db.js';
import { S } from './settings.js';
import { fmtTime, recordText, transcript, tzName } from './context.js';
import { wakeLogList, wakeLogDetail } from './wake-core.js';
import { setWake, clearWake, getWake } from './wake-state.js';
import { webSearchTool } from './anthropic.js';
import { emit } from './bus.js';
import { searchMessages, parseTerms } from './search.js';
import { allStickers, stickerByName } from './stickers.js';
import { mindOn, mindTool } from './mind.js';
import { mindAgentOn } from './context.js';
import { MIND, MIND_DRIVES, MESSAGE_SENT } from './wake-core.js';

const registry = new Map();

// def: { name, description, input_schema, enabled?(settings), handler(input, ctx) -> string }
// 与定时唤醒有关的标记：
//   wake: false 唤醒回合不提供（cancel_wake：唤醒回合里不预约就等于没有预约）
//   background  唤醒服务在后台也能执行（Notion、保存记忆、发表情）；其余工具依赖只在本机的数据
// 其他标记：
//   output          输出型工具（send_message、send_sticker）：调用本身就是要展示给用户的内容，结果只有「已发送」
//   terminal        调用成功后结果里没有模型需要的信息的工具（schedule_wake：「已预约」）。一次响应里只调用了这类工具和输出型工具时，
//                   不为了把结果交回去再调用一次模型——除非其中某次调用带着 continue: true（见 engine.js 的 runTurn、wake-core.js 的 runWakeLoop）
//   chatDescription 普通聊天回合里使用的描述，字符串或 (设置) => 字符串（聊天回合里普通文本也展示）
export function registerTool(def) {
  registry.set(def.name, def);
}

export function clientTools() {
  return [...registry.values()].filter((t) => !t.enabled || t.enabled(S.all));
}

export const isOutputTool = (name) => !!registry.get(name)?.output;
export const isTerminalTool = (name) => !!registry.get(name)?.terminal;

// send_message、schedule_wake 共用的参数：让客户端在这次响应的工具执行完后再调用一次
// 回合何时结束只在这里说一次（聊天与唤醒相同；聊天里「只预约、没有可见内容」时照常回调，那是客户端的兜底，不写给模型）。
// 说明里只有机制和「由模型自己决定」：不提费用、节省调用之类的考虑——那是客户端的事，不该影响模型想不想接着说、接着做
const CONTINUE = { type: 'boolean', description: '可选。一次响应只调用 send_message、send_sticker、schedule_wake 时，本回合到此结束；设为 true，客户端会带着工具结果再调用你一次。是否继续取决于你的表达和行动意愿。' };

const schemaOf = (t) => ({ name: t.name, description: t.description, input_schema: t.input_schema });

// 普通聊天回合的 tools 数组
export function chatToolDefs() {
  const defs = clientTools().map((t) => ({ ...schemaOf(t), description: (typeof t.chatDescription === 'function' ? t.chatDescription(S.all) : t.chatDescription) || t.description }));
  if (S.get('api.webSearch')) defs.push(webSearchTool(S.get('api.model')));
  return defs;
}

// 定时唤醒回合的 tools 数组：send_message、schedule_wake，加上当前启用的其余工具。
// server = true：这个回合将由唤醒服务在后台执行，只包含它能执行的工具。
// send_message 在唤醒回合里始终提供（与「聊天 → 分多条发送」的开关无关），由唤醒的循环自己处理。
const WAKE_FIRST = ['send_message', 'schedule_wake'];
export function wakeToolDefs({ server = false } = {}) {
  const rest = clientTools().filter((t) => !WAKE_FIRST.includes(t.name) && t.wake !== false && (!server || t.background));
  return [...WAKE_FIRST.map((n) => registry.get(n)), ...rest].map(schemaOf);
}

// 执行一次工具调用。返回 { result, meta }：result 是发回给模型的 tool_result 块；
// meta（可选）是留给界面的附加信息，不会发给模型。
// handler 可以返回字符串，或 { content, meta }，其中 content 为字符串或内容块数组（可含图片）。
export async function runTool(use, ctx) {
  const t = registry.get(use.name);
  const result = { type: 'tool_result', tool_use_id: use.id, content: '' };
  const fail = (text) => ({ result: { ...result, content: text, is_error: true } });
  // 没有提供给模型的工具（被设置关掉的）即使被调用也不执行
  if (!t || !t.handler || (t.enabled && !t.enabled(S.all))) return fail(`未知工具：${use.name}`);
  if (use._invalid) return fail('工具参数不是合法的 JSON');
  try {
    const out = await t.handler(use.input || {}, ctx);
    if (out && typeof out === 'object' && 'content' in out) return { result: { ...result, content: out.content, ...(out.is_error ? { is_error: true } : {}) }, meta: out.meta };
    return { result: { ...result, content: typeof out === 'string' ? out : JSON.stringify(out) } };
  } catch (e) {
    return fail('工具执行失败：' + (e?.message || e));
  }
}

// ---------- 内置工具 ----------

registerTool({
  name: 'save_memory',
  // 写入的门槛与形式是用户给的（2026-12-06）。改这段文字先问用户
  description: '写入长期记忆：跨会话保存，之后每次对话都提供给你，用户可以查看、编辑和删除。默认不写入，仅保存对未来行动有长期指导价值的自身认知。',
  input_schema: {
    type: 'object',
    properties: { content: { type: 'string', description: '一句独立、具体的第一人称陈述。' } },
    required: ['content'],
  },
  enabled: (s) => s.context.memory,
  background: true,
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
  description: '按关键词检索全部会话的聊天记录，返回匹配的消息片段、时间和所属会话。',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '关键词，空格分隔，需全部命中。' },
      limit: { type: 'integer', description: '最多返回多少条，默认 10，最多 50。' },
    },
    required: ['query'],
  },
  enabled: (s) => s.context.historyTools,
  async handler({ query, limit }) {
    if (!parseTerms(query).length) throw new Error('query 为空');
    const max = Math.min(Math.max(Number(limit) || 10, 1), 50);
    const convs = new Map((await db.all('conversations')).map((c) => [c.id, c]));
    const hits = (await searchMessages(query, { limit: max })).map((r) => {
      const c = convs.get(r.convId);
      const t = r.text;
      return `[会话 ${r.convId}「${c?.title || '未命名'}」] [${fmtTime(r.ts)}] ${r.role === 'user' ? '用户' : '模型'}：${t.length > 400 ? t.slice(0, 400) + '…' : t}`;
    });
    return hits.length ? hits.join('\n') : '没有匹配的记录。';
  },
});

registerTool({
  name: 'read_history',
  description: '读取某个会话最后若干条原始聊天记录。',
  input_schema: {
    type: 'object',
    properties: {
      conversation_id: { type: 'string', description: '会话 id，见 <other_conversations> 或 search_history 的结果。' },
      limit: { type: 'integer', description: '读取最后多少条，默认 30，最多 200。' },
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

const SCHEDULE_WAKE = '预约一次定时唤醒：到时间后，客户端会在用户没有发消息的情况下调用你一次，届时可以发消息，也可以不发。只保留一条预约，新预约覆盖旧预约。';
registerTool({
  name: 'schedule_wake',
  description: SCHEDULE_WAKE,
  input_schema: {
    type: 'object',
    properties: {
      delay_minutes: { type: 'number', description: '多少分钟后唤醒。' },
      note: { type: 'string', description: '可选。备注，唤醒时原样提供给你。' },
      continue: CONTINUE,
    },
    required: ['delay_minutes'],
  },
  enabled: (s) => s.proactive.enabled,
  terminal: true,
  async handler({ delay_minutes, note }, ctx) {
    const w = await setWake({ minutes: delay_minutes, note, convId: ctx?.convId || '', by: 'model', why: '模型在对话中预约' });
    return `已预约：将在 ${fmtTime(w.dueAt)} 唤醒。`;
  },
});

registerTool({
  name: 'cancel_wake',
  description: '取消尚未触发的唤醒预约。',
  input_schema: { type: 'object', properties: {} },
  enabled: (s) => s.proactive.enabled,
  wake: false,
  async handler() {
    const w = await getWake();
    if (!w) return '当前没有预约。';
    await clearWake('模型在对话中取消');
    return '已取消。';
  },
});

// 事件记录 → 唤醒日志条目
const wakeEntry = (r) => ({ id: r.id, ts: r.ts, by: r.wake.by, scheduledNote: r.wake.scheduledNote, outcome: r.wake.outcome, note: r.wake.note, next: r.wake.next, error: r.wake.error, calls: r.wake.calls });

registerTool({
  name: 'read_wake_log',
  description: '查看定时唤醒的记录。不带参数：列出最近的唤醒（时间、来源、结果、调用的工具）。带 id：返回那一次的完整记录，包括没有发送给用户的文本和每次工具调用的参数与结果。',
  input_schema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '某一次唤醒的 id，见列表。' },
      limit: { type: 'integer', description: '列出最近多少次，默认 10，最多 30。' },
    },
  },
  enabled: (s) => s.proactive.enabled,
  background: true, // 唤醒服务在后台用它自己保留的记录回答
  async handler({ id, limit }) {
    if (id) {
      const rec = await db.get('messages', String(id));
      if (!rec || rec.role !== 'event' || !rec.wake) throw new Error('没有这个 id 的唤醒记录');
      const text = wakeLogDetail(wakeEntry(rec), tzName());
      // 完整记录可能很长（含读到的原文）：之后的对话里只保留一行引用，和读取 Notion 页面的结果一样
      return { content: text, meta: { stub: `[此前在这里查看过唤醒记录 ${rec.id}；结果不在对话记录中重复保留。]` } };
    }
    const all = await db.wakeEvents();
    const n = Math.min(Math.max(Number(limit) || 10, 1), 30);
    return wakeLogList(all.slice(0, n).map(wakeEntry), tzName(), { scope: '本机保存的唤醒记录', total: all.length });
  },
});

registerTool({
  name: 'send_sticker',
  description: '发送表情包库中的一张表情，显示为一条独立的图片消息。',
  input_schema: {
    type: 'object',
    properties: { name: { type: 'string', description: '表情名称，见 <stickers>。' } },
    required: ['name'],
  },
  enabled: (s) => s.context.stickers && allStickers().length > 0,
  background: true,
  output: true,
  async handler({ name }) {
    const st = stickerByName(name);
    if (!st) throw new Error(`表情包库里没有名为「${String(name || '').slice(0, 40)}」的表情`);
    return { content: '已发送。', meta: { stickerId: st.id, name: st.name } };
  },
});

registerTool({
  name: 'view_sticker',
  description: '查看表情包库中某张表情的图片。',
  input_schema: {
    type: 'object',
    properties: { name: { type: 'string', description: '表情名称，见 <stickers>。' } },
    required: ['name'],
  },
  enabled: (s) => s.context.stickers && allStickers().length > 0,
  async handler({ name }) {
    const st = stickerByName(name);
    if (!st) throw new Error(`表情包库里没有名为「${String(name || '').slice(0, 40)}」的表情`);
    return { content: [
      { type: 'image', source: { type: 'base64', media_type: st.mime, data: st.data } },
      { type: 'text', text: `表情「${st.name}」` + (st.desc ? `，说明：${st.desc}` : '') },
    ] };
  },
});

// 念头池：模型自己新增、修改、了却念头；规则与数值的计算见 wake-core.js。聊天、本机唤醒、后台唤醒都可以调用。
const DRIVE_NAMES = MIND_DRIVES.map((d) => d[1]);
registerTool({
  name: 'thought_pool',
  // 第二句是用户加的（模型曾把念头池当成思考过程的日志来写）：说明它的用途。改这段文字先问用户。
  // 强度、衰减、维度数值的规则只在 system 的说明里写一次（wake-core.js 的 mindNote）
  description: '读写念头池。念头池用于跨回合保留念头，能当下表达或解决的无需记录。用户可以查看全部念头和变化记录。add：新增一条念头（text、drive、basis）。update：修改已有念头的内容或维度，并记为再次提及（id、basis，以及要改的 text / drive）。settle：了却一条念头，移出念头池（id、basis）。',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['add', 'update', 'settle'] },
      id: { type: 'string', description: '已有念头的 id，见 <mind>。' },
      text: { type: 'string', description: `念头内容，最长 ${MIND.maxText} 字。` },
      drive: { type: 'string', enum: DRIVE_NAMES, description: '所属维度。' },
      basis: { type: 'string', description: `这次变化所依据的具体事件，如对话里的一句话、一次工具结果。随变化记录保存并展示，最长 ${MIND.maxBasis} 字。` },
    },
    required: ['action', 'basis'],
  },
  enabled: (s) => mindOn(s),
  background: true, // 唤醒服务在后台用它手里的那一份执行，手机取回结果时在本机重放
  handler: (input, ctx) => mindTool(input, ctx),
});

// 按 id 读取原始消息：念头整理写入的念头和变化附有所依据的原始消息 id，主模型用它回查原文。
// 只在本机执行（唤醒服务没有聊天记录），开启念头整理时提供。
registerTool({
  name: 'read_messages',
  description: '按 id 读取原始聊天记录，连同每条前后的若干条，按时间排列；每条开头方括号内是消息 id。',
  input_schema: {
    type: 'object',
    properties: {
      ids: { type: 'array', items: { type: 'string' }, description: '消息 id，最多 20 个。' },
      around: { type: 'integer', description: '每条前后各带多少条，默认 2，最多 10。' },
    },
    required: ['ids'],
  },
  enabled: (s) => mindAgentOn(s),
  handler: (input) => readMessages(input),
});

export async function readMessages({ ids, around } = {}) {
  const want = [...new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x == null ? '' : x).trim()).filter(Boolean))].slice(0, 20);
  if (!want.length) throw new Error('ids 为空');
  const n = around == null || around === '' || !Number.isFinite(Number(around)) ? 2 : Math.min(Math.max(Math.floor(Number(around)), 0), 10);
  const missing = [];
  const byConv = new Map(); // convId → 要读的消息 id
  for (const id of want) {
    const r = await db.get('messages', id);
    if (!r || !recordText(r)) { missing.push(id); continue; }
    if (!byConv.has(r.convId)) byConv.set(r.convId, []);
    byConv.get(r.convId).push(id);
  }
  const parts = [];
  for (const [convId, list] of byConv) {
    const conv = await db.get('conversations', convId);
    const recs = (await db.convMessages(convId)).filter((r) => recordText(r));
    const keep = new Set();
    for (const id of list) {
      const i = recs.findIndex((r) => r.id === id);
      for (let k = Math.max(0, i - n); k <= Math.min(recs.length - 1, i + n); k++) keep.add(k);
    }
    // 相邻的片段连在一起；不相邻的之间标出省略
    const lines = [];
    let prev = -2;
    for (const k of [...keep].sort((a, b) => a - b)) {
      if (prev >= 0 && k > prev + 1) lines.push('…');
      lines.push(transcript([recs[k]], { ids: true }));
      prev = k;
    }
    parts.push(`会话「${(conv && conv.title) || '未命名'}」（id: ${convId}）\n${lines.join('\n')}`);
  }
  if (missing.length) parts.push(`没有找到这些消息（可能已被删除）：${missing.join('、')}`);
  const text = parts.join('\n\n');
  return text.length > 20000 ? text.slice(0, 20000) + '…' : text;
}

const SEND_MESSAGE = '像发微信一样聊天：每次调用发送一条简短的口语消息，气泡数量随表达需要而定。同一次响应里可以调用多次，按顺序显示。';
// 定时唤醒回合里始终提供（由唤醒的循环自己处理，普通文本不展示给用户）；
// 普通聊天回合里由「设置 → 聊天 → 分多条发送」决定是否提供：普通文本照常展示，每次调用另成一条消息。
registerTool({
  name: 'send_message',
  // 第一句是用户给的（2026-12-06）。改这段文字先问用户
  description: SEND_MESSAGE, // 唤醒回合：触发通知、普通文本不展示，写在唤醒通知里
  chatDescription: SEND_MESSAGE + '普通文本同样会展示给用户。',
  input_schema: {
    type: 'object',
    properties: { text: { type: 'string', description: '消息内容。' }, continue: CONTINUE },
    required: ['text'],
  },
  enabled: (s) => s.chat.multiMessage,
  output: true,
  // 只在普通聊天回合里经过这里（唤醒回合由循环处理）。消息本身在保存这次响应时已经成为一条记录，见 engine.js 的 splitBubbles
  async handler({ text }) {
    if (typeof text !== 'string' || !text.trim()) throw new Error('text 为空，没有发送');
    return MESSAGE_SENT;
  },
});
