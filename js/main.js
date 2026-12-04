// 入口：加载设置 → 应用外观 → 渲染主页 → 启动后台模块。
import { S } from './settings.js';
import { h, icon, popAll, pageDepth, toast } from './ui.js';
import { getApps, getApp } from './apps.js';
import { initAppearance } from './appearance.js';
import { initMemory } from './memory.js';
import { initProactive } from './proactive.js';
import { initMindAgent } from './mind-agent.js';
import { db } from './db.js';
import { loadStickers } from './stickers.js';
import { initUpdate } from './update.js';
// 已安装的 App。新增软件：写一个调用 registerApp() 的模块，然后在这里 import。
import './notion.js'; // 注册 Notion 工具
import './apps/chat.js';
import './apps/notion.js';
import './apps/usage.js';
import './apps/mind.js';
import './apps/settings.js';

function glyph(app) {
  const ic = app.icon || '';
  if (/^(https?:|data:|blob:|\.?\/|img\/)/.test(ic)) return h('img', { src: ic, alt: '' });
  if (ic.trim().startsWith('<svg')) return h('span', { class: 'icon', html: ic });
  return icon(ic, 28);
}

function renderHome() {
  const grid = document.getElementById('home-grid');
  grid.replaceChildren(...getApps().map((app) => h('button', {
    class: 'app-icon', type: 'button', 'data-app': app.id, onClick: () => app.open(),
  }, h('div', { class: 'app-glyph' }, glyph(app)), h('div', { class: 'app-name' }, app.name))));
}

// iOS 键盘弹出时，让页面高度跟随可视区域，输入框始终可见
function fitViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const apply = () => {
    const root = document.documentElement;
    root.style.setProperty('--vh', vv.height + 'px');
    root.style.setProperty('--vtop', vv.offsetTop + 'px');
    root.classList.toggle('kb-open', window.innerHeight - vv.height > 120);
  };
  vv.addEventListener('resize', apply);
  vv.addEventListener('scroll', apply);
  apply();
}

async function openConversation(convId) {
  if (!convId || !(await db.get('conversations', convId))) return;
  if (pageDepth()) { popAll(); await new Promise((r) => setTimeout(r, 120)); }
  const chat = getApp('chat');
  chat.open();
  await chat.openConversation(convId);
}

async function boot() {
  await S.load();
  await initAppearance();
  await loadStickers();
  renderHome();
  fitViewport();
  initMemory();
  initProactive();
  initMindAgent();
  initUpdate();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('[sw]', e));
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'ivie-open') openConversation(e.data.convId);
    });
  }
  navigator.storage?.persist?.().catch(() => {});

  const m = /open=([\w-]+)/.exec(location.hash);
  if (m) {
    history.replaceState(null, '', location.pathname + location.search);
    openConversation(m[1]);
  }
}

boot().catch((e) => {
  console.error(e);
  toast('启动失败：' + (e?.message || e), 8000);
});
