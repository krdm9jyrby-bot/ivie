# 架构、数据与请求构建

> 按需查阅：改动模块结构、数据表、请求构建时读。回到索引：[`docs/HANDOVER.md`](../HANDOVER.md)。

## 总览

```
浏览器（静态 PWA，GitHub Pages 从 main 发布）
  ├─ 直连 Anthropic Messages API（Key 存在本机 IndexedDB）
  ├─ 可选：直连 TTS 服务
  └─ 可选：自建的唤醒服务（Cloudflare Worker）
        ├─ 后台定时唤醒模型 + Web Push
        └─ Notion 的服务端代理（Notion 密钥只在这里）
```

- **PWA**：HTML / CSS / 原生 ES Modules，**无构建步骤、无运行时依赖**。运行它不需要 Node。
- **唤醒服务**：`server/worker.js`（入口）+ `server/notion.js`，由 wrangler 打包，唯一依赖是 Notion 官方 SDK（`@notionhq/client`，MIT，锁定 5.32.0）。
- **不使用 Anthropic SDK**：客户端无构建步骤，直接 `fetch` + SSE；Worker 为了与客户端共用唤醒逻辑也用 `fetch`。

## 客户端模块（`js/`）

| 文件 | 职责 |
|---|---|
| `main.js` | 入口：加载设置、外观、表情包，渲染主页，启动后台模块。**新 App 在这里 import** |
| `apps.js` | App 注册表 `registerApp({ id, name, icon, open })` |
| `apps/chat.js` | 「聊天」App：会话列表、聊天室、搜索页 |
| `apps/notion.js` | 「Notion」App：列表、按标题搜索、阅读、定点编辑、追加、新建、改标题、移入回收站 |
| `apps/mind.js` | 「念头」App：念头池与各个维度的数值、念头、变化记录；开关与清空（只读，见 mind.md） |
| `mind.js` | 念头池在本机的存取（`kv.mind`）、`thought_pool` 的执行、念头整理的操作的执行、给消息 / 唤醒 / 快照用的状态 |
| `mind-agent.js` | 念头整理（默认关闭）：按会话游标增量读新消息，另外调用一次模型整理念头池（见 mind.md） |
| `apps/usage.js` | 「用量」App：今日 / 本月 / 累计的预估费用、三类用量、四类 token（只读，见 cache-and-usage.md「用量 App」） |
| `usage.js`、`pricing.js` | 用量的记账与汇总；Anthropic 官方标价与费用估算 |
| `tokens.js` | 上下文 token 的本机估算、按类别的明细与透明度页面上的文字（纯函数，不参与请求构建） |
| `apps/settings.js` | 「设置」App：API、提示词与上下文、聊天、记忆、主动消息、Notion、语音、表情包、外观、数据、关于 |
| `engine.js` | 会话与消息的持久化、请求构建 `buildRequest`、流式回合与工具循环 `runTurn`、编辑 / 删除 / 重新生成 |
| `anthropic.js` | Messages API 客户端：`streamMessage`（SSE；**本机所有模型请求都经过它，用量在这里统一入账**）、`complete`（工具型一次性调用）、`buildParams`、`listModels` |
| `context.js` | **唯一的注入点**：`buildSystem`、`buildMessages`，以及时间 / 引用 / 表情标记 |
| `tools.js` | 工具注册表 `registerTool` 与内置工具；`runTool` 返回 `{ result, meta }` |
| `memory.js` | 长期记忆、自动提取、手动总结 |
| `proactive.js` | 定时唤醒（本机）、通知、与唤醒服务的同步 `syncServer` / `pullOutbox` |
| `wake-core.js` | 唤醒的核心逻辑，**客户端与 Worker 共用同一份**（Worker 直接 import）：通知 `wakeNotice`、事件标记 `eventTag`、工具循环 `runWakeLoop`、长期记忆在 system 里的格式、时间与预约的纯函数。不能依赖 DOM / IndexedDB |
| `wake-state.js` | 唯一一条待触发的预约、每日计数 |
| `notion.js` | 把模型的 Notion 工具调用转发给唤醒服务 |
| `notion-tools.js` | Notion 工具的定义，**客户端与 Worker 共用**（Worker 直接 import 它） |
| `notion-md.js` | Notion 风格 Markdown 的解析与渲染。解析是纯函数，每个块带着它在原文里的位置 `[s, e)`；渲染直接建 DOM 节点（不用 innerHTML）；`uniqueSpan` 计算定点替换用的唯一范围 |
| `stickers.js`、`pages-stickers.js` | 表情包库及其面板 / 管理页 |
| `search.js`、`text.js` | 聊天记录搜索；`recordText` / `textRow` |
| `tts.js`、`backup.js`、`appearance.js`、`db.js`、`settings.js`、`ui.js`、`form.js`、`markdown.js`、`bus.js`、`pages-memory.js` | 如名 |

## 数据（IndexedDB `ivie`，当前版本 4）

| 表 | 内容 |
|---|---|
| `kv` | `settings`、`wake`、`wakeCount`、`pushSubscription`、`serverLink`、`outboxSeen`、`usageSeen`（最近 200 个已入账的后台唤醒 id）、`notionRead`（模型读过的 Notion 页面，不进备份）、`mind`（念头池：念头、变化记录、已应用的操作 id；进备份，见 mind.md）、`mindAgent`（念头整理的起点与最近的运行记录，不进备份）、`wallpaper`、`fontFile`、`avatarUser`、`avatarModel` |
| `conversations` | `{ id, title, createdAt, updatedAt, lastMessageAt, memCursor, preview, ctxWindow, mindAt, mindCursor }`（`mindAt`：这个会话上一次向模型提供念头池状态的时间；`mindCursor`：念头整理读到的最后一条消息的时间戳；见 mind.md；`ctxWindow`：这个会话的历史窗口与记忆列表的状态 `{ from, at, ttl, limit, memAt, memSig, sysSig, mindFrom, cross }`，见 cache-and-usage.md「历史窗口」） |
| `messages` | 见下。索引 `conv`（`[convId, ts]`）、`ts` |
| `memories`、`summaries` | 长期记忆、对话总结。记忆：`{ id, content, createdAt, updatedAt, source, convId, srcFrom? }`（`source`：`manual` / `model` / `auto`；`srcFrom`：自动提取时所依据的那批消息里最早一条的时间） |
| `msgtext` | **派生表**：只含文字的搜索索引，可由 `messages` 重建，不进备份 |
| `stickers` | 表情包（base64 的静态 PNG） |
| `usage` | Token 用量：按「日期 \| 类别 \| 模型 \| 是否长提示词 \| 首轮或续轮」累加的行，只有数字（token 与调用次数）。不进备份（见 cache-and-usage.md「用量 App」） |

消息记录的形状：

- `role: 'user'`：`content` 为 API 内容块；另有 `metaText`（时间标签）、可选的 `mindText`（念头池在这条消息发出时的状态块，见 mind.md）、可选的 `quote` + `quoteText`、`sticker` + `stickerText`、`edited` + `original`。
- `role: 'user', toolResult: true`：一组 `tool_result` 块，界面不单独显示。
- `role: 'assistant'`：`content` 原样保存（thinking 只留文字、不留签名）；`ctxEst` / `ctxImages`（这次请求的上下文在本机的估算与图片张数，记在一次响应的第一条记录上，只供透明度页面对照）；`toolMeta`（按 tool_use id 存放留给界面的信息，如发了哪张表情、读取结果的引用文字）；`stop`、`usage`、`model`、`proactive`。普通聊天里一次响应的普通文本（文字块）不放进 `content`，按顺序记在第一条记录的 `plain`（字符串数组）上，只在消息详情里显示、不发给模型（2026-12-08 起；之前的记录里普通文本在 `content` 里）。模型在一次回复里用 `send_message` 发出多条消息时，这一次响应拆成多条这样的记录（每条消息一条，内容是一个文字块；`usage` 只在第一条上，第二条起带 `part`＝第一条的 id，除最后一条外带 `more: true`），见 chat.md「普通文本不展示」与「分多条发送」。带工具调用的响应，第一条记录上另有 `calls`（这次响应的全部工具调用：`{ id, name, input, sent?, server?, invalid? }`）和可选的 `noCallback`，只供消息详情显示，见 chat.md「工具调用记录」。
- `role: 'event'`：唤醒事件，`eventText` + `wake`（`wake` 里有结果、未发送的文本 `note`、工具调用记录 `calls`、逐轮记录 `rounds`、用量 `usage`；发给模型的只有 `eventText`）。

改表结构的步骤见 `CLAUDE.md`「改代码时」。

## 请求是怎么构建的

- `buildRequest(convId, { wake, server })` → `{ body, betas }`。`wake`：唤醒回合（工具集见 wake.md「唤醒的工具循环」）；`server`：这个唤醒回合将由唤醒服务在后台执行。`body = { ...params, system?, tools?, messages }`。
- **system**（全部可关；都关掉时不发送 `system` 字段）：自定义提示词 → `<client_context>`（时区、标签说明）→ `<long_term_memory>` → `<stickers>` → `<conversation_summaries>` → `<other_conversations>`。最后是 `<notion_pages_read>`（模型读过的 Notion 页面，见 notion.md「读过的页面」；上传给唤醒服务的那份 system 不含这一块，由 Worker 自己拼）。
- **messages**：最近 N 条记录（默认 80；普通聊天的窗口跟着缓存走，实际 N ～ 2N；唤醒按条数分段前移，实际 N ～ 1.25N。见 cache-and-usage.md）→ 转成 API 消息 → 合并相邻同角色 → 修复 tool_use / tool_result 配对 → 保证以 user 开头、普通回合以 user 结尾。
- **已完成回合的 thinking 块不回传**，只在进行中的工具循环里原样保留。这是有意的取舍：这样用户可以自由编辑、删除、重新生成历史，而不会触发 API 的「历史被改动」检查。
- **较早的读取结果只保留引用**：工具可以在 `meta.stub` 里给出一行引用；`buildMessages` 对「当前回合和上一回合」之外的这类结果用它替换（`KEEP_FULL_TURNS = 2`）。目前只有 `notion_read` 使用。
- 唤醒回合、或普通回合没有任何可用工具时，历史里的工具块会被剔除（`stripTools`）；请求未启用 fallback 时剔除 `fallback` 块。
- 参数：`anthropic-version: 2026-10-21`，默认模型 `claude-opus-5-5`，`max_tokens` 默认 64000（按模型上限裁剪），顶层 `cache_control` 自动缓存（另有显式断点，见 cache-and-usage.md「提示缓存」）；对支持的模型默认带 `fallbacks: "default"` + beta `server-side-fallback-2026-07-01`。不发送 `temperature` 等采样参数（该版本会 400）。

## 内置工具

定义在 `js/tools.js`（Notion 的在 `js/notion-tools.js`），清单和作用见 README「内置工具」，这里不重复。注册时的标记：`wake: false`（唤醒回合不提供，目前只有 `cancel_wake`）、`background`（唤醒服务在后台也能执行）、`output`（输出型工具：`send_message`、`send_sticker`）、`chatDescription`（聊天回合里用的另一段描述）。新增工具默认不进入后台唤醒，除非 Worker 实现了它并加上 `background`。

## 开源库的评估结论（许可证均与 AGPL-3.0 兼容）

- 已采用：`@notionhq/client`（MIT）。
- 评估后**不采用**：`marked`（MIT）+ `DOMPurify`（MPL-2.0 或 Apache-2.0）。原因见 notion.md「Notion App」的「渲染方案」。
- 不采用：图片压缩库（canvas 够用）、MiniSearch / Fuse.js（中文不如子串匹配）、`web-push`（依赖 Node 模块，Workers 上不可用）、`notion-to-md`（官方已有 Markdown 接口）。
