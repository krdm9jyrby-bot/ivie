// 从一条本地记录中取出可读文字。无依赖：数据库升级、搜索索引、总结与检索都用它。
export function recordText(r) {
  if (!r || r.role === 'event' || r.toolResult) return '';
  if (r.sticker) return `[表情：${r.sticker.name}]`;
  return (r.content || []).map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[图片]' : '')).join('').trim();
}

// 文字索引表中的一行（只含文字，不含图片数据）
export function textRow(r) {
  const text = recordText(r);
  if (!text || (r.role !== 'user' && r.role !== 'assistant')) return null;
  return { id: r.id, convId: r.convId, ts: r.ts, role: r.role, text };
}

// 模型返回的 JSON：先整体解析，不行就取第一个 { 到最后一个 } 之间的部分
export function parseJsonLoose(text) {
  try { return JSON.parse(text); } catch { /* 继续尝试 */ }
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(text.slice(a, b + 1)); } catch { /* 放弃 */ }
  }
  return null;
}
