// App 注册表。主页上的每个图标对应一个注册项；以后新增软件只需：
//   import { registerApp } from './apps.js';
//   registerApp({ id: 'notes', name: '备忘', icon: 'chat', open() { /* pushPage(...) */ } });
// 并在 js/main.js 里 import 该模块即可。icon 可以是 ui.js 中的图标名，也可以是一段 SVG / 图片 URL。
const apps = [];

export function registerApp(def) {
  if (!def || !def.id || typeof def.open !== 'function') throw new Error('registerApp: 需要 id 与 open()');
  if (apps.some((a) => a.id === def.id)) return;
  apps.push(def);
}

export const getApps = () => apps.slice();
export const getApp = (id) => apps.find((a) => a.id === id);
export function openApp(id, ...args) { return getApp(id)?.open(...args); }
