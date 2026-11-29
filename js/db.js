// IndexedDB 薄封装。所有私人数据（设置、聊天记录、记忆）只存在这里。
import { textRow } from './text.js';

const DB_NAME = 'ivie';
const DB_VERSION = 3;
// msgtext 是 messages 的派生索引（只含文字，用于搜索），随时可以由 messages 重建
export const STORES = ['kv', 'conversations', 'messages', 'memories', 'summaries', 'msgtext', 'stickers'];

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('conversations')) db.createObjectStore('conversations', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('messages')) {
        const s = db.createObjectStore('messages', { keyPath: 'id' });
        s.createIndex('conv', ['convId', 'ts']);
        s.createIndex('ts', 'ts');
      }
      if (!db.objectStoreNames.contains('memories')) db.createObjectStore('memories', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('summaries')) {
        const s = db.createObjectStore('summaries', { keyPath: 'id' });
        s.createIndex('conv', 'convId');
      }
      if (!db.objectStoreNames.contains('stickers')) db.createObjectStore('stickers', { keyPath: 'id' }); // v3：表情包库
      if (!db.objectStoreNames.contains('msgtext')) {
        // v2：建立文字索引，并在同一个升级事务里由已有消息回填
        const idx = db.createObjectStore('msgtext', { keyPath: 'id' });
        idx.createIndex('conv', 'convId');
        const cur = req.transaction.objectStore('messages').openCursor();
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c) return;
          const row = textRow(c.value);
          if (row) idx.put(row);
          c.continue();
        };
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // iOS 在长时间后台后可能断开连接：标记失效，下次操作时重新打开
      db.onclose = () => { dbPromise = null; };
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

// 开启事务；连接已失效时重新打开一次
async function tx(names, mode = 'readonly') {
  try {
    return (await open()).transaction(names, mode);
  } catch (e) {
    dbPromise = null;
    return (await open()).transaction(names, mode);
  }
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = 'readonly') {
  return (await tx(name, mode)).objectStore(name);
}

export const db = {
  async get(name, key) { return wrap((await store(name)).get(key)); },
  async put(name, value, key) {
    const s = await store(name, 'readwrite');
    return wrap(key === undefined ? s.put(value) : s.put(value, key));
  },
  async del(name, key) { return wrap((await store(name, 'readwrite')).delete(key)); },
  async all(name) { return wrap((await store(name)).getAll()); },
  async clear(name) { return wrap((await store(name, 'readwrite')).clear()); },
  async keys(name) { return wrap((await store(name)).getAllKeys()); },
  async byIndex(name, index, range) {
    return wrap((await store(name)).index(index).getAll(range));
  },
  async bulkPut(name, values) {
    const t = await tx(name, 'readwrite');
    return new Promise((resolve, reject) => {
      const s = t.objectStore(name);
      for (const v of values) s.put(v);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  },
  // 最近的唤醒事件记录（全部会话），最近的在前。limit 为 0 表示全部
  async wakeEvents(limit = 0) {
    const s = await store('messages');
    return new Promise((resolve, reject) => {
      const out = [];
      const req = s.index('ts').openCursor(null, 'prev');
      req.onsuccess = () => {
        const c = req.result;
        if (!c || (limit && out.length >= limit)) { resolve(out); return; }
        if (c.value.role === 'event' && c.value.wake) out.push(c.value);
        c.continue();
      };
      req.onerror = () => reject(req.error);
    });
  },
  // 某个会话的全部消息，按时间升序
  async convMessages(convId) {
    return this.byIndex('messages', 'conv', IDBKeyRange.bound([convId, 0], [convId, Infinity]));
  },
  async deleteConvMessages(convId) {
    const t = await tx(['messages', 'msgtext'], 'readwrite');
    return new Promise((resolve, reject) => {
      const req = t.objectStore('messages').index('conv')
        .openCursor(IDBKeyRange.bound([convId, 0], [convId, Infinity]));
      req.onsuccess = () => {
        const c = req.result;
        if (c) { c.delete(); c.continue(); }
      };
      const req2 = t.objectStore('msgtext').index('conv').openCursor(IDBKeyRange.only(convId));
      req2.onsuccess = () => {
        const c = req2.result;
        if (c) { c.delete(); c.continue(); }
      };
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  },
  // 写入一条消息，同时维护它在文字索引里的那一行
  async putMessage(rec) {
    const t = await tx(['messages', 'msgtext'], 'readwrite');
    return new Promise((resolve, reject) => {
      t.objectStore('messages').put(rec);
      const row = textRow(rec);
      if (row) t.objectStore('msgtext').put(row); else t.objectStore('msgtext').delete(rec.id);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  },
  async delMessage(id) {
    const t = await tx(['messages', 'msgtext'], 'readwrite');
    return new Promise((resolve, reject) => {
      t.objectStore('messages').delete(id);
      t.objectStore('msgtext').delete(id);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  },
  // 由 messages 重建整张文字索引（导入备份后调用）
  async rebuildTextIndex() {
    const t = await tx(['messages', 'msgtext'], 'readwrite');
    return new Promise((resolve, reject) => {
      const idx = t.objectStore('msgtext');
      idx.clear();
      const cur = t.objectStore('messages').openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        const row = textRow(c.value);
        if (row) idx.put(row);
        c.continue();
      };
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  },
};

export function uid(prefix = '') {
  const r = crypto.getRandomValues(new Uint8Array(9));
  return prefix + Date.now().toString(36) + Array.from(r, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 10);
}

// 保证同一会话内时间戳严格递增（排序与上下文拼接都依赖它）
let lastTs = 0;
export function nextTs() {
  const now = Date.now();
  lastTs = now > lastTs ? now : lastTs + 1;
  return lastTs;
}
