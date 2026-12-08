// 聊天引擎：会话与消息的持久化、请求构建、流式回合与工具循环。
import { db, uid, nextTs } from './db.js';
import { S } from './settings.js';
import { emit } from './bus.js';
import { streamMessage, buildParams, cacheMark, textOf } from './anthropic.js';
import { wakeCallsText, toolResultText, MESSAGE_SENT } from './wake-core.js';
import { buildSystem, buildSystemBlocks, buildMessages, systemText, textSig, chatWindow, cacheWarm, memoryPlan, memoryVisibility, mindSnapshotFrom, mindOn, summaryCovered, cleanAssistantContent, metaTag, quoteTag, stickerTag, QUOTE_MAX, lastMessageTs } from './context.js';
import { chatToolDefs, wakeToolDefs, runTool, isOutputTool, isTerminalTool } from './tools.js';
import { mindForMessage, mindSince, markMindShown, mindHasThoughts } from './mind.js';
import { contextBreakdown } from './tokens.js';

const running = new Map(); // convId -> AbortController
export let lastRequest = null; // 最近一次实际发送的请求体（不含密钥），用于设置里的预览

// 用户刚发出消息、还在「回复等待时间」里的会话（见 chat.js）：回复还没有开始请求，但很快就会
const waiting = new Set();
export function setWaiting(convId, on) { if (on) waiting.add(convId); else waiting.delete(convId); }

export const isRunning = (convId) => running.has(convId);
// 本机的定时唤醒据此让路：正在生成回复，或者马上就要请求回复
export const anyRunning = () => running.size > 0 || waiting.size > 0;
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

// 下一次请求的窗口里是不是已经没有念头池的状态块了：上一份滑出了窗口（按设置的条数估计，宁可多附带一次）、
// 带着它的消息被删了、或者缓存重建时旧的都不再发送。这时新消息上补一份，模型不会在池不为空时看不到状态。
async function noMindInWindow(convId) {
  if (!mindOn()) return false;
  const conv = await db.get('conversations', convId);
  const from = Number(conv && conv.ctxWindow && conv.ctxWindow.mindFrom) || 0;
  const limit = Number(S.get('context.maxMessages')) || 0;
  let recs = (await db.convMessages(convId)).filter((r) => r.role === 'user' || r.role === 'assistant' || r.role === 'event');
  if (limit > 1) recs = recs.slice(-(limit - 1)); // 给这条新消息留一个位置
  return !recs.some((r) => r.mindText && r.ts >= from);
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
  // 念头池的状态：有变化（或隔了一段时间）时附在这条消息上，同样生成后不再变化
  const mind = await mindForMessage(ts, await mindSince(convId), { force: await noMindInWindow(convId) }).catch(() => '');
  if (mind) rec.mindText = mind;
  const saved = await saveRecord(rec);
  if (mind) await markMindShown(convId, ts);
  return saved;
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

// ---------- 模型一次回复里的多条消息 ----------
// 普通聊天回合里提供 send_message 时，模型可以在一次回复里调用它若干次，每次是一条独立的消息。
// 这些调用在保存时压平成普通的文字记录，一条消息一条记录——和定时唤醒里 send_message 的保存方式相同。
// 所以搜索、总结、记忆提取、编辑、删除、引用、之后发给模型的历史，看到的都是普通的助手消息。

// 模型用 send_message 发出的文字（去掉首尾空白）；不是有效的 send_message 调用时返回 ''
export function sentText(b) {
  return b && b.type === 'tool_use' && b.name === 'send_message' && !b._invalid && typeof b.input?.text === 'string' ? b.input.text.trim() : '';
}

// 把一次响应的内容块拆成要保存的若干条记录的内容，顺序不变（普通聊天里，普通文本在调用之前已经取出，见 saveResponse）：
//   - 每一次有效的 send_message 调用自成一条，内容是一个文字块；
//   - 其余的块（思考、其他工具调用）按原样留在它们所在的位置，相邻的归为一条；
//   - 开头如果只有思考，就并进第一条消息——几条消息共用的思考摘要显示在第一条上。
// 没有任何有效的 send_message 调用时原样返回一条。
const LEAD_ONLY = new Set(['thinking', 'redacted_thinking', 'fallback']);
export function splitBubbles(content) {
  const blocks = (content || []).filter(Boolean);
  if (!blocks.some(sentText)) return [blocks];
  const parts = [];
  let rest = null;
  for (const b of blocks) {
    const text = sentText(b);
    if (text) { parts.push([{ type: 'text', text }]); rest = null; continue; }
    if (b.type === 'text' && !(b.text || '').trim()) continue; // 工具调用之间的空白文字块不单独成条
    if (!rest) parts.push(rest = []);
    rest.push(b);
  }
  if (parts.length > 1 && parts[0].every((b) => LEAD_ONLY.has(b.type))) parts.splice(0, 2, [...parts[0], ...parts[1]]);
  return parts;
}

// 保存一次响应：其中的 send_message 调用压平成各自独立的记录。
// 普通文本（文字块）不展示给用户、也不作为消息保存：按顺序记在第一条记录的 plain 上，只在消息详情里查看，
// 之后发给模型的历史里也没有它（和唤醒回合里没有发出的文本一样）。所以记录里的文字块都是发出的消息
// （这项改动之前保存的记录除外：那时普通文本照常显示，原样保留）。思考块仍在 content 里，作为思考摘要显示。
// 拆成多条时：用量只记在第一条上（同一次调用不重复计）；第二条起带 part（第一条记录的 id），表示它们出自同一次响应；
// 除最后一条外都带 more: true，表示后面还有同一次响应的记录。
// 这次响应里的全部工具调用按顺序记在第一条记录的 calls 上（名称与参数；sent：已压平成消息的 send_message）——
// 压平之后 send_message 的调用块不再保存，没有这份记录就看不出模型当时调用了几次。只留给用户在消息详情里查看，不会发给模型。
// 返回 [{ rec, slot }]（按顺序）。slot：这条记录带着本机的工具调用时，紧跟其后预留给工具结果的时间戳——
// 这样一次响应拆成多条记录时，结果仍然紧跟在发起调用的那一条之后，历史里的顺序与界面一致。
// est：这次请求的上下文在本机的估算（{ tokens, images }），记在第一条记录上，供透明度页面与 API 返回的实际用量对照。
async function saveResponse(convId, msg, { est = null } = {}) {
  const blocks = (msg.content || []).filter(Boolean);
  const plain = blocks.filter((b) => b.type === 'text').map((b) => (b.text || '').trim()).filter(Boolean);
  const parts = splitBubbles(blocks.filter((b) => b.type !== 'text')).filter((c, i, all) => all.length === 1 || storableContent(c).length);
  if (!parts.length) parts.push([]);
  const calls = (msg.content || []).filter((b) => b && (b.type === 'tool_use' || b.type === 'server_tool_use')).map((b) => ({
    id: b.id, name: String(b.name || ''), input: b.input || {},
    ...(b.type === 'server_tool_use' ? { server: true } : {}), ...(b._invalid ? { invalid: true } : {}), ...(sentText(b) ? { sent: true } : {}),
  }));
  const saved = [];
  for (let i = 0; i < parts.length; i++) {
    const rec = await addAssistantMessage(convId, { ...msg, content: parts[i], usage: i ? null : msg.usage },
      { ...(i ? { part: saved[0].rec.id } : { ...(calls.length ? { calls } : {}), ...(plain.length ? { plain } : {}), ...(est ? { ctxEst: est.tokens, ...(est.images ? { ctxImages: est.images } : {}) } : {}) }), ...(i < parts.length - 1 ? { more: true } : {}) });
    saved.push({ rec, slot: rec.content.some((b) => b.type === 'tool_use') ? nextTs() : 0 });
  }
  return saved;
}

// ---------- 消息详情里的工具调用记录 ----------
// 一条助手消息所在的回合里，模型每一次被调用时返回了哪些工具调用（名称、参数、结果，按顺序），以及回合是怎么结束的。
// 用来判断「模型到底调用了几次」：例如只显示出一条消息时，是模型只调用了一次 send_message，还是客户端漏掉了后面的。
// all：这个会话按时间顺序的全部记录；id：被查看的那条助手消息。纯函数，只读已经保存的记录。
export function turnLogText(all, id) {
  const i = all.findIndex((r) => r.id === id);
  const rec = all[i];
  if (!rec || rec.role !== 'assistant' || rec.proactive) return '';
  const starts = (r) => r.role === 'event' || (r.role === 'user' && !r.toolResult);
  let a = i;
  while (a > 0 && !starts(all[a])) a--;
  let b = i + 1;
  while (b < all.length && !starts(all[b])) b++;
  const turn = all.slice(a, b);
  const results = new Map();
  for (const r of turn) if (r.toolResult) for (const x of r.content || []) if (x.type === 'tool_result') results.set(x.tool_use_id, x);
  // 同一次响应拆成的几条记录归为一组（第二条起带着第一条的 id）
  const groups = [];
  for (const r of turn) {
    if (r.role !== 'assistant' || r.proactive) continue;
    const key = r.part || r.id;
    if (groups.length && groups.at(-1).key === key) groups.at(-1).recs.push(r);
    else groups.push({ key, recs: [r] });
  }
  const at = groups.findIndex((g) => g.recs.some((r) => r.id === id));
  const out = [`所在回合的模型调用：共 ${groups.length} 次` + (groups.length > 1 ? `，这条消息出自第 ${at + 1} 次` : '') + '。'];
  groups.forEach((g, k) => {
    const head = g.recs[0].id === g.key ? g.recs[0] : null; // 第一条记录（可能已被删除）
    const stop = g.recs.at(-1).stop || '';
    const blocks = g.recs.flatMap((r) => (r.content || []).filter((x) => x.type === 'tool_use' || x.type === 'server_tool_use'));
    const known = !!(head && Array.isArray(head.calls));
    const calls = (known ? head.calls : blocks.map((x) => ({ id: x.id, name: x.name, input: x.input || {}, server: x.type === 'server_tool_use', invalid: !!x._invalid }))).map((c) => {
      const res = results.get(c.id);
      if (res) return { name: c.name, input: c.input, result: toolResultText(res.content), is_error: !!res.is_error };
      if (c.sent) return { name: c.name, input: c.input, result: MESSAGE_SENT + '（显示为一条独立的消息）' };
      if (c.server) return { name: c.name, input: c.input, result: '（服务端工具，由 Anthropic 执行，结果在回复内容里）' };
      return { name: c.name, input: c.input, result: c.invalid ? '（没有执行：参数不是完整的 JSON）' : '（没有执行，或它的结果记录已被删除）', is_error: true };
    });
    out.push('', `【第 ${k + 1} 次】结束原因：${stop || '（未记录）'}` + (g.recs.length > 1 ? ` · 保存为 ${g.recs.length} 条消息` : ''));
    if (head && head.plain && head.plain.length) out.push(`普通文本（没有发送给用户）：\n${head.plain.join('\n')}`);
    if (calls.length) out.push(`工具调用（按顺序，共 ${calls.length} 次）：`, wakeCallsText(calls));
    else if (known || stop !== 'tool_use') out.push('没有调用工具。');
    // 没有保存调用记录的响应：带着记录的第一条已被删除，或者是这项记录出现之前的消息。
    // 后一种里，只有一条记录且工具调用块都还在的，上面列出的就是全部；否则其中有压平成消息的 send_message，当时没有记下来
    if (!head) out.push('这次响应的第一条消息已被删除，工具调用记录随它一起删掉了' + (calls.length ? '；上面只有仍保存在消息里的调用。' : '。'));
    else if (!known && stop === 'tool_use' && (g.recs.length > 1 || !blocks.length)) {
      out.push('这次响应保存时还没有记下完整的工具调用（这项记录出现之前的消息）' + (calls.length ? '；上面只有仍保存在消息里的调用，用 send_message 发出的消息没有列出。' : '。'));
      if (!blocks.length) {
        out.push(g.recs.length === 1
          ? '从保存下来的内容可以确定：这次响应里模型只调用了一次 send_message（就是这一条消息），没有其他工具调用。'
          : `从保存下来的内容可以确定：这次响应里没有其他工具调用；这 ${g.recs.length} 条消息里，由 send_message 发出的是 ${g.recs.length - 1} 或 ${g.recs.length} 条（第一条可能是普通文本）。`);
      }
    }
    if (k === groups.length - 1 && stop === 'tool_use') {
      if (head && (head.noCallback || (!known && !blocks.length))) out.push('之后没有再次调用模型：这一次调用的工具只有发消息 / 发表情 / 预约唤醒，都已成功，也没有带 continue: true，客户端不为了返回结果再调用一次。回合到此结束。');
      else out.push('这次之后，这个回合里没有再保存模型的回复（没有再次调用，或下一次调用没有成功）。');
    }
  });
  return out.join('\n');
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
  const own = await db.convMessages(convId);
  // 跨会话上下文（设置里开启）：当前会话的消息不足设置的条数时，用其他会话在它之前的最近消息补足。
  // 只是把那些记录排在前面一起参与窗口的计算，不复制、不改动；排在一起之后仍然按时间升序。
  // 聊天的窗口在缓存有效时最多累积到 2 倍条数，所以多取一倍备用；条数设为「全部」时没有可补足的目标，不启用。
  const cap = Number(maxMessages ?? S.get('context.maxMessages')) || 0;
  const cross = !!S.get('context.crossConv') && cap > 0 && own.length > 0;
  const borrowed = cross ? await db.recentOthers(convId, own[0].ts, wake ? cap : cap * 2) : [];
  const records = borrowed.length ? [...borrowed, ...own] : own;
  let marks; // 窗口里有其他会话的消息时，各段开头的 <conversation> 标记需要的信息
  if (borrowed.length) {
    const titles = new Map((await db.all('conversations')).map((c) => [c.id, c.title || '']));
    marks = { current: convId, title: (id) => titles.get(id) || '' };
  }
  // 缓存时长：只有普通聊天可以在设置里选 1 小时；唤醒（本机与后台）始终是 5 分钟——
  // 两次唤醒之间读不到上一次的缓存，更长的时长只会让每次唤醒的写入更贵。
  const longCache = !wake && S.get('api.cacheTtl') === '1h';
  const { params, betas } = buildParams(wake ? { maxTokens: 16000 } : { longCache });
  const tools = wake ? wakeToolDefs({ server }) : chatToolDefs();
  // 普通聊天的历史窗口跟着缓存走（见 context.js 的 chatWindow），状态按会话保存在 conv.ctxWindow；
  // 这里只做决定，不保存——设置里的预览也会调用本函数。真正发出请求时由 runTurn 保存。
  // 定时唤醒不用它，仍然按条数截取。
  let window = null;
  let memories = null; // 放进 system 的记忆；null = 全部（定时唤醒总是全部）
  let held = false;    // 这一次有记忆被推迟
  if (!wake) {
    const limit = Number(maxMessages ?? S.get('context.maxMessages')) || 0;
    const ttl = longCache ? '1h' : '5m';
    const now = Date.now();
    // 「跨会话上下文」的开关变过：上一次的窗口不再适用，按重建处理
    const state = conv && conv.ctxWindow && !!conv.ctxWindow.cross === cross ? conv.ctxWindow : null;
    window = { ...chatWindow(records, state, { limit, ttl, now }), ttl, limit, cross };
    // 缓存还有效，而且这一次不裁剪窗口
    const warm = cacheWarm(state, { limit, ttl, now }) && window.reason !== 'trim' && window.reason !== 'cap';
    window.warm = warm;
    if (S.get('context.memory')) {
      // 缓存还有效、这一次也不裁剪窗口时，刚保存且内容就在对话记录里的记忆先不放进 system（见 context.js 的 memoryPlan）
      const all = (await db.all('memories')).sort((a, b) => a.createdAt - b.createdAt);
      const plan = memoryPlan(all, state, { warm, now, visible: memoryVisibility(own.filter((r) => r.ts >= window.from), convId, { toolsKept: tools.length > 0 }) });
      memories = plan.list;
      held = plan.held.length > 0;
      window.memAt = plan.memAt;
      window.memSig = plan.memSig;
      window.memAll = all;
    }
  }
  // 本机发出的请求：system 分块并带缓存断点（文字与完整的 system 相同）。上传给唤醒服务的那份保持为字符串，由它自己拼接。
  // 摘要去重：其他会话的总结如果覆盖的消息都已经原样借进了窗口，就不再放进 system
  let skipSummary = null;
  if (borrowed.length) {
    // 借来的范围从哪里开始：聊天是窗口的起点；唤醒按条数截取，取最后 cap 条里最早的一条（分段前移时实际带得更多，这样判断只会少去重）
    const start = window ? window.from : records[Math.max(0, records.length - cap)].ts;
    const range = { from: Math.max(start, borrowed[0].ts), before: own[0].ts };
    if (range.from < range.before) skipSummary = (x) => summaryCovered(x, range);
  }
  const sysOpts = { hasQuote: records.some((r) => r.quoteText), server: wake && server, memories, skipSummary, hasTools: tools.length > 0 };
  const build = (o) => (server ? buildSystem(conv, o) : buildSystemBlocks(conv, { ...o, longCache }));
  let system = await build(sysOpts);
  if (window) {
    // 推迟记忆只有在「工具定义和 system 因此与上一次请求逐字相同」时才有意义。
    // 别的地方变了（总结、表情包、开关、工具……）的话缓存反正要重写，这时把推迟的记忆一起放进去。
    const sig = (sys) => textSig(JSON.stringify(tools) + '\n' + systemText(sys));
    if (held && sig(system) !== (conv && conv.ctxWindow && conv.ctxWindow.sysSig)) {
      system = await build({ ...sysOpts, memories: window.memAll });
      const fresh = memoryPlan(window.memAll, null, { warm: false, visible: () => false, now: Date.now() });
      window.memAt = fresh.memAt;
      window.memSig = fresh.memSig;
    }
    window.sysSig = sig(system);
    delete window.memAll;
    // 念头池的历史状态块：缓存要重建时（过期、裁剪、system 或工具定义变了）只留最新的一份；缓存有效时不动（见 mindSnapshotFrom）
    if (mindOn()) {
      const rebuild = !window.warm || window.sysSig !== (conv && conv.ctxWindow && conv.ctxWindow.sysSig);
      window.mindFrom = mindSnapshotFrom(records.filter((r) => r.ts >= window.from), conv && conv.ctxWindow, { rebuild, hasThoughts: await mindHasThoughts() });
    } else if (conv && conv.ctxWindow && conv.ctxWindow.mindFrom != null) window.mindFrom = conv.ctxWindow.mindFrom;
    delete window.warm;
  }
  const messages = buildMessages(records, {
    maxMessages, stripImages, steady: !server, marks, ...(window ? { fromTs: window.from } : {}),
    // 定时唤醒（本机与上传给唤醒服务的快照）不带历史里的状态块：唤醒通知里另有此刻的状态
    mindFrom: wake ? false : window.mindFrom,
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
  // records：参与这次请求的全部记录（开着跨会话上下文时，前面是从其他会话借来的）
  return { body, betas, conv, records, window, marks };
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
      await markWindow(convId, step ? { at: Date.now() } : { from: window.from, ttl: window.ttl, limit: window.limit, at: Date.now(), memAt: window.memAt, memSig: window.memSig, sysSig: window.sysSig, mindFrom: window.mindFrom, cross: window.cross });
      let msg;
      try {
        msg = await streamMessage({ body, betas, signal: ac.signal, kind: 'chat', cont: step > 0, onUpdate: (m) => onUpdate?.(m) });
      } catch (e) {
        // 中断时留下已经收到的普通文本（记进详情），以及参数已经完整收到的 send_message（参数没收完的那一条不算发出）
        const partial = e.partial ? e.partial.content.filter((b) => b && ((b.type === 'text' && (b.text || '').trim()) || sentText(b))) : [];
        if (partial.length) {
          await saveResponse(convId, { content: partial, model: e.partial.model, stop_reason: e.name === 'AbortError' ? 'aborted' : 'error' });
        }
        throw e;
      }
      // 这个请求的上下文在本机的估算：只用于透明度页面里的对照，不影响请求
      const sized = contextBreakdown(body);
      const saved = await saveResponse(convId, msg, { est: { tokens: Math.round(sized.total), images: sized.images } });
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
        for (const { rec, slot } of saved) {
          if (!slot) continue;
          const ids = new Set(rec.content.filter((b) => b.type === 'tool_use').map((b) => b.id));
          // 工具留给界面的附加信息（例如发送的是哪张表情），按 tool_use id 记在发起调用的那条助手消息上
          const meta = Object.fromEntries(ran.filter((x) => x.meta && ids.has(x.result.tool_use_id)).map((x) => [x.result.tool_use_id, x.meta]));
          if (Object.keys(meta).length) { rec.toolMeta = { ...(rec.toolMeta || {}), ...meta }; await saveRecord(rec); }
          // 已经压平成文字记录的 send_message 不在任何一条记录的 tool_use 里，它们的结果也就不保存
          const mine = results.filter((r) => ids.has(r.tool_use_id));
          if (mine.length) await addToolResults(convId, mine, { ts: slot });
        }
        // 这一轮只用了「结果里没有新信息」的工具且都成功：发消息、发表情（要展示的内容已经在对话里，结果只有「已发送」）、
        // 预约唤醒（「已预约」）。不为了把结果交回去再调用一次模型，回合到此结束；没有压平的工具结果随下一次请求一起带上。
        // 两个条件：这次响应里已经有展示给用户的内容——发出了消息或表情（普通文本不展示，不算）；只预约、没有发出任何东西时照常回调，
        // 否则用户什么都看不到。没有任何一次调用带 continue: true（模型要接着发消息或做别的事时自己提出）。
        const quiet = (u) => isOutputTool(u.name) || isTerminalTool(u.name);
        const shown = uses.some((u) => isOutputTool(u.name));
        const more = uses.some((u) => u.input && u.input.continue === true);
        if (uses.every(quiet) && results.every((r) => !r.is_error) && shown && !more) {
          saved[0].rec.noCallback = true; // 记下回合是这样结束的（消息详情里说明）
          await saveRecord(saved[0].rec);
          break;
        }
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
