// 测试用的三个本地服务：
//   8080  静态文件（PWA 本体）
//   8081  模拟的 Anthropic API（流式 SSE、工具调用、模型列表），并校验请求格式
//   8082  在 Node 里运行 server/worker.js（内存 KV），用于测试唤醒服务协议
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../server/worker.js';
import { createFakeNotion } from './fake-notion.mjs';

// Worker 访问 api.notion.com 的请求交给内存里的模拟 Notion
export const fakeNotion = createFakeNotion();
fakeNotion.addPage({ title: '第一篇随笔', markdown: '我今天<b>很高兴</b>。\n\n这是第二段。' });
fakeNotion.addPage({ title: '第二篇随笔', markdown: '另一篇的原文。' });
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => (await fakeNotion.fetch(url, init)) || realFetch(url, init);

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png' };

const readBody = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
});

// ---------- 静态文件 ----------
export function staticServer(port = 8080) {
  return http.createServer(async (req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = join(ROOT, normalize(p));
    if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    try {
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(data);
    } catch { res.writeHead(404).end('not found'); }
  }).listen(port);
}

// ---------- 模拟 Anthropic ----------
export const requests = [];

function validate(body, headers) {
  if (!headers['x-api-key']) return 'missing x-api-key';
  if (headers['anthropic-version'] !== '2026-10-21') return 'bad anthropic-version';
  if (!body.model || !body.max_tokens) return 'missing model/max_tokens';
  for (const k of ['temperature', 'top_p', 'top_k']) if (k in body) return `${k} must not be sent`;
  const msgs = body.messages;
  if (!Array.isArray(msgs) || !msgs.length) return 'messages empty';
  if (msgs[0].role !== 'user') return 'first message must be user';
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (i && msgs[i - 1].role === m.role) return `messages.${i}: consecutive ${m.role}`;
    if (!Array.isArray(m.content) || !m.content.length) return `messages.${i}: empty content`;
    for (const b of m.content) {
      if (b.type === 'text' && !b.text) return `messages.${i}: empty text block`;
      if ('_json' in b || '_invalid' in b) return `messages.${i}: internal field leaked`;
    }
    if (m.role === 'assistant') {
      const uses = m.content.filter((b) => b.type === 'tool_use').map((b) => b.id);
      if (uses.length) {
        const next = msgs[i + 1];
        const res = next ? next.content.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id) : [];
        if (uses.some((id) => !res.includes(id))) return `messages.${i}: tool_use without tool_result`;
        const firstOther = next ? next.content.findIndex((b) => b.type !== 'tool_result') : -1;
        if (firstOther >= 0 && next.content.slice(firstOther).some((b) => b.type === 'tool_result')) return `messages.${i + 1}: tool_result must come first`;
      }
    } else {
      const prev = msgs[i - 1];
      const asked = prev ? prev.content.filter((b) => b.type === 'tool_use').map((b) => b.id) : [];
      for (const b of m.content) if (b.type === 'tool_result' && !asked.includes(b.tool_use_id)) return `messages.${i}: orphan tool_result`;
    }
  }
  if (msgs.at(-1).role !== 'user') return 'last message must be user';
  const hasToolBlocks = msgs.some((m) => m.content.some((b) => /tool_use|tool_result/.test(b.type)));
  if (hasToolBlocks && !(body.tools && body.tools.length)) return 'tool blocks present but no tools defined';
  if (msgs.some((m) => m.content.some((b) => b.type === 'text' && !b.text.trim()))) return 'whitespace-only text block';
  return '';
}

const textOfMsg = (m) => m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');

// 根据请求内容决定模拟回复：返回 content 块数组与 stop_reason
// 普通聊天回合里普通文本不展示给用户（2026-12-08 起）：模拟的模型把回复里的每段文字改用 send_message 发出（位置不变）。
// 唤醒回合、请求里没有 send_message 的（记忆整理、总结、念头整理）、断线 / 慢速的，以及标了 native 的（专门测普通文本本身）保持原样
const isWakeBody = (body) => body.messages.some((m) => m.role === 'user' && textOfMsg(m).includes('本回合的普通文本不会展示给用户'));
function asMessages(body, p) {
  if (!(body.tools || []).some((t) => t.name === 'send_message') || isWakeBody(body) || p.native || p.cut || p.slow) return p;
  const content = p.content || [];
  if (!content.some((b) => b.type === 'text' && (b.text || '').trim())) return p;
  let k = 0;
  const out = content.filter((b) => b.type !== 'text' || (b.text || '').trim())
    .map((b) => (b.type === 'text' ? { type: 'tool_use', id: `toolu_say${requests.length}_${k++}`, name: 'send_message', input: { text: b.text } } : b));
  return { ...p, stop_reason: 'tool_use', content: out };
}

function plan(body) {
  const sys = typeof body.system === 'string' ? body.system : Array.isArray(body.system) ? body.system.map((b) => b.text || '').join('') : '';
  const last = body.messages.at(-1);
  // 最后一条消息里最后一段文字（用户打的字；前面可能有时间标签、念头池状态块、引用）。
  // 不用整条消息：没有发出任何内容的回复不进入历史，前后两条用户消息会合并成一条
  const lastText = (last.content.filter((b) => b.type === 'text').at(-1) || {}).text || '';
  const tools = (body.tools || []).map((t) => t.name);
  if (sys.includes('记忆整理工具')) return { content: [{ type: 'text', text: '{"add":[{"content":"用户养了一只叫团子的猫"}],"update":[]}' }] };
  if (sys.includes('对话总结工具')) return { content: [{ type: 'text', text: '这是模拟的对话总结。' }] };
  // 念头整理：池是空的时候新增一条（依据第一条新消息），另给一条原始消息 id 不存在的（客户端不执行）；池不空时没有变化
  if (sys.includes('念头整理工具')) {
    const conv = /<conversation>\n([\s\S]*?)\n<\/conversation>/.exec(lastText);
    const ids = conv ? [...conv[1].matchAll(/^\[([^\]]+)\] \[/gm)].map((x) => x[1]) : [];
    const ops = lastText.includes('<thought_pool>\n（空）') ? [
      { action: 'add', id: '', text: '想知道团子后来怎么样了', drive: '好奇', basis: '用户说「团子今天去看病了」，之后说「医生说要再观察」，还不知道结果', refs: [ids[0]] },
      { action: 'add', id: '', text: '没有原文的一条', drive: '不满', basis: '凭空', refs: ['不存在的消息'] },
    ] : [];
    return { content: [{ type: 'text', text: JSON.stringify({ ops }) }] };
  }
  // 唤醒回合：请求里带着唤醒通知（普通聊天也可能提供 send_message，不能靠工具名区分）
  const isWake = body.messages.some((m) => m.role === 'user' && textOfMsg(m).includes('本回合的普通文本不会展示给用户'));
  if (isWake) {
    // 唤醒回合是一个工具循环：收到工具结果后还会再被调用
    const got = last.content.filter((b) => b.type === 'tool_result');
    const prev = got.length ? body.messages.at(-2).content.filter((b) => b.type === 'tool_use').map((b) => b.name) : [];
    // 念头池：唤醒回合里新增一条念头（本机与后台都走这里）
    if (sys.includes('MIND_WAKE') && tools.includes('thought_pool')) {
      if (!got.length) return { stop_reason: 'tool_use', content: [{ type: 'text', text: '记一条。' }, { type: 'tool_use', id: `toolu_mw${requests.length}`, name: 'thought_pool', input: { action: 'add', text: '想把夜里想到的事告诉她', drive: '分享欲', basis: '唤醒通知里距上一条消息已经很久' } }] };
      return { content: [{ type: 'text', text: '好了。' }] };
    }
    if (sys.includes('WAKE_TOOLS')) {
      // 多步：列出随笔 → 阅读（本机还会检索聊天记录）→ 追加、保存记忆、发表情、发消息、预约
      const use = (name, input) => ({ type: 'tool_use', id: `toolu_wk${requests.length}_${name}`, name, input });
      const pageId = (JSON.stringify(body.messages).match(/id: ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/) || [])[1];
      const sticker = (/<stickers>[\s\S]*?\n- ([^\n（]+)/.exec(sys) || [])[1];
      if (!got.length) return { stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: '', signature: 'sig_wake_1' }, { type: 'text', text: '先看看随笔。' }, use('notion_list', {}), ...(tools.includes('read_wake_log') ? [use('read_wake_log', {})] : [])] };
      if (prev.includes('notion_list')) return { stop_reason: 'tool_use', content: [use('notion_read', { page_id: pageId }), ...(tools.includes('search_history') ? [use('search_history', { query: '你好' })] : [])] };
      if (prev.includes('notion_read')) {
        return { stop_reason: 'tool_use', content: [
          use('notion_append', { page_id: pageId, content: '唤醒时补的一句。' }),
          use('save_memory', { content: '唤醒时记下的一条' }),
          ...(sticker ? [use('send_sticker', { name: sticker.trim() })] : []),
          use('send_message', { text: '我在随笔里补了一句。' }),
          use('schedule_wake', { delay_minutes: 120, note: '再回来看看' }),
        ] };
      }
      return { content: [{ type: 'text', text: '这次就到这里。' }] };
    }
    // 模型带了 continue: true：第一轮发一条并提出继续，第二轮再发一条并预约（之后不再有下一轮）
    if (sys.includes('WAKE_CONTINUE')) {
      const say = (text, extra) => ({ type: 'tool_use', id: `toolu_wc${requests.length}`, name: 'send_message', input: { text, ...extra } });
      if (!got.length) return { stop_reason: 'tool_use', content: [say('第一条', { continue: true })] };
      return { stop_reason: 'tool_use', content: [say('第二条'), { type: 'tool_use', id: `toolu_wc${requests.length}_s`, name: 'schedule_wake', input: { delay_minutes: 60 } }] };
    }
    if (got.length) return { content: [{ type: 'text', text: '好了。' }] };
    // 不发消息、不用工具：只有思考摘要和一段普通文本
    if (sys.includes('SILENT_THINK')) return { content: [{ type: 'thinking', thinking: '这一次先不打扰，看看情况再说。', signature: 'sig_think_1' }, { type: 'text', text: '现在不需要发消息。' }] };
    // 不发消息，但预约下一次唤醒
    if (sys.includes('SILENT_SCHEDULE')) return { stop_reason: 'tool_use', content: [{ type: 'text', text: '先不打扰。' }, { type: 'tool_use', id: 'toolu_q1', name: 'schedule_wake', input: { delay_minutes: 90, note: '晚点再看' } }] };
    if (sys.includes('SILENT')) return { content: [{ type: 'text', text: '现在不需要发消息。' }] };
    // 发消息，但不预约下一次
    if (sys.includes('SEND_ONLY')) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_o1', name: 'send_message', input: { text: '只发一条，不预约。' } }] };
    return {
      stop_reason: 'tool_use',
      content: [
        { type: 'tool_use', id: 'toolu_w1', name: 'send_message', input: { text: '这是模型在唤醒时主动发送的消息。' } },
        { type: 'tool_use', id: 'toolu_w2', name: 'schedule_wake', input: { delay_minutes: 45, note: '之后再看看' } },
      ],
    };
  }
  // 工具循环里的后续调用：最后一条消息只有工具结果。（发表情之后不再回调时，它的结果会和下一条用户消息在一起，那不算）
  if (last.content.length && last.content.every((b) => b.type === 'tool_result')) {
    // 上一轮的 send_message 带了 continue: true：模型接着把话说完
    const sent = body.messages.at(-2).content.filter((b) => b.type === 'tool_use' && b.name === 'send_message' && b.input && b.input.continue === true);
    const went = sent.length > 0;
    // 拿到结果之后以空文本结束回合（没有任何内容块）
    if (sent.some((b) => b.input.text === '发完不再说')) return { content: [] };
    return { content: [{ type: 'text', text: went ? '接着说完了。' : '工具已执行完毕。' }] };
  }
  // 念头池：模型用 thought_pool 新增、修改、了却（id 取自请求里最近一个 <mind> 标签）
  if (tools.includes('thought_pool') && lastText.includes('念头')) {
    const tp = (input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_tp' + requests.length, name: 'thought_pool', input }] });
    const id = ((JSON.stringify(body.messages).match(/- \[t\w+\] [^·]+ · 强度/g) || []).at(-1) || '').replace(/^- \[(t\w+)\].*$/, '$1');
    if (lastText.includes('念头新增')) return tp({ action: 'add', text: '想知道她面试的结果', drive: '好奇', basis: '用户说周五要去面试' });
    if (lastText.includes('念头修改') && id) return tp({ action: 'update', id, text: '面试结果出来了吗', drive: '分享欲', basis: '用户说今天出结果' });
    if (lastText.includes('念头了却') && id) return tp({ action: 'settle', id, basis: '用户说了结果' });
    if (lastText.includes('念头无据')) return tp({ action: 'add', text: '没有依据的一条', drive: '不满' });
  }
  // 念头整理写入的变化附有原始消息 id：用 read_messages 回查（id 取自请求里最近一个「原始消息：」）
  if (tools.includes('read_messages') && lastText.includes('回查')) {
    const id = ((JSON.stringify(body.messages).match(/原始消息：[^）；、"]+/g) || []).at(-1) || '').replace('原始消息：', '');
    return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_rm' + requests.length, name: 'read_messages', input: { ids: [id, '不存在的消息'], around: 1 } }] };
  }
  // 只写了普通文本、没有调用 send_message 就结束（普通聊天里不展示）
  if (tools.includes('send_message') && lastText.includes('只写普通文本')) return { native: true, content: [{ type: 'text', text: '这段不会发出去。' }] };
  // 普通聊天里的 send_message：一次回复分成多条消息
  if (tools.includes('send_message') && lastText.includes('分条')) {
    const say = (k, text) => ({ type: 'tool_use', id: `toolu_b${requests.length}_${k}`, name: 'send_message', input: { text } });
    const first = /<stickers>[\s\S]*?\n- ([^\n（]+)/.exec(sys);
    if (lastText.includes('分条带表情')) return { stop_reason: 'tool_use', content: [say(1, '看这个'), { type: 'tool_use', id: `toolu_b${requests.length}_s`, name: 'send_sticker', input: { name: first ? first[1].trim() : '' } }, say(2, '就是它')] };
    if (lastText.includes('分条再记住')) return { stop_reason: 'tool_use', content: [say(1, '我记一下'), { type: 'tool_use', id: `toolu_b${requests.length}_m`, name: 'save_memory', input: { content: '分条时记下的一条' } }, say(2, '记好了')] };
    if (lastText.includes('分条空的')) return { stop_reason: 'tool_use', content: [say(1, '  ')] };
    if (lastText.includes('分条后空结束')) return { stop_reason: 'tool_use', content: [{ ...say(1, '发完不再说'), input: { text: '发完不再说', continue: true } }] };
    if (lastText.includes('分条后继续')) return { stop_reason: 'tool_use', content: [{ ...say(1, '先发一条'), input: { text: '先发一条', continue: true } }] };
    if (lastText.includes('分条断线') && !plan.cutMulti) { plan.cutMulti = true; return { cut: true, cutAt: 2, content: [{ type: 'text', text: '先说' }, say(1, '收完的一条'), say(2, '没收完的一条')] }; }
    // native：这里的普通文本保持原样（测它不展示、记在详情里）
    return { native: true, stop_reason: 'tool_use', content: [
      { type: 'thinking', thinking: '分成几条来说。', signature: 'sig_multi_1' },
      { type: 'text', text: '先说一句。' }, { type: 'text', text: '\n\n' },
      say(1, ' 第一条 '), say(2, '第二条，**加粗**'), say(3, '第三条'),
    ] };
  }
  if (tools.includes('notion_list')) {
    const use = (name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_n' + requests.length, name, input }] });
    // 从此前的工具结果里取第一个页面 id
    const seen = JSON.stringify(body.messages).match(/id: ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/);
    if (lastText.includes('列出随笔')) return use('notion_list', {});
    if (lastText.includes('读一篇') && seen) return use('notion_read', { page_id: seen[1] });
    if (lastText.includes('写一篇')) return use('notion_create', { title: '模型写的随笔', content: '# 今天\n\n我想把这件事**原样**记下来。' });
    if (lastText.includes('补一句') && seen) return use('notion_append', { page_id: seen[1], content: '后来我又想了想。' });
    if (lastText.includes('改一处') && seen) return use('notion_edit', { page_id: seen[1], old_text: '另一篇的原文。', new_text: '另一篇，我改过的原文。' });
    if (lastText.includes('删掉它') && seen) return tools.includes('notion_delete') ? use('notion_delete', { page_id: seen[1] }) : { content: [{ type: 'text', text: '我没有删除的工具。' }] };
  }
  if (tools.includes('read_wake_log')) {
    const log = (name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_g' + requests.length, name, input }] });
    if (lastText.includes('查唤醒记录')) return log('read_wake_log', {});
    // 从此前的列表结果里取最近一次唤醒的 id
    const wakeId = JSON.stringify(body.messages).match(/- \[(e[\w-]+)\] \d{4}-/);
    if (lastText.includes('看那一次') && wakeId) return log('read_wake_log', { id: wakeId[1] });
  }
  if (lastText.includes('表情') && tools.includes('send_sticker')) {
    const first = /<stickers>[\s\S]*?\n- ([^\n（]+)/.exec(sys);
    const name = lastText.includes('不存在') ? '不存在的名字' : (first ? first[1].trim() : '');
    return { stop_reason: 'tool_use', content: [{ type: 'text', text: '给你。' }, { type: 'tool_use', id: 'toolu_k' + requests.length, name: 'send_sticker', input: { name } }] };
  }
  if (lastText.includes('预约') && tools.includes('schedule_wake')) {
    const sw = (input) => ({ type: 'tool_use', id: 'toolu_s' + requests.length, name: 'schedule_wake', input });
    // 写了普通文本、预约了，但没有发出消息：普通文本不展示，这次响应里没有展示给用户的内容，客户端照常把结果交回来
    if (lastText.includes('预约但不发')) return { native: true, stop_reason: 'tool_use', content: [{ type: 'text', text: '约好了，这句不会发出去。' }, sw({ delay_minutes: 20, note: '到点提醒' })] }; // 与「只预约」相同的预约，后面的唤醒测试用它
    // 一个字没说、只预约：这次响应里没有展示给用户的内容，客户端照常把结果交回来
    if (lastText.includes('只预约')) return { stop_reason: 'tool_use', content: [sw({ delay_minutes: 20, note: '到点提醒' })] };
    // 说了一句再预约，没有带 continue：回合到此结束
    if (lastText.includes('预约完就好')) return { stop_reason: 'tool_use', content: [{ type: 'text', text: '约好了。' }, sw({ delay_minutes: 20, note: '回头看看' })] };
    // 带 continue: true：执行后再调用一次
    return {
      stop_reason: 'tool_use',
      content: [
        { type: 'thinking', thinking: '', signature: 'sig_mock_123' },
        { type: 'text', text: '好的。' },
        { type: 'tool_use', id: 'toolu_s1', name: 'schedule_wake', input: { delay_minutes: 30, note: '到点提醒', continue: true } },
      ],
    };
  }
  if (lastText.includes('记住') && tools.includes('save_memory')) {
    return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_m1', name: 'save_memory', input: { content: '用户喜欢喝乌龙茶' } }] };
  }
  if (lastText.includes('断线') && !plan.cut) { plan.cut = true; return { cut: true, content: [{ type: 'text', text: '说到一半就' }] }; }
  if (lastText.includes('慢慢说')) return { slow: true, content: [{ type: 'text', text: '第一段。'.repeat(40) }] };
  return { content: [{ type: 'text', text: '你好，这是**模拟回复**。\n\n- 列表项 `code`\n- 第二项' }] };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function streamOut(res, body, p) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' });
  const send = (ev) => res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
  send({ type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 30, cache_creation_input_tokens: 7, ...(body.cache_control && body.cache_control.ttl === '1h' && !JSON.stringify(body.messages.at(-1)).includes('不带细分') ? { cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 7 } } : {}) } } });
  send({ type: 'ping' });
  for (let i = 0; i < p.content.length; i++) {
    const b = p.content[i];
    if (b.type === 'text') {
      send({ type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
      const step = Math.max(1, Math.ceil(b.text.length / (p.slow ? 40 : 4)));
      for (let k = 0; k < b.text.length; k += step) {
        if (res.destroyed) return;
        send({ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text.slice(k, k + step) } });
        await sleep(p.slow ? 120 : 15);
      }
    } else if (b.type === 'thinking') {
      send({ type: 'content_block_start', index: i, content_block: { type: 'thinking', thinking: '', signature: '' } });
      if (b.thinking) send({ type: 'content_block_delta', index: i, delta: { type: 'thinking_delta', thinking: b.thinking } });
      send({ type: 'content_block_delta', index: i, delta: { type: 'signature_delta', signature: b.signature } });
    } else if (b.type === 'tool_use') {
      send({ type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
      const json = JSON.stringify(b.input);
      const half = Math.ceil(json.length / 2);
      send({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: json.slice(0, half) } });
      // 断在工具调用上时，参数只发出前一半
      if (!(p.cut && i === (p.cutAt || 0))) send({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: json.slice(half) } });
    }
    if (p.cut && i === (p.cutAt || 0)) { await sleep(40); res.destroy(); return; } // 模拟网络中断：只发出半截回复（cutAt：断在第几个块上，之前的块完整）
    send({ type: 'content_block_stop', index: i });
  }
  send({ type: 'message_delta', delta: { stop_reason: p.stop_reason || 'end_turn', stop_sequence: null }, usage: { output_tokens: 42 } });
  send({ type: 'message_stop' });
  res.end();
}

export function mockAnthropic(port = 8081) {
  return http.createServer(async (req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors).end(); return; }
    const url = new URL(req.url, 'http://x');
    const json = (status, data) => { res.writeHead(status, { 'content-type': 'application/json', ...cors }); res.end(JSON.stringify(data)); };
    if (url.pathname === '/__requests') {
      if (req.method === 'DELETE') { requests.length = 0; return json(200, { ok: true }); }
      return json(200, requests);
    }
    if (url.pathname === '/v1/models') {
      if (req.headers['x-api-key'] !== 'sk-ant-test') return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
      return json(200, { data: [
        { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', max_tokens: 128000, max_input_tokens: 1000000 },
        { id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5', max_tokens: 128000, max_input_tokens: 1000000 },
      ], has_more: false, first_id: 'claude-opus-5-5', last_id: 'claude-haiku-5-5' });
    }
    if (url.pathname === '/v1/messages' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      requests.push({ headers: req.headers, body: structuredClone(body) });
      // API 允许 content 为字符串；校验与回复规划时统一成块数组
      for (const m of body.messages || []) if (typeof m.content === 'string') m.content = [{ type: 'text', text: m.content }];
      const problem = validate(body, req.headers);
      if (problem) return json(400, { type: 'error', error: { type: 'invalid_request_error', message: problem } });
      const p = asMessages(body, plan(body));
      if (body.stream) return streamOut(res, body, p);
      return json(200, { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: p.content, stop_reason: p.stop_reason || 'end_turn', usage: { input_tokens: 100, output_tokens: 42, cache_read_input_tokens: 30, cache_creation_input_tokens: 7 } });
    }
    json(404, { type: 'error', error: { type: 'not_found_error', message: 'not found' } });
  }).listen(port);
}

// ---------- Node 中运行 Worker ----------
export function makeEnv(extra = {}) {
  const store = new Map();
  return {
    IVIE: { get: async (k) => (store.has(k) ? store.get(k) : null), put: async (k, v) => { store.set(k, v); }, _store: store },
    AUTH_TOKEN: 'test-token', ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_BASE_URL: 'http://127.0.0.1:8081', NOTION_TOKEN: 'ntn_test', ...extra,
  };
}

export function workerServer(port = 8082, env = makeEnv()) {
  return http.createServer(async (req, res) => {
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req);
    if (req.url === '/__tick') {
      const tasks = [];
      await worker.scheduled({}, env, { waitUntil: (p) => tasks.push(p) });
      await Promise.all(tasks);
      res.writeHead(200, { 'access-control-allow-origin': '*' }).end('ok');
      return;
    }
    const r = await worker.fetch(new Request(`http://127.0.0.1:${port}${req.url}`, { method: req.method, headers: req.headers, body }), env);
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  }).listen(port);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  staticServer(); mockAnthropic(); workerServer();
  console.log('static :8080  mock-anthropic :8081  worker :8082');
}
