// 用真实的 Notion token 验证：连接、访问范围、读、写。由 .github/workflows/notion-verify.yml 运行。
// 隐私：只输出数量、布尔值和结构信息，绝不输出你的页面标题或正文。
// 写入测试会在 🗝️ 下新建一个名为「ivie 连接测试（可删除）」的页面，验证后移入回收站。
import { Client } from '@notionhq/client';

const token = process.env.NOTION_TOKEN;
if (!token) { console.log('结果：未配置 NOTION_TOKEN'); process.exit(1); }
const notion = new Client({ auth: token, notionVersion: '2026-03-11', logLevel: 'error' });

const out = {};
const step = async (name, fn) => {
  try { out[name] = await fn(); } catch (e) { out[name] = { ok: false, error: `${e.code || e.name}: ${String(e.message || e).slice(0, 160)}` }; }
  console.log(`${name}: ${JSON.stringify(out[name])}`);
  return out[name];
};
const titleOf = (page) => Object.values(page.properties || {}).filter((p) => p.type === 'title').flatMap((p) => p.title || []).map((t) => t.plain_text).join('');
const isKey = (page) => (page.icon?.type === 'emoji' && page.icon.emoji.includes('🗝')) || titleOf(page).includes('🗝');
// 只保留标签结构：属性值与文字内容一律替换掉
const redact = (s) => s.replace(/="[^"]*"/g, '="…"').replace(/>[^<]+</g, '>…<');
const tagNames = (md) => [...new Set([...md.matchAll(/<([a-z][a-z0-9_-]*)[\s>/]/gi)].map((m) => m[1]))].sort();

let bot = null;
await step('1 连接', async () => {
  bot = await notion.users.me({});
  return { ok: true, type: bot.type, workspace_limits: !!bot.bot?.workspace_limits };
});

// ---------- 访问范围 ----------
const pages = [];
let dataSources = 0;
await step('2 可访问的页面', async () => {
  let cursor;
  do {
    const r = await notion.search({ page_size: 100, start_cursor: cursor });
    for (const x of r.results) { if (x.object === 'page') pages.push(x); else dataSources++; }
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor && pages.length < 2000);
  const parents = {};
  for (const p of pages) parents[p.parent.type] = (parents[p.parent.type] || 0) + 1;
  return { ok: true, pages: pages.length, data_sources: dataSources, in_trash: pages.filter((p) => p.in_trash).length, parent_types: parents };
});

const byId = new Map(pages.map((p) => [p.id, p]));
const parentCache = new Map();
let lookups = 0;
// 沿父级向上，找到所属的页面 id；到达工作区或无权访问处返回 null
async function parentPageId(parent) {
  let cur = parent;
  for (let i = 0; i < 12 && cur; i++) {
    if (cur.type === 'page_id') return cur.page_id;
    if (cur.type === 'workspace') return null;
    const key = cur.block_id || cur.database_id || cur.data_source_id;
    if (parentCache.has(key)) { cur = parentCache.get(key); continue; }
    if (lookups++ > 150) return undefined;
    let next = null;
    try {
      if (cur.type === 'block_id') next = (await notion.blocks.retrieve({ block_id: cur.block_id })).parent;
      else if (cur.type === 'data_source_id') next = (await notion.dataSources.retrieve({ data_source_id: cur.data_source_id })).parent;
      else if (cur.type === 'database_id') next = (await notion.databases.retrieve({ database_id: cur.database_id })).parent;
    } catch { next = null; }
    parentCache.set(key, next);
    cur = next;
  }
  return null;
}

let root = null;
await step('3 访问范围', async () => {
  const up = new Map(); // 页面 id -> 上级页面 id（null = 顶层 / 上级不可访问）
  for (const p of pages) {
    const pid = await parentPageId(p.parent);
    up.set(p.id, pid && byId.has(pid) ? pid : null);
  }
  const roots = pages.filter((p) => up.get(p.id) === null);
  const keyRoots = roots.filter(isKey);
  root = keyRoots[0] || null;
  const rootOf = (id) => { let c = id; for (let i = 0; i < 50 && up.get(c); i++) c = up.get(c); return c; };
  const depth = (id) => { let c = id; let d = 0; while (up.get(c) && d < 50) { c = up.get(c); d++; } return d; };
  const under = root ? pages.filter((p) => rootOf(p.id) === root.id) : [];
  return {
    ok: !!root, top_level_pages: roots.length, key_root_found: keyRoots.length, key_root_matched_by: root ? (root.icon?.type === 'emoji' && root.icon.emoji.includes('🗝') ? 'icon' : 'title') : null,
    under_key_root: under.length, outside_key_root: pages.length - under.length,
    max_depth: under.reduce((m, p) => Math.max(m, depth(p.id)), 0), extra_parent_lookups: lookups,
    created_by_bot: under.filter((p) => p.created_by?.id === bot?.id).length,
  };
});
if (!root) { console.log('结果：没有找到 🗝️ 页面，无法继续读写验证'); process.exit(1); }

// ---------- 读 ----------
await step('4 读取根页面（Markdown v2）', async () => {
  const r = await notion.pages.retrieveMarkdown({ page_id: root.id, markdown_version: 'v2' });
  const child = r.markdown.split('\n').find((l) => /<(page|database|data-source|mention-page)\b/i.test(l));
  return { ok: true, chars: r.markdown.length, lines: r.markdown.split('\n').length, truncated: r.truncated, unknown_blocks: r.unknown_block_ids.length, warnings: (r.warnings || []).map((w) => w.code), tags: tagNames(r.markdown), child_page_line_shape: child ? redact(child).slice(0, 200) : null };
});
await step('5 读取根页面（Markdown v1）', async () => {
  const r = await notion.pages.retrieveMarkdown({ page_id: root.id });
  return { ok: true, chars: r.markdown.length, truncated: r.truncated, unknown_blocks: r.unknown_block_ids.length, tags: tagNames(r.markdown) };
});
await step('6 根页面的子块', async () => {
  const types = {};
  let cursor; let n = 0;
  do {
    const r = await notion.blocks.children.list({ block_id: root.id, page_size: 100, start_cursor: cursor });
    for (const b of r.results) { types[b.type] = (types[b.type] || 0) + 1; n++; }
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor && n < 1000);
  return { ok: true, blocks: n, types };
});
await step('7 读取一篇子页面', async () => {
  const sub = pages.filter((p) => p.id !== root.id && p.parent.type === 'page_id' && p.parent.page_id === root.id && !p.in_trash);
  if (!sub.length) return { ok: true, note: '根页面下没有直接的子页面' };
  const longest = [];
  for (const p of sub.slice(0, 5)) {
    const r = await notion.pages.retrieveMarkdown({ page_id: p.id, markdown_version: 'v2' });
    longest.push({ chars: r.markdown.length, truncated: r.truncated, unknown_blocks: r.unknown_block_ids.length, tags: tagNames(r.markdown) });
  }
  return { ok: true, direct_children: sub.length, sampled: longest };
});

// ---------- 写 ----------
const TITLE = 'ivie 连接测试（可删除）';
let testId = null;
await step('8 新建页面（Markdown）', async () => {
  const r = await notion.pages.create({
    parent: { page_id: root.id },
    properties: { title: { title: [{ text: { content: TITLE } }] } },
    markdown: '# 标题一\n\n第一段，含**粗体**与`代码`。\n\n- 列表甲\n- 列表乙\n\n> 引用一行\n\n原始句子ALPHA。',
    markdown_version: 'v2',
  });
  testId = r.id;
  return { ok: true, created_by_is_bot: r.created_by?.id === bot?.id, parent_is_root: r.parent?.page_id === root.id };
});
if (testId) {
  await step('9 读回（原样输出，这是测试内容）', async () => {
    const r = await notion.pages.retrieveMarkdown({ page_id: testId, markdown_version: 'v2' });
    return { ok: r.markdown.includes('原始句子ALPHA'), markdown: r.markdown };
  });
  await step('10 末尾追加', async () => {
    const r = await notion.pages.updateMarkdown({ page_id: testId, markdown_version: 'v2', type: 'insert_content', insert_content: { content: '追加的一段BETA。\n\n第二行追加。', position: { type: 'end' } } });
    return { ok: r.markdown.trimEnd().endsWith('第二行追加。') && r.markdown.includes('原始句子ALPHA'), warnings: (r.warnings || []).map((w) => w.code) };
  });
  await step('11 定点修改', async () => {
    const r = await notion.pages.updateMarkdown({ page_id: testId, markdown_version: 'v2', type: 'update_content', update_content: { content_updates: [{ old_str: '原始句子ALPHA。', new_str: '修改后的句子GAMMA。' }] } });
    return { ok: r.markdown.includes('GAMMA') && !r.markdown.includes('ALPHA') && r.markdown.includes('BETA') && r.markdown.includes('列表甲'), markdown: r.markdown };
  });
  await step('12 找不到原文时', async () => {
    try {
      await notion.pages.updateMarkdown({ page_id: testId, markdown_version: 'v2', type: 'update_content', update_content: { content_updates: [{ old_str: '这句话并不存在', new_str: 'x' }] } });
      return { ok: false, note: '没有报错' };
    } catch (e) { return { ok: true, status: e.status, code: e.code, message: String(e.message).slice(0, 200) }; }
  });
  await step('13 修改标题', async () => {
    const r = await notion.pages.update({ page_id: testId, properties: { title: { title: [{ text: { content: TITLE + ' ✓' } }] } } });
    return { ok: titleOf(r).endsWith('✓') };
  });
  await step('14 清理：移入回收站', async () => {
    const r = await notion.pages.update({ page_id: testId, in_trash: true });
    return { ok: r.in_trash === true };
  });
}

const failed = Object.entries(out).filter(([, v]) => v && v.ok === false).map(([k]) => k);
console.log(failed.length ? `结果：有 ${failed.length} 项未通过 → ${failed.join('；')}` : '结果：全部通过');
process.exit(failed.length ? 1 : 0);
