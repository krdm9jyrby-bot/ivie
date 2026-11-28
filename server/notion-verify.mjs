// 用真实的 Notion token 验证 Worker 里的 Notion 模块（server/notion.js）：范围、读、写。
// 由 .github/workflows/notion-verify.yml 运行。
// 隐私：只输出数量、布尔值和结构信息，绝不输出你的页面标题或正文（测试页面自己的内容除外）。
// 写入测试会在已授权的随笔库里新建名为「ivie 连接测试（可删除）」的页面，验证后移入回收站。
import { runNotionTool, notionStatus, notionClient } from './notion.js';

const env = { NOTION_TOKEN: process.env.NOTION_TOKEN };
if (!env.NOTION_TOKEN) { console.log('结果：未配置 NOTION_TOKEN'); process.exit(1); }
const st = {};
const ctx = { tz: 'Asia/Shanghai', raw: true };
const tool = (name, input, extra = {}) => runNotionTool(env, st, name, input, { ...ctx, ...extra });

const out = {};
const step = async (name, fn) => {
  try { out[name] = await fn(); } catch (e) { out[name] = { ok: false, error: `${e.code || e.name}: ${String(e.message || e).slice(0, 200)}` }; }
  console.log(`${name}: ${JSON.stringify(out[name])}`);
  return out[name];
};
const TITLE = 'ivie 连接测试（可删除）';
const created = [];

let before = 0;
await step('1 状态与范围', async () => {
  const s = await notionStatus(env, st);
  return { ok: !!s.root && !s.error, configured: s.configured, candidates: (s.roots || []).length, root_kind: s.root?.kind, root_icon_is_key: (s.root?.icon || '').includes('🗝'), has_title_prop: !!s.root?.titleProp, error: s.error };
});
let first = null;
await step('2 列出页面', async () => {
  const r = await tool('notion_list', { limit: 50 });
  before = (r.pages || []).length;
  first = r.pages?.[0] || null;
  const lines = r.content.split('\n').length - 1;
  return { ok: !r.is_error && lines === before, pages: before, sorted: (r.pages || []).every((p, i, a) => i === 0 || a[i - 1].edited >= p.edited) };
});
await step('3 读取已有页面（不输出内容）', async () => {
  if (!first) return { ok: true, note: '没有页面' };
  const r = await tool('notion_read', { page_id: first.id });
  const short = await tool('notion_read', { page_id: first.id, limit: 300 });
  const more = /offset=(\d+)/.exec(short.content);
  const next = more ? await tool('notion_read', { page_id: first.id, offset: Number(more[1]), limit: 300 }) : null;
  return {
    ok: !r.is_error && r.markdown.length > 0, chars: r.markdown.length, truncated: r.truncated, has_stub: /^\[此前读取过页面「/.test(r.meta?.stub || ''),
    paging: more ? { continued: !next.is_error, contiguous: r.markdown.slice(300, 600) === next.content.split('以下是原文：\n\n')[1]?.split('\n\n（还有')[0] } : 'not needed',
  };
});
await step('4 范围外与无效的页面 id', async () => {
  const a = await tool('notion_read', { page_id: '11111111-2222-4333-8444-555555555555' });
  const b = await tool('notion_read', { page_id: 'not-an-id' });
  return { ok: a.is_error === true && b.is_error === true, unknown: a.content, invalid: b.content };
});

// 正文以一级标题开头时的处理：三种写法各建一页，看 Notion 实际保留了什么
await step('5 开头的一级标题', async () => {
  const notion = notionClient(env);
  const root = st.notion.root;
  const variants = { raw: '# 开头标题\n\n正文一行。', empty_block: '<empty-block/>\n\n# 开头标题\n\n正文一行。', blank_para: '<p></p>\n\n# 开头标题\n\n正文一行。' };
  const res = {};
  for (const [k, md] of Object.entries(variants)) {
    const parent = root.kind === 'data_source' ? { data_source_id: root.id } : { page_id: root.id };
    const p = await notion.pages.create({ parent, properties: { [root.titleProp || 'title']: { title: [{ text: { content: `${TITLE} ${k}` } }] } }, markdown: md, markdown_version: 'v2' });
    created.push(p.id);
    const back = await notion.pages.retrieveMarkdown({ page_id: p.id, markdown_version: 'v2' });
    res[k] = { kept_heading: back.markdown.includes('# 开头标题'), markdown: back.markdown };
  }
  return { ok: true, ...res };
});

let id = null;
await step('6 新建', async () => {
  const r = await tool('notion_create', { title: TITLE, content: '# 开头就是标题\n\n第一段，含**粗体**。\n\n原始句子ALPHA。\n\n重复句。\n\n重复句。' });
  id = r.page?.id || null;
  if (id) created.push(id);
  return { ok: !r.is_error && !!id, content: r.content.replace(id || '', '<id>') };
});
if (id) {
  await step('7 读回（测试内容，原样输出）', async () => {
    const r = await tool('notion_read', { page_id: id });
    return { ok: !r.is_error && r.markdown.includes('ALPHA'), kept_leading_heading: r.markdown.includes('# 开头就是标题'), markdown: r.markdown };
  });
  await step('8 追加', async () => {
    const r = await tool('notion_append', { page_id: id, content: '追加的一段BETA。' });
    const back = await tool('notion_read', { page_id: id });
    return { ok: !r.is_error && back.markdown.trimEnd().endsWith('追加的一段BETA。') && back.markdown.includes('ALPHA') };
  });
  await step('9 定点修改与改标题', async () => {
    const r = await tool('notion_edit', { page_id: id, old_text: '原始句子ALPHA。', new_text: '修改后的句子GAMMA。', title: TITLE + ' ✓' });
    const back = await tool('notion_read', { page_id: id });
    return { ok: !r.is_error && back.markdown.includes('GAMMA') && !back.markdown.includes('ALPHA') && back.markdown.includes('BETA') && back.page.title.endsWith('✓') };
  });
  await step('10 修改失败时的说明', async () => {
    const a = await tool('notion_edit', { page_id: id, old_text: '并不存在的句子', new_text: 'x' });
    const b = await tool('notion_edit', { page_id: id, old_text: '重复句。', new_text: 'x' });
    const back = await tool('notion_read', { page_id: id });
    return { ok: a.is_error === true && b.is_error === true && back.markdown.split('重复句。').length === 3, not_found: a.content, multiple: b.content };
  });
  await step('11 按标题搜索到新页面（Notion 的索引可能有延迟）', async () => {
    const r = await tool('notion_search', { query: 'ivie 连接测试' });
    return { ok: !r.is_error, found: (r.pages || []).some((p) => p.id === id) };
  });
  await step('12 删除权限默认关闭', async () => {
    const r = await tool('notion_delete', { page_id: id });
    const still = await tool('notion_read', { page_id: id });
    return { ok: r.is_error === true && !still.is_error, message: r.content };
  });
}
await step('13 清理：开启删除权限后移入回收站', async () => {
  let n = 0;
  for (const pid of created) { const r = await tool('notion_delete', { page_id: pid }, { allowDelete: true }); if (!r.is_error) n++; }
  const after = await tool('notion_list', { limit: 50 });
  const gone = id ? await tool('notion_read', { page_id: id }) : { is_error: true };
  return { ok: n === created.length && (after.pages || []).length === before && gone.is_error === true, trashed: n, pages_now: (after.pages || []).length, read_after_trash: gone.content };
});

const failed = Object.entries(out).filter(([, v]) => v && v.ok === false).map(([k]) => k);
console.log(failed.length ? `结果：有 ${failed.length} 项未通过 → ${failed.join('；')}` : '结果：全部通过');
process.exit(failed.length ? 1 : 0);
