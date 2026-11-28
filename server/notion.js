// 唤醒服务里的 Notion 模块：通过官方 SDK 访问 Notion，token 只存在于 Worker 的 Secret。
// 所有读写都限制在「根」（一个数据库或一个页面）及其下级页面之内；Notion 是唯一的数据来源，这里不缓存任何正文。
import { Client } from '@notionhq/client';
import { fmtTime } from '../js/wake-core.js';
import { NOTION_TOOLS } from '../js/notion-tools.js';

const NOTION_VERSION = '2026-03-11';
const MD = 'v2';                 // Notion-flavored Markdown
const READ_CHARS = 6000;         // notion_read 每次返回的最大字符数
const WRITE_CHARS = 30000;       // 单次写入的上限
const ID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

export class NotionError extends Error {}

export function notionClient(env) {
  if (!env.NOTION_TOKEN) throw new NotionError('唤醒服务没有配置 NOTION_TOKEN');
  return new Client({ auth: env.NOTION_TOKEN, notionVersion: NOTION_VERSION, logLevel: 'error', fetch: (...a) => fetch(...a) });
}

const plain = (rich) => (rich || []).map((t) => t.plain_text || '').join('');
export const titleOf = (page) => plain(Object.values(page.properties || {}).find((p) => p.type === 'title')?.title) || '无标题';
const dashed = (id) => { const h = String(id).replace(/-/g, '').toLowerCase(); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };
const same = (a, b) => !!a && !!b && String(a).replace(/-/g, '').toLowerCase() === String(b).replace(/-/g, '').toLowerCase();

function cleanId(id) {
  const s = String(id || '').trim();
  if (!ID_RE.test(s)) throw new NotionError('page_id 不是有效的页面 id');
  return dashed(s);
}

// Notion 的报错转成给模型 / 用户看的说明
function explain(e) {
  if (e instanceof NotionError) return e.message;
  const msg = String((e && e.message) || e);
  if (e && e.code === 'object_not_found') return '页面不存在，或没有授权给这个集成';
  if (e && e.code === 'unauthorized') return 'Notion 拒绝了访问：NOTION_TOKEN 无效';
  if (e && e.code === 'restricted_resource') return '这个集成没有执行该操作的权限';
  if (e && e.code === 'rate_limited') return 'Notion 请求过于频繁，请稍后再试';
  if (/No matches found/i.test(msg)) return '页面里找不到 old_text 这段原文。请先用 notion_read 读取当前内容，再用其中逐字一致的片段。';
  if (/Multiple matches found/i.test(msg)) return 'old_text 在页面里出现了不止一次，请加长这段原文，使它只匹配一处。';
  return 'Notion 返回错误：' + msg.slice(0, 200);
}

// ---------- 根：可访问范围 ----------

// 找出这个集成能访问的顶层容器（数据库的数据源，或上级不可访问的页面）
export async function discoverRoots(notion) {
  const pages = [];
  const sources = [];
  let cursor;
  for (let i = 0; i < 5; i++) {
    const r = await notion.search({ page_size: 100, start_cursor: cursor });
    for (const x of r.results) (x.object === 'page' ? pages : sources).push(x);
    if (!r.has_more) break;
    cursor = r.next_cursor;
  }
  const pageIds = new Set(pages.map((p) => p.id));
  const sourceIds = new Set(sources.map((s) => s.id));
  const topPages = pages.filter((p) => !p.in_trash && !(p.parent.type === 'page_id' && pageIds.has(p.parent.page_id)) &&
    !(p.parent.type === 'data_source_id' && sourceIds.has(p.parent.data_source_id)) && p.parent.type !== 'block_id');
  return [
    ...sources.filter((s) => !s.in_trash).map((s) => ({ kind: 'data_source', id: s.id, title: plain(s.title) || '未命名数据库', icon: s.icon?.type === 'emoji' ? s.icon.emoji : '' })),
    ...topPages.map((p) => ({ kind: 'page', id: p.id, title: titleOf(p), icon: p.icon?.type === 'emoji' ? p.icon.emoji : '' })),
  ];
}

// 取得当前的根；未设置且只有一个候选时自动采用。返回的对象会写回 state.notion。
export async function resolveRoot(notion, st) {
  if (st.notion && st.notion.root) return st.notion.root;
  const roots = await discoverRoots(notion);
  if (!roots.length) throw new NotionError('这个集成还没有被授权访问任何页面。请在 Notion 里把随笔所在的页面或数据库连接到它。');
  if (roots.length > 1) throw new NotionError(`这个集成可以访问 ${roots.length} 个顶层页面或数据库，请先在 ivie 的 Notion 设置里选定其中一个作为范围。`);
  return setRoot(notion, st, roots[0]);
}

export async function setRoot(notion, st, root) {
  const r = { kind: root.kind === 'page' ? 'page' : 'data_source', id: dashed(root.id), title: String(root.title || ''), icon: String(root.icon || '') };
  if (r.kind === 'data_source') {
    const ds = await notion.dataSources.retrieve({ data_source_id: r.id });
    r.titleProp = Object.entries(ds.properties || {}).find(([, p]) => p.type === 'title')?.[0] || 'title';
    r.title = plain(ds.title) || r.title;
    r.icon = ds.icon?.type === 'emoji' ? ds.icon.emoji : r.icon;
  } else {
    const p = await notion.pages.retrieve({ page_id: r.id });
    r.title = titleOf(p);
    r.icon = p.icon?.type === 'emoji' ? p.icon.emoji : r.icon;
  }
  st.notion = { ...(st.notion || {}), root: r };
  st._dirty = true;
  return r;
}

const scopeCache = new Map(); // `${rootId}:${pageId}` -> true（只缓存「在范围内」的结论）

// 确认页面位于根之内，并返回页面对象。沿上级逐层检查，任何一层走到范围之外都拒绝。
async function pageInScope(notion, root, pageId) {
  const id = cleanId(pageId);
  let page;
  try { page = await notion.pages.retrieve({ page_id: id }); } catch (e) { throw new NotionError(explain(e)); }
  if (page.in_trash) throw new NotionError('这个页面已在回收站中');
  const key = `${root.id}:${id}`;
  if (scopeCache.has(key)) return page;
  let parent = page.parent;
  let ok = root.kind === 'page' && same(id, root.id);
  for (let depth = 0; !ok && parent && depth < 8; depth++) {
    if (parent.type === 'data_source_id') { ok = root.kind === 'data_source' && same(parent.data_source_id, root.id); if (ok) break; parent = (await notion.dataSources.retrieve({ data_source_id: parent.data_source_id })).parent; }
    else if (parent.type === 'page_id') { ok = root.kind === 'page' && same(parent.page_id, root.id); if (ok) break; parent = (await notion.pages.retrieve({ page_id: parent.page_id })).parent; }
    else if (parent.type === 'block_id') parent = (await notion.blocks.retrieve({ block_id: parent.block_id })).parent;
    else if (parent.type === 'database_id') parent = (await notion.databases.retrieve({ database_id: parent.database_id })).parent;
    else break; // workspace
  }
  if (!ok) throw new NotionError('这个页面不在已授权的随笔范围之内');
  if (scopeCache.size > 500) scopeCache.clear();
  scopeCache.set(key, true);
  return page;
}

// ---------- 操作 ----------

const brief = (p, tz) => `- ${titleOf(p)}（id: ${p.id}，创建 ${fmtTime(Date.parse(p.created_time), tz)}，最后编辑 ${fmtTime(Date.parse(p.last_edited_time), tz)}）`;

async function listPages(notion, root, { limit, cursor }) {
  const size = Math.min(Math.max(Number(limit) || 20, 1), 50);
  if (root.kind === 'data_source') {
    const r = await notion.dataSources.query({ data_source_id: root.id, page_size: size, start_cursor: cursor || undefined, sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }] });
    return { pages: r.results.filter((x) => x.object === 'page' && !x.in_trash), next: r.has_more ? r.next_cursor : '' };
  }
  // 根是普通页面：它的子页面
  const r = await notion.blocks.children.list({ block_id: root.id, page_size: 100, start_cursor: cursor || undefined });
  const ids = r.results.filter((b) => b.type === 'child_page' && !b.in_trash).map((b) => b.id).slice(0, size);
  const pages = [];
  for (const id of ids) pages.push(await notion.pages.retrieve({ page_id: id }));
  pages.sort((a, b) => Date.parse(b.last_edited_time) - Date.parse(a.last_edited_time));
  return { pages, next: r.has_more ? r.next_cursor : '' };
}

function checkWrite(text, what) {
  const s = String(text ?? '');
  if (!s.trim()) throw new NotionError(`${what}不能为空`);
  if (s.length > WRITE_CHARS) throw new NotionError(`${what}过长（${s.length} 字符，单次上限 ${WRITE_CHARS}）。请分几次追加。`);
  return s;
}

// 实测：Notion 会吞掉正文开头的一级标题（把它当成页面标题）。
// 如果它和页面标题相同，就让它自然合并；不同的话，为了原样保留，在前面垫一个空段落。
function keepLeadingHeading(md, title) {
  const m = /^\s*# +([^\n]*)/.exec(md);
  if (!m || m[1].trim() === title) return md;
  return '<empty-block/>\n\n' + md.replace(/^\s+/, '');
}

// 写入之后页面的全文（只在 raw 模式下需要，用来更新「已读页面」的副本）。
// Notion 的更新接口会在响应里带回全文；没有带回时再读一次。
async function markdownAfter(notion, pageId, res, ctx) {
  if (!ctx.raw) return undefined;
  if (res && typeof res.markdown === 'string') return res.markdown;
  return (await notion.pages.retrieveMarkdown({ page_id: pageId, markdown_version: MD })).markdown || '';
}

const OPS = {
  async notion_list(notion, root, input, ctx) {
    const { pages, next } = await listPages(notion, root, input);
    if (!pages.length) return { content: '随笔库里还没有页面。', pages: [], next: '' };
    return { content: `随笔库「${root.title}」中的页面：\n` + pages.map((p) => brief(p, ctx.tz)).join('\n') + (next ? `\n（还有更多，用 cursor="${next}" 继续）` : ''), pages, next };
  },

  async notion_search(notion, root, { query }, ctx) {
    const q = String(query || '').trim();
    if (!q) throw new NotionError('query 为空');
    const r = await notion.search({ query: q, page_size: 25, filter: { property: 'object', value: 'page' } });
    const hits = [];
    for (const p of r.results) {
      if (p.in_trash) continue;
      try { await pageInScope(notion, root, p.id); hits.push(p); } catch { /* 范围之外：忽略 */ }
    }
    return { content: hits.length ? `标题包含「${q}」的页面：\n` + hits.map((p) => brief(p, ctx.tz)).join('\n') : `没有标题包含「${q}」的页面。`, pages: hits };
  },

  async notion_read(notion, root, { page_id, offset, limit }, ctx) {
    const page = await pageInScope(notion, root, page_id);
    const r = await notion.pages.retrieveMarkdown({ page_id: page.id, markdown_version: MD });
    const md = r.markdown || '';
    const from = Math.min(Math.max(Number(offset) || 0, 0), md.length);
    const size = Math.min(Math.max(Number(limit) || READ_CHARS, 200), 200000);
    const part = md.slice(from, from + size);
    const rest = md.length - from - part.length;
    const ref = `页面「${titleOf(page)}」（id: ${page.id}）`;
    const head = `${ref}，最后编辑 ${fmtTime(Date.parse(page.last_edited_time), ctx.tz)}，全文 ${md.length} 字符` + (from ? `，从第 ${from} 个字符开始` : '') + '。以下是原文：';
    const tail = [
      rest > 0 ? `（还有 ${rest} 个字符，用 offset=${from + part.length} 继续读取）` : '',
      r.truncated ? '（页面过长，Notion 只返回了一部分内容）' : '',
      r.unknown_block_ids?.length ? `（有 ${r.unknown_block_ids.length} 个块无法以文本表示，已省略）` : '',
    ].filter(Boolean).join('\n');
    return {
      content: `${head}\n\n${part || '（空白页面）'}${tail ? '\n\n' + tail : ''}`,
      // 之后的回合里，这次读取的结果只保留这一行引用
      meta: { stub: `[此前在这里读取过${ref}；读取结果不在对话记录中重复保留。]` },
      page, markdown: md, truncated: !!r.truncated, range: [from, from + part.length],
    };
  },

  async notion_create(notion, root, { title, content }, ctx) {
    const t = String(title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
    if (!t) throw new NotionError('title 不能为空');
    const md = keepLeadingHeading(checkWrite(content, 'content'), t);
    const parent = root.kind === 'data_source' ? { data_source_id: root.id } : { page_id: root.id };
    const prop = root.kind === 'data_source' ? root.titleProp || 'title' : 'title';
    const page = await notion.pages.create({ parent, properties: { [prop]: { title: [{ text: { content: t } }] } }, markdown: md, markdown_version: MD });
    return { content: `已新建页面「${t}」（id: ${page.id}）。`, page, markdown: await markdownAfter(notion, page.id, null, ctx) };
  },

  async notion_append(notion, root, { page_id, content }, ctx) {
    const page = await pageInScope(notion, root, page_id);
    const md = checkWrite(content, 'content');
    const res = await notion.pages.updateMarkdown({ page_id: page.id, markdown_version: MD, type: 'insert_content', insert_content: { content: md, position: { type: 'end' } } });
    return { content: `已追加到页面「${titleOf(page)}」的末尾。`, page, markdown: await markdownAfter(notion, page.id, res, ctx) };
  },

  async notion_edit(notion, root, { page_id, old_text, new_text, title }, ctx) {
    let page = await pageInScope(notion, root, page_id);
    let after;
    const hasText = old_text != null && String(old_text) !== '';
    const newTitle = title != null ? String(title).replace(/[\r\n]+/g, ' ').trim().slice(0, 200) : '';
    if (!hasText && !newTitle) throw new NotionError('需要提供 old_text 与 new_text，或者 title');
    const done = [];
    if (hasText) {
      if (new_text == null) throw new NotionError('缺少 new_text');
      if (String(new_text).length > WRITE_CHARS) throw new NotionError('new_text 过长');
      // 不传 allow_deleting_content：Notion 会拒绝任何会删除子页面或数据库的修改
      const res = await notion.pages.updateMarkdown({ page_id: page.id, markdown_version: MD, type: 'update_content', update_content: { content_updates: [{ old_str: String(old_text), new_str: String(new_text) }] } });
      after = await markdownAfter(notion, page.id, res, ctx);
      done.push('正文已修改');
    }
    if (newTitle) {
      const prop = Object.entries(page.properties || {}).find(([, p]) => p.type === 'title')?.[0] || 'title';
      const updated = await notion.pages.update({ page_id: page.id, properties: { [prop]: { title: [{ text: { content: newTitle } }] } } });
      if (updated && updated.properties) page = updated; // 返回改名之后的页面对象
      done.push(`标题已改为「${newTitle}」`);
    }
    return { content: `页面「${newTitle || titleOf(page)}」：${done.join('；')}。`, page, markdown: after };
  },

  async notion_delete(notion, root, { page_id }, ctx) {
    if (!ctx.allowDelete) throw new NotionError('删除权限没有开启');
    const page = await pageInScope(notion, root, page_id);
    if (root.kind === 'page' && same(page.id, root.id)) throw new NotionError('不能删除随笔库本身');
    await notion.pages.update({ page_id: page.id, in_trash: true });
    return { content: `已把页面「${titleOf(page)}」移入回收站（可在 Notion 的回收站中恢复）。`, page };
  },
};

// 执行一次 Notion 工具调用。ctx：{ tz, allowDelete, raw }。
// 返回 { content, is_error?, meta? }；raw 为 true 时附带页面对象等，供 ivie 的 Notion App 界面使用。
export async function runNotionTool(env, st, name, input, ctx = {}) {
  const op = OPS[name];
  if (!op || !NOTION_TOOLS.some((t) => t.name === name)) return { content: `未知的 Notion 工具：${name}`, is_error: true };
  try {
    const notion = notionClient(env);
    const root = await resolveRoot(notion, st);
    const out = await op(notion, root, input || {}, { tz: ctx.tz || 'UTC', allowDelete: !!ctx.allowDelete, raw: !!ctx.raw });
    const res = { content: out.content };
    if (out.meta) res.meta = out.meta;
    if (ctx.raw) {
      if (out.page) res.page = pageInfo(out.page);
      if (out.pages) res.pages = out.pages.map(pageInfo);
      if (out.next != null) res.next = out.next; // 续页标记（列表）
      res.root = { kind: root.kind, title: root.title, icon: root.icon };
      if (out.markdown != null) { res.markdown = out.markdown; res.truncated = !!out.truncated; }
      if (out.range) res.range = out.range; // 这次读取返回给模型的是全文的哪一段
    }
    return res;
  } catch (e) {
    return { content: explain(e), is_error: true };
  }
}

export const pageInfo = (p) => ({ id: p.id, title: titleOf(p), created: Date.parse(p.created_time), edited: Date.parse(p.last_edited_time), url: p.url || '', icon: p.icon?.type === 'emoji' ? p.icon.emoji : '' });

export async function notionStatus(env, st) {
  if (!env.NOTION_TOKEN) return { configured: false };
  try {
    const notion = notionClient(env);
    const roots = await discoverRoots(notion);
    let root = (st.notion && st.notion.root) || null;
    if (!root && roots.length === 1) root = await setRoot(notion, st, roots[0]);
    return { configured: true, root, roots };
  } catch (e) {
    return { configured: true, error: explain(e) };
  }
}
