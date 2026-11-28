// 测试用的内存版 Notion：实现 server/notion.js 用到的那一小部分 REST 接口。
// 行为按对真实 API 的实测结果编写（数据库 + 条目、Markdown 读写、出错信息）。
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export function createFakeNotion() {
  let seq = 100;
  const BOT = uuid(1);
  const DS = uuid(10);
  const DB = uuid(11);
  const OTHER_DS = uuid(20); // 另一个数据库：用于测试「范围之外」
  const pages = new Map();
  const calls = [];

  const now = () => new Date(Date.UTC(2026, 10, 28, 8, 0, seq++)).toISOString();
  const rich = (s) => [{ type: 'text', plain_text: s, text: { content: s } }];
  function addPage({ title, markdown = '', parent = { type: 'data_source_id', data_source_id: DS }, by = uuid(2), template = false }) {
    const id = uuid(seq++);
    const t = now();
    pages.set(id, { id, title, markdown, parent, created_time: t, last_edited_time: t, in_trash: false, created_by: by, template });
    return id;
  }
  const pageObj = (p) => ({
    object: 'page', id: p.id, created_time: p.created_time, last_edited_time: p.last_edited_time, in_trash: p.in_trash,
    url: `https://www.notion.so/${p.id.replace(/-/g, '')}`, parent: p.parent, icon: { type: 'emoji', emoji: '🗝️' },
    properties: { 名称: { id: 'title', type: 'title', title: rich(p.title) } }, created_by: { object: 'user', id: p.created_by },
  });
  const dsObj = (id) => ({ object: 'data_source', id, title: rich(id === DS ? '随笔' : '别的库'), icon: id === DS ? { type: 'emoji', emoji: '🗝️' } : null, in_trash: false,
    parent: { type: 'database_id', database_id: DB }, properties: { 名称: { id: 'title', type: 'title', title: {} } } });
  const err = (status, code, message) => ({ status, body: { object: 'error', status, code, message } });
  const ok = (body) => ({ status: 200, body });

  function handle(method, path, query, body) {
    let m;
    if (method === 'POST' && path === '/v1/search') {
      const q = (body.query || '').toLowerCase();
      const wantPage = !body.filter || body.filter.value === 'page';
      const wantDs = !body.filter || body.filter.value === 'data_source';
      const res = [];
      if (wantDs && !q) res.push(dsObj(DS), ...(state.shareOther ? [dsObj(OTHER_DS)] : []));
      if (wantPage) for (const p of pages.values()) {
        if (p.in_trash || !p.title.toLowerCase().includes(q)) continue;
        if (!state.shareOther && p.parent.data_source_id === OTHER_DS) continue;
        res.push(pageObj(p));
      }
      return ok({ object: 'list', results: res, has_more: false, next_cursor: null });
    }
    if ((m = /^\/v1\/data_sources\/([^/]+)$/.exec(path)) && method === 'GET') return m[1] === DS || m[1] === OTHER_DS ? ok(dsObj(m[1])) : err(404, 'object_not_found', 'Could not find data source');
    if ((m = /^\/v1\/data_sources\/([^/]+)\/query$/.exec(path)) && method === 'POST') {
      const rows = [...pages.values()].filter((p) => p.parent.data_source_id === m[1] && !p.in_trash && !p.template)
        .sort((a, b) => Date.parse(b.last_edited_time) - Date.parse(a.last_edited_time));
      const start = body.start_cursor ? Number(body.start_cursor) : 0;
      const size = body.page_size || 100;
      const slice = rows.slice(start, start + size);
      return ok({ object: 'list', results: slice.map(pageObj), has_more: start + size < rows.length, next_cursor: start + size < rows.length ? String(start + size) : null });
    }
    if ((m = /^\/v1\/databases\/([^/]+)$/.exec(path)) && method === 'GET') return ok({ object: 'database', id: m[1], parent: { type: 'workspace', workspace: true }, data_sources: [{ id: DS }] });
    if (path === '/v1/pages' && method === 'POST') {
      if (!body.parent || (!body.parent.data_source_id && !body.parent.page_id)) return err(400, 'validation_error', 'parent required');
      const titleProp = Object.values(body.properties || {})[0];
      let md = body.markdown || '';
      md = md.replace(/^# [^\n]*\n\n?/, ''); // 实测：正文开头的一级标题会被吞掉
      md = md.replace(/^<empty-block\/>/, '<p />'); // 实测：空段落读回时是 <p />
      md = md.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
      const parent = body.parent.data_source_id ? { type: 'data_source_id', data_source_id: body.parent.data_source_id } : { type: 'page_id', page_id: body.parent.page_id };
      const id = addPage({ title: titleProp.title[0].text.content, markdown: md, parent, by: BOT });
      return ok(pageObj(pages.get(id)));
    }
    if ((m = /^\/v1\/pages\/([^/]+)$/.exec(path))) {
      const p = pages.get(m[1]);
      if (!p || (!state.shareOther && p.parent.data_source_id === OTHER_DS)) return err(404, 'object_not_found', 'Could not find page');
      if (method === 'GET') return ok(pageObj(p));
      if (method === 'PATCH') {
        if (body.in_trash != null) p.in_trash = !!body.in_trash;
        const t = Object.values(body.properties || {})[0];
        if (t) p.title = t.title[0].text.content;
        p.last_edited_time = now();
        return ok(pageObj(p));
      }
    }
    if ((m = /^\/v1\/pages\/([^/]+)\/markdown$/.exec(path))) {
      const p = pages.get(m[1]);
      if (!p) return err(404, 'object_not_found', 'Could not find page');
      const resp = () => ok({ object: 'page_markdown', id: p.id, markdown: p.markdown, truncated: false, unknown_block_ids: [] });
      if (method === 'GET') return resp();
      if (method === 'PATCH') {
        if (body.type === 'insert_content') {
          const c = body.insert_content;
          if (c.position?.type !== 'end') return err(400, 'validation_error', 'only end supported in fake');
          p.markdown = p.markdown ? p.markdown + '\n\n' + c.content : c.content;
        } else if (body.type === 'update_content') {
          for (const u of body.update_content.content_updates) {
            const n = p.markdown.split(u.old_str).length - 1;
            if (n === 0) return err(400, 'validation_error', `No matches found for ${u.old_str}.\n\nFetch the page again and base old_str on the current page text.`);
            if (n > 1 && !u.replace_all_matches) return err(400, 'validation_error', `Multiple matches found for "${u.old_str}". Found ${n} matches. Set replace_all_matches to true if you want to replace all occurrences, otherwise make your search string more specific.`);
            p.markdown = p.markdown.split(u.old_str).join(u.new_str);
          }
        } else return err(400, 'validation_error', 'unsupported command in fake: ' + body.type);
        p.last_edited_time = now();
        return resp();
      }
    }
    return err(404, 'object_not_found', `fake notion: no route for ${method} ${path}`);
  }

  const state = {
    BOT, DS, OTHER_DS, pages, calls, addPage, shareOther: false,
    // 可用作 fetch 的替身；非 Notion 的请求返回 null
    async fetch(url, init = {}) {
      const u = new URL(String(url));
      if (u.hostname !== 'api.notion.com') return null;
      const headers = init.headers || {};
      const auth = (headers.authorization || headers.Authorization || (headers.get && headers.get('authorization')) || '');
      const body = init.body ? JSON.parse(init.body) : {};
      calls.push({ method: init.method || 'GET', path: u.pathname, body, auth, version: headers['Notion-Version'] || (headers.get && headers.get('Notion-Version')) });
      const r = auth === 'Bearer ntn_test' ? handle(init.method || 'GET', u.pathname, u.searchParams, body) : err(401, 'unauthorized', 'API token is invalid.');
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
    },
  };
  return state;
}
