// 「Notion」App：在 ivie 内浏览、阅读、编辑已授权范围内的 Notion 页面。
// 所有内容都经唤醒服务实时读写，本机不缓存正文（离线时不可用）。
// 这里是用户自己的操作：与「设置 → Notion」里给模型的两个开关无关，也不会向模型发送任何内容。
// 注意：js/notion.js 是工具桥接，本文件是界面。
import { h, icon, makePage, pushPage, popPage, pageDepth, toast, confirmBox, promptBox, actionSheet, copyText, shortTime } from '../ui.js';
import { registerApp, getApp } from '../apps.js';
import { on, emit } from '../bus.js';
import { notionConfigured, notionTool, notionTrash, notionReadRefresh, notionReadRemove } from '../notion.js';
import { renderNotionMd, uniqueSpan } from '../notion-md.js';

const PAGE_SIZE = 50;
const READ_LIMIT = 200000; // 一次取回全文（服务端的上限）

// 执行一个 Notion 操作并取回页面对象；出错时抛出服务端给的说明
async function nt(name, input) {
  const r = await notionTool(name, input, { raw: true });
  if (r.is_error) throw new Error(r.content);
  return r;
}

const openNotionSettings = () => getApp('settings')?.open('notion');
const label = (p) => `${p.icon ? p.icon + ' ' : ''}${p.title}`;

function failure(message, retry) {
  return h('div', { class: 'empty' },
    h('div', { class: 'notion-fail' }, message),
    h('button', { class: 'btn btn-primary empty-btn', type: 'button', onClick: retry }, '重试'),
    h('button', { class: 'link notion-fail-link', type: 'button', onClick: openNotionSettings }, '打开「设置 → Notion」'));
}

function pageRows(pages) {
  return pages.map((x) => h('button', { class: 'conv notion-row', type: 'button', 'data-page': x.id, onClick: () => openReader(x.id, x.title) },
    h('div', { class: 'conv-main' }, h('div', { class: 'conv-title' }, label(x))),
    h('div', { class: 'conv-time' }, shortTime(x.edited))));
}

// ---------- 列表 ----------

function openList() {
  const find = h('button', { class: 'bar-btn', 'aria-label': '按标题搜索', onClick: () => openSearch() }, icon('search'));
  const add = h('button', { class: 'bar-btn', 'aria-label': '新建页面', onClick: () => openCreate() }, icon('plus'));
  const p = makePage({ title: 'Notion', right: [find, add], className: 'notion-list' });
  const pull = h('div', { class: 'notion-pull' });
  const content = h('div');
  p.body.append(pull, content);
  const st = { pages: [], next: '', ok: false };
  let seq = 0;

  async function load({ more = false, quiet = false } = {}) {
    if (!notionConfigured()) {
      st.ok = false;
      content.replaceChildren(h('div', { class: 'empty' },
        '还没有连接 Notion。',
        h('div', { class: 'notion-fail' }, '请在「设置 → Notion」里填写唤醒服务的地址和口令，并检查连接。Notion 的密钥只保存在唤醒服务里。'),
        h('button', { class: 'btn btn-primary empty-btn', type: 'button', onClick: openNotionSettings }, '打开 Notion 设置')));
      return;
    }
    const mine = ++seq;
    if (!more && !quiet) content.replaceChildren(h('div', { class: 'empty' }, '正在读取…'));
    try {
      const r = await nt('notion_list', { limit: PAGE_SIZE, cursor: more ? st.next : undefined });
      if (mine !== seq) return;
      st.pages = more ? [...st.pages, ...(r.pages || [])] : r.pages || [];
      st.next = r.next || '';
      st.ok = true;
      if (r.root) { p.setTitle(label(r.root)); p.setSub('Notion'); }
      render();
    } catch (e) {
      if (mine !== seq) return;
      st.ok = false;
      content.replaceChildren(failure(e.message, () => load()));
    }
  }

  function render() {
    if (!st.pages.length) {
      content.replaceChildren(h('div', { class: 'empty' }, '这里还没有页面。',
        h('button', { class: 'btn btn-primary empty-btn', type: 'button', onClick: () => openCreate() }, '新建页面')));
      return;
    }
    const moreBtn = st.next ? h('button', { class: 'btn notion-more', type: 'button', onClick: async () => { moreBtn.disabled = true; moreBtn.textContent = '正在读取…'; await load({ more: true }); } }, '加载更多') : null;
    content.replaceChildren(h('div', null, h('div', { class: 'conv-list' }, pageRows(st.pages)), moreBtn));
  }

  // 下拉刷新
  let y0 = null;
  let dist = 0;
  p.body.addEventListener('touchstart', (e) => { y0 = p.body.scrollTop <= 0 ? e.touches[0].clientY : null; dist = 0; }, { passive: true });
  p.body.addEventListener('touchmove', (e) => {
    if (y0 == null) return;
    dist = p.body.scrollTop <= 0 ? Math.max(0, (e.touches[0].clientY - y0) / 2) : 0;
    pull.style.height = Math.min(dist, 64) + 'px';
    pull.textContent = dist >= 48 ? '松开刷新' : dist > 8 ? '下拉刷新' : '';
  }, { passive: true });
  const release = () => {
    if (y0 != null && dist >= 48) load({ quiet: st.ok });
    y0 = null; dist = 0; pull.style.height = '0px'; pull.textContent = '';
  };
  p.body.addEventListener('touchend', release);
  p.body.addEventListener('touchcancel', release);

  const off = on('notion-changed', () => load({ quiet: true }));
  pushPage(p.el, { kind: 'app', onClose: () => { off(); window.removeEventListener('popstate', onPop); } });
  // 从设置页返回、而列表还没读出来时，自动再试一次
  const depth = pageDepth();
  const onPop = () => { if (pageDepth() === depth && !st.ok) load(); };
  window.addEventListener('popstate', onPop);
  load();
}

// ---------- 按标题搜索 ----------

function openSearch() {
  const p = makePage({ title: '按标题搜索', className: 'search notion-search' });
  const input = h('input', { class: 'search-input', type: 'search', placeholder: '标题中的关键词', 'aria-label': '标题中的关键词', autocapitalize: 'off', autocomplete: 'off' });
  const results = h('div', { class: 'search-results' });
  p.el.insertBefore(h('div', { class: 'search-bar' }, input), p.body);
  p.body.append(results);
  const idle = () => results.replaceChildren(h('div', { class: 'empty' }, 'Notion 的搜索只匹配标题，不检索正文；刚新建的页面可能要过一会儿才能搜到。'));
  let seq = 0;
  async function run() {
    const mine = ++seq;
    const q = input.value.trim();
    if (!q) { idle(); return; }
    results.replaceChildren(h('div', { class: 'empty' }, '正在搜索…'));
    try {
      const r = await nt('notion_search', { query: q });
      if (mine !== seq) return;
      results.replaceChildren((r.pages || []).length
        ? h('div', { class: 'conv-list' }, pageRows(r.pages))
        : h('div', { class: 'empty' }, `没有标题包含「${q}」的页面。`));
    } catch (e) {
      if (mine === seq) results.replaceChildren(failure(e.message, run));
    }
  }
  let timer = 0;
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 400); });
  const off = on('notion-changed', run);
  idle();
  pushPage(p.el, { onClose: off });
  setTimeout(() => input.focus(), 320);
}

// ---------- 编辑器（编辑一段 / 追加 / 新建共用） ----------

// onSave(text, title)：成功返回 true 或一个「关闭后要执行的函数」；返回 false 表示留在编辑器里；抛错则提示。
function openEditor({ title, value = '', placeholder = '', note = '', okText = '保存', withTitle = false, onSave }) {
  const area = h('textarea', { class: 'notion-editor-text', placeholder, value, spellcheck: false, autocapitalize: 'off', 'aria-label': '内容' });
  const titleInput = withTitle ? h('input', { class: 'notion-editor-title', type: 'text', placeholder: '标题', 'aria-label': '标题', autocomplete: 'off' }) : null;
  const save = h('button', { class: 'bar-btn bar-text', type: 'button', onClick: () => submit() }, okText);
  const dirty = () => area.value !== value || !!(titleInput && titleInput.value);
  const p = makePage({
    title, right: [save], className: 'notion-editor',
    onBack: async () => { if (!dirty() || await confirmBox('放弃还没保存的内容？', { okText: '放弃', danger: true })) popPage(); },
  });
  let busy = false;
  async function submit() {
    if (busy) return;
    busy = true;
    save.disabled = true;
    try {
      const done = await onSave(area.value, titleInput ? titleInput.value.replace(/\s+/g, ' ').trim() : '');
      if (done) {
        popPage();
        if (typeof done === 'function') setTimeout(done, 280);
      }
    } catch (e) {
      toast(e.message || String(e), 5000);
    } finally {
      busy = false;
      save.disabled = false;
    }
  }
  p.body.append(...[titleInput, note && h('div', { class: 'hint notion-editor-note' }, note), area].filter(Boolean));
  pushPage(p.el);
  setTimeout(() => (titleInput || area).focus(), 320);
}

function openCreate() {
  openEditor({
    title: '新建页面', okText: '创建', withTitle: true, placeholder: '正文（Markdown）',
    async onSave(text, title) {
      if (!title) throw new Error('请填写标题');
      if (!text.trim()) throw new Error('请填写正文');
      const r = await nt('notion_create', { title, content: text });
      emit('notion-changed');
      return () => openReader(r.page.id, r.page.title);
    },
  });
}

// ---------- 阅读与编辑 ----------

function openReader(id, titleHint = '') {
  const more = h('button', { class: 'bar-btn', 'aria-label': '更多', onClick: () => menu() }, icon('more'));
  const p = makePage({ title: titleHint || 'Notion', right: [more], className: 'notion-reader' });
  const st = { page: null, md: '', truncated: false };
  let seq = 0;

  async function load({ quiet = false } = {}) {
    const mine = ++seq;
    if (!quiet) p.body.replaceChildren(h('div', { class: 'empty' }, '正在读取…'));
    try {
      const r = await nt('notion_read', { page_id: id, limit: READ_LIMIT });
      if (mine !== seq) return;
      Object.assign(st, { page: r.page, md: r.markdown || '', truncated: !!r.truncated });
      // 这一页如果在「模型读过的页面」里有副本，顺便更新成现在的内容（没读过的页面不会因此加入）
      if (!r.truncated) notionReadRefresh(r.page, st.md);
      render();
    } catch (e) {
      if (mine !== seq) return;
      st.page = null;
      p.body.replaceChildren(failure(e.message, () => load()));
    }
  }

  function render() {
    const { page, md } = st;
    const keep = p.body.scrollTop;
    p.setTitle(page.title);
    const doc = h('div', { class: 'nmd' });
    doc.append(renderNotionMd(md));
    doc.addEventListener('click', onDocClick);
    p.body.replaceChildren(h('article', { class: 'notion-doc' },
      h('h1', { class: 'notion-title', onClick: rename }, label(page)),
      h('div', { class: 'notion-meta' }, `创建 ${shortTime(page.created)} · 最后编辑 ${shortTime(page.edited)}`),
      st.truncated && h('div', { class: 'note' }, '页面过长，Notion 只返回了一部分内容。'),
      md.trim() ? doc : h('div', { class: 'notion-blank' }, '（空白页面）'),
      h('div', { class: 'notion-actions' }, h('button', { class: 'btn', type: 'button', onClick: append }, '在末尾追加')),
      md.trim() && h('div', { class: 'hint notion-hint' }, '点任意一段，可以修改这一段的原文；页面的其余内容不变。')));
    p.body.scrollTop = keep;
  }

  // 写入之后：通知列表，并重新读取这一页（以 Notion 里的实际内容为准）
  async function changed() {
    emit('notion-changed');
    await load({ quiet: true });
  }

  function onDocClick(e) {
    if (e.target.closest('a')) return;
    const sub = e.target.closest('[data-page]');
    if (sub) { openReader(sub.dataset.page); return; }
    const seg = e.target.closest('.nmd-seg');
    if (!seg || String(window.getSelection?.() || '')) return;
    const s = Number(seg.dataset.s);
    const end = Number(seg.dataset.e);
    const src = st.md.slice(s, end);
    const brief = src.replace(/\s+/g, ' ');
    actionSheet([
      { label: '编辑这一段', onClick: () => editSegment(s, end) },
      { label: '复制这一段的原文', onClick: () => copyText(src) },
    ], { title: brief.length > 42 ? brief.slice(0, 42) + '…' : brief });
  }

  // 定点替换：只把这一段的原文换成新的文字。原文在页面里不唯一时，连同相邻的行一起作为定位依据（相邻的行原样写回）。
  function editSegment(s, end) {
    const md = st.md;
    const src = md.slice(s, end);
    openEditor({
      title: '编辑这一段', value: src,
      note: '这是这一段在 Notion 里的原文（Markdown）。保存时只替换这一段。',
      async onSave(text) {
        if (text === src) return true;
        if (!text.trim() && !(await confirmBox('内容为空：保存后这一段会被删除。', { okText: '删除这一段', danger: true }))) return false;
        const span = uniqueSpan(md, s, end);
        try {
          await nt('notion_edit', { page_id: id, old_text: md.slice(span.s, span.e), new_text: md.slice(span.s, s) + text + md.slice(end, span.e) });
        } catch (e) {
          if (!/old_text/.test(e.message)) throw e;
          await load({ quiet: true });
          throw new Error('这一段的原文和 Notion 里现在的内容对不上，没有保存。页面已重新读取，请返回后再点这一段。');
        }
        await changed();
        return true;
      },
    });
  }

  function append() {
    if (!st.page) return;
    openEditor({
      title: '在末尾追加', okText: '追加', placeholder: '要追加的内容（Markdown）',
      note: '内容会加在页面末尾，已有内容不变。',
      async onSave(text) {
        if (!text.trim()) throw new Error('请填写要追加的内容');
        await nt('notion_append', { page_id: id, content: text });
        await changed();
        return true;
      },
    });
  }

  async function rename() {
    if (!st.page) return;
    const v = await promptBox({ title: '修改标题', value: st.page.title });
    const title = (v || '').replace(/\s+/g, ' ').trim();
    if (!title || title === st.page.title) return;
    try { await nt('notion_edit', { page_id: id, title }); await changed(); } catch (e) { toast(e.message, 5000); }
  }

  async function remove() {
    if (!(await confirmBox(`把「${st.page.title}」移入 Notion 的回收站？\n之后可以在 Notion 的回收站里恢复。`, { okText: '移入回收站', danger: true }))) return;
    try {
      const r = await notionTrash(id); // 用户自己的操作，走单独的接口
      if (r.is_error) throw new Error(r.content);
      notionReadRemove(id);
      emit('notion-changed');
      toast('已移入 Notion 的回收站');
      popPage();
    } catch (e) { toast(e.message, 5000); }
  }

  function openInNotion() {
    if (!/^https:\/\//.test(st.page.url || '')) { toast('这个页面没有可用的链接'); return; }
    h('a', { href: st.page.url, target: '_blank', rel: 'noopener noreferrer' }).click();
  }

  function menu() {
    if (!st.page) return;
    actionSheet([
      { label: '在末尾追加', onClick: append },
      { label: '修改标题', onClick: rename },
      { label: '在 Notion 中打开', onClick: openInNotion },
      { label: '重新读取', onClick: () => load() },
      { label: '移入回收站', danger: true, onClick: remove },
    ]);
  }

  pushPage(p.el);
  load();
}

registerApp({ id: 'notion', name: 'Notion', icon: 'doc', open: openList });
