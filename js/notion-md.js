// Notion 风格 Markdown 的解析与渲染，供 Notion App 的阅读页使用。
// - 解析出的每个块都带着它在原文中的位置 [s, e)，界面据此做「点一段 → 只替换这一段」。
// - 渲染时直接构建 DOM 节点，不经过 innerHTML，所以不需要再做 HTML 清洗。
// - 认不出的标记一律按原文显示，不猜测、不丢弃。
// 解析部分是纯函数（不依赖 DOM），可在 Node 里测试。

// ---------- 行内 ----------

const PAIR_TAGS = { b: 'b', strong: 'b', i: 'i', em: 'i', s: 's', del: 's', u: 'u', code: 'code', span: 'span', mention: 'mention' };
const ENTITIES = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
const COLORS = new Set(['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']);

const decode = (s) => s.replace(/&(?:lt|gt|amp|quot|#39|nbsp);/g, (m) => ENTITIES[m]);

export function parseAttrs(src) {
  const out = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(src || ''))) out[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? '');
  return out;
}

// 只允许 http(s) 与 mailto 链接；其余的不生成可点击的链接
export const safeHref = (url) => (/^(https?:\/\/|mailto:)/i.test(String(url || '').trim()) ? String(url).trim() : '');

// 从 from 开始找与 <tag> 配对的 </tag>（同名标签可以嵌套）。返回 { at, end } 或 null。
function findClose(src, tag, from) {
  const re = new RegExp(`<(/?)${tag.replace(/[-_]/g, '\\$&')}(?=[\\s>/])[^>]*?(/?)>`, 'gi');
  re.lastIndex = from;
  let depth = 1;
  let m;
  while ((m = re.exec(src))) {
    if (m[1]) { if (--depth === 0) return { at: m.index, end: re.lastIndex }; }
    else if (!m[2]) depth++;
  }
  return null;
}

const RE = {
  entity: /&(?:lt|gt|amp|quot|#39|nbsp);/y,
  br: /<br\s*\/?>/yi,
  open: /<(b|strong|i|em|s|del|u|code|span|mention)(\s[^<>]*?)?>/yi,
  selfClose: /<(mention|date|link-preview)(\s[^<>]*?)?\/>/yi,
  code: /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/y,
  image: /!\[((?:\\.|[^\]\\])*)\]\(((?:\\.|[^()\s\\]|\([^()\s]*\))+)\)/y,
  link: /\[((?:\\.|[^\]\\])+)\]\(((?:\\.|[^()\s\\]|\([^()\s]*\))+)\)/y,
  cite: /\[\^(https?:\/\/[^\]\s]+)\]/y,
  bold: /\*\*(?=\S)([\s\S]*?\S)\*\*/y,
  strike: /~~(?=\S)([\s\S]*?\S)~~/y,
  em: /\*(?=[^\s*])([^*]*?[^\s*])\*(?!\*)/y,
  url: /https?:\/\/[^\s<>"'，。；！？）】」]+/y,
};

// 返回行内节点数组：字符串，或 { t, c?, href?, color?, label? }
export function parseInline(src) {
  const out = [];
  let buf = '';
  let i = 0;
  const push = (node) => { if (buf) { out.push(buf); buf = ''; } out.push(node); };
  const at = (re) => { re.lastIndex = i; return re.exec(src); };
  const unesc = (s) => s.replace(/\\([\\`*_{}[\]()#+\-.!|<>~$])/g, '$1');
  while (i < src.length) {
    const ch = src[i];
    let m;
    if (ch === '\\' && i + 1 < src.length && /[\\`*_{}[\]()#+\-.!|<>~$&]/.test(src[i + 1])) { buf += src[i + 1]; i += 2; continue; }
    if (ch === '\n') { push({ t: 'br' }); i++; continue; }
    if (ch === '&' && (m = at(RE.entity))) { buf += ENTITIES[m[0]]; i += m[0].length; continue; }
    if (ch === '<') {
      if ((m = at(RE.br))) { push({ t: 'br' }); i += m[0].length; continue; }
      if ((m = at(RE.selfClose))) {
        const a = parseAttrs(m[2]);
        const tag = m[1].toLowerCase();
        if (tag === 'date') push({ t: 'date', label: [a.start, a['start-time']].filter(Boolean).join(' ') + (a.end ? ' → ' + [a.end, a['end-time']].filter(Boolean).join(' ') : '') });
        else push({ t: 'mention', href: safeHref(a.url), c: [a.url || ''] });
        i += m[0].length;
        continue;
      }
      if ((m = at(RE.open))) {
        const tag = m[1].toLowerCase();
        const close = findClose(src, tag, i + m[0].length);
        if (close) {
          const inner = src.slice(i + m[0].length, close.at);
          const a = parseAttrs(m[2]);
          const kind = PAIR_TAGS[tag];
          if (kind === 'code') push({ t: 'code', c: [decode(inner)] });
          else if (kind === 'span') push({ t: 'span', color: colorOf(a.color), c: parseInline(inner) });
          else if (kind === 'mention') push({ t: 'mention', href: safeHref(a.url), c: parseInline(inner) });
          else push({ t: kind, c: parseInline(inner) });
          i = close.end;
          continue;
        }
      }
    }
    if (ch === '`' && (m = at(RE.code))) { push({ t: 'code', c: [m[2].replace(/^ (.*) $/s, '$1')] }); i += m[0].length; continue; }
    if (ch === '!' && (m = at(RE.image))) { push({ t: 'img', label: unesc(m[1]) }); i += m[0].length; continue; }
    if (ch === '[') {
      if ((m = at(RE.cite))) { push({ t: 'a', href: safeHref(m[1]), c: ['来源'] }); i += m[0].length; continue; }
      if ((m = at(RE.link))) { push({ t: 'a', href: safeHref(unesc(m[2])), c: parseInline(m[1]) }); i += m[0].length; continue; }
    }
    if (ch === '*') {
      if ((m = at(RE.bold))) { push({ t: 'b', c: parseInline(m[1]) }); i += m[0].length; continue; }
      if ((m = at(RE.em))) { push({ t: 'i', c: parseInline(m[1]) }); i += m[0].length; continue; }
    }
    if (ch === '~' && (m = at(RE.strike))) { push({ t: 's', c: parseInline(m[1]) }); i += m[0].length; continue; }
    if (ch === 'h' && (i === 0 || !/[\w/]/.test(src[i - 1])) && (m = at(RE.url))) {
      const url = m[0].replace(/[.,;:!?)]+$/, '');
      push({ t: 'a', href: url, c: [url] });
      i += url.length;
      continue;
    }
    buf += ch;
    i++;
  }
  if (buf) out.push(buf);
  return out;
}

function colorOf(c) {
  const m = /^([a-z]+)(_bg|_background)?$/.exec(String(c || ''));
  return m && COLORS.has(m[1]) ? m[1] + (m[2] ? '-bg' : '') : '';
}

// 行内节点的纯文字（用于测试与摘要）
export const inlineText = (nodes) => nodes.map((n) => (typeof n === 'string' ? n : n.t === 'br' ? '\n' : n.c ? inlineText(n.c) : n.label || '')).join('');

// ---------- 块 ----------

// 有子内容的块标签（子内容按块继续解析）
const BOX_TAGS = new Set(['callout', 'quote', 'toggle', 'columns', 'column', 'tabs', 'tab', 'synced-block', 'synced-block-reference',
  'ul', 'ol', 'li', 'todo', 'p', 'h1', 'h2', 'h3', 'h4', 'details', 'summary', 'meeting-notes', 'meeting-notes-section-notes',
  'meeting-notes-section-summary', 'meeting-notes-section-transcript', 'mail']);
// 没有子块的标签：媒体、子页面等，显示为一行占位
const LEAF_TAGS = new Set(['image', 'pdf', 'file', 'audio', 'video', 'bookmark', 'embed', 'page', 'database', 'folder', 'equation',
  'table-of-contents', 'table_of_contents', 'unknown', 'custom-block', 'external_object_instance', 'link-preview', 'table']);

const RE_BLOCK_TAG = /^<([a-z][a-z0-9_-]*)(\s[^<>]*?)?(\/?)>/i;
const RE_EMPTY = /^<(?:p|empty-block)\s*\/>$/i;
const RE_HR = /^(?:-[ \t]*){3,}$|^(?:\*[ \t]*){3,}$|^(?:_[ \t]*){3,}$/;
const RE_HEAD = /^(#{1,6})[ \t]+(.*)$/;
const RE_LI = /^([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const RE_FENCE = /^(`{3,}|~{3,})(.*)$/;
const RE_TABLE_ROW = /^\|.*\|$/;
const RE_TABLE_SEP = /^\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?$/;

// 把 [from, to) 拆成行。每行：s/e 为整行范围（不含换行），bs 为正文起点，be 为去掉行尾空白后的终点，w 为缩进宽度。
function splitLines(md, from, to) {
  const lines = [];
  let s = from;
  while (s <= to) {
    let e = md.indexOf('\n', s);
    if (e < 0 || e > to) e = to;
    let bs = s;
    let w = 0;
    while (bs < e && (md[bs] === ' ' || md[bs] === '\t')) { w += md[bs] === '\t' ? 4 : 1; bs++; }
    let be = e;
    while (be > bs && /\s/.test(md[be - 1])) be--;
    lines.push({ s, e, bs, be, w, text: md.slice(bs, be) });
    if (e >= to) break;
    s = e + 1;
  }
  return lines;
}

const startsBlock = (t) => RE_HEAD.test(t) || RE_FENCE.test(t) || RE_HR.test(t) || RE_LI.test(t) || t[0] === '>' || RE_EMPTY.test(t) ||
  t === '$$' || (RE_BLOCK_TAG.test(t) && isBlockTag(RE_BLOCK_TAG.exec(t)[1]));
const isBlockTag = (tag) => BOX_TAGS.has(tag.toLowerCase()) || LEAF_TAGS.has(tag.toLowerCase());

function splitCells(row) {
  const cells = [];
  let cur = '';
  const body = row.replace(/^\|/, '').replace(/\|$/, '');
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\' && body[i + 1] === '|') { cur += '|'; i++; } else if (body[i] === '|') { cells.push(cur.trim()); cur = ''; } else cur += body[i];
  }
  cells.push(cur.trim());
  return cells;
}

// <table> 标签形式的表格：取出各行各格的文字
function htmlTable(inner) {
  const rows = [];
  const reRow = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let r;
  while ((r = reRow.exec(inner))) {
    const cells = [];
    const reCell = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let c;
    while ((c = reCell.exec(r[1]))) cells.push(c[1].trim());
    rows.push(cells);
  }
  return rows;
}

// 解析 md 的 [from, to) 区间，返回块数组。每个块：{ type, s, e, w, depth, … }
export function parseBlocks(md, from = 0, to = md.length) {
  const lines = splitLines(md, from, to);
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const L = lines[i];
    const t = L.text;
    if (!t) { i++; continue; }
    let m;

    if ((m = RE_FENCE.exec(t))) {
      const fence = m[1];
      let j = i + 1;
      while (j < lines.length && !(lines[j].text.startsWith(fence) && lines[j].text.replace(new RegExp('^' + fence[0] + '+'), '') === '')) j++;
      const body = lines.slice(i + 1, j).map((x) => md.slice(Math.min(x.s + (L.bs - L.s), x.bs), x.e).replace(/\r$/, '')).join('\n');
      const last = lines[Math.min(j, lines.length - 1)];
      out.push({ type: 'code', lang: m[2].trim(), code: body, s: L.bs, e: last.be, w: L.w });
      i = j + 1;
      continue;
    }
    if (t === '$$') {
      let j = i + 1;
      while (j < lines.length && lines[j].text !== '$$') j++;
      if (j < lines.length) {
        out.push({ type: 'code', lang: '', math: true, code: lines.slice(i + 1, j).map((x) => x.text).join('\n'), s: L.bs, e: lines[j].be, w: L.w });
        i = j + 1;
        continue;
      }
    }
    if (RE_EMPTY.test(t)) { out.push({ type: 'empty', s: L.bs, e: L.be, w: L.w }); i++; continue; }
    if (RE_HR.test(t)) { out.push({ type: 'hr', s: L.bs, e: L.be, w: L.w }); i++; continue; }
    if ((m = RE_HEAD.exec(t))) { out.push({ type: 'h', level: m[1].length, inline: parseInline(m[2].replace(/[ \t]+#+$/, '')), s: L.bs, e: L.be, w: L.w }); i++; continue; }

    if ((m = RE_BLOCK_TAG.exec(t)) && isBlockTag(m[1])) {
      const tag = m[1].toLowerCase();
      const attrs = parseAttrs(m[2]);
      const openEnd = L.bs + m[0].length;
      if (m[3]) { // 自闭合
        out.push({ type: 'leaf', tag, attrs, text: '', s: L.bs, e: L.be, w: L.w });
        i++;
        continue;
      }
      const close = findClose(md, tag, openEnd);
      if (close && close.end <= to) {
        const block = BOX_TAGS.has(tag)
          ? { type: 'box', tag, attrs, children: parseBlocks(md, openEnd, close.at), s: L.bs, e: close.end, w: L.w }
          : tag === 'table'
            ? { type: 'table', rows: htmlTable(md.slice(openEnd, close.at)).map((r) => r.map(parseInline)), head: attrs['header-row'] === 'true', s: L.bs, e: close.end, w: L.w }
            : { type: 'leaf', tag, attrs, text: md.slice(openEnd, close.at).trim(), s: L.bs, e: close.end, w: L.w };
        out.push(block);
        while (i < lines.length && lines[i].e < close.end) i++;
        // 结束标签之后同一行里还有文字：按原文作为一段保留
        const rest = lines[i];
        if (rest && md.slice(close.end, rest.be).trim()) {
          const rs = close.end + (md.slice(close.end, rest.be).length - md.slice(close.end, rest.be).trimStart().length);
          out.push({ type: 'p', inline: parseInline(md.slice(rs, rest.be)), s: rs, e: rest.be, w: L.w });
        }
        i++;
        continue;
      }
    }

    if (t[0] === '>') {
      let j = i;
      const parts = [];
      while (j < lines.length && lines[j].text[0] === '>') parts.push(lines[j++].text.replace(/^>[ \t]?/, ''));
      out.push({ type: 'quote', inline: parseInline(parts.join('\n')), s: L.bs, e: lines[j - 1].be, w: L.w });
      i = j;
      continue;
    }

    if (RE_TABLE_ROW.test(t) && i + 1 < lines.length && RE_TABLE_SEP.test(lines[i + 1].text) && lines[i + 1].text.includes('-')) {
      let j = i;
      const rows = [];
      while (j < lines.length && RE_TABLE_ROW.test(lines[j].text)) { if (j !== i + 1) rows.push(splitCells(lines[j].text).map(parseInline)); j++; }
      out.push({ type: 'table', rows, head: true, s: L.bs, e: lines[j - 1].be, w: L.w });
      i = j;
      continue;
    }

    if ((m = RE_LI.exec(t))) {
      let text = m[2];
      let checked = null;
      const todo = /^\[([ xX])\][ \t]+(.*)$/.exec(text) || /^\[([ xX])\]$/.exec(text);
      if (todo) { checked = todo[1] !== ' '; text = todo[2] || ''; }
      const ordered = /\d/.test(m[1]);
      out.push({ type: 'li', ordered, num: ordered ? parseInt(m[1], 10) : 0, checked, inline: parseInline(text), s: L.bs, e: L.be, w: L.w });
      i++;
      continue;
    }

    // 段落：连续的非空行，直到空行或另一种块的开头
    let j = i + 1;
    while (j < lines.length && lines[j].text && !startsBlock(lines[j].text)) j++;
    const text = lines.slice(i, j).map((x) => x.text.replace(/\\$/, '')).join('\n');
    out.push({ type: 'p', inline: parseInline(text), s: L.bs, e: lines[j - 1].be, w: L.w });
    i = j;
  }

  // 缩进层级：比前面的块缩进更深的，视为它的下级
  const stack = [];
  for (const b of out) {
    while (stack.length && stack[stack.length - 1] >= b.w) stack.pop();
    b.depth = stack.length;
    stack.push(b.w);
  }
  return out;
}

// ---------- 定点替换用的范围 ----------

// notion_edit 要求 old_text 在全文里只出现一次。给定要替换的片段 [s, e)，
// 如果它本身不唯一，就按行向两侧扩展，直到唯一为止。返回扩展后的 { s, e }。
export function uniqueSpan(md, s, e) {
  const once = (a, b) => { const t = md.slice(a, b); return !!t && md.indexOf(t) === a && md.indexOf(t, a + 1) < 0; };
  const nextEnd = (b) => { let j = b; while (j < md.length && /\s/.test(md[j])) j++; const k = md.indexOf('\n', j); return k < 0 ? md.length : k; };
  const prevStart = (a) => { let j = a; while (j > 0 && /\s/.test(md[j - 1])) j--; return j > 0 ? md.lastIndexOf('\n', j - 1) + 1 : 0; };
  let a = s;
  let b = e;
  for (let turn = 0; !once(a, b) && (a > 0 || b < md.length); turn++) {
    if ((turn % 2 === 0 && b < md.length) || a === 0) b = nextEnd(b);
    else a = prevStart(a);
  }
  return { s: a, e: b };
}

// ---------- 渲染 ----------

function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...children.flat(Infinity).filter((c) => c != null && c !== false));
  return node;
}

function renderInline(nodes) {
  return nodes.map((n) => {
    if (typeof n === 'string') return document.createTextNode(n);
    const kids = n.c ? renderInline(n.c) : [];
    switch (n.t) {
      case 'br': return document.createElement('br');
      case 'b': return el('strong', '', kids);
      case 'i': return el('em', '', kids);
      case 's': return el('del', '', kids);
      case 'u': return el('u', '', kids);
      case 'code': return el('code', '', kids);
      case 'span': return el('span', n.color ? 'nmd-c-' + n.color : '', kids);
      case 'date': return el('span', 'nmd-mention', n.label);
      case 'img': return el('span', 'nmd-media', '[图片]' + (n.label ? ' ' + n.label : ''));
      case 'a':
      case 'mention': {
        if (!n.href) return el('span', n.t === 'mention' ? 'nmd-mention' : '', kids);
        const a = el('a', n.t === 'mention' ? 'nmd-mention' : '', kids);
        a.href = n.href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        return a;
      }
      default: return el('span', '', kids);
    }
  });
}

const LEAF_NAMES = { image: '图片', pdf: 'PDF', file: '文件', audio: '音频', video: '视频', bookmark: '书签', embed: '嵌入内容', page: '子页面',
  database: '数据库', folder: '文件夹', equation: '公式', 'table-of-contents': '目录', table_of_contents: '目录', 'link-preview': '链接预览' };

// 从 Notion 的页面链接里取出页面 id
export const pageIdFromUrl = (url) => { const m = /([0-9a-f]{32})(?:[?#]|$)/i.exec(String(url || '').replace(/-/g, '')); return m ? m[1] : ''; };

function renderBlock(b) {
  const seg = (node) => { node.classList.add('nmd-seg'); node.dataset.s = b.s; node.dataset.e = b.e; return node; };
  switch (b.type) {
    case 'p': return seg(el('p', '', renderInline(b.inline)));
    case 'h': return seg(el('h' + Math.min(b.level + 1, 6), '', renderInline(b.inline)));
    case 'quote': return seg(el('blockquote', '', renderInline(b.inline)));
    case 'hr': return document.createElement('hr');
    case 'empty': return el('div', 'nmd-empty');
    case 'code': {
      const pre = seg(el('pre', 'nmd-code', el('code', '', b.code)));
      if (b.lang) pre.dataset.lang = b.lang;
      return pre;
    }
    case 'li': {
      const mark = b.checked != null ? (b.checked ? '☑' : '☐') : b.ordered ? b.num + '.' : '•';
      return seg(el('div', 'nmd-li' + (b.checked ? ' nmd-done' : ''), el('span', 'nmd-mark', mark), el('span', 'nmd-li-text', renderInline(b.inline))));
    }
    case 'table': {
      const rows = b.rows.map((r, k) => el('tr', '', r.map((c) => el(b.head && k === 0 ? 'th' : 'td', '', renderInline(c)))));
      return seg(el('div', 'nmd-table', el('table', '', el('tbody', '', rows))));
    }
    case 'leaf': {
      const name = LEAF_NAMES[b.tag];
      if (!name) return seg(el('p', 'nmd-raw', b.text || `<${b.tag}>`));
      const node = seg(el('div', 'nmd-leaf', el('span', 'nmd-leaf-kind', name), b.text ? el('span', '', renderInline(parseInline(b.text))) : null));
      if (b.tag === 'page') { const id = pageIdFromUrl(b.attrs.url); if (id) { node.dataset.page = id; node.classList.add('nmd-link'); } }
      return node;
    }
    case 'box': {
      const kids = renderBlocks(b.children);
      const box = el('div', `nmd-box nmd-t-${b.tag}`);
      const color = colorOf(b.attrs.color);
      if (color) box.classList.add('nmd-c-' + color);
      if (b.tag === 'callout' && b.attrs.icon && [...b.attrs.icon].length <= 4) box.append(el('span', 'nmd-icon', b.attrs.icon));
      if (b.tag === 'toggle' || b.tag === 'details') box.append(el('span', 'nmd-mark', '▾'));
      if (b.tag === 'todo') box.append(el('span', 'nmd-mark', b.attrs.checked === 'true' ? '☑' : '☐'));
      box.append(el('div', 'nmd-box-body', kids));
      return box;
    }
    default: return seg(el('p', 'nmd-raw', ''));
  }
}

// 把块数组渲染成文档片段。可编辑的块带有 .nmd-seg 与 data-s / data-e（它在原文里的位置）。
export function renderBlocks(blocks) {
  const frag = document.createDocumentFragment();
  for (const b of blocks) {
    const node = renderBlock(b);
    if (b.depth) node.style.marginLeft = Math.min(b.depth, 6) * 1.3 + 'em';
    frag.append(node);
  }
  return frag;
}

export const renderNotionMd = (md) => renderBlocks(parseBlocks(md));
