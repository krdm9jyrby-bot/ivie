// 上下文构建：把本地记录转换为 API 请求的 system / messages。
// 这里是客户端向模型注入内容的唯一位置，注入的全部是客观信息。
import { db } from './db.js';
import { S } from './settings.js';
import * as core from './wake-core.js';
import { recordText } from './text.js';
import { allStickers } from './stickers.js';
import { cacheMark } from './anthropic.js';

export function tzName() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

export const fmtTime = (ts, tz = tzName()) => core.fmtTime(ts, tz);
export const fmtDate = (ts, tz = tzName()) => core.fmtDate(ts, tz);
export const fmtGap = core.fmtGap;

// "UTC+08:00"
export function tzOffset(ts = Date.now(), tz = tzName()) {
  const p = core.timeParts(ts, tz);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  const min = Math.round((asUtc - Math.floor(ts / 60000) * 60000) / 60000);
  const sign = min < 0 ? '-' : '+';
  const a = Math.abs(min);
  return `UTC${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

// 用户消息的时间标签。在消息创建时生成并持久化，之后不再变化。
export function metaTag(ts, prevTs) {
  const since = prevTs ? ` since_last_message="${fmtGap(ts - prevTs)}"` : '';
  return `<meta time="${fmtTime(ts)}"${since}/>`;
}

export const eventTag = (o) => core.eventTag({ tz: tzName(), ...o });

// 用户发送的表情：标签说明紧随其后的图片来自表情包库及其名称
export const stickerTag = (name) => `<sticker name="${core.escAttr(name)}"/>`;

// 引用回复的标记：用户引用了此前的一条消息。与时间标签一样在发送时生成并持久化。
export const QUOTE_MAX = 500;
export function quoteTag({ role, ts, text }) {
  const body = String(text || '').replace(/<\/quote>/gi, '< /quote>');
  const time = ts ? ` time="${fmtTime(ts)}"` : '';
  return `<quote from="${role === 'assistant' ? 'assistant' : 'user'}"${time}>${body}</quote>`;
}

export async function lastMessageTs() {
  const all = await db.all('conversations');
  return all.reduce((m, c) => Math.max(m, c.lastMessageAt || 0), 0);
}

// ---------- system ----------

// 工具调用之后怎么结束回合：措辞是用户给的（2026-12-06），全局适用，取代逐个工具在结果里说明。改这句先问用户
export const TOOL_END_NOTE = '工具调用结束后，若无新内容需要表达，可直接以空文本结束回合，无需复述、总结或交代已完成的操作。';

// server：这份 system 将上传给唤醒服务用于后台唤醒（那里没有 view_sticker / read_history）
// 返回 { head, tail }：tail 是「读过的 Notion 页面」，它变动得最频繁，单独成块以便分别缓存。两者拼起来就是完整的 system。
// memories：要放进 <long_term_memory> 的条目（普通聊天由 memoryPlan 决定，见下）；不给时用全部
// skipSummary：(总结) => 这条总结不放进 system（跨会话上下文：它覆盖的消息已经原样在对话记录里）
// hasTools：这次请求提供了工具（聊天与唤醒都适用）——客户端说明里多一句工具调用之后怎么结束回合
async function systemParts(conv, { hasQuote = false, server = false, memories = null, skipSummary = null, hasTools = false } = {}) {
  const s = S.all;
  const out = [];
  const custom = (s.systemPrompt || '').trim();
  if (custom) out.push(custom);

  const notes = [];
  if (s.context.time) {
    notes.push(`用户所在时区：${tzName()}（${tzOffset()}）。`);
    notes.push('用户消息开头的 <meta> 由客户端添加：该消息的发送时间，以及距上一条消息的间隔。');
  }
  if (s.proactive.enabled) {
    notes.push('<system_event> 是客户端产生的事件（如定时唤醒），不是用户输入。');
  }
  if (hasQuote) {
    notes.push('用户消息中的 <quote> 是用户引用的此前某条消息的摘录。');
  }
  if (mindOn(s)) notes.push(core.mindNote({ agent: mindAgentOn(s) }));
  if (hasTools) notes.push(TOOL_END_NOTE);
  if (s.context.crossConv) {
    notes.push('对话记录里的 <conversation> 由客户端添加：当前会话的消息不足设定条数时，用其他会话在此之前的最近消息补足。标签之后的消息属于标签所示的会话，带 current="true" 的是当前会话。');
  }
  if (notes.length) {
    out.push('<client_context>\n以下信息由通讯客户端提供。\n' + notes.join('\n') + '\n</client_context>');
  }

  if (s.context.memory) {
    const mems = memories || (await db.all('memories')).sort((a, b) => a.createdAt - b.createdAt);
    if (mems.length) {
      out.push(core.memoryBlock(mems.map((m) => core.memoryLine(m.id, m.updatedAt || m.createdAt, tzName(), m.content))));
    }
  }

  if (s.context.stickers) {
    const list = allStickers();
    if (list.length) {
      out.push(`<stickers>\n表情包库（括号内为说明）。用户消息里的 <sticker name="…"/> 表示紧随其后的图片是其中一张。\n` +
        list.map((x) => `- ${x.name}${x.desc ? `（${x.desc}）` : ''}`).join('\n') + '\n</stickers>');
    }
  }

  if (s.context.summaries) {
    const sums = (await db.all('summaries')).sort((a, b) => a.createdAt - b.createdAt);
    const convs = (await db.all('conversations')).sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0));
    const lines = [];
    for (const x of sums.filter((x) => x.convId === conv?.id)) {
      lines.push(`[本会话 · 截至 ${fmtTime(x.toTs || x.createdAt)}]\n${x.content}`);
    }
    const others = convs.filter((c) => c.id !== conv?.id).slice(0, 5);
    for (const c of others.reverse()) {
      const latest = sums.filter((x) => x.convId === c.id).at(-1);
      if (latest && !(skipSummary && skipSummary(latest))) lines.push(`[会话「${c.title || '未命名'}」 · 截至 ${fmtTime(latest.toTs || latest.createdAt)}]\n${latest.content}`);
    }
    if (lines.length) out.push('<conversation_summaries>\n' + lines.join('\n\n') + '\n</conversation_summaries>');

    if (s.context.historyTools && !server) {
      const list = convs.filter((c) => c.id !== conv?.id && c.lastMessageAt).slice(0, 8);
      if (list.length) {
        out.push('<other_conversations>\n本客户端保存的其他会话（方括号内为会话 id）。\n' +
          list.map((c) => `- [${c.id}] ${c.title || '未命名'} · 最后活动 ${fmtDate(c.lastMessageAt)}`).join('\n') +
          '\n</other_conversations>');
      }
    }
  }
  // 模型读过的 Notion 页面：总是放在最后。上传给唤醒服务的那一份不含这一块——
  // 条目会另外上传，由唤醒服务按同样的格式拼接，因为它在后台唤醒之后还要自己更新。
  let tail = '';
  if (!server && notionReadOn(s)) tail = core.notionReadBlock(((await db.get('kv', 'notionRead')) || {}).pages, tzName());
  return { head: out.join('\n\n'), tail };
}

// 完整的 system 文本
export async function buildSystem(conv, opts) {
  const { head, tail } = await systemParts(conv, opts);
  return [head, tail].filter(Boolean).join('\n\n');
}

// 发送时的形式：同样的文字分成至多两个文字块，各带一个缓存断点。
// 提示缓存按前缀匹配（工具定义 → system → 历史消息）。有了这两个断点，
// 即使历史消息的开头变了（窗口前移、编辑或删除了旧消息），工具定义和 system 仍然能从缓存读取；
// 「读过的 Notion 页面」更新时，它前面的部分也仍然能读取。
// longCache：断点用 1 小时的缓存（与请求里其余的断点一致）
export async function buildSystemBlocks(conv, { longCache = false, ...opts } = {}) {
  const { head, tail } = await systemParts(conv, opts);
  const blocks = [];
  if (head) blocks.push({ type: 'text', text: head, cache_control: cacheMark(longCache) });
  if (tail) blocks.push({ type: 'text', text: (head ? '\n\n' : '') + tail, cache_control: cacheMark(longCache) });
  return blocks;
}

// 请求里的 system（字符串或文字块数组）还原成完整文本
export const systemText = (system) => (typeof system === 'string' ? system : Array.isArray(system) ? system.map((b) => (b && b.text) || '').join('') : '');

// 是否保存并提供模型读过的 Notion 页面：需要开关打开、Notion 工具已启用且唤醒服务已填写
// 念头池是否开启（「念头」App 里的开关）
export const mindOn = (s = S.all) => !!(s.mind && s.mind.enabled);
// 念头整理（js/mind-agent.js）：念头池开启、并且打开了它的开关
export const mindAgentOn = (s = S.all) => mindOn(s) && !!s.mind.agent;

export const notionReadOn = (s = S.all) => !!(s.context.notionRead && s.notion.enabled && (s.proactive.serverUrl || '').trim() && s.proactive.serverToken);

// ---------- messages ----------

const THINKING = new Set(['thinking', 'redacted_thinking']);

// 清理一条已保存的助手消息，使其可以安全地重新发送：
// - 已完成的轮次不回传 thinking 块（全部移除是 API 允许的形式，历史可自由编辑）
// - fallback 块之前的 thinking / tool_use 按 API 要求省略，fallback 块保持原位
const TOOL_BLOCK = /^(tool_use|server_tool_use|.*_tool_result)$/;

export function cleanAssistantContent(blocks, { keepThinking = false, stripTools = false, stripFallback = false } = {}) {
  const lastFallback = blocks.map((b) => b && b.type).lastIndexOf('fallback');
  const out = [];
  blocks.forEach((b, i) => {
    if (!b || typeof b !== 'object') return;
    if (THINKING.has(b.type) && (!keepThinking || i < lastFallback)) return;
    if (b.type === 'tool_use' && i < lastFallback) return;
    if (b.type === 'fallback' && stripFallback) return;  // 请求未启用 fallback 时不能回传该块
    if (stripTools && TOOL_BLOCK.test(b.type)) return;    // 请求不带 tools 时不能出现工具块
    if (b.type === 'text' && !(b.text || '').trim()) return;
    const { _invalid, ...rest } = b;
    out.push(rest);
  });
  return out;
}

function userContent(rec, { time, mind, stripImages, stripTools, stubs }) {
  const blocks = [];
  if (rec.toolResult) {
    if (stripTools) return []; // 目前凡是 stripImages 的请求（上传给唤醒服务的快照）也都 stripTools，工具结果里的图片不会外传
    return rec.content.map((b) => (stubs && stubs.has(b.tool_use_id) ? { type: 'tool_result', tool_use_id: b.tool_use_id, content: stubs.get(b.tool_use_id) } : { ...b }));
  }
  if (time && rec.metaText) blocks.push({ type: 'text', text: rec.metaText });
  // 念头池在这条消息发出时的状态：和时间标签一样在创建时生成并保存，之后不再变化（所以不影响提示缓存）
  if (mind && rec.mindText) blocks.push({ type: 'text', text: rec.mindText });
  if (rec.quoteText) blocks.push({ type: 'text', text: rec.quoteText });
  if (rec.stickerText) blocks.push({ type: 'text', text: rec.stickerText });
  for (const b of rec.content || []) {
    if (b.type === 'image' && stripImages) blocks.push({ type: 'text', text: '[图片]' });
    else if (b.type === 'text' && !b.text) continue;
    else blocks.push({ ...b });
  }
  return blocks;
}

// 保证 tool_use / tool_result 成对（用户删除消息或中断后可能出现孤立块）
function repairToolPairs(msgs) {
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === 'assistant') {
      const next = msgs[i + 1];
      const answered = new Set(next && next.role === 'user'
        ? next.content.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id) : []);
      m.content = m.content.filter((b) => b.type !== 'tool_use' || answered.has(b.id));
    } else {
      const prev = msgs[i - 1];
      const asked = new Set(prev && prev.role === 'assistant'
        ? prev.content.filter((b) => b.type === 'tool_use').map((b) => b.id) : []);
      m.content = m.content.filter((b) => b.type !== 'tool_result' || asked.has(b.tool_use_id));
    }
  }
}

function mergeAdjacent(msgs) {
  const out = [];
  for (const m of msgs) {
    if (!m.content.length) continue;
    const last = out.at(-1);
    if (last && last.role === m.role) last.content.push(...m.content);
    else out.push({ role: m.role, content: [...m.content] });
  }
  return out;
}

// 当前回合 + 上一回合的读取结果保留全文
const KEEP_FULL_TURNS = 2;

// ---------- 普通聊天的历史窗口 ----------
// 提示缓存按前缀匹配：窗口的开头一动，后面的历史就要全部重新写入缓存。所以窗口不按条数滑动，而是跟着缓存走：
//   - 缓存还有效（距上一次请求不到缓存时长）：开头不动，窗口只增不移；
//   - 缓存已经过期（这一次本来就要整段重写）：裁剪回用户设置的条数；
//   - 一直连着聊：最多累积到设置条数的 2 倍，超过才强制裁剪回设置的条数。
// 所以实际携带的是「设置的条数 ~ 2 倍」，只多不少。

const inWindow = (r) => r.role === 'user' || r.role === 'assistant' || r.role === 'event';
export const cacheTtlMs = (ttl) => (ttl === '1h' ? 3600000 : 300000);

// 上一次请求写下的缓存还在：同一个缓存时长、同一个条数设置，并且还没有过期（只看时间，是估计）
export const cacheWarm = (state, { limit, ttl = '5m', now = Date.now() } = {}) =>
  !!state && state.limit === limit && state.ttl === ttl && now - (Number(state.at) || 0) < cacheTtlMs(state.ttl);

// 决定这一次请求的窗口从哪里开始。纯函数：
//   state  这个会话上一次请求留下的窗口状态 { from, at, ttl, limit }（没有则为空）
//          from：窗口第一条记录的时间戳（0 = 从头开始）；at：上一次请求发出的时间；ttl / limit：当时的缓存时长与设置的条数
//   limit  设置的条数（0 = 全部）；ttl：这一次请求的缓存时长（'5m' | '1h'）；now：当前时间
// 返回 { from, reason }。reason：all 没有超过条数 / keep 缓存有效，开头不动 / trim 缓存已过期，裁剪 / cap 累积到上限，强制裁剪
export function chatWindow(records, state, { limit, ttl = '5m', now = Date.now() } = {}) {
  const recs = records.filter(inWindow);
  if (!(limit > 0) || recs.length <= limit) return { from: 0, reason: 'all' };
  const trimmed = recs[recs.length - limit].ts;
  if (!cacheWarm(state, { limit, ttl, now })) return { from: trimmed, reason: 'trim' };
  const from = Number(state.from) || 0;
  if (recs.filter((r) => r.ts >= from).length > limit * 2) return { from: trimmed, reason: 'cap' };
  return { from, reason: 'keep' };
}

// ---------- 长期记忆：缓存有效期间，刚保存的条目先不放进 system ----------
// <long_term_memory> 在 system 的开头：加进一条，后面的全部历史都要重新写入缓存。
// 而刚保存的记忆，内容本来就在这次请求的对话记录里（模型自己的 save_memory 调用，或自动提取所依据的那些消息）。
// 所以缓存还有效时沿用上一次的记忆列表，等缓存本来就要重建时（过期、窗口裁剪、别的记忆有了变动）再一起放进去。
// 只推迟「内容确实在对话记录里」的新条目；其余的变动（手动增删改、提取时的修改、唤醒里保存的、别的会话保存的）立即生效。

// 一段文字的短签名（只用来判断「和上一次是不是同一份」）
export function textSig(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}:${h.toString(36)}`;
}
const memSig = (list) => textSig(list.map((m) => `${m.id}:${m.updatedAt || m.createdAt}`).join('|'));

// 决定这一次请求的 system 里放哪些记忆。纯函数：
//   all      全部记忆（按创建时间升序）
//   state    这个会话上一次请求留下的状态（conv.ctxWindow）：memAt 是上一次放进全部记忆的时间，memSig 是当时那份列表的签名
//   warm     缓存还有效，而且这一次不会裁剪窗口
//   visible  (m) => 这条记忆的内容是否就在这次请求的对话记录里
// 返回 { list, held, memAt, memSig }：list 放进 system；held 是这一次先不放的。
export function memoryPlan(all, state, { warm, visible, now = Date.now() }) {
  const fresh = () => ({ list: all, held: [], memAt: now, memSig: memSig(all) });
  const at = Number(state && state.memAt) || 0;
  if (!warm || !at) return fresh();
  const base = all.filter((m) => m.createdAt <= at);
  if (memSig(base) !== state.memSig) return fresh(); // 原有的条目被修改或删除过：system 反正要变
  const newer = all.filter((m) => m.createdAt > at);
  if (!newer.every(visible)) return fresh();          // 有一条不在对话记录里：必须放进去，那就全部放进去
  return { list: base, held: newer, memAt: at, memSig: state.memSig };
}

// 这次请求的对话记录里看得到哪些记忆。recs：窗口内的记录；返回 (m) => boolean。
//   模型在这个会话里用 save_memory 保存的：对应的调用和结果都在窗口里，内容一致
//   自动提取的：所依据的消息都在窗口里（srcFrom 是那一批消息里最早一条的时间）
// 保存之后被编辑过的不算（对话记录里是旧内容）。toolsKept：这次请求是否回传历史里的工具块。
export function memoryVisibility(recs, convId, { toolsKept = true } = {}) {
  const list = recs.filter(inWindow);
  let start = 0;
  while (start < list.length && (list[start].role === 'assistant' || list[start].toolResult)) start++;
  const win = list.slice(start);
  const from = win.length ? win[0].ts : Infinity;
  const saved = new Map(); // 记忆 id → 保存时的内容
  if (toolsKept) {
    const uses = new Map();
    for (const r of win) {
      if (r.role === 'assistant') for (const b of r.content || []) if (b.type === 'tool_use' && b.name === 'save_memory') uses.set(b.id, String((b.input && b.input.content) || '').trim());
      if (r.toolResult) for (const b of r.content || []) {
        const m = !b.is_error && uses.has(b.tool_use_id) && /^已保存（id: (.+)）$/.exec(typeof b.content === 'string' ? b.content : '');
        if (m) saved.set(m[1], uses.get(b.tool_use_id));
      }
    }
  }
  return (m) => {
    if (m.convId !== convId || (m.updatedAt || m.createdAt) !== m.createdAt) return false;
    if (m.source === 'model') return saved.get(m.id) === m.content;
    if (m.source === 'auto') return m.srcFrom != null && m.srcFrom >= from;
    return false;
  };
}

// ---------- 念头池：历史里的状态块只在缓存重建时清理 ----------
// 状态块随用户消息保存（rec.mindText），连着聊时窗口里会攒下好几份旧的。它们在前缀里，缓存有效时不能动；
// 缓存本来就要重建时（过期、窗口裁剪、system 或工具定义变了），只留最新的一份，更早的不再发送。
// 本地记录里的状态块一份不删，只是决定发不发。
// 返回「从哪个时间戳起带上状态块」。纯函数：
//   recs         窗口内的记录；state：这个会话上一次请求留下的状态（conv.ctxWindow.mindFrom）
//   rebuild      这一次请求的缓存要重建；hasThoughts：念头池此刻不是空的
export function mindSnapshotFrom(recs, state, { rebuild, hasThoughts }) {
  const prev = Number(state && state.mindFrom) || 0;
  if (!rebuild) return prev; // 缓存有效：前缀保持不动，新的状态块只会出现在末尾
  const users = recs.filter((r) => r.role === 'user' && !r.toolResult);
  const latest = users.filter((r) => r.mindText).at(-1);
  if (!latest) return prev;
  // 池已经空了，而最新的一份不是刚随这条消息生成的：留着它只是一份过时的状态（例如用户清空了念头池），一并不带
  if (!hasThoughts && latest !== users.at(-1)) return latest.ts + 1;
  return latest.ts;
}

// ---------- 跨会话上下文 ----------
// 当前会话的消息不足设置的条数时，用其他会话在它之前的最近消息补足。只是在构建请求时把那些记录排在前面，
// 不复制、不迁移、不改动任何记录。排在一起之后仍然按时间升序，所以窗口（chatWindow）照常按一个时间戳起点工作：
// 缓存有效时起点不动，重建时裁回设置的条数——当前会话自己够了，借来的就不再带。

// 一段消息开头的标记：之后的消息属于哪个会话
export function convMark({ id, title, current = false }) {
  return `<conversation id="${core.escAttr(id)}" title="${core.escAttr(title || '未命名')}"${current ? ' current="true"' : ''}/>`;
}

// 其他会话的这条总结是否已经被对话记录完整覆盖：它总结的那些消息都在借来的范围 [from, before) 里
export const summaryCovered = (x, { from, before }) => before > 0 && Number(x.fromTs) >= from && Number(x.toTs || x.fromTs) < before;

// records：按时间升序的本地记录（user / assistant / event）
// fromTs：窗口的起点（普通聊天，由 chatWindow 决定）。给出时只取这个时间戳及之后的记录，不再按条数截取。
// 没有给出 fromTs 时（定时唤醒）按条数截取——
// steady：窗口分段前移（默认）。记录数超过上限后，不是每一轮都丢掉最早的一条，而是每攒够一段（上限的四分之一）才整体前移一次，
// 所以实际携带的是「上限 ~ 上限 × 1.25」条，只多不少。上传给唤醒服务的快照精确截取最近的若干条（steady: false）。
// mindFrom：从哪个时间戳起带上随消息保存的念头池状态块（见 mindSnapshotFrom）；false = 都不带（定时唤醒：通知里另有此刻的状态）；不给 = 都带
// marks：{ current, title(id) }——records 里混有其他会话的消息时（跨会话上下文），在每一段的开头加一个 <conversation> 标记
export function buildMessages(records, { maxMessages, fromTs, mindFrom, marks, stripImages = false, stripTools = false, stripFallback = false, steady = true } = {}) {
  const s = S.all;
  const limit = maxMessages ?? s.context.maxMessages;
  let recs = records.filter(inWindow);
  if (fromTs != null) {
    recs = recs.filter((r) => r.ts >= fromTs);
  } else if (limit > 0 && recs.length > limit) {
    const step = steady ? Math.max(1, Math.round(limit / 4)) : 1;
    recs = recs.slice(Math.floor((recs.length - limit) / step) * step);
  }
  // 窗口必须从一条真实的用户消息或事件开始
  let start = 0;
  while (start < recs.length && (recs[start].role === 'assistant' || recs[start].toolResult)) start++;
  recs = recs.slice(start);

  // 有些工具结果（如读取的 Notion 页面原文）只在产生它的那一回合和紧接着的下一回合完整保留；
  // 更早的换成工具自己提供的一行引用，需要时由模型重新读取。
  const stubs = new Map();
  const turnStarts = recs.filter((r) => r.role === 'user' && !r.toolResult).map((r) => r.ts);
  const keepFrom = turnStarts.length >= KEEP_FULL_TURNS ? turnStarts.at(-KEEP_FULL_TURNS) : 0;
  for (const r of recs) {
    if (r.role !== 'assistant' || !r.toolMeta || r.ts >= keepFrom) continue;
    for (const [id, meta] of Object.entries(r.toolMeta)) if (meta && meta.stub) stubs.set(id, meta.stub);
  }

  // 跨会话上下文：窗口里有其他会话的消息时，每换一个会话就先放一个标记（只有当前会话时不加任何东西）
  if (marks && recs.some((r) => r.convId !== marks.current)) {
    const out = [];
    let prev = null;
    for (const r of recs) {
      if (r.convId !== prev) out.push({ role: 'mark', text: convMark({ id: r.convId, title: marks.title(r.convId), current: r.convId === marks.current }) });
      prev = r.convId;
      out.push(r);
    }
    recs = out;
  }

  let msgs = recs.map((r) => {
    if (r.role === 'mark') return { role: 'user', content: [{ type: 'text', text: r.text }] };
    if (r.role === 'event') return { role: 'user', content: [{ type: 'text', text: r.eventText }] };
    if (r.role === 'assistant') return { role: 'assistant', content: cleanAssistantContent(r.content || [], { stripTools, stripFallback }) };
    return { role: 'user', content: userContent(r, { time: s.context.time, mind: mindOn(s) && mindFrom !== false && r.ts >= (Number(mindFrom) || 0), stripImages, stripTools, stubs }) };
  });
  msgs = mergeAdjacent(msgs);
  repairToolPairs(msgs);
  // tool_result 必须位于用户消息内容的最前面
  for (const m of msgs) {
    if (m.role === 'user') {
      m.content = [...m.content.filter((b) => b.type === 'tool_result'), ...m.content.filter((b) => b.type !== 'tool_result')];
    }
  }
  msgs = mergeAdjacent(msgs);
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  return msgs;
}

// 纯文本形式的对话记录（供总结、记忆提取、历史检索使用）
export { recordText };

// ids：每条开头带上消息 id（念头整理的输入、read_messages 的结果）；max：每条最多保留多少字符（超出的部分以「…」代替）；tz：时区，默认本机
export function transcript(records, { ids = false, max = 0, tz } = {}) {
  const lines = [];
  for (const r of records) {
    let t = recordText(r);
    if (!t) continue;
    if (max > 0 && t.length > max) t = t.slice(0, max) + '…';
    lines.push(`${ids ? `[${r.id}] ` : ''}[${fmtTime(r.ts, tz)}] ${r.role === 'user' ? '用户' : '模型'}：${t}`);
  }
  return lines.join('\n');
}
