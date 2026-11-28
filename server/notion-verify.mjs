// 用真实的 Notion token 验证：连接、访问范围、读、写。由 .github/workflows/notion-verify.yml 运行。
// 隐私：只输出数量、布尔值和结构信息，绝不输出你的页面标题或正文。
// 写入测试会在已授权的数据库里新建一个名为「ivie 连接测试（可删除）」的条目，验证后移入回收站。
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

// 可访问内容的「根」：上级不在可访问范围内的页面或数据源。
// 实测发现 🗝️ 可能是一个数据库（随笔是其中的条目），所以页面和数据源都要考虑。
const dsList = [];
await step('3 数据源', async () => {
  let cursor;
  do {
    const r = await notion.search({ page_size: 100, start_cursor: cursor, filter: { property: 'object', value: 'data_source' } });
    dsList.push(...r.results);
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  const info = [];
  for (const d of dsList) {
    const ds = await notion.dataSources.retrieve({ data_source_id: d.id });
    const title = (ds.title || []).map((t) => t.plain_text).join('');
    const types = {};
    for (const p of Object.values(ds.properties || {})) types[p.type] = (types[p.type] || 0) + 1;
    let db = null;
    if (ds.parent?.type === 'database_id') {
      try { db = await notion.databases.retrieve({ database_id: ds.parent.database_id }); } catch (e) { db = { error: e.code }; }
    }
    const dbTitle = db && db.title ? db.title.map((t) => t.plain_text).join('') : '';
    info.push({
      ds_title_has_key: title.includes('🗝'), ds_icon_is_key: ds.icon?.type === 'emoji' && ds.icon.emoji.includes('🗝'),
      ds_parent: ds.parent?.type, property_types: types, title_props: Object.values(ds.properties || {}).filter((p) => p.type === 'title').length,
      rows: pages.filter((p) => p.parent.type === 'data_source_id' && p.parent.data_source_id === d.id).length,
      rows_with_key_icon: pages.filter((p) => p.parent.data_source_id === d.id && p.icon?.type === 'emoji' && p.icon.emoji.includes('🗝')).length,
      rows_created_by_bot: pages.filter((p) => p.parent.data_source_id === d.id && p.created_by?.id === bot?.id).length,
      db: db ? (db.error ? { error: db.error } : {
        title_has_key: dbTitle.includes('🗝'), icon_is_key: db.icon?.type === 'emoji' && db.icon.emoji.includes('🗝'),
        is_inline: db.is_inline, parent: db.parent?.type, data_sources: (db.data_sources || []).length, in_trash: db.in_trash,
      }) : null,
    });
  }
  return { ok: dsList.length > 0, count: dsList.length, info };
});

const ds = dsList[0];
if (!ds) { console.log('结果：没有可访问的数据源，无法继续'); process.exit(1); }
const full = await notion.dataSources.retrieve({ data_source_id: ds.id });
const titleProp = Object.entries(full.properties).find(([, p]) => p.type === 'title')?.[0];

await step('4 列出条目（按最后编辑时间）', async () => {
  const r = await notion.dataSources.query({ data_source_id: ds.id, page_size: 10, sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }] });
  const t = r.results.map((x) => Date.parse(x.last_edited_time));
  return { ok: true, returned: r.results.length, has_more: r.has_more, sorted_desc: t.every((v, i) => i === 0 || t[i - 1] >= v), all_pages: r.results.every((x) => x.object === 'page'), has_title: r.results.filter((x) => titleOf(x)).length };
});

await step('5 按标题搜索只返回范围内的内容', async () => {
  const r = await notion.search({ query: '的', page_size: 20 });
  const inside = r.results.filter((x) => x.object === 'data_source' || (x.parent?.type === 'data_source_id' && x.parent.data_source_id === ds.id) || byId.has(x.id));
  return { ok: inside.length === r.results.length, results: r.results.length };
});

await step('6 读取已有条目（Markdown v2，不输出内容）', async () => {
  const sample = [];
  for (const p of pages.slice(0, 5)) {
    const r = await notion.pages.retrieveMarkdown({ page_id: p.id, markdown_version: 'v2' });
    sample.push({ chars: r.markdown.length, truncated: r.truncated, unknown_blocks: r.unknown_block_ids.length, tags: tagNames(r.markdown), warnings: (r.warnings || []).map((w) => w.code) });
  }
  return { ok: true, sample };
});

// ---------- 写：在数据源里新建一个测试条目 ----------
const TITLE = 'ivie 连接测试（可删除）';
const BODY = '开头一段，含**粗体**、*斜体*与`代码`。\n\n# 一级标题\n\n## 二级标题\n\n### 三级标题\n\n- 列表甲\n- 列表乙\n\n1. 有序一\n2. 有序二\n\n> 引用一行\n\n---\n\n```js\nconst a = 1;\n```\n\n[链接](https://example.com)\n\n原始句子ALPHA。';
let testId = null;
await step('7 在数据源中新建条目（Markdown）', async () => {
  const r = await notion.pages.create({
    parent: { data_source_id: ds.id },
    properties: { [titleProp]: { title: [{ text: { content: TITLE } }] } },
    markdown: BODY, markdown_version: 'v2',
  });
  testId = r.id;
  return { ok: true, created_by_is_bot: r.created_by?.id === bot?.id, parent_is_data_source: r.parent?.data_source_id === ds.id, title_ok: titleOf(r) === TITLE };
});
if (testId) {
  await step('8 读回（原样输出，这是测试内容）', async () => {
    const r = await notion.pages.retrieveMarkdown({ page_id: testId, markdown_version: 'v2' });
    return { ok: r.markdown.includes('原始句子ALPHA') && r.markdown.includes('一级标题'), markdown: r.markdown, warnings: (r.warnings || []).map((w) => w.code) };
  });
  await step('9 末尾追加', async () => {
    const r = await notion.pages.updateMarkdown({ page_id: testId, markdown_version: 'v2', type: 'insert_content', insert_content: { content: '追加的一段BETA。', position: { type: 'end' } } });
    return { ok: r.markdown.trimEnd().endsWith('追加的一段BETA。') && r.markdown.includes('原始句子ALPHA') };
  });
  await step('10 定点修改（含原文里的行内标记）', async () => {
    const r = await notion.pages.updateMarkdown({ page_id: testId, markdown_version: 'v2', type: 'update_content', update_content: { content_updates: [
      { old_str: '原始句子ALPHA。', new_str: '修改后的句子GAMMA。' },
    ] } });
    return { ok: r.markdown.includes('GAMMA') && !r.markdown.includes('ALPHA') && r.markdown.includes('BETA') && r.markdown.includes('列表甲') };
  });
  await step('11 同一句出现多次时', async () => {
    await notion.pages.updateMarkdown({ page_id: testId, markdown_version: 'v2', type: 'insert_content', insert_content: { content: '重复的句子。\n\n重复的句子。', position: { type: 'end' } } });
    try {
      await notion.pages.updateMarkdown({ page_id: testId, markdown_version: 'v2', type: 'update_content', update_content: { content_updates: [{ old_str: '重复的句子。', new_str: 'x' }] } });
      return { ok: false, note: '没有报错' };
    } catch (e) { return { ok: true, status: e.status, code: e.code, message: String(e.message).slice(0, 160) }; }
  });
  await step('12 找不到原文时', async () => {
    try {
      await notion.pages.updateMarkdown({ page_id: testId, markdown_version: 'v2', type: 'update_content', update_content: { content_updates: [{ old_str: '这句话并不存在', new_str: 'x' }] } });
      return { ok: false, note: '没有报错' };
    } catch (e) { return { ok: true, status: e.status, code: e.code }; }
  });
  await step('13 修改标题', async () => {
    const r = await notion.pages.update({ page_id: testId, properties: { [titleProp]: { title: [{ text: { content: TITLE + ' ✓' } }] } } });
    return { ok: titleOf(r).endsWith('✓') };
  });
  await step('14 清理：移入回收站', async () => {
    const r = await notion.pages.update({ page_id: testId, in_trash: true });
    const after = await notion.dataSources.query({ data_source_id: ds.id, page_size: 100 });
    return { ok: r.in_trash === true && !after.results.some((x) => x.id === testId), rows_now: after.results.length };
  });
}

const failed = Object.entries(out).filter(([, v]) => v && v.ok === false).map(([k]) => k);
console.log(failed.length ? `结果：有 ${failed.length} 项未通过 → ${failed.join('；')}` : '结果：全部通过');
process.exit(failed.length ? 1 : 0);
