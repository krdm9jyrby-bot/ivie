// 极简事件总线，用于模块间解耦。
const map = new Map();

export function on(name, fn) {
  if (!map.has(name)) map.set(name, new Set());
  map.get(name).add(fn);
  return () => map.get(name)?.delete(fn);
}

export function emit(name, data) {
  // 遍历副本：处理函数里可以安全地增删监听
  for (const fn of [...(map.get(name) || [])]) {
    try { fn(data); } catch (e) { console.error('[bus]', name, e); }
  }
}
