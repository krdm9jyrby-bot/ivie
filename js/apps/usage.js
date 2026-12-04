// 「用量」App：今日 / 本月 / 累计的 Token 用量与预估费用。只读；记账与汇总见 js/usage.js，价格见 js/pricing.js。
import { h, makePage, pushPage } from '../ui.js';
import { registerApp } from '../apps.js';
import { on } from '../bus.js';
import { group, hint } from '../form.js';
import { usageSummary, KINDS } from '../usage.js';

const SPANS = [['today', '今日'], ['month', '本月'], ['all', '累计']];
const KIND_NAMES = { chat: '聊天', wake: '主动唤醒', memory: '记忆与总结', mind: '念头' };
// 聊天与主动唤醒各再分两行：一个回合（或一次唤醒）里的第一次调用，和之后把工具结果交回去的调用
const SPLIT = ['chat', 'wake'];
const PHASES = [['first', '首轮请求'], ['cont', '工具续轮'], ['old', '更新前（未区分）']];
const TOKEN_ROWS = [['in', '输入'], ['out', '输出'], ['cr', '缓存读取'], ['cw', '缓存写入']];

const num = (n) => Math.round(n).toLocaleString('en-US');
function usd(v) {
  if (!v) return '$0.00';
  if (v < 0.01) return '< $0.01';
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function openUsage() {
  const p = makePage({ title: '用量', className: 'usage' });
  let span = 'today';
  let seq = 0;

  const render = async () => {
    const mine = ++seq;
    const all = await usageSummary();
    if (mine !== seq) return;
    const s = all[span];
    const notes = [
      '费用按 Anthropic 官方标价（美元）和 API 返回的用量估算，实际以账单为准。',
      all.since ? `自 ${all.since} 起统计。` : '还没有用量记录；之后每一次模型请求的用量都会记在这里。',
      '首轮请求是一个回合（或一次唤醒）里的第一次调用；工具续轮是同一个回合里把工具结果交回给模型的调用。',
      '被中断的请求只计入已经收到的数字；被拒绝后改由其他模型回答的请求，只计入实际应答的那一次。',
      s.unpriced ? `另有 ${num(s.unpriced)} tokens 来自没有收录价格的模型，未计入费用。` : '',
    ];
    p.body.replaceChildren(h('div', { class: 'form' },
      h('div', { class: 'usage-seg', role: 'tablist' }, SPANS.map(([id, name]) => h('button', {
        type: 'button', role: 'tab', class: id === span ? 'on' : '', 'data-span': id, onClick: () => { span = id; render(); },
      }, name))),
      h('div', { class: 'usage-hero' },
        h('div', { class: 'usage-hero-label' }, '预估费用'),
        h('div', { class: 'usage-hero-cost' }, usd(s.cost)),
        h('div', { class: 'usage-hero-sub' }, `${num(s.tokens)} tokens`)),
      group('分类', KINDS.flatMap((k) => [
        h('div', { class: 'row', 'data-kind': k },
          h('span', { class: 'row-label' }, KIND_NAMES[k]),
          h('span', { class: 'row-value usage-val' }, h('b', null, usd(s.kinds[k].cost)), h('span', null, `${num(s.kinds[k].tokens)} tokens`))),
        ...(SPLIT.includes(k) ? PHASES : []).filter(([p]) => p !== 'old' || s.kinds[k].old.tokens > 0).map(([p, name]) => h('div', { class: 'row usage-sub', 'data-of': k, 'data-phase': p },
          h('span', { class: 'row-label' }, p === 'old' ? name : `${name} · ${num(s.kinds[k][p].n)} 次`),
          h('span', { class: 'row-value usage-val' }, h('b', null, usd(s.kinds[k][p].cost)), h('span', null, `${num(s.kinds[k][p].tokens)} tokens`)))),
      ])),
      group('Token 明细', TOKEN_ROWS.map(([k, name]) => h('div', { class: 'row', 'data-token': k },
        h('span', { class: 'row-label' }, name),
        h('span', { class: 'row-value usage-num' }, num(s[k]))))),
      hint(notes.filter(Boolean).join(''))));
  };

  const off = on('usage-changed', render);
  render();
  pushPage(p.el, { kind: 'app', onClose: off });
}

registerApp({ id: 'usage', name: '用量', icon: 'chart', open: openUsage });
