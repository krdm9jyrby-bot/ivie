// 上下文（请求的输入一侧）token 的本机估算，以及按类别的明细。只用在「设置 → 提示词与上下文 → 透明度」里：
// 不调用任何接口，不参与请求的构建，也不影响缓存。
//
// 估算只是按字符数折算：本机没有模型的分词器，不同模型的分词也不一样。实际的数字只有 API 在响应里返回的 usage。
// 所以每次聊天请求发出时，把这个请求的估算合计记在对应的回复记录上（ctxEst），之后就能和 API 对同一个请求返回的数字对照。
import { systemText } from './context.js';

// 中日韩文字、假名、谚文、全角标点：每个字符约 1.3 token；其余字符（英文、数字、空白、JSON 的符号）约 3.5 个字符 1 token
export const TOKEN_RULE = { cjk: 1.3, otherChars: 3.5 };
const CJK = /[⺀-鿿가-힯豈-﫿＀-￯]/g;

export function estimateTokens(text) {
  const s = typeof text === 'string' ? text : text == null ? '' : JSON.stringify(text);
  const cjk = (s.match(CJK) || []).length;
  return cjk * TOKEN_RULE.cjk + (s.length - cjk) / TOKEN_RULE.otherChars;
}

// 明细的各行。前七行总是列出；extra 的只在不为 0 时列出
export const CONTEXT_PARTS = [
  ['client', '客户端说明'],
  ['memory', '长期记忆'],
  ['summaries', '对话总结'],
  ['tools', '工具定义'],
  ['chat', '聊天正文'],
  ['mind', '念头池快照'],
  ['toolUse', '历史工具调用及结果'],
  ['custom', '自定义 System Prompt', true],
  ['lists', '表情包清单与其他会话列表', true],
  ['notion', '读过的 Notion 页面', true],
  ['tags', '消息里的时间、引用、表情与事件标记', true],
];

// system 里由标签包住的几块 → 类别。剩下的文字是自定义 System Prompt
const SYSTEM_TAGS = [['client_context', 'client'], ['long_term_memory', 'memory'], ['conversation_summaries', 'summaries'], ['stickers', 'lists'], ['other_conversations', 'lists'], ['notion_pages_read', 'notion']];
// 消息里客户端加的文字块，按开头的标签区分
const MESSAGE_TAGS = [['<mind ', 'mind'], ['<meta ', 'tags'], ['<quote ', 'tags'], ['<sticker ', 'tags'], ['<system_event', 'tags'], ['<conversation ', 'tags']];

// 把一个请求体（buildRequest 的 body）按类别估算。纯函数。
// 返回 { parts: { 类别: 估算的 token }, total, images, messages }；images：图片的张数（没有计入估算）
export function contextBreakdown(body) {
  const parts = Object.fromEntries(CONTEXT_PARTS.map(([k]) => [k, 0]));
  let images = 0;
  let rest = systemText(body && body.system);
  for (const [tag, key] of SYSTEM_TAGS) {
    rest = rest.replace(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'g'), (m) => { parts[key] += estimateTokens(m); return ''; });
  }
  parts.custom += estimateTokens(rest.trim());
  if (body && Array.isArray(body.tools) && body.tools.length) parts.tools += estimateTokens(JSON.stringify(body.tools));
  const inner = (content) => {
    // 工具结果的内容：字符串，或文字 / 图片块
    if (typeof content === 'string') return estimateTokens(content);
    let n = 0;
    for (const b of Array.isArray(content) ? content : []) {
      if (b && b.type === 'image') images++;
      else if (b && b.type === 'text') n += estimateTokens(b.text);
      else if (b) n += estimateTokens(JSON.stringify(b));
    }
    return n;
  };
  const messages = (body && Array.isArray(body.messages)) ? body.messages : [];
  for (const m of messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content || []);
    for (const b of blocks) {
      if (!b) continue;
      if (b.type === 'text') {
        const hit = m.role === 'user' && MESSAGE_TAGS.find(([head]) => String(b.text).startsWith(head));
        parts[hit ? hit[1] : 'chat'] += estimateTokens(b.text);
      } else if (b.type === 'image') images++;
      else if (b.type === 'tool_use' || b.type === 'server_tool_use') parts.toolUse += estimateTokens(JSON.stringify({ name: b.name, input: b.input }));
      else if (b.type === 'tool_result' || /_tool_result$/.test(b.type)) parts.toolUse += inner(b.content);
      else parts.chat += estimateTokens(JSON.stringify(b)); // 其他类型的块（例如 fallback）：按原样的 JSON 估算
    }
  }
  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  return { parts, total, images, messages: messages.length };
}

// API 对一次请求返回的提示词总量：没有命中缓存的输入 + 缓存读取 + 缓存写入
export const promptTokens = (usage) => (usage ? ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].reduce((a, k) => a + (Number(usage[k]) || 0), 0) : 0);

const num = (n) => Math.round(n).toLocaleString('en-US');

// 透明度页面里显示的文字。纯函数。
//   b      contextBreakdown 的结果（会话目前的上下文）
//   title  这个会话的标题
//   last   最近一次留有估算记录的实际请求：{ ts, est, usage, images }（没有则为空）
export function contextReport(b, { title = '', last = null, fmtTime = (ts) => new Date(ts).toLocaleString() } = {}) {
  const pct = (v) => (b.total > 0 ? `（${Math.round((v / b.total) * 100)}%）` : '');
  const lines = [
    `会话「${title || '未命名'}」目前的上下文：下一次请求会带上这些，再加上你新发的消息。`,
    '',
    '===== 估算（不是 API 的数字） =====',
    ...CONTEXT_PARTS.filter(([k, , extra]) => !extra || b.parts[k] > 0).map(([k, name]) => `${name}：约 ${num(b.parts[k])}${b.parts[k] > 0 ? pct(b.parts[k]) : ''}`),
    `合计：约 ${num(b.total)} tokens`,
  ];
  if (b.images) lines.push(`另有 ${b.images} 张图片没有计入（图片的 token 数取决于尺寸，本机不估算）。`);
  lines.push('', '===== 与实际用量对照 =====');
  if (last && last.est > 0 && promptTokens(last.usage) > 0) {
    const real = promptTokens(last.usage);
    const u = (k) => num(Number(last.usage[k]) || 0);
    const ratio = real / last.est;
    lines.push(
      `最近一次请求（${fmtTime(last.ts)}）：`,
      `本机估算：约 ${num(last.est)}`,
      `API 返回：${num(real)}（输入 ${u('input_tokens')} + 缓存读取 ${u('cache_read_input_tokens')} + 缓存写入 ${u('cache_creation_input_tokens')}）`,
      `实际是估算的 ${ratio.toFixed(2)} 倍。按这个比例折算，上面的合计约为 ${num(b.total * ratio)} tokens。`,
    );
    if (last.images) lines.push(`那次请求里有 ${last.images} 张图片：实际值包含图片，估算不包含，这个比例因此偏高。`);
  } else {
    lines.push('还没有可以对照的请求：从这一版起，每次聊天请求发出时会记下它的估算值，下一次回复之后这里就有对照。');
  }
  lines.push(
    '',
    '===== 说明 =====',
    `- 估算方法：中日韩文字每个字约 ${TOKEN_RULE.cjk} token，其余字符每 ${TOKEN_RULE.otherChars} 个约 1 token。本机没有模型的分词器，不同模型的分词也不同，各行的数字只适合看比例和量级。`,
    '- 实际用量是 API 在每次响应里返回的数字，「用量」App 和消息详情里显示的都是它。它还包含 API 一侧附加的内容（提供工具时的固定说明、消息与工具定义的结构），所以通常比估算高。',
    '- 这里只是上下文（输入一侧），不含模型的输出。提示缓存改变的是计价（读取、写入的单价不同），不改变 token 数。',
    '- 对照用的是同一个请求的两个数字（发出时记下的估算，和 API 对它返回的用量）；上面的明细按会话现在的内容计算，和那次请求不一定相同。',
    '- 这些数字都在本机算出，没有为此调用模型或任何接口。',
  );
  return lines.join('\n');
}
