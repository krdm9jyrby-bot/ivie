// Notion 工具的定义。客户端（聊天回合）与唤醒服务（后台回合）共用同一份，保证两边行为一致。
// 描述只说明能力与数据的性质，不规定何时使用、写什么。
const pageId = { type: 'string', description: '页面 id，来自 notion_list / notion_search 的结果。' };

export const NOTION_TOOLS = [
  {
    name: 'notion_list',
    description: '列出 Notion 随笔库中的页面（标题、id、创建与最后编辑时间），按最后编辑时间从新到旧。只返回目录，不含正文。',
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '最多返回多少条，默认 20，最大 50。' },
        cursor: { type: 'string', description: '上一次结果给出的续页标记。' },
      },
    },
  },
  {
    name: 'notion_search',
    description: '按标题搜索 Notion 随笔库中的页面。只匹配标题，不检索正文；刚新建的页面可能要过一会儿才能搜到（notion_list 是即时的）。',
    input_schema: { type: 'object', properties: { query: { type: 'string', description: '标题中的关键词。' } }, required: ['query'] },
  },
  {
    name: 'notion_read',
    description: '读取 Notion 随笔库中某一页的原文（Markdown）。较长的页面分段返回，用 offset 继续读取。之后的对话里，较早的读取结果只保留页面引用，需要时可以重新读取。',
    input_schema: {
      type: 'object',
      properties: { page_id: pageId, offset: { type: 'integer', description: '从第几个字符开始，默认 0。' } },
      required: ['page_id'],
    },
  },
  {
    name: 'notion_create',
    description: '在 Notion 随笔库中新建一页。内容按原样写入。',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '页面标题。' },
        content: { type: 'string', description: '正文，Markdown。' },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'notion_append',
    description: '在 Notion 随笔库中某一页的末尾追加内容，已有内容不变。',
    input_schema: {
      type: 'object',
      properties: { page_id: pageId, content: { type: 'string', description: '要追加的内容，Markdown。' } },
      required: ['page_id', 'content'],
    },
  },
  {
    name: 'notion_edit',
    description: '修改 Notion 随笔库中某一页：把正文里的一段原文替换成新的文字，和/或修改标题。old_text 必须与 notion_read 返回的原文逐字一致（包括其中的 <b> 等标记），且在页面中只出现一次；其余内容不变。',
    input_schema: {
      type: 'object',
      properties: {
        page_id: pageId,
        old_text: { type: 'string', description: '要被替换的原文片段。' },
        new_text: { type: 'string', description: '替换成的文字。' },
        title: { type: 'string', description: '新的标题（可选）。' },
      },
      required: ['page_id'],
    },
  },
  {
    name: 'notion_delete',
    description: '把 Notion 随笔库中的某一页移入回收站。',
    input_schema: { type: 'object', properties: { page_id: pageId }, required: ['page_id'] },
    destructive: true, // 默认不提供，需用户在设置中开启
  },
];

export const notionToolDefs = ({ allowDelete = false } = {}) => NOTION_TOOLS
  .filter((t) => allowDelete || !t.destructive)
  .map(({ name, description, input_schema }) => ({ name, description, input_schema }));

export const isNotionTool = (name) => NOTION_TOOLS.some((t) => t.name === name);
