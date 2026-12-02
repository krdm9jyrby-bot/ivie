// 数据导入 / 导出 / 清空。备份是一个本地 JSON 文件，不经过任何服务器。
import { db, STORES } from './db.js';
import { S, SECRET_PATHS, ENDPOINT_PATHS } from './settings.js';
import { emit } from './bus.js';
import { loadStickers } from './stickers.js';

const BLOB_KEYS = ['wallpaper', 'fontFile'];
const KV_KEYS = ['avatarUser', 'avatarModel', 'wake', 'mind'];

const blobToDataUrl = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

async function dataUrlToBlob(url) {
  return (await fetch(url)).blob();
}

function stripSecrets(settings) {
  const copy = structuredClone(settings);
  for (const path of SECRET_PATHS) {
    const keys = path.split('.');
    let o = copy;
    for (const k of keys.slice(0, -1)) o = o?.[k];
    if (o) o[keys.at(-1)] = '';
  }
  return copy;
}

export async function exportData({ includeSecrets = false } = {}) {
  const kv = {};
  for (const k of KV_KEYS) {
    const v = await db.get('kv', k);
    if (v != null) kv[k] = v;
  }
  for (const k of BLOB_KEYS) {
    const v = await db.get('kv', k);
    if (v instanceof Blob) kv[k] = await blobToDataUrl(v);
  }
  return {
    format: 'ivie-backup', version: 1, exportedAt: new Date().toISOString(), includesSecrets: includeSecrets,
    settings: includeSecrets ? structuredClone(S.all) : stripSecrets(S.all),
    kv,
    conversations: await db.all('conversations'),
    messages: await db.all('messages'),
    memories: await db.all('memories'),
    summaries: await db.all('summaries'),
    stickers: await db.all('stickers'),
  };
}

export async function downloadBackup(opts) {
  const data = await exportData(opts);
  const name = `ivie-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const file = new File([blob], name, { type: 'application/json' });
  // iOS 主屏幕模式下 <a download> 不可靠，优先使用系统分享面板
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return name; } catch (e) { if (e.name === 'AbortError') return null; }
  }
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return name;
}

// mode: 'merge' 按 id 合并（同 id 以备份为准）；'replace' 先清空再导入
export async function importData(data, { mode = 'merge' } = {}) {
  if (!data || data.format !== 'ivie-backup') throw new Error('不是有效的 ivie 备份文件');
  if (mode === 'replace') {
    for (const s of ['conversations', 'messages', 'memories', 'summaries', 'stickers']) await db.clear(s);
  }
  for (const s of ['conversations', 'messages', 'memories', 'summaries', 'stickers']) {
    const rows = Array.isArray(data[s]) ? data[s].filter((r) => r && r.id) : [];
    if (rows.length) await db.bulkPut(s, rows);
  }
  await db.rebuildTextIndex(); // 搜索索引由消息派生，导入后重建
  for (const [k, v] of Object.entries(data.kv || {})) {
    if (BLOB_KEYS.includes(k)) await db.put('kv', await dataUrlToBlob(v), k);
    else if (KV_KEYS.includes(k)) await db.put('kv', v, k);
  }
  if (data.settings) {
    const incoming = structuredClone(data.settings);
    if (!data.includesSecrets) {
      // 备份里没有密钥：保留本机已填写的密钥，以及与之配对的接口地址
      // （否则本机的 Key 会被发往备份文件里写的主机）
      for (const path of [...SECRET_PATHS, ...ENDPOINT_PATHS]) {
        const keys = path.split('.');
        let o = incoming;
        for (const k of keys.slice(0, -1)) { if (!o[k] || typeof o[k] !== 'object') o[k] = {}; o = o[k]; }
        o[keys.at(-1)] = S.get(path) ?? '';
      }
    }
    await S.replace(incoming);
  }
  emit('conversations-changed');
  emit('memories-changed');
  emit('summaries-changed');
  emit('mind-changed');
  await loadStickers();
  return {
    conversations: data.conversations?.length || 0, messages: data.messages?.length || 0,
    memories: data.memories?.length || 0, summaries: data.summaries?.length || 0,
  };
}

// force：唤醒服务上的数据没能清除时仍然清空本机
export async function wipeAll({ force = false } = {}) {
  // 先让唤醒服务停下并删除它保存的数据，再清本机（清完就没有地址和口令了，之后无从清除）。
  // 没能清除时不继续：否则服务端会一直留着数据，并按原来的预约继续运行。由调用方问过用户之后再决定。
  let cleared = false;
  const { disconnectServer, unsubscribePush } = await import('./proactive.js');
  try { cleared = await disconnectServer(); } catch (e) { console.warn('[wipe] 通知唤醒服务失败', e); }
  if (!cleared && !force) throw Object.assign(new Error('唤醒服务上的数据没有清除'), { code: 'server_not_cleared' });
  try { await unsubscribePush(); } catch (e) { console.warn('[wipe] 取消推送订阅失败', e); }
  for (const s of STORES) await db.clear(s);
  await S.replace({});
  await loadStickers();
  emit('conversations-changed');
  emit('memories-changed');
  emit('summaries-changed');
  emit('mind-changed');
}

export async function storageEstimate() {
  try {
    const e = await navigator.storage.estimate();
    return { usage: e.usage || 0, quota: e.quota || 0, persisted: await navigator.storage.persisted?.() };
  } catch { return null; }
}

// 清除同一域名下旧版应用（Miya）遗留的本地数据：localStorage、其他 IndexedDB 数据库、OPFS 文件。
// 不会触碰 ivie 自己的数据库。
export async function wipeLegacy() {
  let removed = 0;
  try { removed += localStorage.length; localStorage.clear(); } catch { /* 忽略 */ }
  try { sessionStorage.clear(); } catch { /* 忽略 */ }
  try {
    const list = (await indexedDB.databases?.()) || [];
    for (const d of list) {
      if (!d.name || d.name === 'ivie') continue;
      await new Promise((resolve) => {
        const r = indexedDB.deleteDatabase(d.name);
        r.onsuccess = r.onerror = r.onblocked = () => resolve();
      });
      removed++;
    }
  } catch { /* 浏览器不支持枚举数据库 */ }
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (root) for await (const name of root.keys()) { await root.removeEntry(name, { recursive: true }); removed++; }
  } catch { /* 忽略 */ }
  return removed;
}
