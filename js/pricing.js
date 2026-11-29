// Anthropic 官方标价（美元 / 百万 token），用于「用量」App 估算费用。
// 来源：platform.claude.com/docs/en/about-claude/pricing，核对于 2026-11-29。
// 缓存写入：5 分钟为输入价的 1.25 倍，1 小时为 2 倍；缓存读取为输入价的 0.1 倍（个别模型更低，见下表第三个数）。
// 没有计入的情况：加速模式、指定推理地区的加价、批量接口的折扣——本应用都不使用。
const rate = (input, output, read = 0.1) => ({ in: input, out: output, cr: input * read, cw5: input * 1.25, cw1: input * 2 });

// 模型 ID 可能带日期后缀（如 claude-haiku-4-5-20251001）
const TABLE = [
  ['(fable|mythos)-5-2', rate(8, 40, 0.025)],
  ['(fable|mythos)-5-1', rate(10, 50, 0.025)],
  ['(fable|mythos)-5', rate(10, 50)],
  ['opus-5-5', rate(4, 20, 0.05)],
  ['opus-(5|4-8|4-7|4-6|4-5)', rate(5, 25)],
  ['opus-(4-1|4)', rate(15, 75)],
  ['sonnet-5-5', rate(2, 10, 0.05)],
  ['sonnet-5', rate(2, 10)],
  ['sonnet-(4-6|4-5|4)', rate(3, 15)],
  // Haiku 5.5：提示词超过 10 万 token 的请求按第二档计价
  ['haiku-5-5', rate(0.1, 0.5), rate(0.5, 2.5)],
  ['haiku-4-5', rate(1, 5)],
].map(([name, std, big]) => ({ re: new RegExp(`^claude-${name}(-\\d{8})?$`), std, big: big || std }));

const WEB_SEARCH = 10 / 1000; // 联网搜索：每 1000 次 10 美元

// 一行用量（见 wake-core.js 的 usageEntry）的预估费用（美元）。没有收录这个模型的价格时返回 null。
export function entryCost(e) {
  const hit = TABLE.find((x) => x.re.test(e.model || ''));
  if (!hit) return null;
  const p = e.big ? hit.big : hit.std;
  const n = (k) => Number(e[k]) || 0;
  return (n('in') * p.in + n('out') * p.out + n('cr') * p.cr + n('cw5') * p.cw5 + n('cw1') * p.cw1) / 1e6 + n('ws') * WEB_SEARCH;
}
