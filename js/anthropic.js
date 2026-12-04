// 原生 Anthropic Messages API 客户端（浏览器直连，无中转）。
// 无构建步骤的静态 PWA，因此直接使用 fetch + SSE，而非打包 SDK。
import { S, secureUrl } from './settings.js';
import { recordMessage } from './usage.js';

export const API_VERSION = '2026-10-21';
// 支持服务端 refusal fallback 的模型
const FALLBACK_MODELS = /^claude-(fable-5-[12]|mythos-5-[12]|opus-5|opus-5-5|sonnet-5-5)$/;
// 支持带动态过滤的新版联网搜索工具的模型
const NEW_WEB_SEARCH = /^claude-(fable|mythos|opus-4-[6-9]|opus-5|sonnet-4-6|sonnet-5)/;

export class ApiError extends Error {
  constructor(status, type, message) {
    super(message || type || `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.type = type;
  }
}

// 只允许 HTTPS（见 secureUrl）：API Key 随每个请求发往这个地址
export function baseUrl() {
  return secureUrl(S.get('api.baseUrl') || 'https://api.anthropic.com', 'API 地址').replace(/\/v1$/, '');
}

function headers(betas = []) {
  const h = {
    'content-type': 'application/json',
    'x-api-key': S.get('api.key') || '',
    'anthropic-version': API_VERSION,
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (betas.length) h['anthropic-beta'] = betas.join(',');
  return h;
}

export function modelInfo(id) {
  return (S.get('api.models') || []).find((m) => m.id === id);
}

export function webSearchTool(model) {
  return NEW_WEB_SEARCH.test(model)
    ? { type: 'web_search_20260209', name: 'web_search', max_uses: 5 }
    : { type: 'web_search_20250305', name: 'web_search', max_uses: 5 };
}

// 提示缓存的断点标记。long：1 小时的缓存（默认 5 分钟）。
// 同一个请求里的断点要用同一个时长：API 要求时长较长的断点排在前面。
export const cacheMark = (long = false) => (long ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' });

// 由设置生成请求的固定参数（不含 system / tools / messages）。longCache：这个请求用 1 小时的缓存
export function buildParams({ model, maxTokens, utility = false, longCache = false } = {}) {
  const a = S.all.api;
  const m = model || a.model;
  const info = modelInfo(m);
  let max = maxTokens || Number(a.maxTokens) || 64000;
  if (info && info.max_tokens) max = Math.min(max, info.max_tokens);
  const params = { model: m, max_tokens: max };
  const betas = [];
  if (!utility) {
    if (a.thinking === 'adaptive') params.thinking = { type: 'adaptive' };
    else if (a.thinking === 'summarized') params.thinking = { type: 'adaptive', display: 'summarized' };
  }
  if (a.effort) params.output_config = { effort: a.effort };
  if (a.fallback && FALLBACK_MODELS.test(m)) {
    params.fallbacks = 'default';
    betas.push('server-side-fallback-2026-07-01');
  }
  // 自动提示缓存：断点放在请求的最后一块，随对话增长自动后移。
  // 记忆提取、总结这类一次性调用每次内容都不同，写了缓存也没有下一次来读，只会多付写入的费用，所以不加。
  if (!utility) params.cache_control = cacheMark(longCache);
  return { params, betas };
}

async function parseError(res) {
  let type = '';
  let message = '';
  try {
    const j = await res.json();
    type = j?.error?.type || '';
    message = j?.error?.message || '';
  } catch { /* 非 JSON 响应 */ }
  return new ApiError(res.status, type, message || `HTTP ${res.status}`);
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
});

async function postWithRetry(body, betas, signal) {
  if (!S.get('api.key')) throw new ApiError(0, 'no_api_key', '尚未配置 API Key（设置 → API）');
  const url = baseUrl() + '/v1/messages'; // 地址不合要求时在这里就停下，不发出任何请求
  let attempt = 0;
  for (;;) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST', headers: headers(betas), body: JSON.stringify(body), signal,
      });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      if (attempt >= 2) throw new ApiError(0, 'network_error', '网络连接失败：' + (e.message || e));
      await sleep(1000 * 2 ** attempt++, signal);
      continue;
    }
    if (res.ok) return res;
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= 2 || res.headers.get('x-should-retry') === 'false') throw await parseError(res);
    const ra = Number(res.headers.get('retry-after'));
    await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) * 1000 : 1500 * 2 ** attempt, signal);
    attempt++;
  }
}

function applyDelta(block, delta) {
  switch (delta.type) {
    case 'text_delta': block.text = (block.text || '') + delta.text; break;
    case 'input_json_delta': block._json = (block._json || '') + delta.partial_json; break;
    case 'thinking_delta': block.thinking = (block.thinking || '') + delta.thinking; break;
    case 'signature_delta': block.signature = (block.signature || '') + delta.signature; break;
    case 'citations_delta': (block.citations ||= []).push(delta.citation); break;
    default: break; // 未知增量类型：忽略
  }
}

function finishBlock(block) {
  if (!block || !('_json' in block)) return;
  const raw = block._json;
  delete block._json;
  if (raw === '') return;
  try { block.input = JSON.parse(raw); } catch { block.input = {}; block._invalid = true; }
}

// 流式请求。onUpdate(message) 在每次增量后调用；返回完整 message。
// 中断或出错时，异常对象上带有 partial（已收到的部分）。
// kind：这次请求记入「用量」的哪一类（chat / wake / memory / mind）。本机发出的模型请求都经过这里，所以用量在这里统一入账：
// 成功时是完整的 usage；中断或出错时只有已经收到的数字（输入一侧在开头就给出，输出一侧可能偏少）。
// cont：这次请求是工具续轮（同一个回合里第一次调用之后的调用）。「用量」把首轮与续轮分开统计。
export async function streamMessage({ kind = 'chat', cont = false, onUpdate, ...opts }) {
  let seen = null;
  try {
    return await stream({ ...opts, onUpdate: (m) => { seen = m; onUpdate?.(m); } });
  } finally {
    // 这次请求用的缓存时长，取自请求本身：响应里没有按时长细分写入量时，据此计价
    if (seen) await recordMessage(kind, seen, { cont, long: !!(opts.body && opts.body.cache_control && opts.body.cache_control.ttl === '1h') });
  }
}

async function stream({ body, betas = [], signal, onUpdate }) {
  const res = await postWithRetry({ ...body, stream: true }, betas, signal);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let msg = null;
  let done = false;

  const handle = (ev) => {
    switch (ev.type) {
      case 'message_start':
        msg = ev.message;
        msg.content ||= [];
        break;
      case 'content_block_start': {
        const b = { ...ev.content_block };
        if (b.type === 'tool_use' || b.type === 'server_tool_use') b._json = '';
        msg.content[ev.index] = b;
        break;
      }
      case 'content_block_delta':
        if (msg.content[ev.index]) applyDelta(msg.content[ev.index], ev.delta);
        break;
      case 'content_block_stop':
        finishBlock(msg.content[ev.index]);
        break;
      case 'message_delta':
        Object.assign(msg, ev.delta || {});
        if (ev.usage) msg.usage = { ...(msg.usage || {}), ...ev.usage };
        break;
      case 'message_stop':
        done = true;
        break;
      case 'error':
        throw new ApiError(0, ev.error?.type || 'stream_error', ev.error?.message || '流式响应出错');
      default: break; // ping 等
    }
    if (msg && onUpdate) onUpdate(msg);
  };

  try {
    while (!done) {
      const { value, done: eof } = await reader.read();
      if (eof) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
        const data = chunk.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
        if (!data) continue;
        let ev;
        try { ev = JSON.parse(data); } catch { continue; }
        handle(ev);
      }
    }
  } catch (e) {
    if (msg) { msg.content.forEach(finishBlock); e.partial = msg; }
    throw e;
  }
  if (!msg) throw new ApiError(0, 'empty_response', '服务器未返回内容');
  if (!done) {
    const e = new ApiError(0, 'stream_interrupted', '连接中断，回复不完整');
    msg.content.forEach(finishBlock);
    e.partial = msg;
    throw e;
  }
  msg.content = msg.content.filter(Boolean);
  return msg;
}

export function textOf(content) {
  return (content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

// 工具型的一次性调用（记忆提取、总结、念头整理），返回文本。kind：记入「用量」的哪一类
export async function complete({ system, user, model, maxTokens = 16000, jsonSchema, signal, kind = 'memory' }) {
  const { params, betas } = buildParams({ model, maxTokens, utility: true });
  const body = { ...params, messages: [{ role: 'user', content: user }] };
  if (system) body.system = system;
  const run = (b) => streamMessage({ body: b, betas, signal, kind });
  let msg;
  if (jsonSchema) {
    try {
      msg = await run({ ...body, output_config: { ...(body.output_config || {}), format: { type: 'json_schema', schema: jsonSchema } } });
    } catch (e) {
      // 不支持结构化输出的模型：退回到普通文本 + 宽松解析
      if (!(e instanceof ApiError) || e.status !== 400) throw e;
      msg = await run(body);
    }
  } else {
    msg = await run(body);
  }
  if (msg.stop_reason === 'refusal') throw new ApiError(0, 'refusal', '模型拒绝了该请求');
  return textOf(msg.content);
}

export async function listModels() {
  if (!S.get('api.key')) throw new ApiError(0, 'no_api_key', '尚未配置 API Key');
  const out = [];
  let after = '';
  for (let page = 0; page < 5; page++) {
    const res = await fetch(`${baseUrl()}/v1/models?limit=100${after ? '&after_id=' + encodeURIComponent(after) : ''}`, { headers: headers() });
    if (!res.ok) throw await parseError(res);
    const j = await res.json();
    for (const m of j.data || []) {
      out.push({ id: m.id, display_name: m.display_name || m.id, max_tokens: m.max_tokens || 0, max_input_tokens: m.max_input_tokens || 0 });
    }
    if (!j.has_more || !j.last_id) break;
    after = j.last_id;
  }
  return out;
}

export function describeError(e) {
  if (e?.name === 'AbortError') return '已停止';
  if (e instanceof ApiError) {
    const map = {
      authentication_error: 'API Key 无效', permission_error: '没有权限', not_found_error: '模型或接口不存在',
      rate_limit_error: '请求过于频繁', overloaded_error: '服务繁忙', billing_error: '账户额度问题',
    };
    const head = map[e.type] || e.type || '请求失败';
    return `${head}${e.status ? `（${e.status}）` : ''}：${e.message}`;
  }
  return String(e?.message || e);
}
