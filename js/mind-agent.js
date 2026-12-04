// 念头整理：念头池开启、并打开了这个开关时（默认关闭），每个会话每累计一定数量的新消息，另外调用一次模型（可单独设置），
// 读这段新增的对话记录和此刻的念头池，以聊天模型的视角新增、修改、了却念头。
// - 增量：每个会话记一个游标（conv.mindCursor，最后一条整理过的消息的时间戳）；只读游标之后的消息，从最早的开始。
//   开启（念头池与这个开关都打开）的那一刻记为起点，之前的记录不回读。调用失败不推进游标，下次重读同一段。
// - 写入：走与 thought_pool 相同的规则（mind.js 的 mindAgentApply → wake-core.js 的 applyMindOp），来源记为 'agent'，
//   每条变化带着依据（basis）和所依据的原始消息 id（refs，必须是这次输入里的消息）。允许没有变化。
//   修改、了却只针对读取时的状态：调用期间念头已被主模型改过（或了却），这一条不执行，不覆盖新状态。
// - 主模型照常通过 thought_pool 管理全部念头；<mind> 状态块与 system 里的说明标出哪些来自念头整理（见 wake-core.js）。
// 只在本机运行：唤醒服务不运行它（后台唤醒取回的消息进了会话之后，同样计入条数）。
import { db } from './db.js';
import { S, DEFAULT_MIND_AGENT_PROMPT } from './settings.js';
import { on, emit } from './bus.js';
import { complete } from './anthropic.js';
import { transcript, recordText, fmtTime, mindAgentOn } from './context.js';
import { parseJsonLoose } from './text.js';
import { MIND, MIND_DRIVES, MIND_ACTIONS, mindLabel, mindNum, mindStrength, mindWhy } from './wake-core.js';
import { loadMind, mindAgentApply, mindSig } from './mind.js';

const KEY = 'mindAgent';      // kv：{ active, since, runs }——本机的运行状态，不进备份
const BATCH_MIN = 120;        // 一次最多读多少条新消息（触发条数更大时按触发条数）
const CONTEXT = 8;            // 新消息之前附带几条，只用来理解前因后果
const MSG_MAX = 1500;         // 每条消息最多保留多少字符
const CONTEXT_MAX = 600;
const CHANGES_MAX = 30;       // 附带多少条这段时间里念头池的变化
const MAX_OPS = 20;           // 一次最多执行多少个操作
const RUNS_KEPT = 20;         // 保留最近多少次运行记录
const RETRY_MS = 10 * 60000;  // 调用失败后，多久之内不再自动重试

export const mindAgentEvery = () => Math.min(Math.max(Math.floor(Number(S.get('mind.agentEvery')) || 60), 2), 500);

const readState = async () => ({ active: false, since: 0, runs: [], ...((await db.get('kv', KEY)) || {}) });

// 开启的那一刻记为起点（从关闭变为开启时）；关闭时只记下已关闭
async function syncActive() {
  const st = await readState();
  const on = mindAgentOn();
  if (on && !st.active) await db.put('kv', { ...st, active: true, since: Date.now() }, KEY);
  else if (!on && st.active) await db.put('kv', { ...st, active: false }, KEY);
}

export async function mindAgentState() { return readState(); }

// 这个会话里尚未整理的消息（有文字的用户与模型消息，按时间升序）以及之前的那几条
async function pending(convId, since) {
  const conv = await db.get('conversations', convId);
  if (!conv) return null;
  const recs = (await db.convMessages(convId)).filter((r) => (r.role === 'user' || r.role === 'assistant') && recordText(r));
  const cursor = Math.max(Number(conv.mindCursor) || 0, Number(since) || 0);
  const i = recs.findIndex((r) => r.ts > cursor);
  return { conv, fresh: i < 0 ? [] : recs.slice(i), before: i < 0 ? recs : recs.slice(0, i) };
}

const who = (where) => (where === 'agent' ? '念头整理' : where === 'wake' ? '模型（唤醒时）' : '模型');

// 发给念头整理的输入（不含提示词）。纯文本，按区块组织；维度和字数上限由代码给出
export function agentInput({ mind, now, batch, context, tz }) {
  const pool = mind.thoughts.slice().sort((a, b) => a.createdAt - b.createdAt).map((t) => {
    const why = mindWhy(t.basis, t.refs);
    return `- [${t.id}] ${mindLabel(t.drive)} · 强度 ${mindNum(mindStrength(t, now))} · 提及 ${t.hits} 次 · 由${t.by === 'agent' ? '念头整理' : '模型'}新增于 ${fmtTime(t.createdAt, tz)}：${t.text}` + (why ? `（起因——${why}）` : '') +
      (t.lastBasis ? `（最近一次修改：${fmtTime(t.lastAt, tz)} 由${who(t.lastWhere)}——${mindWhy(t.lastBasis, t.lastRefs)}）` : '');
  });
  const from = (context[0] || batch[0]).ts;
  const changes = mind.log.filter((e) => e.at >= from && e.kind !== 'fade').slice(-CHANGES_MAX).map((e) => {
    const why = mindWhy(e.basis, e.refs);
    return `- ${fmtTime(e.at, tz)} ${who(e.where)}${MIND_ACTIONS[e.kind]} [${e.id}]「${e.text}」` + (why ? `（${why}）` : '');
  });
  return [
    `维度：${MIND_DRIVES.map((d) => d[1]).join('、')}。text 最长 ${MIND.maxText} 字，basis 最长 ${MIND.maxBasis} 字，refs 最多 ${MIND.maxRefs} 个。念头池最多 ${MIND.maxThoughts} 条，此刻 ${mind.thoughts.length} 条。`,
    '<thought_pool>\n' + (pool.length ? pool.join('\n') : '（空）') + '\n</thought_pool>',
    '<pool_changes>\n' + (changes.length ? changes.join('\n') : '（无）') + '\n</pool_changes>',
    '<context>\n' + (context.length ? transcript(context, { ids: true, max: CONTEXT_MAX, tz }) : '（无）') + '\n</context>',
    '<conversation>\n' + transcript(batch, { ids: true, max: MSG_MAX, tz }) + '\n</conversation>',
  ].join('\n\n');
}

const OPS_SCHEMA = {
  type: 'object',
  properties: {
    ops: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'update', 'settle'] },
          id: { type: 'string' },
          text: { type: 'string' },
          drive: { type: 'string', enum: [...MIND_DRIVES.map((d) => d[1]), ''] },
          basis: { type: 'string' },
          refs: { type: 'array', items: { type: 'string' } },
        },
        required: ['action', 'id', 'text', 'drive', 'basis', 'refs'],
        additionalProperties: false,
      },
    },
  },
  required: ['ops'],
  additionalProperties: false,
};

// 模型给出的操作：整理成 mindAgentApply 的输入；refs 只留这次输入里出现过的消息 id，一个都没有的不执行
export function agentOps(data, knownIds) {
  const ops = [];
  const skipped = [];
  for (const o of (data && Array.isArray(data.ops) ? data.ops : []).slice(0, MAX_OPS)) {
    if (!o || typeof o !== 'object') continue;
    const refs = (Array.isArray(o.refs) ? o.refs : []).map((x) => String(x == null ? '' : x).trim()).filter((x) => knownIds.has(x));
    if (!refs.length) { skipped.push('没有有效的原始消息 id'); continue; }
    ops.push({ action: String(o.action || ''), id: String(o.id || ''), text: typeof o.text === 'string' ? o.text : '', drive: typeof o.drive === 'string' ? o.drive : '', basis: typeof o.basis === 'string' ? o.basis : '', refs });
  }
  return { ops, skipped };
}

let running = false;
let failedAt = 0;
let last = null; // 最近一次的输入与输出（只在内存里，供「念头」App 查看）
export const mindAgentLast = () => last;

// 检查一个会话，达到条数就整理一次。force：不看条数（有新消息就整理）。返回这次的运行记录，没有运行时返回 null。
// 同一时间只运行一个（念头池只有一份）：检查、调用、写入、记下运行记录都在锁里
export async function runMindAgent(convId, { force = false } = {}) {
  if (!convId || running || !mindAgentOn()) return null;
  if (!force && failedAt && Date.now() - failedAt < RETRY_MS) return null;
  running = true;
  let run = null;
  try {
    run = await runOnce(convId, force);
  } finally {
    running = false;
  }
  if (!run) return null;
  emit('mind-agent-ran', run);
  // 一次没读完（积攒得比一批多）：接着整理剩下的
  if (!run.error && !force) setTimeout(() => runMindAgent(convId).catch((e) => console.warn('[mind-agent]', e)), 0);
  return run;
}

async function runOnce(convId, force) {
  const st = await readState();
  if (!st.active) return null;
  const p = await pending(convId, st.since);
  const every = mindAgentEvery();
  if (!p || !p.fresh.length || (!force && p.fresh.length < every)) return null;
  const batch = p.fresh.slice(0, Math.max(every, BATCH_MIN));
  // 不把同一时间戳的消息拆在两批里（游标按时间戳推进）
  for (let k = batch.length; k < p.fresh.length && p.fresh[k].ts === batch.at(-1).ts; k++) batch.push(p.fresh[k]);
  const context = p.before.slice(-CONTEXT);
  const now = Date.now();
  const model = S.get('mind.agentModel') || '';
  const run = { at: now, convId, title: p.conv.title || '', count: batch.length, from: batch[0].ts, to: batch.at(-1).ts, model: model || S.get('api.model'), proposed: 0, applied: 0, skipped: [] };
  try {
    const mind = await loadMind(now);
    const system = S.get('mind.agentPrompt') || DEFAULT_MIND_AGENT_PROMPT;
    const user = agentInput({ mind, now, batch, context });
    last = { at: now, system, user, output: '' };
    const text = await complete({ system, user, model: model || undefined, jsonSchema: OPS_SCHEMA, kind: 'mind' });
    last.output = text;
    const data = parseJsonLoose(text);
    if (!data || !Array.isArray(data.ops)) throw new Error('返回的内容不是预期的 JSON');
    const { ops, skipped } = agentOps(data, new Set([...batch, ...context].map((r) => r.id)));
    run.proposed = data.ops.length;
    // 读取时各念头的状态：执行时已被改过的念头不覆盖
    const results = ops.length ? await mindAgentApply(ops, { seen: new Map(mind.thoughts.map((t) => [t.id, mindSig(t)])) }) : [];
    run.applied = results.filter((r) => r.ok).length;
    run.skipped = [...skipped, ...results.filter((r) => !r.ok).map((r) => r.content)];
    // 推进游标（重新读一遍会话，别覆盖这期间别处的改动）
    const c2 = await db.get('conversations', convId);
    if (c2) { c2.mindCursor = run.to; await db.put('conversations', c2); }
    failedAt = 0;
  } catch (e) {
    run.error = String((e && e.message) || e).slice(0, 200);
    failedAt = Date.now();
  }
  const cur = await readState();
  await db.put('kv', { ...cur, runs: [...(cur.runs || []), run].slice(-RUNS_KEPT) }, KEY);
  return run;
}

export function initMindAgent() {
  syncActive().catch((e) => console.warn('[mind-agent]', e));
  S.onChange((path) => {
    if (path === '*' || path.startsWith('mind')) syncActive().catch((e) => console.warn('[mind-agent]', e));
  });
  const check = (convId) => runMindAgent(convId).catch((e) => console.warn('[mind-agent]', e));
  on('turn-end', ({ convId, error }) => { if (!error) check(convId); });
  on('wake-done', ({ convId }) => check(convId)); // 本机唤醒、取回的后台唤醒结果
}
