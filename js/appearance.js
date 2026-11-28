// 外观：主题、壁纸、头像、字体、聊天气泡、自定义 CSS。
import { db } from './db.js';
import { S } from './settings.js';
import { emit } from './bus.js';

export const assets = { wallpaper: '', avatarUser: '', avatarModel: '' };

const FONTS = {
  system: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", "Segoe UI", "Noto Sans SC", "Microsoft YaHei", sans-serif',
  serif: '"Songti SC", "Noto Serif SC", "Source Han Serif SC", Georgia, serif',
  rounded: 'ui-rounded, "SF Pro Rounded", "PingFang SC", "Yuanti SC", sans-serif',
  mono: 'ui-monospace, "SF Mono", Menlo, Consolas, "PingFang SC", monospace',
};

let wallpaperUrl = '';
let fontUrl = '';

export async function applyAppearance() {
  const a = S.all.appearance;
  const root = document.documentElement;
  root.dataset.theme = a.theme || 'auto';

  // 壁纸
  const wp = await db.get('kv', 'wallpaper');
  if (wallpaperUrl) URL.revokeObjectURL(wallpaperUrl);
  wallpaperUrl = wp instanceof Blob ? URL.createObjectURL(wp) : '';
  assets.wallpaper = wallpaperUrl;
  root.style.setProperty('--wallpaper', wallpaperUrl ? `url("${wallpaperUrl}")` : 'none');
  root.classList.toggle('has-wallpaper', !!wallpaperUrl);
  root.classList.toggle('chat-wallpaper', !!wallpaperUrl && !!a.chatWallpaper);

  // 头像
  assets.avatarUser = (await db.get('kv', 'avatarUser')) || '';
  assets.avatarModel = (await db.get('kv', 'avatarModel')) || '';
  root.classList.toggle('no-avatars', !a.showAvatars);

  // 字体
  const fontBlob = await db.get('kv', 'fontFile');
  let style = document.getElementById('font-face');
  if (!style) { style = document.createElement('style'); style.id = 'font-face'; document.head.append(style); }
  if (fontUrl) URL.revokeObjectURL(fontUrl);
  fontUrl = fontBlob instanceof Blob ? URL.createObjectURL(fontBlob) : '';
  style.textContent = fontUrl ? `@font-face{font-family:"ivie-custom";src:url("${fontUrl}");font-display:swap;}` : '';
  const family = a.fontFamily === 'custom' && fontUrl ? `"ivie-custom", ${FONTS.system}` : FONTS[a.fontFamily] || FONTS.system;
  root.style.setProperty('--font', family);
  root.style.setProperty('--font-size', (Number(a.fontSize) || 16) + 'px');

  // 气泡
  const setOrClear = (name, v) => (v ? root.style.setProperty(name, v) : root.style.removeProperty(name));
  setOrClear('--bubble-user', a.bubbleUser);
  setOrClear('--bubble-user-text', a.bubbleUserText);
  setOrClear('--bubble-model', a.bubbleModel);
  setOrClear('--bubble-model-text', a.bubbleModelText);
  root.style.setProperty('--bubble-radius', (Number(a.bubbleRadius) ?? 18) + 'px');

  // 自定义 CSS
  let css = document.getElementById('custom-css');
  if (!css) { css = document.createElement('style'); css.id = 'custom-css'; document.head.append(css); }
  css.textContent = a.customCss || '';

  emit('appearance-changed');
}

export function initAppearance() {
  S.onChange((path) => { if (path.startsWith('appearance') || path === '*') applyAppearance(); });
  return applyAppearance();
}
