// Service Worker：离线外壳缓存 + 系统推送通知。不缓存、不触碰任何 API 请求。
const CACHE = 'ivie-v35';
const SHELL = [
  './', './index.html', './manifest.json', './css/app.css',
  './img/icon-180.png', './img/icon-192.png', './img/icon-512.png',
  './js/main.js', './js/version.js', './js/update.js', './js/ui.js', './js/db.js', './js/settings.js', './js/bus.js', './js/apps.js',
  './js/anthropic.js', './js/context.js', './js/wake-core.js', './js/wake-state.js', './js/tools.js',
  './js/engine.js', './js/memory.js', './js/tts.js', './js/proactive.js', './js/backup.js',
  './js/markdown.js', './js/appearance.js', './js/form.js', './js/pages-memory.js',
  './js/text.js', './js/search.js', './js/stickers.js', './js/pages-stickers.js',
  './js/notion.js', './js/notion-tools.js', './js/notion-md.js', './js/usage.js', './js/pricing.js', './js/mind.js', './js/mind-agent.js', './js/tokens.js',
  './js/apps/chat.js', './js/apps/notion.js', './js/apps/usage.js', './js/apps/mind.js', './js/apps/settings.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// 同源 GET：网络优先（保证更新及时），失败时回退到缓存（离线可用）
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    // no-cache：每次都向服务器确认文件有没有变（没变时只是一个很小的 304）。
    // 否则浏览器会把旧文件再用上几分钟，发布之后可能载入新旧混杂的代码。
    fetch(req.url, { cache: 'no-cache' }).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('./index.html'))),
  );
});

self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil((async () => {
    await self.registration.showNotification(data.title || 'ivie', {
      body: data.body || '', tag: 'ivie-message', icon: 'img/icon-192.png', badge: 'img/icon-192.png',
      data: { convId: data.convId || '' },
    });
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) c.postMessage({ type: 'ivie-push' });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const convId = (e.notification.data && e.notification.data.convId) || '';
  e.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) {
      if ('focus' in c) {
        await c.focus();
        c.postMessage({ type: 'ivie-open', convId });
        return;
      }
    }
    await self.clients.openWindow('./' + (convId ? '#open=' + encodeURIComponent(convId) : ''));
  })());
});
