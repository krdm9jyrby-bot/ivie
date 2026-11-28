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
  addUserMessage, runTurn, retryTurn, regenerate, deleteMessage, isRunning, stop,
} from '../engine.js';
import { speak, speakingId, ttsEnabled, unlockAudio } from '../tts.js';
import { getWake } from '../wake-state.js';
import { openMemories, openSummaries, runSummary, runExtract } from '../pages-memory.js';

// ---------- 会话列表 ----------

function openList() {
  const add = h('button', { class: 'bar-btn', 'aria-label': '新建对话', onClick: async () => openRoom((await createConversation()).id) }, icon('plus'));
  const p = makePage({ title: '聊天', right: [add], className: 'chat-list' });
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

// ---------- 消息渲染 ----------

function avatar(kind) {
  const src = kind === 'user' ? assets.avatarUser : assets.avatarModel;
  return h('div', { class: 'avatar avatar-' + kind }, src ? h('img', { src, alt: '' }) : null);
}

function toolLabel(b) {
  const i = b.input || {};
  const arg = i.query || i.content || i.note || i.conversation_id || (i.delay_minutes != null ? `${i.delay_minutes} 分钟后` : '');
  return b.name + (arg ? ' · ' + String(arg).slice(0, 40) : '');
}

const STOP_NOTES = { max_tokens: '已达到输出上限，回复被截断', aborted: '已停止', error: '连接中断，回复不完整' };
const WAKE_TEXT = { message_sent: '已发送消息', no_message: '未发送消息', error: '出错' };

// 把一条助手消息的内容块渲染成若干气泡 / 标记
function assistantParts(content, { live = false } = {}) {
  const out = [];
  let text = '';
  const flush = () => {
    if (!text) return;
    out.push(h('div', { class: 'bubble bubble-model md', html: renderMarkdown(text) }));
    text = '';
  };
  for (const b of content || []) {
    if (!b) continue;
    if (b.type === 'text') { text += b.text || ''; continue; }
    flush();
    if (b.type === 'thinking' && b.thinking) {
      out.push(h('details', { class: 'thinking' }, h('summary', null, '思考摘要'), h('div', { class: 'thinking-body' }, b.thinking)));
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

function renderRecord(rec) {
  if (rec.role === 'event') {
    const w = rec.wake || {};
    return h('button', { class: 'event', type: 'button', 'data-id': rec.id }, `定时唤醒 · ${shortTime(rec.ts)} · ${WAKE_TEXT[w.outcome] || ''}`);
  }
  if (rec.role === 'user') {
    if (rec.toolResult) return null;
    const imgs = rec.content.filter((b) => b.type === 'image');
    const text = textOf(rec.content);
    return h('div', { class: 'msg msg-user', 'data-id': rec.id },
      h('div', { class: 'msg-col' },
        imgs.length ? h('div', { class: 'msg-images' }, imgs.map((b) => h('img', { src: `data:${b.source.media_type};base64,${b.source.data}`, alt: '图片' }))) : null,
        text ? h('div', { class: 'bubble bubble-user' }, text) : null),
      avatar('user'));
  }
  const parts = assistantParts(rec.content);
  if (rec.stop === 'refusal') parts.push(h('div', { class: 'note' }, '模型拒绝了该请求' + (rec.stopDetails?.category ? `（${rec.stopDetails.category}）` : '')));
  else if (STOP_NOTES[rec.stop]) parts.push(h('div', { class: 'note' }, STOP_NOTES[rec.stop]));
  if (!parts.length) return null;
  return h('div', { class: 'msg msg-model', 'data-id': rec.id }, avatar('model'), h('div', { class: 'msg-col' }, parts));
}

// ---------- 聊天室 ----------

async function openRoom(convId) {
  let conv = await db.get('conversations', convId);
  if (!conv) return;
  const records = new Map();
  let liveEl = null;
  let errorEl = null;
  let pending = []; // 待发送的图片
  let shown = 0;
  const PAGE = 120;

  const menuBtn = h('button', { class: 'bar-btn', 'aria-label': '更多', onClick: openMenu }, icon('more'));
  const p = makePage({ title: conv.title || '新对话', right: [menuBtn], className: 'room' });
  const list = h('div', { class: 'messages' });
  const scroller = p.body;
  scroller.classList.add('room-scroll');
  scroller.append(list);

  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };

  // ---- 输入区 ----
  const previews = h('div', { class: 'previews' });
  const ta = h('textarea', { class: 'composer-input', rows: 1, placeholder: '发消息', 'aria-label': '消息' });
  const sendBtn = h('button', { class: 'send', type: 'button', 'aria-label': '发送', onClick: onSendClick }, icon('send', 20));
  const attachBtn = h('button', { class: 'attach', type: 'button', 'aria-label': '添加图片', onClick: attach }, icon('image'));
  const composer = h('footer', { class: 'composer' }, previews, h('div', { class: 'composer-row' }, attachBtn, ta, sendBtn));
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
      if (old && el) old.replaceWith(el);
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
      liveEl.querySelector('.msg-col').replaceChildren(...assistantParts(latest.content, { live: true }));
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
    clearError();
    setBusy(true);
    startLive();
    try {
      await fn();
      if (S.get('tts.autoPlay') && ttsEnabled()) {
        const last = [...records.values()].filter((r) => r.role === 'assistant').at(-1);
        if (last) speak(textOf(last.content), last.id).catch((e) => toast(e.message));
      }
    } catch (e) {
      showError(e);
    } finally {
      endLive();
      setBusy(false);
    }
  }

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
      await addUserMessage(convId, { text, images });
    } catch (e) {
      toast('消息保存失败，请重试：' + (e?.message || e), 4000); // 输入内容保留在输入框里
      return;
    }
    pending = [];
    renderPreviews();
    ta.value = '';
    grow();
    toBottom();
    await turn(() => runTurn(convId, { onUpdate }));
  }

  // ---- 消息操作 ----
  list.addEventListener('click', async (e) => {
    if (e.target.closest('a, summary, .thinking, .link, .error')) return;
    const chip = e.target.closest('.chip');
    const host = e.target.closest('[data-id]');
    if (!host) return;
    const rec = records.get(host.dataset.id);
    if (!rec) return;
    if (chip) {
      const use = rec.content.find((b) => b.id === chip.dataset.tool);
      const all = await db.convMessages(convId);
      const res = all.filter((r) => r.toolResult).flatMap((r) => r.content).find((b) => b.tool_use_id === chip.dataset.tool);
      const resText = res ? (typeof res.content === 'string' ? res.content : JSON.stringify(res.content, null, 2)) : '（服务端工具或无结果）';
      viewText('工具调用 · ' + use.name, '输入：\n' + JSON.stringify(use.input || {}, null, 2) + '\n\n结果：\n' + resText);
      return;
    }
    if (rec.role === 'event') {
      const w = rec.wake || {};
      viewText('定时唤醒', [
        `时间：${new Date(rec.ts).toLocaleString()}`,
        `来源：${w.by === 'model' ? '模型预约' : w.by === 'manual' ? '手动触发' : '默认间隔'}` + (w.scheduledNote ? `（备注：${w.scheduledNote}）` : ''),
        `结果：${WAKE_TEXT[w.outcome] || w.outcome}` + (w.error ? `（${w.error}）` : ''),
        w.next ? `下一次预约：${new Date(w.next.dueAt).toLocaleString()}` + (w.next.note ? `（${w.next.note}）` : '') : '',
        w.note ? `\n模型未发送给用户的文本：\n${w.note}` : '',
      ].filter(Boolean).join('\n'));
      return;
    }
    if (!e.target.closest('.bubble, .msg-images')) return;
    if (String(getSelection?.() || '').length) return;
    const text = textOf(rec.content);
    const lastUser = [...records.values()].filter((r) => r.role === 'user' && !r.toolResult).at(-1);
    actionSheet([
      text && { label: '复制', onClick: () => copyText(text) },
      text && ttsEnabled() && { label: speakingId() === rec.id ? '停止朗读' : '朗读', onClick: () => speak(text, rec.id).catch((err) => toast(err.message, 4000)) },
      rec.role === 'assistant' && lastUser && rec.ts > lastUser.ts && !isRunning(convId) && {
        label: '重新生成', onClick: () => turn(() => regenerate(convId, { onUpdate })),
      },
      { label: '详情', onClick: () => viewText('消息详情', [
        `时间：${new Date(rec.ts).toLocaleString()}`,
        rec.metaText ? `时间标签：${rec.metaText}` : '',
        rec.model ? `模型：${rec.model}` : '',
        rec.proactive ? '来源：定时唤醒时由模型主动发送' : '',
        rec.usage ? `输入 ${rec.usage.input_tokens ?? '-'} · 输出 ${rec.usage.output_tokens ?? '-'} · 缓存读取 ${rec.usage.cache_read_input_tokens ?? 0} tokens` : '',
        rec.stop ? `结束原因：${rec.stop}` : '',
      ].filter(Boolean).join('\n')) },
      { label: '删除', danger: true, onClick: async () => {
        if (await confirmBox('删除这条消息？删除后它不会再出现在发给模型的上下文中。', { danger: true, okText: '删除' })) await deleteMessage(rec.id);
      } },
    ]);
  });

  // ---- 菜单 ----
  function openMenu() {
    actionSheet([
      { label: '重命名', onClick: async () => {
        const v = await promptBox({ title: '对话名称', value: conv.title || '' });
        if (v != null) { conv = await updateConversation(convId, { title: v.trim() }); p.setTitle(conv.title || '新对话'); }
      } },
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
      if (rec.role === 'assistant' && liveEl) latest = null;
      appendRecord(rec);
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
  ];

  await reload();
  refreshWake();
  pushPage(p.el, { onClose: () => offs.forEach((f) => f()) });
  if (isRunning(convId)) { setBusy(true); startLive(); }
  requestAnimationFrame(toBottom);
}

registerApp({ id: 'chat', name: '聊天', icon: 'chat', open: openList, openConversation: openRoom });
