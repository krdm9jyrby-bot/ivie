// 「念头」App：念头池与各个维度（好奇、困惑、不满、分享欲、想念、想要）。
// 只用来查看：此刻的数值、名下的念头、变化记录。念头的新增、修改、了却由模型通过 thought_pool 工具完成，
// 或由念头整理（js/mind-agent.js，默认关闭）完成；这里能改的只有开关、念头整理的设置和「清空」。
// 规则与数值的计算见 js/wake-core.js，本机的存取见 js/mind.js。
import { h, makePage, pushPage, confirmBox, shortTime, toast, viewText } from '../ui.js';
import { registerApp } from '../apps.js';
import { on } from '../bus.js';
import { S, DEFAULT_MIND_AGENT_PROMPT } from '../settings.js';
import { group, hint, toggleField, numberField, textField, areaField, button, navRow } from '../form.js';
import { loadMind, clearMind } from '../mind.js';
import { runMindAgent, mindAgentState, mindAgentLast, mindAgentEvery } from '../mind-agent.js';
import { listConversations } from '../engine.js';
import { mindAgentOn } from '../context.js';
import { MIND, MIND_DRIVES, MIND_COUNT, MIND_ACTIONS, mindLabel, mindNum, mindSlow, mindStrength, mindValues, mindChangeText, mindWhy } from '../wake-core.js';

const LOG_SHOWN = 100;

function openMind() {
  const p = makePage({ title: '念头', className: 'mind' });
  let pick = ''; // 只看某一个维度（'' = 全部）
  let seq = 0;

  const render = async () => {
    const mine = ++seq;
    const now = Date.now();
    const m = await loadMind(now);
    if (mine !== seq) return;
    const vals = mindValues(m, now);
    const all = m.thoughts.slice().sort((a, b) => mindStrength(b, now) - mindStrength(a, now));
    const thoughts = all.filter((t) => !pick || t.drive === pick);
    const log = m.log.filter((e) => !pick || e.drive === pick || e.fromDrive === pick).reverse();
    const count = (k) => all.filter((t) => t.drive === k).length;

    const drives = MIND_DRIVES.map(([k, name]) => h('button', {
      class: 'row mind-drive' + (pick === k ? ' on' : ''), type: 'button', 'data-drive': k,
      onClick: () => { pick = pick === k ? '' : k; render(); },
    },
    h('span', { class: 'row-label' }, name),
    h('span', { class: 'mind-meter' },
      h('span', { class: 'mind-bar' }, h('i', { style: `width:${Math.round(vals[k] * 100)}%` })),
      h('span', { class: 'mind-val' }, mindNum(vals[k])),
      h('span', { class: 'mind-count' }, `${count(k)} 条`))));

    const cards = thoughts.map((t) => h('div', { class: 'card mind-thought', 'data-id': t.id },
      h('div', { class: 'card-text' }, t.text),
      (t.basis || t.refs) && h('div', { class: 'card-meta' }, (t.lastBasis ? '起因 · ' : '') + mindWhy(t.basis, t.refs)),
      t.lastBasis && h('div', { class: 'card-meta mind-last' }, `最近一次修改 · ${shortTime(t.lastAt)} · ${t.lastWhere === 'agent' ? '念头整理' : t.lastWhere === 'wake' ? '唤醒时' : '聊天中'} · ` + mindWhy(t.lastBasis, t.lastRefs)),
      h('div', { class: 'card-meta' }, [
        mindLabel(t.drive), `强度 ${mindNum(mindStrength(t, now))}`, `提及 ${t.hits} 次`,
        `半衰期 ${mindSlow(t) ? MIND.slowHalfLifeH : MIND.halfLifeH} 小时`, `最近提及 ${shortTime(t.at)}`, t.by === 'agent' ? '由念头整理新增' : '',
      ].filter(Boolean).join(' · '))));

    const entries = log.slice(0, LOG_SHOWN).map((e) => h('div', { class: 'card mind-log', 'data-kind': e.kind },
      h('div', { class: 'card-meta mind-log-head' }, `${shortTime(e.at)} · ${MIND_ACTIONS[e.kind]}` + (e.kind !== 'fade' ? (e.where === 'agent' ? ' · 念头整理' : e.where === 'wake' ? ' · 唤醒时' : ' · 聊天中') : '')),
      h('div', { class: 'card-text' }, e.text),
      h('div', { class: 'card-meta mind-log-change' }, mindChangeText(e.changes)),
      h('div', { class: 'card-meta' }, e.kind === 'fade' ? '依据：强度随时间衰减到下限以下' : e.basis ? mindWhy(e.basis, e.refs) : '依据：（没有记录）')));

    const name = pick ? mindLabel(pick) : '';
    p.body.replaceChildren(h('div', { class: 'form' },
      group('', toggleField('mind.enabled', { label: '启用念头池' })),
      hint('开启后，向模型提供 thought_pool 工具，并把念头池的状态（' + MIND_COUNT + '个数值、池中的念头、上次以来的变化及其依据）附在你的消息和唤醒通知里；规则说明放进 system。发送的原文可在「设置 → 提示词与上下文 → 透明度」查看。关闭后不再提供工具和状态，已有的念头保留在本机。'),
      group('', navRow('念头整理', openAgent, S.get('mind.agent') ? (S.get('mind.enabled') ? '已开启' : '念头池未启用') : '关闭')),
      group('当前数值', drives),
      hint('点一个维度只看它名下的念头和变化，再点一次取消。'),
      h('div', { class: 'group-title' }, name ? `念头 · ${name}（${thoughts.length}）` : `念头（${thoughts.length}）`),
      thoughts.length ? h('div', { class: 'mind-list' }, cards) : h('div', { class: 'mind-none' }, all.length ? '这个维度下没有念头。' : '念头池是空的。念头由模型自己新增、修改和了却' + (S.get('mind.agent') ? '，或由念头整理写入。' : '。')),
      h('div', { class: 'group-title' }, name ? `变化记录 · ${name}` : '变化记录'),
      entries.length ? h('div', { class: 'mind-list' }, entries) : h('div', { class: 'mind-none' }, '还没有变化记录。'),
      log.length > LOG_SHOWN && hint(`只显示最近 ${LOG_SHOWN} 条，共 ${log.length} 条。`),
      group('', button('清空念头池', async () => {
        if (await confirmBox('清空全部念头和变化记录？这是你的操作，不会告知模型原因；清空后' + MIND_COUNT + '个数值都回到 0。', { danger: true, okText: '清空' })) await clearMind();
      }, { danger: true })),
      hint(`规则：每个数值只由它名下的念头合成（1 − ∏(1 − 强度)），没有念头就是 0。新增的念头强度 ${MIND.add}；每次修改记为再次提及，强度加 ${MIND.touch}（上限 1）；强度每 ${MIND.halfLifeH} 小时减半，提及满 ${MIND.slowHits} 次后每 ${MIND.slowHalfLifeH} 小时减半；低于 ${MIND.min} 时淡出。了却只由模型（或念头整理）决定。最多同时保留 ${MIND.maxThoughts} 条念头、最近 ${MIND.maxLog} 条变化记录。`)));
  };

  const off = on('mind-changed', render);
  const offS = S.onChange((path) => { if (path === '*' || path.startsWith('mind.')) render(); }); // 开关、念头整理的状态
  const timer = setInterval(render, 30000); // 强度一直在衰减：页面开着时定时刷新
  render();
  pushPage(p.el, { kind: 'app', onClose: () => { off(); offS(); clearInterval(timer); } });
}

// 「念头整理」：另一次独立的模型调用，按累计的新消息条数整理念头池。设置、最近的运行记录、手动整理一次
function openAgent() {
  const p = makePage({ title: '念头整理', className: 'mind-agent' });
  const runsBox = h('div', { class: 'mind-list' });
  const drawRuns = async () => {
    const st = await mindAgentState();
    const runs = (st.runs || []).slice().reverse().slice(0, 10);
    runsBox.replaceChildren(...(runs.length ? runs.map((r) => h('div', { class: 'card mind-run' + (r.error ? ' error' : '') },
      h('div', { class: 'card-meta' }, `${shortTime(r.at)} · 「${r.title || '未命名'}」· 读了 ${r.count} 条 · ${r.model || ''}`),
      h('div', { class: 'card-text' }, r.error ? `没有完成：${r.error}（游标没有推进，下次重读这一段）`
        : `提出 ${r.proposed} 个变化，执行了 ${r.applied} 个` + (r.skipped && r.skipped.length ? `；没有执行 ${r.skipped.length} 个：${[...new Set(r.skipped)].join('；')}` : '') + (r.proposed ? '' : '（没有变化）')))) : [h('div', { class: 'mind-none' }, st.active ? '还没有整理过。' : '尚未开启。')]));
  };
  const render = () => p.body.replaceChildren(h('div', { class: 'form' },
    group('', toggleField('mind.agent', { label: '启用念头整理', onChange: () => drawRuns() })),
    hint(`开启后，每个会话每累计设置的条数的新消息（有文字的用户与模型消息），客户端在回合结束后另外调用一次模型：把这段新消息、它之前的几条（只用来理解前因后果）和此刻的念头池交给它，由它以聊天模型的视角新增、修改或了却念头。每次变化都要给出依据（关键原话和前因后果）和所依据的原始消息 id，规则与 thought_pool 相同；没有需要变化的就不变。只读上次整理之后的新消息；从开启的那一刻起算，开启之前的记录不读。需要先启用念头池；聊天模型照常用 thought_pool 管理全部念头。` +
      '开启后聊天模型会多收到：system 里关于念头整理的一段说明；<mind> 里念头整理做的变化有标注并附原始消息 id；以及 read_messages 工具（按 id 读取原始消息）。原文见「设置 → 提示词与上下文 → 透明度」。念头整理的用量单独记在「用量」的「念头」里。'),
    group('设置',
      numberField('mind.agentEvery', { label: '每累计多少条新消息整理一次', min: 2, max: 500 }),
      textField('mind.agentModel', { label: '整理使用的模型', placeholder: '与聊天模型相同' })),
    group('提示词',
      areaField('mind.agentPrompt', { label: '念头整理', rows: 10 }),
      button('恢复默认提示词', async () => { await S.set('mind.agentPrompt', DEFAULT_MIND_AGENT_PROMPT); render(); })),
    hint('这段提示词只用于念头整理这一次独立的调用，不进入聊天上下文。维度的名称和字数上限由客户端写在输入的开头。'),
    group('',
      button('现在整理一次（最近的会话）', async () => {
        if (!mindAgentOn()) { toast('先启用念头池和念头整理'); return; }
        const conv = (await listConversations())[0];
        const r = conv && await runMindAgent(conv.id, { force: true });
        toast(!r ? '没有尚未整理的新消息（或正在整理）' : r.error ? '没有完成：' + r.error : `执行了 ${r.applied} 个变化`);
      }),
      button('查看上一次整理的输入与输出', () => {
        const l = mindAgentLast();
        if (!l) { toast('本次启动后还没有整理过'); return; }
        viewText('上一次念头整理', ['===== system =====', l.system, '', '===== 输入 =====', l.user, '', '===== 输出 =====', l.output || '（没有收到）'].join('\n'));
      })),
    hint(`「现在整理一次」不看条数，有新消息就整理（一次最多 ${Math.max(mindAgentEvery(), 120)} 条）。`),
    h('div', { class: 'group-title' }, '最近的整理'),
    runsBox));
  const off = on('mind-agent-ran', drawRuns);
  render();
  drawRuns();
  pushPage(p.el, { onClose: off });
}

registerApp({ id: 'mind', name: '念头', icon: 'spark', open: openMind });
