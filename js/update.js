// 版本检查与更新。
// 添加到主屏幕的 PWA 会一直使用已经载入的代码，直到被彻底关闭——发布之后手机上可能还在跑旧版本。
// 这里在启动和回到前台时看一眼线上的构建号；不一样就在屏幕顶部给出一个「更新」按钮。
import { BUILD } from './version.js';
import { h } from './ui.js';

// 返回线上的构建号；连不上时返回 ''。quiet：只查询，不显示提示条。
export async function checkUpdate({ quiet = false } = {}) {
  try {
    const res = await fetch('js/version.js?t=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) return '';
    const m = /BUILD = '([^']+)'/.exec(await res.text());
    const latest = m ? m[1] : '';
    if (latest && latest !== BUILD && !quiet) showBar(latest);
    return latest;
  } catch {
    return '';
  }
}

// 换上新的 Service Worker、清掉旧的离线缓存，然后重新载入页面。本机数据（IndexedDB）不受影响。
export async function applyUpdate() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    await reg?.update();
    if (typeof caches !== 'undefined') for (const k of await caches.keys()) await caches.delete(k);
    await new Promise((r) => setTimeout(r, 600)); // 等新的 Service Worker 接管
  } catch (e) { console.warn('[update]', e); }
  location.reload();
}

function showBar(latest) {
  if (document.getElementById('update-bar')) return;
  document.body.append(h('button', { id: 'update-bar', type: 'button', onClick: applyUpdate }, `有新版本（构建 ${latest}）· 点此更新`));
}

let last = 0;
export function initUpdate() {
  const run = () => { if (Date.now() - last < 60000) return; last = Date.now(); checkUpdate(); };
  setTimeout(run, 3000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') run(); });
}
