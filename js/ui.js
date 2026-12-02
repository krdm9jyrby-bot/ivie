// 极简 UI 工具：DOM 构建、页面栈、对话框、提示。
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in el && k !== 'list') { try { el[k] = v; } catch { el.setAttribute(k, v); } }
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const ICONS = {
  back: '<path d="M15 5l-7 7 7 7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  send: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none"/>',
  image: '<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M4 17l5-4.5 4 3.5 3-2.5 4 3.5"/>',
  more: '<circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="19" cy="12" r="1.4" fill="currentColor"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
  smile: '<circle cx="12" cy="12" r="8.5"/><path d="M8.5 14.2c.9 1.3 2.1 2 3.5 2s2.6-.7 3.5-2"/><circle cx="9.2" cy="10" r=".9" fill="currentColor" stroke="none"/><circle cx="14.8" cy="10" r=".9" fill="currentColor" stroke="none"/>',
  chevron: '<path d="M9 5l7 7-7 7"/>',
  chat: '<path d="M5 6.5A2.5 2.5 0 017.5 4h9A2.5 2.5 0 0119 6.5v7a2.5 2.5 0 01-2.5 2.5H11l-4.5 3.5V16A2.5 2.5 0 015 13.5z"/>',
  doc: '<path d="M7.5 3.5h6.2L18 7.8v10.7a2 2 0 01-2 2H7.5a2 2 0 01-2-2v-13a2 2 0 012-2z"/><path d="M13.5 3.8V8H18M8.8 12h6.4M8.8 15.5h6.4"/>',
  chart: '<path d="M5.5 19.5v-6M12 19.5V4.5M18.5 19.5v-10"/>',
  spark: '<path d="M11 4l1.8 4.7 4.7 1.8-4.7 1.8L11 17l-1.8-4.7L4.5 10.5l4.7-1.8z"/><path d="M18 15.5v4M16 17.5h4"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8"/>',
};

export function icon(name, size = 22) {
  const span = document.createElement('span');
  span.className = 'icon';
  span.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ''}</svg>`;
  return span;
}

// ---------- 页面栈 ----------

const stack = [];
const root = () => document.getElementById('stack');

export function pushPage(el, { onClose, kind = 'slide' } = {}) {
  el.classList.add('page', 'enter-' + kind);
  root().append(el);
  stack.push({ el, onClose });
  history.pushState({ depth: stack.length }, '');
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('enter-' + kind)));
  return el;
}

function removeTop() {
  const top = stack.pop();
  if (!top) return;
  // 设置项在输入框失去焦点时保存。iOS 上点「返回」不会让输入框失去焦点（数字键盘也没有回车键），
  // 所以关闭页面前主动让它失去焦点，保证正在编辑的值被保存
  const active = document.activeElement;
  if (active && top.el.contains(active) && typeof active.blur === 'function') active.blur();
  top.onClose?.();
  top.el.classList.add('leave');
  setTimeout(() => top.el.remove(), 220);
}

export function popPage() {
  if (stack.length) history.back();
}

// 回到主页
export function popAll() {
  const n = stack.length;
  if (!n) return;
  while (stack.length) removeTop();
  history.go(-n);
}

// 让页面栈跟随历史记录的深度：后退时关闭多出的页面；
// 前进（无法恢复已关闭的页面）时把历史拉回当前深度，保持两者一致。
window.addEventListener('popstate', (e) => {
  const depth = (e.state && e.state.depth) || 0;
  while (stack.length > depth) removeTop();
  if (depth > stack.length) history.go(stack.length - depth);
});

export const pageDepth = () => stack.length;

// 带标题栏的标准页面。返回 { el, body, setTitle, setSub }
export function makePage({ title = '', sub = '', right = [], className = '', onBack } = {}) {
  const titleEl = h('div', { class: 'bar-title' }, title);
  const subEl = h('div', { class: 'bar-sub' }, sub);
  const body = h('div', { class: 'page-body' });
  const el = h('section', { class: className },
    h('header', { class: 'bar' },
      h('button', { class: 'bar-btn', 'aria-label': '返回', onClick: () => (onBack ? onBack() : popPage()) }, icon('back')),
      h('div', { class: 'bar-mid' }, titleEl, subEl),
      h('div', { class: 'bar-right' }, right)),
    body);
  return {
    el, body, titleEl,
    setTitle: (t) => { titleEl.textContent = t; },
    setSub: (t) => { subEl.textContent = t || ''; },
  };
}

// ---------- 提示与对话框 ----------

let toastTimer = null;
export function toast(msg, ms = 2200) {
  let el = document.getElementById('toast');
  if (!el) { el = h('div', { id: 'toast' }); document.body.append(el); }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

function overlay(content, { sheet = false } = {}) {
  const box = h('div', { class: sheet ? 'sheet' : 'dialog' }, content);
  const wrap = h('div', { class: 'overlay' + (sheet ? ' overlay-sheet' : '') }, box);
  document.body.append(wrap);
  requestAnimationFrame(() => wrap.classList.add('show'));
  const close = () => { wrap.classList.remove('show'); setTimeout(() => wrap.remove(), 180); };
  return { wrap, box, close };
}

export function confirmBox(message, { okText = '确定', cancelText = '取消', danger = false } = {}) {
  return new Promise((resolve) => {
    const done = (v) => { o.close(); resolve(v); };
    const o = overlay([
      h('div', { class: 'dialog-text' }, message),
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'btn', onClick: () => done(false) }, cancelText),
        h('button', { class: 'btn ' + (danger ? 'btn-danger' : 'btn-primary'), onClick: () => done(true) }, okText)),
    ]);
    o.wrap.addEventListener('click', (e) => { if (e.target === o.wrap) done(false); });
  });
}

// altText：可选的第二个确认按钮。提供时返回 { value, alt }，否则返回字符串；取消一律返回 null。
export function promptBox({ title = '', value = '', multiline = false, placeholder = '', okText = '保存', altText = '' } = {}) {
  return new Promise((resolve) => {
    const input = multiline
      ? h('textarea', { class: 'input', rows: 8, placeholder, value })
      : h('input', { class: 'input', type: 'text', placeholder, value });
    const done = (v) => { o.close(); resolve(v); };
    const result = (alt) => (altText ? { value: input.value, alt } : input.value);
    const o = overlay([
      title && h('div', { class: 'dialog-title' }, title),
      input,
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'btn', onClick: () => done(null) }, '取消'),
        altText && h('button', { class: 'btn', onClick: () => done(result(true)) }, altText),
        h('button', { class: 'btn btn-primary', onClick: () => done(result(false)) }, okText)),
    ]);
    if (multiline) o.box.classList.add('dialog-wide');
    setTimeout(() => input.focus(), 60);
  });
}

// items: [{ label, danger?, onClick }]
export function actionSheet(items, { title = '' } = {}) {
  const o = overlay([
    title && h('div', { class: 'sheet-title' }, title),
    ...items.filter(Boolean).map((it) => h('button', {
      class: 'sheet-item' + (it.danger ? ' danger' : ''),
      onClick: () => { o.close(); it.onClick?.(); },
    }, it.label)),
    h('button', { class: 'sheet-item sheet-cancel', onClick: () => o.close() }, '取消'),
  ], { sheet: true });
  o.wrap.addEventListener('click', (e) => { if (e.target === o.wrap) o.close(); });
  return o;
}

// 从底部弹出的面板，内容自定。返回 { close }
export function openSheet(content, { title = '' } = {}) {
  const o = overlay([title && h('div', { class: 'sheet-title' }, title), content], { sheet: true });
  o.box.classList.add('sheet-panel');
  o.wrap.addEventListener('click', (e) => { if (e.target === o.wrap) o.close(); });
  return o;
}

// 只读文本查看
export function viewText(title, text) {
  const o = overlay([
    h('div', { class: 'dialog-title' }, title),
    h('pre', { class: 'dialog-pre' }, text),
    h('div', { class: 'dialog-actions' }, h('button', { class: 'btn btn-primary', onClick: () => o.close() }, '关闭')),
  ]);
  o.box.classList.add('dialog-wide');
  o.wrap.addEventListener('click', (e) => { if (e.target === o.wrap) o.close(); });
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('已复制'); } catch { toast('复制失败'); }
}

// 读取图片文件并压缩为 JPEG base64（长边不超过 max）
export function readImage(file, max = 1568, quality = 0.85) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.width * scale));
      c.height = Math.max(1, Math.round(img.height * scale));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      const dataUrl = c.toDataURL('image/jpeg', quality);
      resolve({ media_type: 'image/jpeg', data: dataUrl.split(',')[1], dataUrl });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('无法读取图片')); };
    img.src = url;
  });
}

export function pickFile(accept, multiple = false) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, multiple, style: { display: 'none' } });
    let settled = false;
    const done = (files) => { if (settled) return; settled = true; resolve(files); input.remove(); };
    input.addEventListener('change', () => done([...input.files]));
    // 用户取消选择时也要返回，否则调用方会一直等待
    input.addEventListener('cancel', () => done([]));
    window.addEventListener('focus', () => setTimeout(() => done([...(input.files || [])]), 1500), { once: true });
    document.body.append(input);
    input.click();
  });
}

// 时间的界面显示（今天只显示时分）
export function shortTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === now.toDateString()) return hm;
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}/${md} ${hm}`;
}
