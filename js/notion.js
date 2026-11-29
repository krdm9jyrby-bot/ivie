// Notion：把模型的工具调用转发给唤醒服务（Worker），由它用服务端保存的 token 访问 Notion。
// 本机不保存 Notion 的 token，也不缓存任何页面内容。
import { S, secureUrl } from './settings.js';
import { registerTool } from './tools.js';
import { NOTION_TOOLS } from './notion-tools.js';
import { tzName, notionReadOn } from './context.js';
import { db } from './db.js';
import { emit } from './bus.js';
import { applyNotionResult, refreshNotionRead, mergeNotionRead, sameNotionId, NOTION_READ_CAP } from './wake-core.js';

const link = (s = S.all) => ({ url: (s.proactive.serverUrl || '').trim().replace(/\/+$/, ''), token: s.proactive.serverToken || '' });
export const notionConfigured = (s = S.all) => { const l = link(s); return !!(l.url && l.token); };
export const notionOn = (s = S.all) => !!s.notion.enabled && notionConfigured(s);

async function call(path, { method = 'GET', body } = {}) {
  const l = link();
  if (!l.url || !l.token) throw new Error('还没有填写唤醒服务的地址和口令');
  const url = secureUrl(l.url, '唤醒服务地址') + path; // 口令随请求发出，只允许 HTTPS
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { authorization: 'Bearer ' + l.token, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new Error('无法连接唤醒服务：' + (e.message || e));
  }
  let j = null;
  try { j = await res.json(); } catch { /* 非 JSON */ }
  if (!res.ok) throw new Error(j?.error || `唤醒服务返回 ${res.status}`);
  return j;
}

export const notionStatus = () => call('/notion/status');
export const notionSetRoot = (id) => call('/notion/root', { method: 'POST', body: { id } });

// 执行一个 Notion 操作。raw：附带页面对象与全文，供 Notion App 的界面使用。
// 模型能否把页面移入回收站由唤醒服务保存的权限决定，请求里不带、也带不了这个许可。
export function notionTool(name, input, { raw = false } = {}) {
  return call('/notion/tool', { method: 'POST', body: { name, input, tz: tzName(), raw } });
}

// 修改唤醒服务保存的权限：模型能否把页面移入回收站
export const notionSetAllowDelete = (on) => call('/notion/permissions', { method: 'POST', body: { allowDelete: !!on } });
// 用户自己在 Notion App 里把一页移入回收站（与模型的权限无关）
export const notionTrash = (id) => call('/notion/trash', { method: 'POST', body: { page_id: id, tz: tzName() } });

// ---------- 模型读过的页面：在本机保存一份（kv 表的 notionRead 键） ----------
// 规则在 wake-core.js（与唤醒服务共用）。副本会随 system 提供给模型，并上传给唤醒服务；不进备份。

const readCap = () => Number(S.get('context.notionReadChars')) || NOTION_READ_CAP;
export const notionReadPages = async () => ((await db.get('kv', 'notionRead')) || {}).pages || [];
// 供上传给唤醒服务：没有开启时为 null
export const notionReadState = async () => (notionReadOn() ? { cap: readCap(), pages: await notionReadPages() } : null);

// 更新是「读出 → 计算 → 写回」，同一回合里可能有几个工具同时完成：排队执行
let queue = Promise.resolve();
function updateRead(fn) {
  queue = queue.then(async () => {
    const pages = await notionReadPages();
    const next = fn(pages, { now: Date.now(), cap: readCap() });
    if (next === pages) return;
    await db.put('kv', { pages: next }, 'notionRead');
    emit('notion-read-changed');
  }).catch((e) => console.warn('[notion-read]', e));
  return queue;
}

// 用户在 Notion App 里读到了某一页的当前全文 / 把它移入了回收站
export const notionReadRefresh = (page, markdown) => (notionReadOn() ? updateRead((pages, o) => refreshNotionRead(pages, page, markdown, o)) : Promise.resolve());
export const notionReadRemove = (id) => updateRead((pages) => (pages.some((x) => sameNotionId(x.id, id)) ? pages.filter((x) => !sameNotionId(x.id, id)) : pages));
// 手机取回后台唤醒的结果：合并唤醒服务记下的变化
export const notionReadMerge = (incoming, removed) => updateRead((pages, o) => mergeNotionRead(pages, incoming, removed, o.cap));
export async function notionReadClear() {
  await queue;
  await db.del('kv', 'notionRead');
  emit('notion-read-changed');
}

for (const t of NOTION_TOOLS) {
  registerTool({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
    enabled: (s) => notionOn(s) && (!t.destructive || !!s.notion.allowDelete),
    background: true, // 唤醒服务在后台直接访问 Notion
    async handler(input) {
      const track = notionReadOn();
      const r = await notionTool(t.name, input, { raw: track });
      if (track) await updateRead((pages, o) => applyNotionResult(pages, t.name, input, r, o));
      return { content: r.content, is_error: !!r.is_error, meta: r.meta };
    },
  });
}
