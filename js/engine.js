// 聊天引擎：会话与消息的持久化、请求构建、流式回合与工具循环。
import { db, uid, nextTs } from './db.js';
import { S } from './settings.js';
import { emit } from './bus.js';
import { streamMessage, buildParams, textOf } from './anthropic.js';
import { buildSystem, buildMessages, cleanAssistantContent, metaTag, lastMessageTs } from './context.js';
import { chatToolDefs, wakeToolDefs, runTool } from './tools.js';

const running = new Map(); // convId -> AbortController
export let lastRequest = null; // 最近一次实际发送的请求体（不含密钥），用于设置里的预览

export const isRunning = (convId) => running.has(convId);
export const anyRunning = () => running.size > 0;
export function stop(convId) { running.get(convId)?.abort(); }

// ---------- 会话 ----------

export async function createConversation(title = '') {
  const now = Date.now();
  const conv = { id: uid('c'), title, createdAt: now, updatedAt: now, lastMessageAt: 0, memCursor: 0 };
  await db.put('conversations', conv);
  emit('conversations-changed');
  return conv;
}

export async function listConversations() {
  return (await db.all('conversations')).sort((a, b) => (b.lastMessageAt || b.createdAt) - (a.lastMessageAt || a.createdAt));
}

export async function updateConversation(id, patch) {
  const conv = await db.get('conversations', id);
  if (!conv) return null;
  Object.assign(conv, patch, { updatedAt: Date.now() });
  await db.put('conversations', conv);
  emit('conversations-changed');
  return conv;
}

export async function deleteConversation(id) {
  stop(id);
  await db.deleteConvMessages(id);
  for (const s of await db.byIndex('summaries', 'conv', id)) await db.del('summaries', s.id);
  await db.del('conversations', id);
  emit('conversations-changed');
}

// ---------- 消息 ----------

async function saveRecord(rec) {
  await db.put('messages', rec);
  const conv = await db.get('conversations', rec.convId);
  if (conv) {
    conv.lastMessageAt = Math.max(conv.lastMessageAt || 0, rec.ts);
    conv.updatedAt = Date.now();
    if (!rec.toolResult && rec.role !== 'event') {
      const t = textOf(rec.content) || (rec.content?.some((b) => b.type === 'image') ? '[图片]' : '');
      if (t) conv.preview = t.slice(0, 80);
      if (!conv.title && rec.role === 'user' && t) conv.title = t.replace(/\s+/g, ' ').slice(0, 24);
    }
    await db.put('conversations', conv);
  }
  emit('message-saved', rec);
  return rec;
}

export async function addUserMessage(convId, { text = '', images = [] }) {
  const ts = nextTs();
  const prev = await lastMessageTs();
  const content = [];
  for (const img of images) content.push({ type: 'image', source: { type: 'base64', media_type: img.media_type, data: img.data } });
  if (text) content.push({ type: 'text', text });
  return saveRecord({ id: uid('u'), convId, ts, role: 'user', content, metaText: metaTag(ts, prev) });
}

function storableContent(content) {
  // thinking 只为展示保留文字；签名不保存（已完成的轮次不会回传 thinking）
  return content
    .filter((b) => b && !(b.type === 'thinking' && !b.thinking) && b.type !== 'redacted_thinking')
    .map((b) => (b.type === 'thinking' ? { type: 'thinking', thinking: b.thinking } : b));
}

export async function addAssistantMessage(convId, msg, extra = {}) {
  return saveRecord({
    id: uid('a'), convId, ts: nextTs(), role: 'assistant',
    content: storableContent(msg.content || []),
    model: msg.model || '', usage: msg.usage || null,
    stop: msg.stop_reason || '', stopDetails: msg.stop_details || null,
    ...extra,
  });
}

export async function addEvent(convId, fields) {
  return saveRecord({ id: uid('e'), convId, ts: nextTs(), role: 'event', content: [], ...fields });
}

export async function deleteMessage(id) {
  await db.del('messages', id);
  emit('message-deleted', id);
}

// ---------- 请求构建 ----------

export async function buildRequest(convId, { wake = false, maxMessages, stripImages = false } = {}) {
  const conv = await db.get('conversations', convId);
  const records = await db.convMessages(convId);
  const { params, betas } = buildParams(wake ? { maxTokens: 16000 } : {});
  const system = await buildSystem(conv);
  const tools = wake ? wakeToolDefs() : chatToolDefs();
  const messages = buildMessages(records, {
    maxMessages, stripImages,
    // 唤醒回合只提供两个专用工具、普通回合也可能关掉了全部工具：这两种情况下历史里的工具块不回传
    stripTools: wake || !tools.length,
    stripFallback: !params.fallbacks,
  });
  // 普通回合的请求必须以用户消息结尾（例如上一次回复中断后残留的半截助手消息）
  if (!wake) while (messages.length && messages.at(-1).role === 'assistant') messages.pop();
  const body = { ...params };
  if (system) body.system = system;
  if (tools.length) body.tools = tools;
  body.messages = messages;
  return { body, betas, conv, records };
}

// ---------- 一个完整回合（含工具循环） ----------

const MAX_STEPS = 16;

export async function runTurn(convId, { onUpdate } = {}) {
  if (running.has(convId)) return;
  const ac = new AbortController();
  running.set(convId, ac);
  emit('turn-start', { convId });
  let error = null;
  try {
    // system / tools / 历史在回合开始时构建一次，循环内只追加
    const { body, betas } = await buildRequest(convId);
    if (!body.messages.length) throw new Error('没有可发送的消息');
    lastRequest = structuredClone(body);
    for (let step = 0; step < MAX_STEPS; step++) {
      let msg;
      try {
        msg = await streamMessage({ body, betas, signal: ac.signal, onUpdate: (m) => onUpdate?.(m) });
      } catch (e) {
        const partial = e.partial ? e.partial.content.filter((b) => b.type === 'text' && (b.text || '').trim()) : [];
        if (partial.length) {
          await addAssistantMessage(convId, { content: partial, model: e.partial.model, stop_reason: e.name === 'AbortError' ? 'aborted' : 'error' });
        }
        throw e;
      }
      await addAssistantMessage(convId, msg);
      const live = cleanAssistantContent(msg.content, { keepThinking: true });
      if (msg.stop_reason === 'pause_turn') {
        body.messages = [...body.messages, { role: 'assistant', content: live }];
        continue;
      }
      if (msg.stop_reason === 'tool_use') {
        const uses = live.filter((b) => b.type === 'tool_use');
        if (!uses.length) break;
        const results = await Promise.all(uses.map((u) => runTool(msg.content.find((b) => b.id === u.id) || u, { convId })));
        await saveRecord({ id: uid('t'), convId, ts: nextTs(), role: 'user', toolResult: true, content: results });
        body.messages = [...body.messages, { role: 'assistant', content: live }, { role: 'user', content: results }];
        continue;
      }
      break;
    }
  } catch (e) {
    error = e;
  } finally {
    running.delete(convId);
    emit('turn-end', { convId, error });
  }
  if (error) throw error;
}

// 出错后重试：先删掉上一次失败留下的半截回复，避免它与新回复重复
export async function retryTurn(convId, opts) {
  const recs = await db.convMessages(convId);
  for (let i = recs.length - 1; i >= 0 && recs[i].role === 'assistant' && recs[i].stop === 'error'; i--) {
    await deleteMessage(recs[i].id);
  }
  return runTurn(convId, opts);
}

// 删除最后一条用户消息之后的全部内容并重新生成
export async function regenerate(convId, opts) {
  const recs = await db.convMessages(convId);
  let i = recs.length - 1;
  while (i >= 0 && !(recs[i].role === 'user' && !recs[i].toolResult)) i--;
  if (i < 0) throw new Error('没有可重新生成的消息');
  for (const r of recs.slice(i + 1)) await db.del('messages', r.id);
  emit('messages-reset', { convId });
  return runTurn(convId, opts);
}
