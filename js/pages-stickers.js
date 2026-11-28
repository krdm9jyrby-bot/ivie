// 表情包：聊天里的选择面板 + 管理页面。
import { h, icon, makePage, pushPage, toast, confirmBox, promptBox, actionSheet, openSheet, pickFile } from './ui.js';
import { on } from './bus.js';
import { groupedStickers, allStickers, stickerUrl, addStickerFromFile, updateSticker, deleteSticker } from './stickers.js';

function grid(onPick) {
  const groups = groupedStickers();
  return h('div', { class: 'sticker-groups' }, groups.map(([name, items]) => [
    (name || groups.length > 1) && h('div', { class: 'sticker-group-title' }, name || '未分组'),
    h('div', { class: 'sticker-grid' }, items.map((s) => h('button', {
      class: 'sticker-cell', type: 'button', title: s.name, 'data-sticker': s.id, onClick: () => onPick(s),
    }, h('img', { src: stickerUrl(s), alt: s.name, loading: 'lazy' }), h('span', { class: 'sticker-name' }, s.name)))),
  ]));
}

async function importFiles(group = '') {
  const files = await pickFile('image/*', true);
  let n = 0;
  for (const f of files) {
    try { await addStickerFromFile(f, { group }); n++; } catch (e) { toast(e.message, 3000); }
  }
  if (n) toast(`已添加 ${n} 张表情`);
  return n;
}

// 聊天输入区的表情面板：点一张即发送
export function openStickerPanel(onPick) {
  const body = h('div', { class: 'sticker-panel' });
  let sheet = null;
  const render = () => {
    body.replaceChildren(
      allStickers().length
        ? grid((s) => { sheet.close(); onPick(s); })
        : h('div', { class: 'empty sticker-empty' }, '表情包库还是空的。'),
      h('div', { class: 'sticker-panel-actions' },
        h('button', { class: 'btn', type: 'button', onClick: () => importFiles() }, '添加图片'),
        h('button', { class: 'btn', type: 'button', onClick: () => { sheet.close(); openStickers(); } }, '管理')));
  };
  const off = on('stickers-changed', render);
  render();
  sheet = openSheet(body);
  const close = sheet.close;
  sheet.close = () => { off(); close(); };
  return sheet;
}

// 管理页面：添加、改名、说明、分组、删除
export function openStickers() {
  const add = h('button', { class: 'bar-btn', 'aria-label': '添加表情', onClick: () => importFiles() }, icon('plus'));
  const p = makePage({ title: '表情包', right: [add] });
  const edit = (s) => actionSheet([
    { label: '改名', onClick: async () => {
      const v = await promptBox({ title: '表情名称', value: s.name });
      if (v == null) return;
      try { await updateSticker(s.id, { name: v }); } catch (e) { toast(e.message, 3000); }
    } },
    { label: s.desc ? '修改说明' : '添加说明', onClick: async () => {
      const v = await promptBox({ title: '说明（会和名称一起提供给模型）', value: s.desc || '', placeholder: '例如：一只竖大拇指的猫' });
      if (v != null) await updateSticker(s.id, { desc: v });
    } },
    { label: '分组', onClick: async () => {
      const v = await promptBox({ title: '分组名称（留空为未分组）', value: s.group || '' });
      if (v != null) await updateSticker(s.id, { group: v });
    } },
    { label: '删除', danger: true, onClick: async () => {
      if (await confirmBox(`删除表情「${s.name}」？已经发出去的消息不受影响。`, { danger: true, okText: '删除' })) await deleteSticker(s.id);
    } },
  ], { title: s.name + (s.desc ? ` · ${s.desc}` : '') });
  const render = () => {
    const n = allStickers().length;
    p.setSub(n ? `${n} 张` : '');
    p.body.replaceChildren(n
      ? h('div', { class: 'sticker-manage' }, grid(edit),
        h('div', { class: 'hint' }, '点一张表情可以改名、写说明、分组或删除。名称和说明会提供给模型，它可以用 send_sticker 工具发送其中一张，也可以用 view_sticker 查看图片。图片会缩小并转成静态 PNG 保存在本机。'))
      : h('div', { class: 'empty' }, '还没有表情。', h('br'), '添加后，你和模型都可以在聊天里使用。',
        h('button', { class: 'btn btn-primary empty-btn', onClick: () => importFiles() }, '从相册添加')));
  };
  const off = on('stickers-changed', render);
  render();
  pushPage(p.el, { onClose: off });
}
