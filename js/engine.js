// 聊天引擎：会话与消息的持久化、请求构建、流式回合与工具循环。
import { db, uid, nextTs } from './db.js';
import { S } from './settings.js';
import { emit } from './bus.js';
import { streamMessage, buildParams, cacheMark, textOf } from './anthropic.js';
import { buildSystem, buildSystemBlocks, buildMessages, chatWindow, cleanAssistantContent, metaTag, quoteTag, stickerTag, QUOTE_MAX, lastMessageTs } from './context.js';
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
  emit('history-changed'); // 上传给唤醒服务的上下文快照里可能还有这个会话的消息，要同步掉
}

// ---------- 消息 ----------

async function saveRecord(rec) {
  await db.putMessage(rec);
  const conv = await db.get('conversations', rec.convId);
  if (conv) {
    conv.lastMessageAt = Math.max(conv.lastMessageAt || 0, rec.ts);
    conv.updatedAt = Date.now();
    if (!rec.toolResult && rec.role !== 'event') {
      const t = rec.sticker ? `[表情] ${rec.sticker.name}` : textOf(rec.content) || (rec.content?.some((b) => b.type === 'image') ? '[图片]' : '');
      if (t) conv.preview = t.slice(0, 80);
      if (!conv.title && rec.role === 'user' && t) conv.title = t.replace(/\s+/g, ' ').slice(0, 24);
    }
    await db.put('conversations', conv);
  }
  emit('message-saved', rec);
  return rec;
}

// quote：{ id, role, ts, text }，被引用消息在引用那一刻的快照
// sticker：表情包库里的一项。图片随消息保存，之后即使从库里删除，这条消息也不受影响
export async function addUserMessage(convId, { text = '', images = [], quote = null, sticker = null }) {
  const ts = nextTs();
  const prev = await lastMessageTs();
  const content = [];
  for (const img of images) content.push({ type: 'image', source: { type: 'base64', media_type: img.media_type, data: img.data } });
  if (text) content.push({ type: 'text', text });
  const rec = { id: uid('u'), convId, ts, role: 'user', content, metaText: metaTag(ts, prev) };
  if (sticker) {
    rec.content = [{ type: 'image', source: { type: 'base64', media_type: sticker.mime, data: sticker.data } }];
    rec.sticker = { id: sticker.id, name: sticker.name };
    rec.stickerText = stickerTag(sticker.name);
  }
  if (quote && quote.text) {
    rec.quote = { id: quote.id || '', role: quote.role === 'assistant' ? 'assistant' : 'user', ts: quote.ts || 0, text: String(quote.text).slice(0, QUOTE_MAX) };
    rec.quoteText = quoteTag(rec.quote); // 与时间标签一样，生成后不再变化
  }
  return saveRecord(rec);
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

// 一组工具结果（界面不单独显示）
export async function addToolResults(convId, results, extra = {}) {
  return saveRecord({ id: uid('t'), convId, ts: nextTs(), role: 'user', toolResult: true, content: results, ...extra });
}

export async function addEvent(convId, fields) {
  return saveRecord({ id: uid('e'), convId, ts: nextTs(), role: 'event', content: [], ...fields });
}

export async function deleteMessage(id) {
  const rec = await db.get('messages', id);
  await db.delMessage(id);
  emit('message-deleted', id);
  // 带工具调用的回复：它的工具结果是另一条界面上不显示的记录（可能含读到的原文或图片），一并删除
  const uses = new Set(rec && rec.role === 'assistant' ? (rec.content || []).filter((b) => b.type === 'tool_use').map((b) => b.id) : []);
  if (uses.size) {
    for (const r of await db.convMessages(rec.convId)) {
      const res = r.toolResult ? (r.content || []).filter((b) => b.type === 'tool_result') : [];
      if (res.length && res.every((b) => uses.has(b.tool_use_id))) { await db.delMessage(r.id); emit('message-deleted', r.id); }
    }
  }
  emit('history-changed');
}

// 一条消息里连续的文字块算作一段（界面上的一个气泡）。返回每段的 [起, 止) 下标。
export function textRuns(content) {
  const runs = [];
  let start = -1;
  (content || []).forEach((b, i) => {
    const isText = b && b.type === 'text';
    if (isText && start < 0) start = i;
    if (!isText && start >= 0) { runs.push([start, i]); start = -1; }
  });
  if (start >= 0) runs.push([start, content.length]);
  return runs;
}

// 编辑一条消息的文字（run：第几段文字，默认第一段）。图片、工具块、时间标签、引用都保持不变。
// 首次编辑时保留原始内容，可在「详情」里查看。
export async function editMessage(id, text, { run = 0 } = {}) {
  const rec = await db.get('messages', id);
  if (!rec || (rec.role !== 'user' && rec.role !== 'assistant') || rec.toolResult || rec.sticker) throw new Error('这条消息不能编辑');
  if (running.has(rec.convId)) throw new Error('正在生成回复，请稍后再编辑');
  const value = String(text ?? '').trim();
  if (!value) throw new Error('内容不能为空');
  const content = rec.content || [];
  const runs = textRuns(content);
  const block = { type: 'text', text: value };
  let next;
  if (!runs.length) next = [...content, block];            // 只有图片的消息：补上文字
  else {
    const [a, b] = runs[Math.min(run, runs.length - 1)];
    next = [...content.slice(0, a), block, ...content.slice(b)];
  }
  if (!rec.original) rec.original = { content: structuredClone(content), ts: rec.ts };
  rec.content = next;
  rec.edited = true;
  rec.editedAt = Date.now();
  await db.putMessage(rec);
  const conv = await db.get('conversations', rec.convId);
  if (conv && conv.lastMessageAt === rec.ts) {
    conv.preview = (textOf(rec.content) || '[图片]').slice(0, 80);
    await db.put('conversations', conv);
    emit('conversations-changed');
  }
  emit('message-saved', rec);
  emit('history-changed');
  return rec;
}

// 删除某条消息之后的全部记录（「编辑并重新生成」时使用）
export async function deleteAfter(convId, id) {
  const recs = await db.convMessages(convId);
  const i = recs.findIndex((r) => r.id === id);
  if (i < 0) return 0;
  const tail = recs.slice(i + 1);
  for (const r of tail) await db.delMessage(r.id);
  if (tail.length) { emit('messages-reset', { convId }); emit('history-changed'); }
  return tail.length;
}

// ---------- 请求构建 ----------

// wake：定时唤醒回合；server：这个唤醒回合将由唤醒服务在后台执行
export async function buildRequest(convId, { wake = false, server = false, maxMessages, stripImages = false } = {}) {
  const conv = await db.get('conversations', convId);
  const records = await db.convMessages(convId);
  // 缓存时长：只有普通聊天可以在设置里选 1 小时；唤醒（本机与后台）始终是 5 分钟——
  // 两次唤醒之间读不到上一次的缓存，更长的时长只会让每次唤醒的写入更贵。
  const longCache = !wake && S.get('api.cacheTtl') === '1h';
  const { params, betas } = buildParams(wake ? { maxTokens: 16000 } : { longCache });
  // 本机发出的请求：system 分块并带缓存断点（文字与完整的 system 相同）。上传给唤醒服务的那份保持为字符串，由它自己拼接。
  const sysOpts = { hasQuote: records.some((r) => r.quoteText), server: wake && server };
  const system = server ? await buildSystem(conv, sysOpts) : await buildSystemBlocks(conv, { ...sysOpts, longCache });
  const tools = wake ? wakeToolDefs({ server }) : chatToolDefs();
  // 普通聊天的历史窗口跟着缓存走（见 context.js 的 chatWindow），状态按会话保存在 conv.ctxWindow；
  // 这里只做决定，不保存——设置里的预览也会调用本函数。真正发出请求时由 runTurn 保存。
  // 定时唤醒不用它，仍然按条数截取。
  let window = null;
  if (!wake) {
    const limit = Number(maxMessages ?? S.get('context.maxMessages')) || 0;
    const ttl = longCache ? '1h' : '5m';
    window = { ...chatWindow(records, conv && conv.ctxWindow, { limit, ttl, now: Date.now() }), ttl, limit };
  }
  const messages = buildMessages(records, {
    maxMessages, stripImages, steady: !server, ...(window ? { fromTs: window.from } : {}),
    // 唤醒回合不回传历史里的工具块（上传给唤醒服务的快照因此不含工具读到的原文，例如 Notion 页面）；
    // 普通回合关掉了全部工具时也不能回传
    stripTools: wake || !tools.length,
    stripFallback: !params.fallbacks,
  });
  // 普通回合的请求必须以用户消息结尾（例如上一次回复中断后残留的半截助手消息）
  if (!wake) while (messages.length && messages.at(-1).role === 'assistant') messages.pop();
  const body = { ...params };
  if (system && system.length) body.system = system;
  if (tools.length) {
    // 在最后一个自定义工具上放一个缓存断点：system 变了（例如保存了一条记忆）时，工具定义仍然能从缓存读取
    const last = server ? -1 : tools.map((t) => !!t.input_schema).lastIndexOf(true);
    body.tools = tools.map((t, i) => (i === last ? { ...t, cache_control: cacheMark(longCache) } : t));
  }
  body.messages = messages;
  return { body, betas, conv, records, window };
}

// 记下这个会话的窗口状态：窗口的起点，以及这一次聊天请求发出的时间（下一次据此判断缓存是否还有效）
async function markWindow(convId, patch) {
  const conv = await db.get('conversations', convId);
  if (!conv) return;
  conv.ctxWindow = { ...(conv.ctxWindow || {}), ...patch };
  await db.put('conversations', conv);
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
    const { body, betas, window } = await buildRequest(convId);
    if (!body.messages.length) throw new Error('没有可发送的消息');
    lastRequest = structuredClone(body);
    for (let step = 0; step < MAX_STEPS; step++) {
      // 每一次调用都会刷新缓存的有效期：记下发出的时间（第一次同时记下窗口的起点）
      await markWindow(convId, step ? { at: Date.now() } : { from: window.from, ttl: window.ttl, limit: window.limit, at: Date.now() });
      let msg;
      try {
        msg = await streamMessage({ body, betas, signal: ac.signal, kind: 'chat', onUpdate: (m) => onUpdate?.(m) });
      } catch (e) {
        const partial = e.partial ? e.partial.content.filter((b) => b.type === 'text' && (b.text || '').trim()) : [];
        if (partial.length) {
          await addAssistantMessage(convId, { content: partial, model: e.partial.model, stop_reason: e.name === 'AbortError' ? 'aborted' : 'error' });
        }
        throw e;
      }
      const saved = await addAssistantMessage(convId, msg);
      const live = cleanAssistantContent(msg.content, { keepThinking: true });
      if (msg.stop_reason === 'pause_turn') {
        body.messages = [...body.messages, { role: 'assistant', content: live }];
        continue;
      }
      if (msg.stop_reason === 'tool_use') {
        const uses = live.filter((b) => b.type === 'tool_use');
        if (!uses.length) break;
        const ran = await Promise.all(uses.map((u) => runTool(msg.content.find((b) => b.id === u.id) || u, { convId })));
        const results = ran.map((x) => x.result);
        // 工具留给界面的附加信息（例如发送的是哪张表情），按 tool_use id 记在这条助手消息上
        const meta = Object.fromEntries(ran.filter((x) => x.meta).map((x) => [x.result.tool_use_id, x.meta]));
        if (Object.keys(meta).length) { saved.toolMeta = { ...(saved.toolMeta || {}), ...meta }; await saveRecord(saved); }
        await addToolResults(convId, results);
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
  for (const r of recs.slice(i + 1)) await db.delMessage(r.id);
  emit('messages-reset', { convId });
  return runTurn(convId, opts);
}
