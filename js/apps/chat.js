// 「聊天」App：会话列表 + 聊天室。
import { h, icon, makePage, pushPage, popPage, toast, confirmBox, promptBox, actionSheet, viewText, copyText, readImage, pickFile, shortTime } from '../ui.js';
import { registerApp } from '../apps.js';
import { on } from '../bus.js';
import { db } from '../db.js';
import { S } from '../settings.js';
import { assets } from '../appearance.js';
import { renderMarkdown } from '../markdown.js';
import { describeError, textOf } from '../anthropic.js';
import {
  createConversation, listConversations, updateConversation, deleteConversation,
  addUserMessage, runTurn, retryTurn, regenerate, deleteMessage, editMessage, deleteAfter, textRuns, sentText, turnLogText, isRunning, setWaiting, stop,
} from '../engine.js';
import { searchMessages, snippet, parseTerms } from '../search.js';
import { stickerById, stickerByName, stickerUrl } from '../stickers.js';
import { openStickerPanel } from '../pages-stickers.js';
import { speak, speakingId, ttsEnabled, unlockAudio } from '../tts.js';
import { getWake } from '../wake-state.js';
import { wakeCallsText, wakeRoundsText, addUsage, usageText } from '../wake-core.js';
import { openMemories, openSummaries, runSummary, runExtract } from '../pages-memory.js';

// ---------- 会话列表 ----------

function openList() {
  const add = h('button', { class: 'bar-btn', 'aria-label': '新建对话', onClick: async () => openRoom((await createConversation()).id) }, icon('plus'));
  const find = h('button', { class: 'bar-btn', 'aria-label': '搜索聊天记录', onClick: () => openSearch() }, icon('search'));
  const p = makePage({ title: '聊天', right: [find, add], className: 'chat-list' });
  const render = async () => {
    const list = await listConversations();
    p.body.replaceChildren(list.length
      ? h('div', { class: 'conv-list' }, list.map((c) => h('button', { class: 'conv', type: 'button', onClick: () => openRoom(c.id) },
        h('div', { class: 'conv-main' },
          h('div', { class: 'conv-title' }, c.title || '新对话'),
          h('div', { class: 'conv-preview' }, c.preview || '')),
        h('div', { class: 'conv-time' }, c.lastMessageAt ? shortTime(c.lastMessageAt) : ''))))
      : h('div', { class: 'empty' }, '还没有对话。',
        h('button', { class: 'btn btn-primary empty-btn', onClick: async () => openRoom((await createConversation()).id) }, '开始对话')));
  };
  const offs = [on('conversations-changed', render), on('message-saved', render)];
  render();
  pushPage(p.el, { kind: 'app', onClose: () => offs.forEach((f) => f()) });
}

// ---------- 搜索 ----------

function highlight(text, terms) {
  const out = [];
  const low = text.toLowerCase();
  let i = 0;
  while (i < text.length) {
    let at = -1;
    let len = 0;
    for (const t of terms) { const k = low.indexOf(t, i); if (k >= 0 && (at < 0 || k < at)) { at = k; len = t.length; } }
    if (at < 0) { out.push(text.slice(i)); break; }
    if (at > i) out.push(text.slice(i, at));
    out.push(h('mark', null, text.slice(at, at + len)));
    i = at + len;
  }
  return out;
}

// convId 不为空时默认只搜当前对话，可切换为全部
function openSearch(convId = '') {
  const p = makePage({ title: '搜索聊天记录', className: 'search' });
  const input = h('input', { class: 'search-input', type: 'search', placeholder: '输入关键词，空格分隔多个词', 'aria-label': '搜索关键词', autocapitalize: 'off', autocomplete: 'off' });
  let scope = convId;
  const scopeBtn = convId ? h('button', { class: 'link search-scope', type: 'button', onClick: () => { scope = scope ? '' : convId; run(); } }) : null;
  const results = h('div', { class: 'search-results' });
  p.el.insertBefore(h('div', { class: 'search-bar' }, input, scopeBtn), p.body);
  p.body.append(results);
  let seq = 0;
  async function run() {
    const mine = ++seq;
    if (scopeBtn) scopeBtn.textContent = scope ? '仅当前对话 · 改为搜索全部' : '全部对话 · 改为仅当前对话';
    const terms = parseTerms(input.value);
    if (!terms.length) { results.replaceChildren(h('div', { class: 'empty' }, '在全部聊天记录的文字中查找。')); return; }
    const hits = await searchMessages(input.value, { convId: scope, limit: 100 });
    if (mine !== seq) return; // 已有更新的输入
    const convs = new Map((await db.all('conversations')).map((c) => [c.id, c]));
    results.replaceChildren(hits.length
      ? h('div', { class: 'conv-list' }, hits.map((r) => h('button', {
        class: 'conv hit', type: 'button', 'data-hit': r.id,
        onClick: () => (convId && r.convId === convId ? jumpInOpenRoom(r) : openRoom(r.convId, { focusId: r.id })),
      }, h('div', { class: 'conv-main' },
        h('div', { class: 'conv-title' }, `${r.role === 'user' ? '我' : '对方'} · ${convs.get(r.convId)?.title || '新对话'}`),
        h('div', { class: 'conv-preview hit-text' }, highlight(snippet(r.text, terms), terms))),
      h('div', { class: 'conv-time' }, shortTime(r.ts)))))
      : h('div', { class: 'empty' }, '没有找到相关记录。'));
  }
  // 从聊天室里打开搜索：返回聊天室并定位，而不是再叠一层同一个对话
  function jumpInOpenRoom(r) { popPage(); setTimeout(() => roomJumpers.get(r.convId)?.(r.id), 260); }
  let timer = 0;
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 180); });
  run();
  pushPage(p.el);
  setTimeout(() => input.focus(), 320);
}

const roomJumpers = new Map(); // convId -> 定位到某条消息的函数（聊天室打开期间有效）

// 消息详情里的 Token 用量：这条回复那一次 API 调用的用量；所在回合调用了不止一次（用了工具）时，再给出整个回合的合计。
// 数字是 API 返回的原样，只做累加。定时唤醒时发出的消息，用量记在那条唤醒事件上。
async function usageLines(convId, rec) {
  if (rec.role !== 'assistant') return [];
  const all = await db.convMessages(convId);
  const i = all.findIndex((r) => r.id === rec.id);
  // 一次回复分成多条消息时，那一次调用的用量记在第一条上（part 是第一条的 id）
  if (!rec.usage && rec.part) rec = all.find((r) => r.id === rec.part) || rec;
  if (!rec.usage) return [];
  const starts = (r) => r.role === 'event' || (r.role === 'user' && !r.toolResult);
  let a = Math.max(i, 0);
  while (a > 0 && !starts(all[a])) a--;
  let b = i + 1;
  while (b < all.length && !starts(all[b])) b++;
  let total = null;
  for (const r of all.slice(a, b)) if (r.role === 'assistant' && r.usage) total = addUsage(total, r.usage);
  return [`Token 用量：${usageText(addUsage(null, rec.usage))}`, total && total.calls > 1 ? `所在回合合计：${usageText(total)}` : ''];
}

// ---------- 消息渲染 ----------

function avatar(kind) {
  const src = kind === 'user' ? assets.avatarUser : assets.avatarModel;
  return h('div', { class: 'avatar avatar-' + kind }, src ? h('img', { src, alt: '' }) : null);
}

function toolLabel(b) {
  const i = b.input || {};
  const arg = i.query || i.title || i.content || i.note || i.conversation_id || (i.delay_minutes != null ? `${i.delay_minutes} 分钟后` : '');
  return b.name + (arg ? ' · ' + String(arg).slice(0, 40) : '');
}

const STOP_NOTES = { max_tokens: '已达到输出上限，回复被截断', aborted: '已停止', error: '连接中断，回复不完整' };
const WAKE_TEXT = { message_sent: '已发送消息', no_message: '未发送消息', error: '出错' };

// 把一条助手消息的内容块渲染成若干气泡 / 标记
function assistantParts(content, { live = false, toolMeta = null } = {}) {
  const out = [];
  let text = '';
  let run = 0;       // 第几段连续文字（与 engine.textRuns 对应，编辑时用）
  let inRun = false;
  const flush = () => {
    if (inRun) { if (text) out.push(h('div', { class: 'bubble bubble-model md', 'data-run': run, html: renderMarkdown(text) })); run++; }
    text = '';
    inRun = false;
  };
  for (const b of content || []) {
    if (!b) continue;
    // 正在接收的回复里的普通文本不展示（保存时记进详情，见 engine.js 的 saveResponse）；保存下来的记录里的文字块是发出的消息
    // （这项改动之前保存的记录里也可能是当时照常显示的普通文本）
    if (b.type === 'text') { if (live) continue; text += b.text || ''; inRun = true; continue; }
    flush();
    if (b.type === 'thinking' && b.thinking) {
      out.push(h('details', { class: 'thinking', open: true }, h('summary', null, '思考摘要'), h('div', { class: 'thinking-body' }, b.thinking))); // 默认展开，可手动折叠
    } else if (b.type === 'tool_use' && b.name === 'send_sticker') {
      // 模型发送的表情：优先按当时记录的 id 查找（之后改名也能显示），其次按名称
      const meta = toolMeta?.[b.id];
      const st = (meta && stickerById(meta.stickerId)) || (live || meta ? stickerByName(b.input?.name) : null);
      out.push(st
        ? h('button', { class: 'sticker-msg', type: 'button', 'data-tool': b.id }, h('img', { src: stickerUrl(st), alt: `表情：${st.name}` }))
        : h('button', { class: 'chip', type: 'button', 'data-tool': b.id }, live ? '表情 · …' : `表情 · ${meta?.name || b.input?.name || ''}` + (meta ? '（已从库中删除）' : '（未发送）')));
    } else if (live && b.type === 'tool_use' && b.name === 'send_message' && ('_json' in b || sentText(b))) {
      // send_message：一条收完就显示一条，还在接收的那一条显示为「正在输入」。保存后它们是各自独立的记录
      out.push('_json' in b
        ? h('div', { class: 'bubble bubble-model typing' }, h('span'), h('span'), h('span'))
        : h('div', { class: 'bubble bubble-model md', html: renderMarkdown(sentText(b)) }));
    } else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
      out.push(h('button', { class: 'chip', type: 'button', 'data-tool': b.id }, '工具 · ' + toolLabel(b)));
    } else if (b.type === 'fallback') {
      out.push(h('div', { class: 'note' }, `${b.from?.model || '原模型'} 拒绝了请求，已由 ${b.to?.model || '备用模型'} 继续`));
    }
  }
  flush();
  if (live && !out.length) out.push(h('div', { class: 'bubble bubble-model typing' }, h('span'), h('span'), h('span')));
  return out;
}

// 思考摘要默认展开。同一条消息被重新渲染时（流式输出的每一帧、保存后原位替换），手动折叠过的保持折叠
const foldedOf = (el) => (el ? [...el.querySelectorAll('details.thinking')].map((d) => !d.open) : []);
function keepFolded(el, folded) {
  if (el && folded.length) el.querySelectorAll('details.thinking').forEach((d, i) => { if (folded[i]) d.open = false; });
}

function renderRecord(rec) {
  if (rec.role === 'event') {
    const w = rec.wake || {};
    return h('button', { class: 'event', type: 'button', 'data-id': rec.id }, `定时唤醒 · ${shortTime(rec.ts)} · ${WAKE_TEXT[w.outcome] || ''}`);
  }
  if (rec.role === 'user') {
    if (rec.toolResult) return null;
    const imgs = rec.content.filter((b) => b.type === 'image');
    const text = textOf(rec.content);
    const q = rec.quote;
    if (rec.sticker && imgs.length) {
      const b = imgs[0];
      return h('div', { class: 'msg msg-user', 'data-id': rec.id },
        h('div', { class: 'msg-col' }, h('div', { class: 'msg-images sticker-msg' }, h('img', { src: `data:${b.source.media_type};base64,${b.source.data}`, alt: `表情：${rec.sticker.name}` }))),
        avatar('user'));
    }
    return h('div', { class: 'msg msg-user', 'data-id': rec.id },
      h('div', { class: 'msg-col' },
        q ? h('button', { class: 'quote', type: 'button', 'data-quote': q.id || '' },
          h('span', { class: 'quote-who' }, q.role === 'assistant' ? '对方' : '我'), q.text) : null,
        imgs.length ? h('div', { class: 'msg-images' }, imgs.map((b) => h('img', { src: `data:${b.source.media_type};base64,${b.source.data}`, alt: '图片' }))) : null,
        text ? h('div', { class: 'bubble bubble-user' }, text) : null,
        rec.edited ? h('div', { class: 'note' }, '已编辑') : null),
      avatar('user'));
  }
  const parts = assistantParts(rec.content, { toolMeta: rec.toolMeta });
  // 这次回复有普通文本、这条记录又没有消息气泡时：放一个入口，点开是消息详情（普通文本在那里）
  if (rec.plain && rec.plain.length && !textOf(rec.content)) parts.push(h('button', { class: 'chip', type: 'button', 'data-plain': '' }, '普通文本（未发送）'));
  if (rec.edited) parts.push(h('div', { class: 'note' }, '已编辑'));
  if (rec.stop === 'refusal') parts.push(h('div', { class: 'note' }, '模型拒绝了该请求' + (rec.stopDetails?.category ? `（${rec.stopDetails.category}）` : '')));
  else if (STOP_NOTES[rec.stop] && !rec.more) parts.push(h('div', { class: 'note' }, STOP_NOTES[rec.stop])); // 一次回复分成多条时只在最后一条上注明
  if (!parts.length) return null;
  return h('div', { class: 'msg msg-model', 'data-id': rec.id }, avatar('model'), h('div', { class: 'msg-col' }, parts));
}

// ---------- 聊天室 ----------

async function openRoom(convId, { focusId = '' } = {}) {
  let conv = await db.get('conversations', convId);
  if (!conv) return;
  const records = new Map();
  let liveEl = null;
  let errorEl = null;
  let pending = []; // 待发送的图片
  let quoting = null; // 正在引用的消息快照 { id, role, ts, text }
  let shown = 0;
  const PAGE = 120;

  const menuBtn = h('button', { class: 'bar-btn', 'aria-label': '更多', onClick: openMenu }, icon('more'));
  const p = makePage({ title: conv.title || '新对话', right: [menuBtn], className: 'room' });
  const list = h('div', { class: 'messages' });
  const scroller = p.body;
  scroller.classList.add('room-scroll');
  scroller.append(list);

  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; pinned = true; };

  // 键盘弹出 / 收起时聊天区域的高度会变（页面高度跟随可视区域，见 main.js 的 fitViewport）。
  // 高度变小时浏览器保持的是顶部的位置，最新的消息会被挡住；所以原本在底部的话，高度变化后继续贴着底部。
  // pinned：最近一次滚动之后是否在底部。只在滚动时更新——高度变化的那一刻再判断就晚了。
  // 高度正在变化时（已经变了、下面的 ResizeObserver 还没处理）浏览器自己也可能滚一小段，那样的滚动不算数。
  let pinned = true;
  let lastHeight = 0;
  scroller.addEventListener('scroll', () => { if (scroller.clientHeight === lastHeight) pinned = nearBottom(); }, { passive: true });
  const fit = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    const height = scroller.clientHeight;
    if (height === lastHeight) return;
    if (lastHeight && pinned) toBottom(); // 第一次只记下高度（打开聊天室时的定位另有处理）
    lastHeight = height;
  }) : null;
  fit?.observe(scroller);

  // ---- 输入区 ----
  const previews = h('div', { class: 'previews' });
  const quoteBar = h('div', { class: 'quote-bar', hidden: true });
  const ta = h('textarea', { class: 'composer-input', rows: 1, placeholder: '发消息', 'aria-label': '消息' });
  const sendBtn = h('button', { class: 'send', type: 'button', 'aria-label': '发送', onClick: onSendClick }, icon('send', 20));
  const attachBtn = h('button', { class: 'attach', type: 'button', 'aria-label': '添加图片', onClick: attach }, icon('image'));
  const stickerBtn = h('button', { class: 'attach', type: 'button', 'aria-label': '表情包', onClick: () => openStickerPanel(sendSticker) }, icon('smile'));
  const composer = h('footer', { class: 'composer' }, quoteBar, previews, h('div', { class: 'composer-row' }, attachBtn, stickerBtn, ta, sendBtn));

  function setQuote(q) {
    quoting = q;
    quoteBar.hidden = !q;
    quoteBar.replaceChildren(...(q ? [
      h('div', { class: 'quote-bar-text' }, h('span', { class: 'quote-who' }, q.role === 'assistant' ? '引用对方' : '引用我'), q.text),
      h('button', { type: 'button', 'aria-label': '取消引用', onClick: () => setQuote(null) }, icon('close', 16)),
    ] : []));
  }
  p.el.append(composer);

  const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 140) + 'px'; };
  ta.addEventListener('input', grow);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !matchMedia('(pointer: coarse)').matches) { e.preventDefault(); send(); }
  });
  ta.addEventListener('paste', async (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    await addImages(files);
  });

  function setBusy(busy) {
    sendBtn.replaceChildren(icon(busy ? 'stop' : 'send', 20));
    sendBtn.classList.toggle('busy', busy);
    sendBtn.setAttribute('aria-label', busy ? '停止' : '发送');
  }

  async function addImages(files) {
    for (const f of files) {
      try { pending.push(await readImage(f)); } catch (e) { toast(e.message); }
    }
    renderPreviews();
  }
  async function attach() { await addImages(await pickFile('image/*', true)); }
  function renderPreviews() {
    previews.replaceChildren(...pending.map((img, i) => h('div', { class: 'preview' },
      h('img', { src: img.dataUrl, alt: '' }),
      h('button', { type: 'button', 'aria-label': '移除', onClick: () => { pending.splice(i, 1); renderPreviews(); } }, icon('close', 14)))));
  }

  // ---- 列表 ----
  function clearError() { errorEl?.remove(); errorEl = null; }
  function showError(e) {
    clearError();
    if (e?.name === 'AbortError') return;
    errorEl = h('div', { class: 'error' }, h('span', null, describeError(e)),
      h('button', { class: 'link', type: 'button', onClick: () => { clearError(); turn(() => retryTurn(convId, { onUpdate })); } }, '重试'));
    list.append(errorEl);
    toBottom();
  }

  let lastTs = 0;
  function appendRecord(rec) {
    const existed = records.has(rec.id);
    records.set(rec.id, rec);
    const el = renderRecord(rec);
    if (existed) { // 同一条记录被再次保存：原位替换
      const old = list.querySelector(`[data-id="${rec.id}"]`);
      if (old && el) { keepFolded(el, foldedOf(old)); old.replaceWith(el); }
      return;
    }
    if (!el) return;
    if (rec.ts - lastTs > 10 * 60000) list.append(h('div', { class: 'time-sep' }, shortTime(rec.ts)));
    lastTs = rec.ts;
    if (liveEl && liveEl.parentNode === list) list.insertBefore(el, liveEl); else list.append(el);
    if (errorEl) list.append(errorEl);
  }

  async function reload() {
    const all = await db.convMessages(convId);
    records.clear();
    lastTs = 0;
    list.replaceChildren();
    shown = Math.min(all.length, PAGE);
    if (all.length > shown) {
      list.append(h('button', { class: 'link more', type: 'button', onClick: async () => { shown = Infinity; await reloadAll(); } }, '显示更早的消息'));
    }
    for (const r of all.slice(-shown)) appendRecord(r);
    if (liveEl) list.append(liveEl); // 重新生成时列表被重建，保留正在流式输出的气泡
    toBottom();
  }
  async function reloadAll() {
    const all = await db.convMessages(convId);
    records.clear();
    lastTs = 0;
    list.replaceChildren();
    for (const r of all) appendRecord(r);
    if (liveEl) list.append(liveEl);
  }

  // 定位到某条消息（搜索结果、点击引用）。不在已加载范围内时先加载全部。
  async function jumpTo(id) {
    if (!id) return false;
    let el = list.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!el && (await db.get('messages', id))?.convId === convId) {
      shown = Infinity;
      await reloadAll();
      el = list.querySelector(`[data-id="${CSS.escape(id)}"]`);
    }
    if (!el) { toast('原消息已不存在'); return false; }
    el.scrollIntoView({ block: 'center' });
    pinned = nearBottom();
    el.classList.remove('flash');
    void el.offsetWidth; // 重新触发动画
    el.classList.add('flash');
    return true;
  }
  roomJumpers.set(convId, jumpTo);

  // ---- 流式显示 ----
  let raf = 0;
  let latest = null;
  function onUpdate(msg) {
    latest = msg;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (!liveEl || !latest) return;
      const stick = nearBottom();
      const col = liveEl.querySelector('.msg-col');
      const folded = foldedOf(col);
      col.replaceChildren(...assistantParts(latest.content, { live: true }));
      keepFolded(col, folded);
      if (stick) toBottom();
    });
  }
  function startLive() {
    endLive();
    liveEl = h('div', { class: 'msg msg-model live' }, avatar('model'), h('div', { class: 'msg-col' }, assistantParts([], { live: true })));
    list.append(liveEl);
    toBottom();
  }
  function endLive() { liveEl?.remove(); liveEl = null; latest = null; }

  async function turn(fn) {
    cancelWait();
    clearError();
    setBusy(true);
    startLive();
    try {
      await fn();
      if (S.get('tts.autoPlay') && ttsEnabled()) {
        // 最后一次回复；它分成多条消息时连着读（同一次回复的后几条带着第一条的 id）
        const recs = [...records.values()].filter((r) => r.role === 'assistant');
        const last = recs.at(-1);
        const head = last && (last.part || last.id);
        const said = recs.filter((r) => r.id === head || r.part === head).map((r) => textOf(r.content)).filter(Boolean).join('\n');
        if (last) speak(said, last.id).catch((e) => toast(e.message));
      }
    } catch (e) {
      showError(e);
    } finally {
      endLive();
      setBusy(false);
    }
  }

  // ---- 回复等待时间 ----
  // 设置了等待时间时，发出消息后不立即请求回复，而是等用户停顿这么久：期间可以接着发，几条消息一起交给模型。
  // 输入框里有新的输入、或又发出一条，就重新计时。0 = 发出后立即请求（原来的行为）。
  let waitTimer = 0;
  function cancelWait() {
    if (!waitTimer) return;
    clearTimeout(waitTimer);
    waitTimer = 0;
    setWaiting(convId, false);
  }
  function requestReply() {
    cancelWait();
    const ms = Math.max(0, Number(S.get('chat.replyDelay')) || 0) * 1000;
    if (!ms) return turn(() => runTurn(convId, { onUpdate }));
    setWaiting(convId, true);
    waitTimer = setTimeout(() => replyNow(), ms);
    return null;
  }
  // 等待结束（或页面转到后台、离开聊天室）：现在就请求。ui = false：聊天室已经关闭，只发请求
  async function replyNow({ ui = true } = {}) {
    if (!waitTimer) return;
    cancelWait();
    if (isRunning(convId)) return;
    // 等待期间刚发的消息可能已经被删掉：最后一条不是用户消息就不请求
    const last = (await db.convMessages(convId)).at(-1);
    if (!last || last.role !== 'user' || last.toolResult) return;
    if (ui) await turn(() => runTurn(convId, { onUpdate }));
    else runTurn(convId).catch((e) => console.warn('[chat] 回复失败', e));
  }
  ta.addEventListener('input', () => { if (waitTimer) requestReply(); });
  const onHidden = () => { if (document.visibilityState === 'hidden') replyNow(); };
  document.addEventListener('visibilitychange', onHidden);

  function onSendClick() {
    if (isRunning(convId)) { stop(convId); return; }
    send();
  }

  async function send() {
    if (isRunning(convId)) return;
    const text = ta.value.trim();
    if (!text && !pending.length) return;
    unlockAudio();
    const images = pending;
    try {
      await addUserMessage(convId, { text, images, quote: quoting });
    } catch (e) {
      toast('消息保存失败，请重试：' + (e?.message || e), 4000); // 输入内容保留在输入框里
      return;
    }
    pending = [];
    renderPreviews();
    setQuote(null);
    ta.value = '';
    grow();
    toBottom();
    await requestReply();
  }

  // 发送一张表情：作为独立的一条消息，输入框里的文字保持不动
  async function sendSticker(sticker) {
    if (isRunning(convId)) { toast('正在生成回复，请稍后再发'); return; }
    unlockAudio();
    try {
      await addUserMessage(convId, { sticker, quote: quoting });
    } catch (e) {
      toast('发送失败：' + (e?.message || e), 4000);
      return;
    }
    setQuote(null);
    toBottom();
    await requestReply();
  }

  // ---- 消息操作 ----
  list.addEventListener('click', async (e) => {
    if (e.target.closest('a, summary, .thinking, .link, .error')) return;
    const chip = e.target.closest('.chip, button.sticker-msg');
    const host = e.target.closest('[data-id]');
    if (!host) return;
    const rec = records.get(host.dataset.id);
    if (!rec) return;
    if (chip && 'plain' in chip.dataset) { await showDetails(rec); return; }
    if (chip) {
      const use = rec.content.find((b) => b.id === chip.dataset.tool);
      const all = await db.convMessages(convId);
      const res = all.filter((r) => r.toolResult).flatMap((r) => r.content).find((b) => b.tool_use_id === chip.dataset.tool);
      const resText = !res ? '（服务端工具或无结果）'
        : typeof res.content === 'string' ? res.content
          : res.content.map((b) => (b.type === 'text' ? b.text : `[${b.type === 'image' ? '图片' : b.type}]`)).join('\n');
      viewText('工具调用 · ' + use.name, '输入：\n' + JSON.stringify(use.input || {}, null, 2) + '\n\n结果：\n' + resText);
      return;
    }
    if (rec.role === 'event') {
      const w = rec.wake || {};
      viewText('定时唤醒', [
        `时间：${new Date(rec.ts).toLocaleString()}`,
        `来源：${w.by === 'model' ? '模型预约' : w.by === 'manual' ? '手动触发' : '默认间隔'}` + (w.scheduledNote ? `（备注：${w.scheduledNote}）` : ''),
        `结果：${WAKE_TEXT[w.outcome] || w.outcome}` + (w.error ? `（${w.error}）` : ''),
        w.tools && w.tools.length ? `期间调用的工具：${w.tools.join('、')}` : '',
        w.usage ? `Token 用量：${usageText(w.usage)}` : '',
        w.next ? `下一次预约：${new Date(w.next.dueAt).toLocaleString()}` + (w.next.note ? `（${w.next.note}）` : '') : '',
        // 逐轮记录：每一轮返回的思考摘要与普通文本，没有返回的明确标注。整段缺失时说明原因，并退回到合并保存的那份文本
        !Array.isArray(w.rounds) ? `\n逐轮记录：这次唤醒没有保存逐轮记录（这项记录出现之前的唤醒，或者后台的日志在取回之前已被挤出）。思考摘要无从得知。\n模型未发送给用户的文本：${w.note ? '\n' + w.note : '无普通文本'}`
          : w.rounds.length ? `\n逐轮记录（按顺序，共 ${w.rounds.length} 轮；普通文本不会展示给用户，发出的消息见对话）：\n${wakeRoundsText(w.rounds)}`
            : '\n逐轮记录：模型没有返回任何内容（第一次调用就没有成功）。',
        w.calls && w.calls.length ? `\n工具调用记录（按顺序，共 ${w.calls.length} 次）：\n${wakeCallsText(w.calls)}` : '',
      ].filter(Boolean).join('\n'));
      return;
    }
    const quoteEl = e.target.closest('.quote');
    if (quoteEl) { jumpTo(quoteEl.dataset.quote); return; }
    const bubble = e.target.closest('.bubble, .msg-images');
    if (!bubble) return;
    if (String(getSelection?.() || '').length) return;
    const text = textOf(rec.content);
    const lastUser = [...records.values()].filter((r) => r.role === 'user' && !r.toolResult).at(-1);
    // 这次点的是哪一段文字（助手消息里工具调用前后的文字分属不同的段）
    const run = Number(bubble.dataset.run) || 0;
    const runs = textRuns(rec.content);
    const runText = runs.length ? rec.content.slice(...runs[Math.min(run, runs.length - 1)]).map((b) => b.text || '').join('') : '';
    const busy = isRunning(convId);
    actionSheet([
      text && { label: '复制', onClick: () => copyText(text) },
      text && { label: '引用', onClick: () => { setQuote({ id: rec.id, role: rec.role, ts: rec.ts, text: text.replace(/\s+/g, ' ').slice(0, 300) }); ta.focus(); } },
      !busy && !rec.sticker && { label: '编辑', onClick: async () => {
        const isUser = rec.role === 'user';
        const r = await promptBox({ title: '编辑消息', multiline: true, value: runText, altText: isUser ? '保存并重新生成' : '' });
        const value = isUser ? r?.value : r;
        if (value == null) return;
        try {
          await editMessage(rec.id, value, { run });
          if (isUser && r.alt) { await deleteAfter(convId, rec.id); await turn(() => runTurn(convId, { onUpdate })); }
          else toast('已保存');
        } catch (err) { toast(err.message, 3500); }
      } },
      text && ttsEnabled() && { label: speakingId() === rec.id ? '停止朗读' : '朗读', onClick: () => speak(text, rec.id).catch((err) => toast(err.message, 4000)) },
      rec.role === 'assistant' && lastUser && rec.ts > lastUser.ts && !isRunning(convId) && {
        label: '重新生成', onClick: () => turn(() => regenerate(convId, { onUpdate })),
      },
      { label: '详情', onClick: () => showDetails(rec) },
      { label: '删除', danger: true, onClick: async () => {
        if (await confirmBox('删除这条消息？删除后它不会再出现在发给模型的上下文中。', { danger: true, okText: '删除' })) await deleteMessage(rec.id);
      } },
    ]);
  });

  async function showDetails(rec) {
    viewText('消息详情', [
      `时间：${new Date(rec.ts).toLocaleString()}`,
      rec.metaText ? `时间标签：${rec.metaText}` : '',
      rec.model ? `模型：${rec.model}` : '',
      rec.proactive ? '来源：定时唤醒时由模型主动发送（Token 用量见那条唤醒事件）' : '',
      ...(await usageLines(convId, rec)),
      rec.stop ? `结束原因：${rec.stop}` : '',
      rec.quoteText ? `引用标记：${rec.quoteText}` : '',
      rec.mindText ? `随这条消息发给模型的念头池状态：\n${rec.mindText}` : '',
      rec.edited ? `\n已编辑于 ${new Date(rec.editedAt).toLocaleString()}。原始内容：\n${textOf(rec.original?.content || []) || '（无文字）'}` : '',
      // 所在回合里模型每一次被调用时的工具调用记录（名称、参数、结果），以及回合是怎么结束的
      rec.role === 'assistant' ? '\n' + turnLogText(await db.convMessages(convId), rec.id) : '',
    ].filter((x) => x && x.trim()).join('\n'));
  }

  // ---- 菜单 ----
  function openMenu() {
    actionSheet([
      { label: '重命名', onClick: async () => {
        const v = await promptBox({ title: '对话名称', value: conv.title || '' });
        if (v != null) { conv = await updateConversation(convId, { title: v.trim() }); p.setTitle(conv.title || '新对话'); }
      } },
      { label: '搜索聊天记录', onClick: () => openSearch(convId) },
      { label: '总结此对话', onClick: () => runSummary(convId) },
      { label: '查看总结', onClick: () => openSummaries(convId) },
      { label: '提取长期记忆', onClick: () => runExtract(convId) },
      { label: '长期记忆', onClick: () => openMemories() },
      { label: '删除对话', danger: true, onClick: async () => {
        if (await confirmBox('删除整个对话及其全部消息和总结？此操作无法撤销。', { danger: true, okText: '删除' })) {
          await deleteConversation(convId);
          popPage();
        }
      } },
    ]);
  }

  async function refreshWake() {
    const w = S.get('proactive.enabled') ? await getWake() : null;
    p.setSub(w ? `下次唤醒 ${shortTime(w.dueAt)}` : '');
  }

  const offs = [
    on('message-saved', (rec) => {
      if (rec.convId !== convId) return;
      const stick = nearBottom();
      // 流式输出时折叠过的思考摘要，保存成记录后保持折叠
      const folded = rec.role === 'assistant' && liveEl && !records.has(rec.id) ? foldedOf(liveEl) : [];
      if (rec.role === 'assistant' && liveEl) latest = null;
      appendRecord(rec);
      keepFolded(list.querySelector(`[data-id="${rec.id}"]`), folded);
      if (rec.role === 'assistant' && liveEl) liveEl.querySelector('.msg-col').replaceChildren(...assistantParts([], { live: true }));
      if (stick) toBottom();
    }),
    on('message-deleted', (id) => {
      if (!records.has(id)) return;
      records.delete(id);
      list.querySelector(`[data-id="${id}"]`)?.remove();
    }),
    on('messages-reset', (d) => { if (d.convId === convId) reload(); }),
    on('conversations-changed', async () => {
      const c = await db.get('conversations', convId);
      if (c) { conv = c; p.setTitle(c.title || '新对话'); }
    }),
    on('wake-changed', refreshWake),
    on('turn-end', (d) => { if (d.convId === convId) { endLive(); setBusy(false); } }),
    on('appearance-changed', () => reload()),
    on('stickers-changed', () => reload()),
  ];

  await reload();
  refreshWake();
  pushPage(p.el, { onClose: () => {
    offs.forEach((f) => f());
    fit?.disconnect();
    document.removeEventListener('visibilitychange', onHidden);
    replyNow({ ui: false }); // 还在等待时间里就离开聊天室：现在就请求回复
    if (roomJumpers.get(convId) === jumpTo) roomJumpers.delete(convId);
  } });
  if (isRunning(convId)) { setBusy(true); startLive(); }
  requestAnimationFrame(() => { if (focusId) jumpTo(focusId); else toBottom(); });
}

registerApp({ id: 'chat', name: '聊天', icon: 'chat', open: openList, openConversation: openRoom });
