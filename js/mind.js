// 念头池（本机这一份）。规则是 wake-core.js 里的纯函数，客户端与唤醒服务共用；这里只负责读写本机的 kv、排队和通知界面。
// 念头由模型通过 thought_pool 工具写入，或由念头整理（js/mind-agent.js，另一次模型调用）写入；客户端代码本身不生成念头，也不替模型了却。
import { db, uid } from './db.js';
import { emit } from './bus.js';
import { tzName, mindOn } from './context.js';
import { MIND, emptyMind, sweepMind, applyMindOp, replayMindOps, cleanMind, mindBlock, mindDue, mindStrength, mindDriveKey } from './wake-core.js';

const KEY = 'mind';
export { mindOn };

const read = async () => ({ ...emptyMind(), ...((await db.get('kv', KEY)) || {}) });

// 更新是「读出 → 计算 → 写回」，同一回合里可能有几次工具调用同时完成：排队执行
let queue = Promise.resolve();
function update(fn) {
  const run = queue.then(async () => {
    const cur = await read();
    const { mind, result } = fn(cur);
    if (mind !== cur) { await db.put('kv', mind, KEY); emit('mind-changed'); }
    return { mind, result };
  });
  queue = run.catch((e) => console.warn('[mind]', e));
  return run;
}

// 此刻的状态：先把已经衰减到下限以下的念头移出（并记入变化记录）
export async function loadMind(now = Date.now()) {
  return (await update((m) => ({ mind: sweepMind(m, now) }))).mind;
}

// 最近一次生成状态块所用的时间。之后的操作一律记在它之后：
// 「上次提供以来的变化」按时间划界，操作与状态块落在同一毫秒（或消息的时间戳略超前于时钟）时不能被漏掉
let shownClock = 0;
const shown = (now) => { shownClock = Math.max(shownClock, now); };

// 模型的一次 thought_pool 调用。返回 { content, is_error? }
export async function mindTool(input, ctx = {}) {
  const now = Math.max(Date.now(), shownClock + 1);
  const action = String((input && input.action) || '');
  const op = {
    op: uid('o'), at: now, action, id: action === 'add' ? uid('t') : String((input && input.id) || ''),
    text: input && input.text, drive: input && input.drive, basis: input && input.basis, where: ctx.wake ? 'wake' : 'chat',
  };
  const { result } = await update((m) => { const r = applyMindOp(m, op); return { mind: r.mind, result: r }; });
  return { content: result.content, ...(result.is_error ? { is_error: true } : {}) };
}

// 念头整理给出的一组操作：按顺序应用，规则与 thought_pool 相同（basis 必填、条数上限、变化记录），来源记为 'agent'。
// list：[{ action, id, text, drive, basis, refs }]。新增时如果同一维度下已有内容完全相同的念头，跳过这一条。
// 返回每一条的结果 [{ ok, content }]
export async function mindAgentApply(list) {
  const results = [];
  const at = Math.max(Date.now(), shownClock + 1);
  await update((m) => {
    let cur = m;
    for (const o of list) {
      const text = String((o && o.text) || '').trim();
      if (o.action === 'add' && cur.thoughts.some((t) => t.drive === mindDriveKey(o.drive) && t.text.trim() === text)) {
        results.push({ ok: false, content: '念头池里已有内容相同的念头' });
        continue;
      }
      const r = applyMindOp(cur, {
        op: uid('o'), at, action: o.action, id: o.action === 'add' ? uid('t') : String(o.id || ''),
        text: o.text, drive: o.drive, basis: o.basis, refs: o.refs, where: 'agent',
      });
      results.push({ ok: !r.is_error, content: r.content });
      if (!r.is_error) cur = r.mind;
    }
    return { mind: cur };
  });
  return results;
}

// 手机取回后台唤醒的结果：把唤醒服务里执行过的操作在本机重放一遍（按操作 id 去重）
export const mindReplay = (ops) => update((m) => ({ mind: replayMindOps(m, ops) }));

// 念头池此刻是不是空的（只读，不写回）。请求构建时用它决定历史里的状态块留不留
export async function mindHasThoughts(now = Date.now()) {
  return (await read()).thoughts.some((t) => mindStrength(t, now) >= MIND.min);
}

// 要附在一条新的用户消息上的状态块；这一次不需要附带时返回 ''。since：这个会话上一次附带的时间
// force：请求的窗口里已经没有任何状态块（上一份滑出了窗口，或者带着它的消息被删了）——池不是空的就附带一份，不等变化或间隔
export async function mindForMessage(now, since, { force = false } = {}) {
  if (!mindOn()) return '';
  const m = await loadMind(now);
  if (!force && !mindDue(m, { now, since })) return '';
  shown(now);
  return mindBlock(m, { now, tz: tzName(), since });
}

// 唤醒通知里的状态块（每次唤醒都带；池是空的且没有变化时为 ''）
export async function mindForWake(now, since) {
  if (!mindOn()) return '';
  shown(now);
  return mindBlock(await loadMind(now), { now, tz: tzName(), since });
}

// 上传给唤醒服务的那一份（没有开启时为 null）。since：目标会话上一次提供状态的时间
export async function mindState(since = 0) {
  if (!mindOn()) return null;
  return { ...cleanMind(await loadMind()), since: Number(since) || 0 };
}

// 记下这个会话在什么时候向模型提供过状态（下一次据此决定要不要再附带、列出哪些变化）
export async function markMindShown(convId, ts) {
  const conv = convId && await db.get('conversations', convId);
  if (!conv || (conv.mindAt || 0) >= ts) return;
  conv.mindAt = ts;
  await db.put('conversations', conv);
}

export const mindSince = async (convId) => Number((convId && (await db.get('conversations', convId)) || {}).mindAt) || 0;

// 用户在「念头」App 里清空：念头与变化记录一并删除
export async function clearMind() {
  await queue;
  await db.del('kv', KEY);
  emit('mind-changed');
}
