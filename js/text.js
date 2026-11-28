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
