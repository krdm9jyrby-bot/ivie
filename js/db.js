// IndexedDB 薄封装。所有私人数据（设置、聊天记录、记忆）只存在这里。
import { textRow } from './text.js';

const DB_NAME = 'ivie';
const DB_VERSION = 4;
// msgtext 是 messages 的派生索引（只含文字，用于搜索），随时可以由 messages 重建
export const STORES = ['kv', 'conversations', 'messages', 'memories', 'summaries', 'msgtext', 'stickers', 'usage'];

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
      if (!db.objectStoreNames.contains('usage')) db.createObjectStore('usage', { keyPath: 'id' }); // v4：Token 用量，按「日期 | 类别 | 模型」累加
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
  // 把用量累加进 usage 表。rows：[{ id, ...标识字段, 数字字段 }]，同一次调用里 id 不能重复；fields：要累加的数字字段。
  // 读、加、写在同一个事务里，多个标签页同时写也不会丢。
  // key：这笔用量的唯一标识（后台唤醒的结果可能被重复取回）。记过的 key 不再入账；最近 200 个存在 kv.usageSeen 里。
  // 返回是否入了账。
  async addUsage(rows, fields, key) {
    const t = await tx(['usage', 'kv'], 'readwrite');
    return new Promise((resolve, reject) => {
      let added = false;
      const s = t.objectStore('usage');
      const apply = () => {
        added = true;
        for (const r of rows) {
          const g = s.get(r.id);
          g.onsuccess = () => {
            const cur = g.result || { ...r, ...Object.fromEntries(fields.map((k) => [k, 0])) };
            for (const k of fields) cur[k] = (Number(cur[k]) || 0) + (Number(r[k]) || 0);
            s.put(cur);
          };
        }
      };
      if (!key) apply();
      else {
        const kv = t.objectStore('kv');
        const q = kv.get('usageSeen');
        q.onsuccess = () => {
          const seen = Array.isArray(q.result) ? q.result : [];
          if (seen.includes(key)) return;
          kv.put([...seen, key].slice(-200), 'usageSeen');
          apply();
        };
      }
      t.oncomplete = () => resolve(added);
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
  // 其他会话里早于 beforeTs 的最近 limit 条消息，按时间升序（跨会话上下文用：只读，不复制、不改动这些记录）
  async recentOthers(convId, beforeTs, limit) {
    if (!(limit > 0)) return [];
    const s = await store('messages');
    return new Promise((resolve, reject) => {
      const out = [];
      const req = s.index('ts').openCursor(IDBKeyRange.upperBound(beforeTs, true), 'prev');
      req.onsuccess = () => {
        const c = req.result;
        if (!c || out.length >= limit) { resolve(out.reverse()); return; }
        const r = c.value;
        if (r.convId !== convId && (r.role === 'user' || r.role === 'assistant' || r.role === 'event')) out.push(r);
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
