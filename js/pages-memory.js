// 长期记忆与总结的查看 / 编辑 / 删除页面（聊天菜单和设置都会用到）。
import { h, icon, makePage, pushPage, toast, confirmBox, promptBox, shortTime, actionSheet } from './ui.js';
import { on } from './bus.js';
import { db } from './db.js';
import {
  listMemories, saveMemory, deleteMemory, listSummaries, saveSummary, deleteSummary, summaryRange,
  summarizeConversation, extractMemories,
} from './memory.js';
import { describeError } from './anthropic.js';

const SOURCE = { auto: '自动提取', manual: '手动添加', model: '模型保存' };

export function openMemories() {
  const add = h('button', { class: 'bar-btn', 'aria-label': '添加记忆', onClick: async () => {
    const v = await promptBox({ title: '添加记忆', multiline: true, placeholder: '一条独立完整的陈述' });
    if (v && v.trim()) await saveMemory({ content: v.trim(), source: 'manual' });
  } }, icon('plus'));
  const p = makePage({ title: '长期记忆', right: [add] });
  const render = async () => {
    const list = await listMemories();
    p.setSub(list.length ? `${list.length} 条` : '');
    p.body.replaceChildren(
      list.length ? h('div', { class: 'cards' }, list.map((m) => h('button', {
        class: 'card', type: 'button',
        onClick: () => actionSheet([
          { label: '编辑', onClick: async () => {
            const v = await promptBox({ title: '编辑记忆', multiline: true, value: m.content });
            if (v != null && v.trim()) await saveMemory({ id: m.id, content: v.trim() });
          } },
          { label: '删除', danger: true, onClick: async () => {
            if (await confirmBox('删除这条记忆？', { danger: true, okText: '删除' })) await deleteMemory(m.id);
          } },
        ]),
      }, h('div', { class: 'card-text' }, m.content),
        h('div', { class: 'card-meta' }, `${SOURCE[m.source] || m.source} · ${shortTime(m.updatedAt || m.createdAt)}`))))
        : h('div', { class: 'empty' }, '还没有长期记忆。', h('br'), '记忆会在之后的每次对话中提供给模型。'));
  };
  const off = on('memories-changed', render);
  render();
  pushPage(p.el, { onClose: off });
}

// convId 为空时显示全部会话的总结
export function openSummaries(convId = '') {
  const p = makePage({ title: '对话总结' });
  const render = async () => {
    const list = (await listSummaries(convId)).reverse();
    const convs = new Map((await db.all('conversations')).map((c) => [c.id, c]));
    p.body.replaceChildren(
      convId && h('div', { class: 'group' }, h('div', { class: 'group-body' },
        h('button', { class: 'row row-btn primary', type: 'button', onClick: (e) => runSummary(convId, e.currentTarget) }, '总结上次总结之后的新内容'))),
      list.length ? h('div', { class: 'cards' }, list.map((s) => h('button', {
        class: 'card', type: 'button',
        onClick: () => actionSheet([
          { label: '编辑', onClick: async () => {
            const v = await promptBox({ title: '编辑总结', multiline: true, value: s.content });
            if (v != null && v.trim()) await saveSummary(s.id, v.trim());
          } },
          { label: '删除', danger: true, onClick: async () => {
            if (await confirmBox('删除这条总结？原始聊天记录不受影响。', { danger: true, okText: '删除' })) await deleteSummary(s.id);
          } },
        ]),
      }, h('div', { class: 'card-text' }, s.content),
        h('div', { class: 'card-meta' }, (convId ? '' : `「${convs.get(s.convId)?.title || '未命名'}」 · `) + summaryRange(s)))))
        : h('div', { class: 'empty' }, '还没有总结。', h('br'), '总结是附加内容，不会覆盖或删除原始聊天记录。'));
  };
  const off = on('summaries-changed', render);
  render();
  pushPage(p.el, { onClose: off });
}

export async function runSummary(convId, btn) {
  if (btn) btn.disabled = true;
  toast('正在总结…', 60000);
  try {
    await summarizeConversation(convId);
    toast('总结已保存');
  } catch (e) {
    toast(describeError(e), 4000);
  } finally {
    if (btn) btn.disabled = false;
  }
}

export async function runExtract(convId) {
  toast('正在提取记忆…', 60000);
  try {
    const r = await extractMemories(convId, { force: true });
    toast(r.added || r.updated ? `新增 ${r.added} 条，更新 ${r.updated} 条` : '没有新的可记录内容');
  } catch (e) {
    toast(describeError(e), 4000);
  }
}
