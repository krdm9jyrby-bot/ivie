// 「念头」App：念头池与各个维度（好奇、困惑、不满、分享欲、想念、想要）。
// 只用来查看：此刻的数值、名下的念头、变化记录。念头的新增、修改、了却都由模型通过 thought_pool 工具完成，
// 这里能改的只有开关和「清空」。规则与数值的计算见 js/wake-core.js，本机的存取见 js/mind.js。
import { h, makePage, pushPage, confirmBox, shortTime } from '../ui.js';
import { registerApp } from '../apps.js';
import { on } from '../bus.js';
import { group, hint, toggleField, button } from '../form.js';
import { loadMind, clearMind } from '../mind.js';
import { MIND, MIND_DRIVES, MIND_COUNT, MIND_ACTIONS, mindLabel, mindNum, mindSlow, mindStrength, mindValues, mindChangeText } from '../wake-core.js';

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
      t.basis && h('div', { class: 'card-meta' }, `依据：${t.basis}`),
      h('div', { class: 'card-meta' }, [
        mindLabel(t.drive), `强度 ${mindNum(mindStrength(t, now))}`, `提及 ${t.hits} 次`,
        `半衰期 ${mindSlow(t) ? MIND.slowHalfLifeH : MIND.halfLifeH} 小时`, `最近提及 ${shortTime(t.at)}`,
      ].join(' · '))));

    const entries = log.slice(0, LOG_SHOWN).map((e) => h('div', { class: 'card mind-log', 'data-kind': e.kind },
      h('div', { class: 'card-meta mind-log-head' }, `${shortTime(e.at)} · ${MIND_ACTIONS[e.kind]}` + (e.kind !== 'fade' ? (e.where === 'wake' ? ' · 唤醒时' : ' · 聊天中') : '')),
      h('div', { class: 'card-text' }, e.text),
      h('div', { class: 'card-meta mind-log-change' }, mindChangeText(e.changes)),
      h('div', { class: 'card-meta' }, e.kind === 'fade' ? '依据：强度随时间衰减到下限以下' : `依据：${e.basis || '（没有记录）'}`)));

    const name = pick ? mindLabel(pick) : '';
    p.body.replaceChildren(h('div', { class: 'form' },
      group('', toggleField('mind.enabled', { label: '启用念头池' })),
      hint('开启后，向模型提供 thought_pool 工具，并把念头池的状态（' + MIND_COUNT + '个数值、池中的念头、上次以来的变化及其依据）附在你的消息和唤醒通知里；规则说明放进 system。发送的原文可在「设置 → 提示词与上下文 → 透明度」查看。关闭后不再提供工具和状态，已有的念头保留在本机。'),
      group('当前数值', drives),
      hint('点一个维度只看它名下的念头和变化，再点一次取消。'),
      h('div', { class: 'group-title' }, name ? `念头 · ${name}（${thoughts.length}）` : `念头（${thoughts.length}）`),
      thoughts.length ? h('div', { class: 'mind-list' }, cards) : h('div', { class: 'mind-none' }, all.length ? '这个维度下没有念头。' : '念头池是空的。念头由模型自己新增、修改和了却。'),
      h('div', { class: 'group-title' }, name ? `变化记录 · ${name}` : '变化记录'),
      entries.length ? h('div', { class: 'mind-list' }, entries) : h('div', { class: 'mind-none' }, '还没有变化记录。'),
      log.length > LOG_SHOWN && hint(`只显示最近 ${LOG_SHOWN} 条，共 ${log.length} 条。`),
      group('', button('清空念头池', async () => {
        if (await confirmBox('清空全部念头和变化记录？这是你的操作，不会告知模型原因；清空后' + MIND_COUNT + '个数值都回到 0。', { danger: true, okText: '清空' })) await clearMind();
      }, { danger: true })),
      hint(`规则：每个数值只由它名下的念头合成（1 − ∏(1 − 强度)），没有念头就是 0。新增的念头强度 ${MIND.add}；每次修改记为再次提及，强度加 ${MIND.touch}（上限 1）；强度每 ${MIND.halfLifeH} 小时减半，提及满 ${MIND.slowHits} 次后每 ${MIND.slowHalfLifeH} 小时减半；低于 ${MIND.min} 时淡出。了却只由模型决定。最多同时保留 ${MIND.maxThoughts} 条念头、最近 ${MIND.maxLog} 条变化记录。`)));
  };

  const off = on('mind-changed', render);
  const timer = setInterval(render, 30000); // 强度一直在衰减：页面开着时定时刷新
  render();
  pushPage(p.el, { kind: 'app', onClose: () => { off(); clearInterval(timer); } });
}

registerApp({ id: 'mind', name: '念头', icon: 'spark', open: openMind });
