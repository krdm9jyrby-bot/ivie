// IndexedDB 薄封装。所有私人数据（设置、聊天记录、记忆）只存在这里。
const DB_NAME = 'ivie';
const DB_VERSION = 1;
export const STORES = ['kv', 'conversations', 'messages', 'memories', 'summaries'];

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
  // 某个会话的全部消息，按时间升序
  async convMessages(convId) {
    return this.byIndex('messages', 'conv', IDBKeyRange.bound([convId, 0], [convId, Infinity]));
  },
  async deleteConvMessages(convId) {
    const t = await tx('messages', 'readwrite');
    return new Promise((resolve, reject) => {
      const req = t.objectStore('messages').index('conv')
        .openCursor(IDBKeyRange.bound([convId, 0], [convId, Infinity]));
      req.onsuccess = () => {
        const c = req.result;
        if (c) { c.delete(); c.continue(); }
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
