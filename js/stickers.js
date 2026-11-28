// 表情包库：本地保存的静态图片，你和模型都可以使用。
// 模型通过 send_sticker 工具发送，不依赖任何回复格式。
import { db, uid } from './db.js';
import { emit } from './bus.js';

const MAX_SIDE = 320; // 表情缩到这个尺寸：显示足够清晰，发给模型时约一百多 token

let cache = [];

const norm = (s) => String(s || '').trim().toLowerCase();
const sorted = (list) => list.sort((a, b) => (a.group || '').localeCompare(b.group || '', 'zh') || a.createdAt - b.createdAt);

export async function loadStickers() {
  cache = sorted(await db.all('stickers'));
  emit('stickers-changed');
  return cache;
}

export const allStickers = () => cache;
export const stickerById = (id) => cache.find((x) => x.id === id) || null;
export const stickerByName = (name) => cache.find((x) => norm(x.name) === norm(name)) || null;
export const stickerUrl = (s) => `data:${s.mime};base64,${s.data}`;

// 名称是模型引用表情的依据，必须唯一（不区分大小写）
export function uniqueName(base, exceptId = '') {
  const clean = String(base || '').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[\r\n"<>]/g, ' ').trim().slice(0, 40) || '表情';
  const taken = new Set(cache.filter((x) => x.id !== exceptId).map((x) => norm(x.name)));
  if (!taken.has(norm(clean))) return clean;
  for (let i = 2; ; i++) if (!taken.has(norm(`${clean} ${i}`))) return `${clean} ${i}`;
}

// 读取图片并转成静态 PNG（保留透明；动图只取第一帧）
function toStatic(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.width * scale));
      c.height = Math.max(1, Math.round(img.height * scale));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      const dataUrl = c.toDataURL('image/png');
      const m = /^data:(image\/[a-z+]+);base64,(.*)$/.exec(dataUrl);
      if (!m) { reject(new Error('无法处理这张图片')); return; }
      resolve({ mime: m[1], data: m[2], w: c.width, h: c.height });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('无法读取图片：' + (file.name || ''))); };
    img.src = url;
  });
}

export async function addStickerFromFile(file, { group = '' } = {}) {
  const pic = await toStatic(file);
  const st = { id: uid('k'), name: uniqueName(file.name), group: String(group || '').trim().slice(0, 20), desc: '', createdAt: Date.now(), ...pic };
  await db.put('stickers', st);
  cache = sorted([...cache, st]);
  emit('stickers-changed');
  return st;
}

export async function updateSticker(id, patch) {
  const st = stickerById(id);
  if (!st) throw new Error('表情不存在');
  const next = { ...st };
  if ('name' in patch) {
    const name = String(patch.name || '').replace(/[\r\n"<>]/g, ' ').trim().slice(0, 40);
    if (!name) throw new Error('名称不能为空');
    if (cache.some((x) => x.id !== id && norm(x.name) === norm(name))) throw new Error('已有同名的表情');
    next.name = name;
  }
  if ('desc' in patch) next.desc = String(patch.desc || '').replace(/[\r\n]/g, ' ').trim().slice(0, 100);
  if ('group' in patch) next.group = String(patch.group || '').trim().slice(0, 20);
  await db.put('stickers', next);
  cache = sorted(cache.map((x) => (x.id === id ? next : x)));
  emit('stickers-changed');
  return next;
}

export async function deleteSticker(id) {
  await db.del('stickers', id);
  cache = cache.filter((x) => x.id !== id);
  emit('stickers-changed');
}

// 按分组整理，未分组的排在最前
export function groupedStickers() {
  const map = new Map();
  for (const s of cache) {
    const g = s.group || '';
    if (!map.has(g)) map.set(g, []);
    map.get(g).push(s);
  }
  return [...map.entries()].sort((a, b) => (a[0] === '' ? -1 : b[0] === '' ? 1 : a[0].localeCompare(b[0], 'zh')));
}
