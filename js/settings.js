// 设置：单个对象存于 kv/settings，按路径读写。
import { db } from './db.js';

export const DEFAULT_EXTRACT_PROMPT =
  '你是一个记忆整理工具。阅读下面的对话片段和已有的长期记忆，提取其中值得长期保留、对未来对话有用的信息（事实、偏好、约定、进行中的事项等）。' +
  '不要重复已有记忆；如果新信息修正了某条已有记忆，在 update 中给出该记忆的 id 和修改后的完整内容。' +
  '每条记忆是一句独立、具体的陈述，必要时写明日期。没有值得记录的内容时返回空数组。' +
  '只输出 JSON：{"add":[{"content":"..."}],"update":[{"id":"...","content":"..."}]}';

export const DEFAULT_SUMMARY_PROMPT =
  '你是一个对话总结工具。请如实总结下面的对话记录：涉及的话题、关键信息、结论与未完成的事项，保留重要的时间点。' +
  '只陈述对话中出现的内容，不添加评价。直接输出总结正文。';

// 念头整理（js/mind-agent.js）的提示词：只用于那一次独立的模型调用，不进入聊天上下文。
// 维度的名称、字数上限由客户端写在输入的开头（随代码变化，不放进可编辑的提示词）
export const DEFAULT_MIND_AGENT_PROMPT =
  '你是一个念头整理工具，为一段对话里的「模型」一方维护念头池。念头池由客户端保存，用于跨回合保留模型尚未表达或解决的念头；每条念头有内容、所属维度和强度。' +
  '模型自己也能随时通过 thought_pool 工具新增、修改、了却念头，并且看得到你写入的每一条变化及其依据。\n\n' +
  '输入：\n' +
  '- <thought_pool>：念头池此刻的念头（方括号内为 id），注明由谁写入、起因和原始消息 id；修改过的念头还有最近一次修改的依据，说明它当前内容的背景。\n' +
  '- <pool_changes>：这段时间里念头池的变化，包括模型自己做的。\n' +
  '- <context>：新消息之前的几条消息，已经整理过，只用来理解前因后果。\n' +
  '- <conversation>：这次要整理的新消息，每条开头方括号内是消息 id。\n\n' +
  '以模型的视角阅读 <conversation>，判断念头池需要哪些变化：\n' +
  '- add：模型在对话里产生了需要跨回合保留、而念头池里还没有的念头。\n' +
  '- update：已有的念头在对话里再次出现、有了进展，或内容、维度需要修正。\n' +
  '- settle：已有的念头在对话里已经表达或解决。\n' +
  '只依据对话里实际发生的事和模型实际的表达，不推测对话之外的内容。当下已经表达或解决的、模型已经自己记下的，不重复记录。' +
  '对一条已有念头的状况拿不准时，不改动它。没有需要变化的内容时，返回空的 ops。\n\n' +
  '每个操作的字段：\n' +
  '- action：add、update 或 settle。\n' +
  '- id：update、settle 时为已有念头的 id；add 时为空字符串。\n' +
  '- text：念头的内容，以模型的第一人称书写；update 不改内容、settle 时为空字符串。\n' +
  '- drive：所属维度；update 不改维度、settle 时为空字符串。\n' +
  '- basis：这次变化所依据的具体事件：保留关键的原话（加引号），并写明理解它所需的前因后果，使只读这一段也能明白为什么。\n' +
  '- refs：basis 所依据的消息 id（取自 <conversation> 或 <context>），至少一个。\n\n' +
  '只输出 JSON：{"ops":[{"action":"...","id":"...","text":"...","drive":"...","basis":"...","refs":["..."]}]}';

export const DEFAULTS = {
  api: {
    key: '',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-opus-5-5',
    maxTokens: 64000,
    effort: '',            // '' = 不发送，使用模型默认
    thinking: 'default',   // default | adaptive | summarized
    cacheTtl: '5m',        // 普通聊天的提示缓存时长：5m | 1h（1 小时的写入价更高，适合隔几分钟到一小时才回复的用法）。唤醒始终用 5 分钟
    fallback: true,        // 安全分类器拒绝时使用 Anthropic 服务端回退
    webSearch: false,      // Anthropic 服务端联网搜索工具
    models: [],            // 缓存的 /v1/models 结果
  },
  systemPrompt: '',
  context: {
    time: true,            // 时间感知
    memory: true,          // 注入长期记忆 + save_memory 工具
    summaries: true,       // 注入总结与近期会话列表
    historyTools: true,    // search_history / read_history 工具
    stickers: true,        // 表情包：名称清单 + send_sticker / view_sticker 工具（库为空时不提供）
    notionRead: true,      // 把模型读过的 Notion 页面保存一份，并在之后的对话、新会话和唤醒中提供（需已开启 Notion 工具）
    notionReadChars: 20000, // 这些页面的原文合计上限（字符）
    maxMessages: 80,       // 每次请求携带的最近消息条数，0 = 全部
    crossConv: false,      // 跨会话上下文：当前会话的消息不足上面的条数时，用其他会话在它之前的最近消息补足（只在请求里带上，不复制记录）
  },
  chat: {
    replyDelay: 0,         // 回复等待时间（秒）：发出消息后停顿这么久才请求回复，期间可以接着发；0 = 发出后立即请求
    multiMessage: true,    // 普通聊天也提供 send_message：模型可以把一次回复分成多条独立的消息
  },
  memory: {
    auto: true,
    every: 12,             // 每累计多少条新消息自动提取一次
    model: '',             // '' = 与聊天模型相同
    extractPrompt: DEFAULT_EXTRACT_PROMPT,
    summaryPrompt: DEFAULT_SUMMARY_PROMPT,
  },
  tts: {
    provider: 'off',       // off | browser | openai | elevenlabs | minimax
    autoPlay: false,
    rate: 1,
    browserVoice: '',
    openai: { baseUrl: 'https://api.openai.com/v1', key: '', model: 'gpt-4o-mini-tts', voice: 'alloy' },
    elevenlabs: { key: '', voiceId: '', model: 'eleven_multilingual_v2' },
    minimax: { baseUrl: 'https://api.minimaxi.com', key: '', groupId: '', model: 'speech-02-turbo', voiceId: '' },
  },
  proactive: {
    enabled: false,
    mode: 'local',         // local = 仅 App 打开时；server = 自建唤醒服务
    defaultMinutes: 0,     // 模型未预约时的默认唤醒间隔，0 = 不自动唤醒
    keepOnChat: false,     // 聊天不推迟默认唤醒：已经排好的唤醒时间不因普通聊天而改变（默认关闭：每轮聊天结束后从这时起重新计时）
    minMinutes: 5,
    dailyCap: 12,
    quietStart: '',        // 'HH:MM'，免打扰时段内不唤醒
    quietEnd: '',
    notifyPreview: true,
    serverUrl: '',
    serverToken: '',
    serverMessages: 30,    // 上传到唤醒服务的最近消息条数
  },
  mind: {
    enabled: false,        // 念头池与各个维度：提供 thought_pool 工具，并把念头池的状态附在用户消息和唤醒通知里（在「念头」App 里开关）
    agent: false,          // 念头整理：每累计 agentEvery 条新消息，另外调用一次模型整理念头池（js/mind-agent.js）
    agentEvery: 60,        // 每累计多少条新消息整理一次
    agentModel: '',        // '' = 与聊天模型相同
    agentPrompt: DEFAULT_MIND_AGENT_PROMPT,
  },
  notion: {
    enabled: false,        // 向模型提供 Notion 工具（需要已连接唤醒服务，且服务端配置了 NOTION_TOKEN）
    allowDelete: false,    // 是否允许模型把页面移入回收站
  },
  appearance: {
    theme: 'auto',         // auto | light | dark
    displayName: '',
    showAvatars: true,
    fontFamily: 'system',  // system | serif | mono | rounded | custom
    fontSize: 16,
    bubbleUser: '',
    bubbleUserText: '',
    bubbleModel: '',
    bubbleModelText: '',
    bubbleRadius: 18,
    chatWallpaper: false,  // 聊天界面也使用壁纸
    customCss: '',
  },
};

let current = structuredClone(DEFAULTS);
const listeners = new Set();

// 以默认值为骨架合并已保存的设置；类型不符的值（例如损坏的备份里的 null）一律忽略
function merge(base, over) {
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(over)) return base;
  const out = { ...base };
  for (const k of Object.keys(over)) {
    const b = base[k];
    const o = over[k];
    if (isObj(b)) out[k] = merge(b, o);
    else if (b === undefined) out[k] = o;
    else if (Array.isArray(b)) { if (Array.isArray(o)) out[k] = o; }
    else if (typeof o === typeof b) out[k] = o;
    else if (typeof b === 'number' && o !== '' && Number.isFinite(Number(o))) out[k] = Number(o);
  }
  return out;
}

export const S = {
  async load() {
    const saved = await db.get('kv', 'settings');
    current = merge(structuredClone(DEFAULTS), saved || {});
    return current;
  },
  get all() { return current; },
  get(path) {
    return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), current);
  },
  async set(path, value) {
    const keys = path.split('.');
    let o = current;
    for (const k of keys.slice(0, -1)) {
      if (typeof o[k] !== 'object' || o[k] === null) o[k] = {};
      o = o[k];
    }
    o[keys.at(-1)] = value;
    await db.put('kv', current, 'settings');
    for (const fn of listeners) fn(path, value);
  },
  async replace(obj) {
    current = merge(structuredClone(DEFAULTS), obj || {});
    await db.put('kv', current, 'settings');
    for (const fn of listeners) fn('*', current);
  },
  onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
};

// 带着密钥或口令发出请求的地址只允许 HTTPS，否则它们会在网络上明文传输。
// 本机回环地址（localhost / 127.0.0.1）除外，供本地调试。返回去掉末尾斜杠的地址；不合要求时抛出。
export function secureUrl(url, name = '地址') {
  const u = String(url || '').trim().replace(/\/+$/, '');
  let p;
  try { p = new URL(u); } catch { throw new Error(`${name}不是有效的网址`); }
  const local = p.hostname === 'localhost' || p.hostname === '127.0.0.1';
  if (p.protocol !== 'https:' && !(p.protocol === 'http:' && local)) throw new Error(`${name}必须以 https:// 开头，否则密钥会在网络上明文传输`);
  return u;
}

// 导出备份时需要剔除的敏感字段
export const SECRET_PATHS = [
  'api.key', 'tts.openai.key', 'tts.elevenlabs.key', 'tts.minimax.key', 'proactive.serverToken',
];

// 与密钥配对的接口地址：导入不含密钥的备份时保留本机的值，避免本机密钥被发往备份文件指定的主机
export const ENDPOINT_PATHS = ['api.baseUrl', 'tts.openai.baseUrl', 'tts.minimax.baseUrl', 'proactive.serverUrl'];
