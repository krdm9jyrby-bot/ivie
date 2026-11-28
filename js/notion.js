// Notion：把模型的工具调用转发给唤醒服务（Worker），由它用服务端保存的 token 访问 Notion。
// 本机不保存 Notion 的 token，也不缓存任何页面内容。
import { S } from './settings.js';
import { registerTool } from './tools.js';
import { NOTION_TOOLS } from './notion-tools.js';
import { tzName } from './context.js';

const link = (s = S.all) => ({ url: (s.proactive.serverUrl || '').trim().replace(/\/+$/, ''), token: s.proactive.serverToken || '' });
export const notionConfigured = (s = S.all) => { const l = link(s); return !!(l.url && l.token); };
export const notionOn = (s = S.all) => !!s.notion.enabled && notionConfigured(s);

async function call(path, { method = 'GET', body } = {}) {
  const l = link();
  if (!l.url || !l.token) throw new Error('还没有填写唤醒服务的地址和口令');
  let res;
  try {
    res = await fetch(l.url + path, {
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
export function notionTool(name, input, { raw = false, allowDelete = S.get('notion.allowDelete') } = {}) {
  return call('/notion/tool', { method: 'POST', body: { name, input, tz: tzName(), allowDelete: !!allowDelete, raw } });
}

for (const t of NOTION_TOOLS) {
  registerTool({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
    enabled: (s) => notionOn(s) && (!t.destructive || !!s.notion.allowDelete),
    background: true, // 唤醒服务在后台直接访问 Notion
    async handler(input) {
      const r = await notionTool(t.name, input);
      return { content: r.content, is_error: !!r.is_error, meta: r.meta };
    },
  });
}
