# 主动消息与唤醒服务

> 按需查阅：改定时唤醒、唤醒通知、`server/`、`js/wake-core.js`、`js/proactive.js` 时读。回到索引：[`docs/HANDOVER.md`](../HANDOVER.md)。

## 已确认的需求

**主动消息**
- 模型自己预约；不发消息也可以预约下一次。
- 唤醒通知已按用户要求检查并调整为中立措辞，且说明「不预约的后果」。**改这段文字时保持对称，不要加入任何倾向。**

**记忆**
- 后台唤醒时的长期记忆同步：采用**延迟写回**方案（已实现，见 wake.md「记忆的延迟写回」）。

## 唤醒服务（`server/`）

- KV 里一个键 `state`，内容用 `AUTH_TOKEN` 派生的密钥做 AES-GCM 加密：`{ vapid, snapshot, outbox, daily, origin, notion, last, epoch }`（`notion` 里是范围 `root` 和模型的删除权限 `allowDelete`；`epoch` 见 privacy.md）。另有只含时间戳的 `lock` 键。
- 第三个键 `wakelog`：后台唤醒的完整日志（同样加密，最多 20 次 / 约 10 万字符）。**不放进 `state`**：Cron 每分钟都要解密整个 `state`，免费版只有 10ms CPU，日志（含读到的 Notion 原文）不能拖在里面。只在唤醒收尾、`GET /outbox`、模型调用 `read_wake_log` 时读它。
- 接口（除 `GET /` 外都要 `Authorization: Bearer <AUTH_TOKEN>`）：`/status`、`PUT /state`、`/outbox`、`/ack`、`/run`、`/test-push`、`DELETE /state`、`/notion/status`、`/notion/root`、`/notion/tool`、`/notion/permissions`、`/notion/trash`。
- Cron 每分钟：到点 → `runWakeLoop`（最多 6 轮模型调用，非流式）→ 执行工具（Notion、`save_memory`、`send_sticker`）→ 结果压平写入 outbox 和快照 → 有消息或表情时 Web Push。
- Anthropic 的地址只取自 Worker 自己的配置，客户端无法指定。API Key 不从客户端上传。
- Web Push（RFC 8291 / 8292）是自己用 WebCrypto 实现的，测试里用独立的 `node:crypto` 实现验证过。

## 唤醒的工具循环（原 5.2）

唤醒不再是单次调用，而是一个有步数上限的工具循环；本机唤醒（`js/proactive.js` 的 `runWake`）和后台唤醒（`server/worker.js` 的 `runDue`）共用 `js/wake-core.js` 的 `runWakeLoop`。

**循环**：
- 最多 6 轮模型调用（`WAKE_MAX_STEPS`），每轮可以用多个工具；最后一轮的工具仍会执行，只是模型看不到结果。这个上限写在唤醒通知里（客观信息，模型需要它来安排步骤）。
- **只发了消息 / 预约的一轮之后不再续轮**（2026-12-03）：一轮里调用的工具全是 `send_message` / `schedule_wake` / `send_sticker`、都成功、且没有任何一次调用带 `continue: true` 时，循环到此结束，不为了把「已发送」「已预约」交回去再调用一次（原来这次收尾调用约占一次唤醒的一成）。规则与措辞见 `chat.md`「不再续轮与 `continue` 参数」。
- `send_message`、`schedule_wake` 由循环自己处理；其余工具交给调用方的 `exec`。循环内 thinking 块原样回传（客户端用 `cleanAssistantContent(…, { keepThinking: true })`，Worker 直接回传响应内容）。
- 第一轮调用失败 → 抛出，沿用原来的「5 分钟后重试，最多两次」。之后的轮次失败 → **不重试**（否则会重复写入 Notion），已产生的结果照常记录，错误写进事件详情。
- Worker 另有两个限制：一次唤醒的总时长预算 8 分钟（运行锁 10 分钟失效）；Notion 操作最多 10 次（免费版每次调用 50 个子请求）。

**工具集**（`tools.js` 的 `wakeToolDefs({ server })`，由工具注册时的标记决定）：
- 本机：`send_message`、`schedule_wake` + 平时启用的全部工具，`cancel_wake` 除外（`wake: false`）。
- 后台：只含带 `background: true` 的工具——`save_memory`、`send_sticker`、`notion_*`。新增工具默认不会进入后台唤醒，除非 Worker 实现了它并加上这个标记。
- Worker 只执行快照的 `tools` 里列出的工具；`notion_delete` 还要求 `config.notionDelete === true`。
- 顺带加固：`runTool` 不再执行被设置关掉的工具（此前只是不提供定义）。

**结果压平**：一条事件记录（`<system_event … outcome="…" tools="notion_read,notion_append"/>`，`tools` 不含 `send_message` / `schedule_wake` / `send_sticker`，它们的效果已经体现在结果里）+ 模型发出的文字和表情。循环中间的工具调用不保存。事件详情里显示「期间调用的工具」。

**有意保留的取舍：唤醒请求仍然不回传历史里的工具块（`stripTools`）。** 交接文档原本说「可以重新考虑」。保留的原因：上传给唤醒服务的快照如果带上工具块，模型读过的 Notion 原文和它写入 Notion 的内容就会存进 Worker 的 KV，与「唤醒服务不保存随笔内容」的说明相悖。代价是模型在唤醒时看不到自己此前的工具调用（包括发过的表情）。为了两边行为一致，本机唤醒也这样处理。

**通知措辞**：`wakeNotice` 的最后一句现在是「可用的操作：send_message …；schedule_wake …（；send_sticker 向用户发送一张表情）（；其余工具（名称列表）与普通对话中相同）。本回合最多 6 轮：…。一轮里调用的工具只有 send_message、schedule_wake（、send_sticker）且都成功时，本回合到此结束；其中任一调用带 continue: true 时进入下一轮。是否使用、如何使用由你决定。」其余工具只列名称，不说何时该用。改这段时保持对称；单元测试里有一份禁用词清单。实际文字可在「设置 → 提示词与上下文 → 透明度 → 查看定时唤醒时发送的通知与 tools」看到。

**顺手清理**：`worker.js` 里那份重复的核心代码和校验两份一致的测试都已删除，Worker 直接 `import '../js/wake-core.js'`（已用 `wrangler deploy --dry-run` 确认可以打包）。

**未验证**（都只有模拟测试）：
- 真实 Anthropic API 下的工具循环：非流式响应里的 thinking 块原样回传是否被接受、历史里没有工具块而本回合有工具时的行为。
- 免费版 Workers 的 10ms CPU 和 50 个子请求在多轮循环下是否够用。10 次 Notion 操作的上限是估算的。
- 真实模型在唤醒时使用这些工具的实际表现。

## 唤醒里的表情（原 5.3）

- 唤醒回合的 system 现在包含 `<stickers>`；上传给唤醒服务的那份不提 `view_sticker`（`buildSystem(conv, { server })`），也不列 `<other_conversations>`（后台没有 `read_history`）。
- Worker 没有图片，只有名称清单（`config.stickers`，随快照上传），核对名称后把 `{ type: 'sticker', name, id }` 放进 outbox 条目的 `outputs`。
- 客户端 `recordWake` 为每张表情写一对记录：带 `tool_use: send_sticker` 的助手消息（`toolMeta` 里记 `stickerId`）+ 对应的 `tool_result`，与聊天里发表情的记录形状相同。
- 推送正文：文字原样，表情写「[表情]」，按发出的顺序。
- outbox 条目同时保留旧的 `texts` 字段；客户端优先读 `outputs`。

## 记忆的延迟写回（原 5.4）

- Worker 在循环里接受 `save_memory`：内容放进 outbox 条目的 `memories`，并按客户端的格式（`wake-core.js` 的 `memoryLine` / `appendMemory`）追加到快照 system 的 `<long_term_memory>` 里，之后的唤醒就能看到。返回给模型的 id 是 `m_<outbox id>_<序号>`。
- 手机 `pullOutbox` 时用同一个 id 写入本机 `memories` 表（幂等），然后触发重新同步。记忆仍以手机本地为准。
- 补上了原有的缺口：`initProactive` 监听 `memories-changed`、`summaries-changed`、`stickers-changed`，在设置里改动后会同步到 Worker。

## 唤醒日志与 `read_wake_log`（原 5.6）

**需求**（用户原话整理）：本机和后台唤醒都记录完整的工具调用顺序、名称、参数和结果（全文），在现有事件详情里查看；模型也可以主动查询自己的历史唤醒日志（包括未发送的文本和工具调用记录），本机对话和后台唤醒都可以查；不自动注入上下文；复用现有实现，不加界面和设置项。后台日志可以加密保存。

**做法**：
- `runWakeLoop` 多返回一个 `calls`：按调用顺序的 `{ name, input, result, is_error? }`，包含全部工具（含 `send_message` 等）。结果里的图片只留「[图片]」。
- **本机**：存在那条唤醒事件记录的 `wake.calls` 里（随聊天记录进入备份；事件记录不进搜索索引、总结和记忆提取；发给模型的只有 `eventText`）。事件详情在原有内容之后列出完整记录（`wake-core.js` 的 `wakeCallsText`）。
- **后台**：Worker 把完整记录追加到单独的键 `wakelog`（见 2.6），`GET /outbox` 时把 `calls` 附到对应条目上，手机 `recordWake` 写进事件记录。条目 id 是 `e_<outbox id>`，与手机上的事件记录 id 相同。
- **模型查询**：新工具 `read_wake_log`（`tools.js`；`proactive.enabled` 时提供，带 `background` 标记）。不带参数 → 列表；带 `id` → 完整记录。格式函数 `wakeLogList` / `wakeLogDetail` 在 `wake-core.js`，两侧共用。
  - 手机上：读全部会话的唤醒事件记录（`db.wakeEvents`，按 `ts` 索引倒序）。完整记录的结果带 `meta.stub`，和 `notion_read` 一样，较早的回合里只留一行引用。
  - 后台：只读 Worker 自己的 `wakelog`，结果开头写明「唤醒服务保留的最近几次后台唤醒的记录」。
- 没有新增设置项。日志始终记录；`read_wake_log` 跟随「启用主动消息」。

**两侧能查到的范围不同**（已在工具结果的开头如实说明）：手机上是本机保存的全部唤醒；后台是唤醒服务保留的最近 20 次以内的后台唤醒。「唤醒服务」模式下所有唤醒都由 Worker 执行，所以两边基本一致；从「仅本机」切过来之前的记录，后台查不到。

**未验证 / 已知的局限**：
- `wakelog` 在唤醒收尾时要整体解密、追加、再加密一次；10 万字符的上限是为了控制 CPU，没有在真实的免费版 Workers 上实测。写入失败不影响这次唤醒的结果，只是这一次没有完整记录。
- 手机很久不打开、后台唤醒超过 20 次（或合计超过上限）时，最早的几次取回后只有概要，没有完整的调用记录。
- 这个功能之前的唤醒没有完整记录，列表里显示「没有保存工具调用记录」。
- 日志里有工具读到和写入的原文：本机在聊天记录里，后台在 `wakelog` 里。关闭主动消息（`DELETE /state`）会清掉后台那一份。

## 逐轮记录：普通文本与思考摘要（原 5.14）

**需求**（用户原话整理）：所有唤醒（模型预约、默认间隔、本机及后台）都保存每轮 API 返回的普通文本和思考摘要，无论是否发送消息，在事件详情里按顺序展示。没有返回对应内容时明确标注「无普通文本」「无思考摘要」，以区分「没有生成」和「记录丢失」。沿用现有的保存、加密和清除机制；不增加 API 调用；不自动注入后续上下文；其他机制不变。

**此前的状况**（检查结论）：普通文本的收集、保存、展示本身是正常的——每一轮的文字块都会收集，合并成 `note`，本机与后台都保存并显示，与是否调用 `send_message` 无关。问题有三处：思考块完全没有保存；`note` 为空时详情里什么都不显示，看不出是没有生成还是丢了；流式响应在第二轮之后中途断开时，那一轮已经收到的文字没有留下。

**做法**：
- `wake-core.js` 的 `roundOf(content)` 把一轮响应整理成 `{ thinking, text, thought, tools, partial? }`：`thinking` / `text` 是按顺序的文字；`thought` 表示这一轮有思考块（即使没有文字）；`tools` 是这一轮调用的工具名；`partial` 表示这一轮中途中断，只记下了已收到的部分（其中的工具调用没有执行，也不计入 `note`）。
- `runWakeLoop` 多返回 `rounds`（每一轮一条）。`note` 仍然由各轮的 `text` 合并而成，含义不变。
- **本机**：`recordWake` 存进事件记录的 `wake.rounds`。第一次调用就失败时存 `[]`。
- **后台**：和工具调用记录走同一条路——写进 `wakelog`（加密、最多 20 次 / 10 万字符、`DELETE /state` 时清除），不进 `state`；`GET /outbox` 时附到对应条目上，手机写进事件记录。最终失败的唤醒存 `[]`。
- **展示**：`wakeRoundsText`（`wake-core.js`）+ `chat.js` 的事件详情。三种情形：
  - 有逐轮记录：逐轮列出「思考摘要 / 普通文本 / 调用的工具（对应工具调用记录里的序号）」，没有的写「无思考摘要」「无普通文本」；有思考块但没有文字时写「无思考摘要（这一轮有思考，但 API 没有返回摘要文字）」。
  - `rounds` 为 `[]`：「模型没有返回任何内容（第一次调用就没有成功）」。
  - 没有 `rounds` 字段（这项记录出现之前的唤醒，或后台的日志在取回之前已被挤出）：说明没有保存，并显示合并保存的那份文本。
- **没有变的**：发给模型的仍然只有 `eventText`；`read_wake_log`（`wakeLogDetail`）的输出不变，**没有思考摘要**；唤醒请求本身不变，没有多发任何请求。

**要有思考摘要，前提是 API 返回了它**：取决于「设置 → API → 思考」。Opus 4.6 在「模型默认」下不思考，选「自适应」才有摘要；Opus 5.x 默认不返回摘要文字，要选「自适应并显示摘要」。打开思考会增加输出 token，聊天和唤醒都一样。

**未验证**：真实 API 返回的思考块形状（按文档：`{ type: 'thinking', thinking, signature }`）；真机上的显示。

## 聊天不推迟默认唤醒（原 5.15）

**需求**（用户原话整理）：增加「聊天不推迟默认唤醒」的开关，默认关闭。开启后，已有的唤醒时间不因普通聊天而改变，上一次唤醒执行结束后再安排下一次默认唤醒。同步修改设置页说明；其他预约、取消、免打扰及每日上限机制不变。用户另外确认：**暂时不让模型通过 `read_wake_log` 查到思考摘要**。

**原来的机制**（没有开关时，也是现在关闭时的行为）：每一轮聊天正常结束后 `applyDefault` 把默认唤醒重排到「现在 + 默认间隔」；模型自己预约、还没到点的唤醒不动。

**做法**：`proactive.keepOnChat`（默认 `false`），「设置 → 主动消息 → 规则」。`applyDefault(convId, { chat })`：只有回合结束事件传 `chat: true`。开关打开且由聊天引起时，只要当前有预约（无论来源、是否已到点）就不改时间；没有预约才按默认间隔排上。唤醒执行完之后的那次调用（本机 `runWake`）不带 `chat`，照常排下一次；后台唤醒由 Worker 自己排下一次，本来就与聊天无关——**Worker 不需要改**，开着开关时聊天后的同步上传的是原样的预约。
- 默认唤醒的目标会话仍然跟到最近聊天的会话（只改 `convId`，时间和 `setAt` 不变），和原来「每轮聊天后重排」时的去向一致；模型自己的预约不碰。
- 没有动的：`refreshDefault`（改默认间隔 / 开关主动消息 / 换模式时立即重排）、启动时的兜底、模型的预约与取消、用户手动取消、免打扰与每日上限的顺延、唤醒通知的文字。

**未验证**：真机上的实际效果；只有模拟测试（本机与唤醒服务两种模式）。

## 自动唤醒排不上（原 5.7）

**现状**：2026-11-29 用户真机上只能手动唤醒、「下一次唤醒」一直显示「无」。做了几处修复后（构建 10）自动唤醒在真机恢复，**根因没有确认**。排查过程见 `investigations.md`。

留下来的机制：
- 快照带 `rev`（手机时钟的上传时间）：本机预约的 `setAt > rev` 说明服务端还没见过它，对账时保留本机的；从服务端取回的预约带 `fromServer`，不参与这个判断。
- `POST /run` 随请求带上最新的上下文，不依赖读回刚写入的内容。取回结果时先对账预约、再写入记录。
- 改「默认唤醒间隔」或开关后立即排上 / 撤掉默认预约（`refreshDefault`）；启动时兜底（`ensureDefault`）。模型自己的预约不动。
- 关闭页面前主动让输入框失去焦点（`ui.js` 的 `removeTop`）：iOS 数字键盘没有回车，否则设置值可能没存进去。
- 构建号：`js/version.js` 的 `BUILD`；`js/update.js` 在启动和回到前台时查线上的构建号，不同则提示更新；`sw.js` 取文件用 `cache: 'no-cache'`。Worker 的 `/status.build` 是它上次部署时的 `BUILD`。

**再出现「预约不见了」先看这些**：
- App 里「设置 → 主动消息 → 检查服务状态」：预约变动记录（`kv.wakeTrail`，最近 20 条，只有时间、来源、原因）、两端的构建号、服务端的预约和收到的默认间隔。
- `GET /status` 的 `config`、`syncedAt`、`last`；「检查线上服务」工作流会打印它们以及 Cron 的调用情况。

**仍然存在的隐患**：Cron 唤醒收尾时「重新读取 → 合并 → 写回」，读到的可能是最多 60 秒前的旧状态，会覆盖这期间手机刚上传的内容（下一次同步恢复）。彻底解决要换成 Durable Object。
