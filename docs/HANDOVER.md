# ivie 开发交接文档

> 写于 2026-11-28，之后随每个 PR 更新。当前对应：5.1（Notion App，PR #7 已合并）、5.2–5.4（唤醒的工具循环、唤醒里的表情、记忆延迟写回，见第 3 节）、5.10（「用量」App）、5.11（隐私审查后的修复）、5.12（聊天的 1 小时缓存开关）、5.13（历史窗口跟着缓存走）。
> 读完本文和代码后应当可以直接继续开发，不需要用户重新说明需求。
> 本文不包含任何密钥的值。

---

## 1. 项目是什么

ivie 是一个**极简、可扩展的 LLM 通讯客户端**：为模型提供通讯能力与工具环境，而不是角色扮演平台。

它由本仓库此前的「Miya 小手机」（约 7MB 的角色扮演向代码）**整体重写**而来。旧代码已全部删除，一行未保留（git 历史里可查，提交 `f900022` 及之前）。

### 设计原则（用户明确提出，不要违背）

1. **提供能力，不规定行为。** 不预设人格、身份、关系或情感；不模拟人类生活。
2. **没有隐藏提示词。** 自定义 System Prompt 默认为空。客户端注入的内容全部是客观信息，且用户能在「设置 → 提示词与上下文 → 透明度」里看到实际发送的内容。
3. **不规定模型的输出格式。** 模型要做的事（发表情、预约唤醒、写随笔）一律通过**原生 Tool Use**，绝不靠「请用某某前缀」这类回复格式约定。
4. **工具描述只说明能力**，不说何时该用、该写什么。
5. **主动消息不强制发送，也不诱导沉默。** 措辞要对称，把决定权交给模型。
6. **本地优先。** 私人数据默认只在本机浏览器；必须经过服务端的，说清范围并最小化。
7. **密钥不进仓库、不进聊天、不进日志。**
8. **以最短时间得到可用版本，不过度工程化。** 但要如实说明哪些没验证过。

### 用户的工作方式

- 用户主要在 **iPhone** 上操作（无法在 Cloudflare 的代码编辑器里粘贴代码），用中文交流。
- 流程固定为：**开发分支 → PR → 用户自己合并**。不要直接改 `main`，不要自动合并（用户明确说「可以合并」时才合并）。
- 用户要求「先评估」时，只评估不改代码；评估时要指出需要用户决定的点。
- 开发前**参考成熟的开源实现，确认许可证和适配性**，避免重复造轮子（本项目是 AGPL-3.0）。
- 汇报时要明确区分：已验证 / 未验证 / 已知问题。出了意外要主动说明。

---

## 2. 架构

### 2.1 总览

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

### 2.2 客户端模块（`js/`）

| 文件 | 职责 |
|---|---|
| `main.js` | 入口：加载设置、外观、表情包，渲染主页，启动后台模块。**新 App 在这里 import** |
| `apps.js` | App 注册表 `registerApp({ id, name, icon, open })` |
| `apps/chat.js` | 「聊天」App：会话列表、聊天室、搜索页 |
| `apps/notion.js` | 「Notion」App：列表、按标题搜索、阅读、定点编辑、追加、新建、改标题、移入回收站 |
| `apps/usage.js` | 「用量」App：今日 / 本月 / 累计的预估费用、三类用量、四类 token（只读，见 5.10） |
| `usage.js`、`pricing.js` | 用量的记账与汇总；Anthropic 官方标价与费用估算 |
| `apps/settings.js` | 「设置」App：API、提示词与上下文、记忆、主动消息、Notion、语音、表情包、外观、数据、关于 |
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

### 2.3 数据（IndexedDB `ivie`，当前版本 4）

| 表 | 内容 |
|---|---|
| `kv` | `settings`、`wake`、`wakeCount`、`pushSubscription`、`serverLink`、`outboxSeen`、`usageSeen`（最近 200 个已入账的后台唤醒 id）、`notionRead`（模型读过的 Notion 页面，不进备份）、`wallpaper`、`fontFile`、`avatarUser`、`avatarModel` |
| `conversations` | `{ id, title, createdAt, updatedAt, lastMessageAt, memCursor, preview, ctxWindow }`（`ctxWindow`：这个会话的历史窗口状态，见 5.13） |
| `messages` | 见下。索引 `conv`（`[convId, ts]`）、`ts` |
| `memories`、`summaries` | 长期记忆、对话总结 |
| `msgtext` | **派生表**：只含文字的搜索索引，可由 `messages` 重建，不进备份 |
| `stickers` | 表情包（base64 的静态 PNG） |
| `usage` | Token 用量：按「日期 \| 类别 \| 模型 \| 是否长提示词」累加的行，只有数字。不进备份（见 5.10） |

消息记录的形状：

- `role: 'user'`：`content` 为 API 内容块；另有 `metaText`（时间标签）、可选的 `quote` + `quoteText`、`sticker` + `stickerText`、`edited` + `original`。
- `role: 'user', toolResult: true`：一组 `tool_result` 块，界面不单独显示。
- `role: 'assistant'`：`content` 原样保存（thinking 只留文字、不留签名）；`toolMeta`（按 tool_use id 存放留给界面的信息，如发了哪张表情、读取结果的引用文字）；`stop`、`usage`、`model`、`proactive`。
- `role: 'event'`：唤醒事件，`eventText` + `wake`。

改表结构时：递增 `db.js` 的 `DB_VERSION`，在 `onupgradeneeded` 里用 `contains` 判断后创建；备份导入导出（`backup.js`）和 `STORES` 要同步。

### 2.4 请求是怎么构建的

- `buildRequest(convId, { wake, server })` → `{ body, betas }`。`wake`：唤醒回合（工具集见 5.2）；`server`：这个唤醒回合将由唤醒服务在后台执行。`body = { ...params, system?, tools?, messages }`。
- **system**（全部可关；都关掉时不发送 `system` 字段）：自定义提示词 → `<client_context>`（时区、标签说明）→ `<long_term_memory>` → `<stickers>` → `<conversation_summaries>` → `<other_conversations>`。最后是 `<notion_pages_read>`（模型读过的 Notion 页面，见 5.5；上传给唤醒服务的那份 system 不含这一块，由 Worker 自己拼）。
- **messages**：最近 N 条记录（默认 80；超过后窗口分段前移，实际 N ～ 1.25N，见 5.9）→ 转成 API 消息 → 合并相邻同角色 → 修复 tool_use / tool_result 配对 → 保证以 user 开头、普通回合以 user 结尾。
- **已完成回合的 thinking 块不回传**，只在进行中的工具循环里原样保留。这是有意的取舍：这样用户可以自由编辑、删除、重新生成历史，而不会触发 API 的「历史被改动」检查。
- **较早的读取结果只保留引用**：工具可以在 `meta.stub` 里给出一行引用；`buildMessages` 对「当前回合和上一回合」之外的这类结果用它替换（`KEEP_FULL_TURNS = 2`）。目前只有 `notion_read` 使用。
- 唤醒回合、或普通回合没有任何可用工具时，历史里的工具块会被剔除（`stripTools`）；请求未启用 fallback 时剔除 `fallback` 块。
- 参数：`anthropic-version: 2026-10-21`，默认模型 `claude-opus-5-5`，`max_tokens` 默认 64000（按模型上限裁剪），顶层 `cache_control` 自动缓存（另有显式断点，见 5.9）；对支持的模型默认带 `fallbacks: "default"` + beta `server-side-fallback-2026-07-01`。不发送 `temperature` 等采样参数（该版本会 400）。

### 2.5 内置工具

`save_memory`、`search_history`、`read_history`、`schedule_wake`、`cancel_wake`、`read_wake_log`、`send_sticker`、`view_sticker`、`notion_list`、`notion_search`、`notion_read`、`notion_create`、`notion_append`、`notion_edit`、`notion_delete`（默认不提供）、`send_message`（仅唤醒回合；唤醒回合同时提供其余已启用的工具，见 5.2）、可选的服务端 `web_search`。

### 2.6 唤醒服务（`server/`）

- KV 里一个键 `state`，内容用 `AUTH_TOKEN` 派生的密钥做 AES-GCM 加密：`{ vapid, snapshot, outbox, daily, origin, notion, last, epoch }`（`notion` 里是范围 `root` 和模型的删除权限 `allowDelete`；`epoch` 见 5.11）。另有只含时间戳的 `lock` 键。
- 第三个键 `wakelog`：后台唤醒的完整日志（同样加密，最多 20 次 / 约 10 万字符）。**不放进 `state`**：Cron 每分钟都要解密整个 `state`，免费版只有 10ms CPU，日志（含读到的 Notion 原文）不能拖在里面。只在唤醒收尾、`GET /outbox`、模型调用 `read_wake_log` 时读它。
- 接口（除 `GET /` 外都要 `Authorization: Bearer <AUTH_TOKEN>`）：`/status`、`PUT /state`、`/outbox`、`/ack`、`/run`、`/test-push`、`DELETE /state`、`/notion/status`、`/notion/root`、`/notion/tool`、`/notion/permissions`、`/notion/trash`。
- Cron 每分钟：到点 → `runWakeLoop`（最多 6 轮模型调用，非流式）→ 执行工具（Notion、`save_memory`、`send_sticker`）→ 结果压平写入 outbox 和快照 → 有消息或表情时 Web Push。
- Anthropic 的地址只取自 Worker 自己的配置，客户端无法指定。API Key 不从客户端上传。
- Web Push（RFC 8291 / 8292）是自己用 WebCrypto 实现的，测试里用独立的 `node:crypto` 实现验证过。

### 2.7 Notion

- **实际结构**：集成能访问的是**一个数据库**（数据源，图标 🗝️）和它的条目，目前 4 篇随笔；数据库只有一个标题属性。用户口中的「🗝️ 页面及其子页面」在 API 里就是这个数据库及其条目。
- 代码把它抽象为「根」：`{ kind: 'data_source' | 'page', id, title, icon, titleProp }`，保存在 Worker 的 `state.notion.root`。只有一个候选时自动采用；多个时需要用户在「设置 → Notion」里选。
- `pageInScope` 对每次读写沿上级逐层校验是否在根之内。
- 读写走 Notion 的 **Markdown 接口**（`markdown_version: 'v2'`，API 版本 `2026-03-11`）。
- `/notion/tool` 的 `raw: true` 会附带页面对象（`page` / `pages`）、全文（`markdown`）、列表的续页标记（`next`）和范围信息（`root: { kind, title, icon }`），**供 Notion App 界面使用**；给模型的结果里没有这些字段。

**已对真实 API 实测的行为**（写代码时以此为准，`tests/fake-notion.mjs` 也是照这些写的）：

- 读回的 Markdown：粗体、斜体、行内代码是 `<b>`、`<i>`、`<code>`；空段落是 `<p />`；标题、列表、引用、`---`、代码块（语言名会被规范化，如 `js` → `javascript`）、`[文字](链接)` 是常规 Markdown。
- 新建时，正文**开头的一级标题会被吞掉**。处理：与页面标题不同时在前面垫 `<empty-block/>`（读回为 `<p />`）；相同则不处理。
- `update_content` 找不到原文 / 出现多次 → 400 `validation_error`，消息以 `No matches found` / `Multiple matches found` 开头。
- 按标题搜索有**索引延迟**（刚建的页面搜不到）；数据库查询是即时的。
- 搜索结果会包含数据库**模板**，所以列条目用 `dataSources.query`。
- 官方搜索**只匹配标题**，没有全文检索。
- `in_trash: true` 即移入回收站；之后读取返回的页面对象 `in_trash` 为 true。

---

## 3. 已完成的功能与测试状态

| PR | 内容 | 状态 |
|---|---|---|
| #1 | 重写：主页、聊天、Tool Use、时间感知、记忆、主动消息、TTS、外观、备份；唤醒服务 | 已合并 |
| #2 | 唤醒服务的 GitHub Actions 自动部署 | 已合并，已部署 |
| #3 | 消息编辑、引用回复、聊天记录搜索；唤醒通知调整 | 已合并 |
| #4 | 表情包库（用户与模型都可用，模型经 `send_sticker`） | 已合并 |
| #5 | Notion：Worker 代理 + 聊天里的工具 + 设置页 | 已合并，已部署 |
| #6 | 交接文档；「检查线上服务」工作流 | 已合并 |
| #7 | Notion App 界面（5.1） | 已合并，已部署；用户在真机上试用，没有发现问题 |
| #8 | 唤醒的多步工具循环（5.2）、唤醒里的表情（5.3）、记忆延迟写回（5.4） | 已合并，已部署 |
| #9 | 读过的 Notion 页面进入之后的上下文（5.5） | 已合并，已部署 |
| #10 | 唤醒日志与 `read_wake_log`（5.6） | 已合并，已部署 |
| #11 | 自动唤醒排不上的排查与修复（5.7）；Token 用量（5.8） | 已合并，已部署 |
| #12 | 版本号与更新提示、预约变动记录、启动时兜底（5.7 续） | 已合并，已部署。合并后用户确认两端都是构建 10，自动唤醒在真机上恢复：到点由唤醒服务自动执行（线上检查确认） |
| #13 | 提示缓存：窗口分段前移、显式断点（5.9） | 已合并 |
| #14 | 「用量」App（5.10） | 已合并，已触发唤醒服务部署 |
| #15 | 隐私审查后的修复（5.11） | 已合并，已触发唤醒服务部署 |
| #16 | 聊天的 1 小时缓存开关（5.12） | 已合并 |
| #17 | 历史窗口跟着缓存走；1 小时缓存的用量不低估（5.13） | 见 PR 状态。改了 `js/wake-core.js`（`usageEntry` 多一个参数），**合并后会触发唤醒服务部署**；唤醒服务的行为没有变化 |

**自动化测试**（`npm ci && npm test`）：单元 15 项、唤醒服务 37 项、端到端 64 项，全部通过。

- `tests/servers.mjs`：静态服务(8080) + 会校验请求格式的模拟 Anthropic(8081) + 在 Node 里跑的 Worker(8082，带模拟 Notion)。
- `tests/e2e.cjs`：Playwright 驱动 iPhone 尺寸的 Chromium。需要环境里有全局可用的 Playwright。
- 模拟 Anthropic 根据用户消息里的关键词决定回复（见 `plan()`），新增场景时在那里加分支。

**对真实环境的验证**：

| 项 | 状态 |
|---|---|
| 真机 iPhone 上的系统推送 | **用户已确认成功** |
| 唤醒服务部署到 Cloudflare、口令与 Key 生效 | 已确认（部署日志） |
| Notion 模块对真实 API（范围、读、写、权限） | 已确认：`main` 上的「验证 Notion 连接」工作流通过 |
| 线上 Worker → Notion 的整条链路 | 已确认：「检查线上服务」工作流通过（见第 9 节） |
| Worker 在真实的 Workers 运行时里加载与运行 | 已在本地 `wrangler dev` 下确认 |
| **真实 Anthropic API** | **未验证**。从未用真 Key 跑过；请求形状按文档编写 |
| 真实模型使用表情 / Notion / 唤醒工具的实际效果 | 未验证 |
| 真机上的界面细节（键盘、引用条、搜索、表情面板、备份分享面板） | 未验证 |
| Notion App 对真实 Notion 的读写、真实页面的渲染效果 | 用户已在真机上试用，没有发现问题（重复文字的定点替换、清空一段是否试到不确定） |
| 唤醒的工具循环（本机与后台）对真实 Anthropic API、真实 Notion | **未验证**，只有模拟测试（见 5.2 的「未验证」） |
| Notion 范围为「页面 + 子页面」的路径 | 只有模拟测试 |

---

## 4. 已确认的用户需求与设计决策

### 界面与结构
- 主页只放 App 图标：「聊天」「Notion」「用量」「设置」。
- 不要杂志布局、小组件、复杂装饰。
- 支持自定义壁纸、头像、字体、聊天气泡。

### 聊天
- 表情包：**只支持静态图片**（动图取第一帧）。模型通过工具发送，不用回复格式。
- 消息编辑：只改正文，保留原始内容；用户消息可「保存并重新生成」。
- 引用回复：模型看到 `<quote>` 标记。
- 聊天记录搜索：关键词子串匹配（对中文比分词库好）。
- **撤回**：未做，也没有被要求恢复（原版是模拟微信，与理念冲突）。

### 主动消息
- 模型自己预约；不发消息也可以预约下一次。
- 唤醒通知已按用户要求检查并调整为中立措辞，且说明「不预约的后果」。**改这段文字时保持对称，不要加入任何倾向。**

### Notion（用户的原话整理）
1. 采用通用页面结构，但**目前只接入 🗝️ 及其下级**，不访问其他页面。
2. 模型可以自主**阅读、新建、追加、编辑**；🗝️ 下**现有的随笔也视为模型自己的内容**，同样可以追加和编辑。**删除权限默认关闭。**
3. ~~较早的读取结果只保留页面引用，需要时重新读取~~ → **2026-11-28 用户改变了这一条**：需要记忆连续性，模型读过的 Notion 内容要自动进入后续对话、新会话和唤醒的上下文，不必反复读取；是否再次查阅由模型自己决定。实现见 5.5。（对话记录里较早的读取结果仍然只留引用，原文改由 system 的 `<notion_pages_read>` 提供。）
4. 没读过的随笔不自动放进上下文，按需读取。（读过的见上一条。）
5. **保留原文和第一人称表达，不自动总结或改写。**
6. **Notion 是唯一权威来源**，不另建数据库。（读过的页面在本机和唤醒服务各有一份副本，只是「模型当时读到的样子」，每页标着时间；用户已接受唤醒服务加密保存这些原文。）
7. 通过现有的 Cloudflare Worker 代理，**密钥只在服务端**。
8. **正常聊天和后台唤醒时都要能调用 Notion 工具。**（都已完成，见 5.2。）
9. 要能在 ivie 内**浏览、阅读、编辑**已授权的页面。（已完成：Notion App，见 5.1。）

### 记忆
- 后台唤醒时的长期记忆同步：采用**延迟写回**方案（已实现，见 5.4）。

### 开源库的评估结论（许可证均与 AGPL-3.0 兼容）
- 已采用：`@notionhq/client`（MIT）。
- 评估后**不采用**：`marked`（MIT）+ `DOMPurify`（MPL-2.0 或 Apache-2.0）。原因见 5.1 的「渲染方案」。
- 不采用：图片压缩库（canvas 够用）、MiniSearch / Fuse.js（中文不如子串匹配）、`web-push`（依赖 Node 模块，Workers 上不可用）、`notion-to-md`（官方已有 Markdown 接口）。

---

## 5. 尚未完成的工作

5.1–5.13 都已完成（5.7 的根因尚未确认，见该节），下面保留的是做法、取舍和没有验证的部分。接下来没有排定的工作，见本节末尾的「其他未做的」。

### 5.1 Notion App 界面（阶段三·中）——已完成

主屏幕的第三个 App（`js/apps/notion.js` + `js/notion-md.js`）。用户自己的操作，不经过模型，不受「设置 → Notion」里两个开关的影响。

**做了什么**：
- 列表（`notion_list`，每页 50，「加载更多」用 `next`）、下拉刷新、按标题搜索（`notion_search`）、新建（`notion_create`，标题和正文都必填——服务端不接受空正文）。
- 阅读：`notion_read`（raw，`limit: 200000`）取全文后渲染。
- 编辑是**定点替换**：点一段 → 编辑器里是这一段的原文 → `notion_edit`，`old_text` 为这一段的原文。原文在页面里不唯一时，`uniqueSpan` 按行向两侧扩展到唯一，扩进来的相邻行原样写回。清空内容保存 = 删除这一段（先确认）。
- 原文对不上（页面在别处被改过）时不保存：提示并重新读取。
- 末尾追加、改标题（点标题或菜单）、在 Notion 中打开（`page.url`）、移入回收站（显式传 `allowDelete: true`，先确认）。
- 未填写唤醒服务时给出说明并可直达「设置 → Notion」（`getApp('settings').open('notion')`）；读取失败时显示服务端的说明和「重试」。
- 正文不缓存；每次写入后重新读取这一页，并通过 `notion-changed` 事件刷新列表。

**渲染方案（评估结论）**：没有采用 `marked` + `DOMPurify`，而是写了专用的 `js/notion-md.js`。理由：
1. Notion 返回的不是普通 Markdown，而是 CommonMark + 一套自有标签（`<callout>`、`<toggle>`、`<mention … />`、`<page>` 等）。自闭合的自定义标签交给 HTML 解析器会把后面的内容全部吞进去，容器标签会被拆成几段，无论如何都要先自己预处理。
2. 定点编辑需要每一段在**原文里的精确位置**，包括容器里的子块；这正是要自己解析的部分。
3. 直接构建 DOM 节点、不经过 innerHTML，就不需要清洗器；也保住了「无构建步骤、无运行时依赖」。
代价是只覆盖常见语法；认不出的一律按原文显示。格式依据：交接文档 2.7 的实测结果，加上 Notion 官方连接器自带的格式说明（`notion://docs/notion-flavored-markdown-spec`，开发环境里读得到；`developers.notion.com` 被网络策略拦住，读不到）。

**未验证 / 已知的局限**（都只有模拟测试）：
- 真实 Notion 对「跨多行的 `old_text`」（重复文字时才会用到）和「`new_text` 为空」的处理。
- 真实页面的渲染效果：公开 API 的 `markdown_version: 'v2'` 与连接器的格式说明是否完全一致没有核实；嵌套块的缩进方式也没有实测。出现偏差时的表现是「按原文显示」，不会丢内容。
- 图片、文件等媒体只显示占位；行内公式（`$…$`）按原文显示（避免把金额误判为公式）。
- 子页面（`<page url>`）可以点开，但只在根为页面、且子页面在范围内时才读得到。
- 真机上的键盘、下拉手势、文字选择与点按之间的手感。

### 5.2 唤醒的多步工具循环（阶段三·下）——已完成

唤醒不再是单次调用，而是一个有步数上限的工具循环；本机唤醒（`js/proactive.js` 的 `runWake`）和后台唤醒（`server/worker.js` 的 `runDue`）共用 `js/wake-core.js` 的 `runWakeLoop`。

**循环**：
- 最多 6 轮模型调用（`WAKE_MAX_STEPS`），每轮可以用多个工具；最后一轮的工具仍会执行，只是模型看不到结果。这个上限写在唤醒通知里（客观信息，模型需要它来安排步骤）。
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

**通知措辞**：`wakeNotice` 的最后一句现在是「可用的操作：send_message …；schedule_wake …（；send_sticker 向用户发送一张表情）（；其余工具（名称列表）与普通对话中相同）。本回合最多 6 轮：…。是否使用、如何使用由你决定。」其余工具只列名称，不说何时该用。改这段时保持对称；单元测试里有一份禁用词清单。实际文字可在「设置 → 提示词与上下文 → 透明度 → 查看定时唤醒时发送的通知与 tools」看到。

**顺手清理**：`worker.js` 里那份重复的核心代码和校验两份一致的测试都已删除，Worker 直接 `import '../js/wake-core.js'`（已用 `wrangler deploy --dry-run` 确认可以打包）。

**未验证**（都只有模拟测试）：
- 真实 Anthropic API 下的工具循环：非流式响应里的 thinking 块原样回传是否被接受、历史里没有工具块而本回合有工具时的行为。
- 免费版 Workers 的 10ms CPU 和 50 个子请求在多轮循环下是否够用。10 次 Notion 操作的上限是估算的。
- 真实模型在唤醒时使用这些工具的实际表现。

### 5.3 唤醒回合里的表情包——已完成

- 唤醒回合的 system 现在包含 `<stickers>`；上传给唤醒服务的那份不提 `view_sticker`（`buildSystem(conv, { server })`），也不列 `<other_conversations>`（后台没有 `read_history`）。
- Worker 没有图片，只有名称清单（`config.stickers`，随快照上传），核对名称后把 `{ type: 'sticker', name, id }` 放进 outbox 条目的 `outputs`。
- 客户端 `recordWake` 为每张表情写一对记录：带 `tool_use: send_sticker` 的助手消息（`toolMeta` 里记 `stickerId`）+ 对应的 `tool_result`，与聊天里发表情的记录形状相同。
- 推送正文：文字原样，表情写「[表情]」，按发出的顺序。
- outbox 条目同时保留旧的 `texts` 字段；客户端优先读 `outputs`。

### 5.4 长期记忆的延迟写回——已完成

- Worker 在循环里接受 `save_memory`：内容放进 outbox 条目的 `memories`，并按客户端的格式（`wake-core.js` 的 `memoryLine` / `appendMemory`）追加到快照 system 的 `<long_term_memory>` 里，之后的唤醒就能看到。返回给模型的 id 是 `m_<outbox id>_<序号>`。
- 手机 `pullOutbox` 时用同一个 id 写入本机 `memories` 表（幂等），然后触发重新同步。记忆仍以手机本地为准。
- 补上了原有的缺口：`initProactive` 监听 `memories-changed`、`summaries-changed`、`stickers-changed`，在设置里改动后会同步到 Worker。

### 5.5 读过的 Notion 页面进入之后的上下文——已完成

**需求**（用户原话整理）：需要记忆连续性。让模型读过的 Notion 内容自动进入后续对话、新会话和唤醒的上下文，不必反复读取；是否再次查阅由模型自己决定。其他记忆机制和唤醒逻辑不动。连续的后台唤醒之间要能直接继承，不依赖打开 App。

**做法**：
- 规则是 `js/wake-core.js` 里的纯函数，客户端与 Worker 共用：`applyNotionResult`（按工具结果更新）、`refreshNotionRead`（Notion App 打开页面时刷新）、`mergeNotionRead`（两侧合并，同一页以 `at` 较新的为准）、`pruneNotionRead`（长度上限）、`notionReadBlock`（system 里的块）。
- 条目：`{ id, title, edited, at, text, total, dropped? }`。`text` 是页面开头已读到的部分；`text.length < total` 表示没读完。
- **客户端**：`js/notion.js` 的工具 handler 以 raw 方式调用 Worker，成功后更新 `kv.notionRead`（排队执行，避免同一回合里并发覆盖）。`buildSystem` 把块放在 system 的**最后**。条件 `notionReadOn`：开关 `context.notionRead` + Notion 工具已启用 + 唤醒服务已填写。
- **Worker**：快照里多了 `notionRead: { cap, pages }`（上传的 system 不含这一块）。唤醒时用 `withNotionRead` 拼在 system 最后；循环里的 Notion 工具结果同样经 `applyNotionResult` 更新；变化的条目写进 outbox 条目的 `pages` / `pagesRemoved`，并合并进快照——所以下一次后台唤醒直接带上。`PUT /state` 时把尚未取回的 outbox 里的变化重新合并进新快照。
- 手机 `pullOutbox` 时合并进本机，然后重新同步。
- `/notion/tool` 的 raw 结果新增：读取返回 `range`（这次给模型的是全文的哪一段）；追加 / 修改 / 新建返回写入后的 `markdown`（更新接口的响应里自带，没有时才多读一次；新建固定多读一次）；改标题返回改名后的页面对象。

**规则上的几个决定**（用户确认）：
- 只保存模型实际读到的部分；长页面没读完时标 `read_chars` / `total_chars`。从中间开始读、而开头不在副本里时不保存。
- 模型新建的页面视为读过。追加 / 修改只更新已有的副本，没读过的页面不因写入而加入。
- 合计上限默认 2 万字符（`context.notionReadChars`）；超出时最久没读的整页只留标题引用（最多 30 条）。
- 读取时发现页面在回收站 / 不存在 → 移除副本；`notion_delete`、用户在 App 里删除 → 移除。

**措辞**：块的说明只陈述事实（是什么、是什么时候的内容、之后可能有变化、`notion_read` 可以读取当前内容），不说该不该重读；测试里有禁用词检查。`notion_read` 的工具描述去掉了「较早的读取结果只保留引用」；对话记录里的引用行改成了「读取结果不在对话记录中重复保留」（此前的措辞带有「需要时请重新读取」）。已经存在本地记录里的旧引用行不会变。

**没有动的**：唤醒的循环、其他记忆机制、`KEEP_FULL_TURNS = 2`（所以刚读过的页面在接下来一个回合里会同时出现在工具结果和 system 里，重复一次）。

**未验证 / 已知的局限**：
- Notion 更新接口的真实响应里是否带回全文没有实测（模拟的 Notion 会带回）。不带回时会自动多读一次，功能不受影响，只是后台多用一个子请求。
- 费用：这些原文出现在每一次请求里，包括每次唤醒的每一轮。实际影响要上线后看。
- 在 Notion 里直接修改的页面，副本不会自动更新。
- 后台唤醒读到的页面，在手机取回之前只存在于唤醒服务；关闭主动消息（`DELETE /state`）会连同还没取回的一起清掉。

### 5.6 唤醒日志与 `read_wake_log`——已完成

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

### 5.7 自动唤醒排不上——已修复若干处，**根因尚未在真机上确认**

**现象**（2026-11-29，用户真机）：只能手动唤醒。把「默认唤醒间隔」设成 5 分钟、发过消息、手动唤醒过之后，「下一次唤醒」仍然显示「无」。

**已查实的事实**（「检查线上服务」工作流）：
- 服务端没有待触发的预约；今日唤醒次数只随手动唤醒增加。
- Cron 每分钟都在触发（按小时的调用次数每小时不少于 60），全部成功、0 次出错，CPU 中位 1.2 ms、P99 5–7 ms。**服务端的调度与执行是正常的，问题在「预约没有排上或没有留住」。**
- 本地（Chromium + 模拟服务）按同样的步骤无法复现：预约会排上、同步到服务端、手动唤醒后仍在。

**两个无法在开发环境证实的怀疑，都做了修复**：
1. **设置值没有存进去。** 设置项在输入框 `change`（失去焦点）时保存。iOS 的数字键盘没有回车键，点「返回」也不会让输入框失去焦点。→ `ui.js` 的 `removeTop` 在关闭页面前主动让页面内的输入框失去焦点。（Chromium 里移除元素本来就会触发 `change`，所以测试环境里看不到这个问题；WebKit 的行为没有实测。）
2. **预约被服务端的旧状态覆盖。** 原来的规则是「服务端的预约状态为准」，而 KV 是最终一致的，且手动唤醒是「先 PUT、1.2 秒后 POST /run」。→
   - `POST /run` 现在随请求带上最新的上下文，Worker 直接使用并在收尾时写回，不再依赖读回刚写入的内容。
   - 快照带 `rev`（手机时钟的上传时间）。手机对账时，本机预约的 `setAt > rev` 说明服务端还没见过它：保留本机的，稍后上传。从服务端取回的预约带 `fromServer` 标记，不参与这个判断。
   - 取回结果时先对账预约、再写入记录，结束后安排一次同步（修掉了原来「记录写到一半触发同步、把预约清掉」的窗口）。

**另外修了**：改「默认唤醒间隔」或开关后立即排上 / 撤掉默认预约（`refreshDefault`），不必等下一次对话结束。模型自己的预约不动。

**诊断手段**（下次直接看这些）：
- `GET /status` 多了 `config`（服务端实际收到的默认间隔等）、`syncedAt`、`last`（最近一次定时处理的结论）。
- 「检查线上服务」工作流会打印这些，以及尚未取回的结果概要、Cron、按小时的调用次数。
- App 里「设置 → 主动消息 → 检查服务状态」也显示服务端的预约和收到的默认间隔。

**PR #11 合并后的进展**（同日）：
- 用户确认「默认唤醒间隔」仍是 5，线上检查也显示服务端收到的是 5 → **怀疑 1（设置没存进去）排除**。
- 服务端已是新版本；但用户贴出的「检查服务状态」是旧格式 → **手机上运行的还是旧版客户端**，PR #11 的修复还没有在真机上跑过。根因仍未确认。
- 由此暴露的问题：装到主屏幕的 PWA 会一直用已经载入的代码，App 里也看不出自己的版本。PR #12 补上：
  - `js/version.js` 的 `BUILD`（与 `sw.js` 的缓存名同步递增，单元测试检查）。「关于」和「检查服务状态」显示本机与唤醒服务各自的构建号（Worker 的 `/status.build` 是它上次部署时的 `BUILD`；`js/version.js` **不在**部署触发路径里，所以它表示「唤醒服务对应哪一次发布」）。
  - `js/update.js`：启动和回到前台时查线上的构建号，不同则在屏幕顶部显示「更新」按钮；「关于」里也可以手动检查。更新 = 换 Service Worker、清离线缓存、重新载入。
  - `sw.js` 取文件时用 `cache: 'no-cache'`，每次向服务器确认，避免发布后载入新旧混杂的代码（GitHub Pages 的文件默认可被浏览器缓存 10 分钟）。
  - **预约变动记录**（`kv.wakeTrail`，最近 20 条，只有时间、来源、原因）：`setWake` / `putWake` / `clearWake` 都带原因。显示在「检查服务状态」里。**下次再出现「预约不见了」，先看这里。**
  - 启动时：先对账（本机没有预约而服务端有 → 取回），仍然没有且默认间隔 > 0 → 排上。

**仍然存在的隐患**：Cron 唤醒收尾时「重新读取 → 合并 → 写回」，读到的可能是最多 60 秒前的旧状态，会覆盖这期间手机刚上传的内容（下一次同步恢复）。彻底解决要换成 Durable Object。

### 5.8 Token 用量——已完成

- `wake-core.js`：`addUsage`（把 API 返回的 `usage` 原样累加：`input_tokens`、`output_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`，另记调用次数）、`usageText`。
- 聊天：每条助手记录本来就存着那一次调用的 `usage`。消息详情显示它；所在回合（上一条用户消息 / 事件到下一条之间）有多次调用时另给合计（`chat.js` 的 `usageLines`）。
- 唤醒：`runWakeLoop` 逐轮累加，存在事件记录的 `wake.usage`；后台唤醒放在 outbox 条目的 `usage` 里随结果取回。事件详情显示合计。
- 没有费用换算、统计页面和设置项。没有暴露给模型。

### 5.9 提示缓存——已完成

**现象**：连续聊天时 `cache_read_input_tokens` 始终为 0，`cache_creation_input_tokens` 每轮上万。

**原因**（对比相邻两轮的请求体得到）：
1. **滑动窗口。** 会话记录超过 `maxMessages`（80）之后，`buildMessages` 每轮丢掉最早的一条，`messages[0]` 每轮都变。缓存按前缀匹配（工具定义 → system → messages），开头一变全部失效。
2. **只有末尾一个断点。** 只用了顶层的自动缓存，工具定义和 system 的位置上没有缓存条目，所以 messages 失效时它们也读不到。
3. 未满 80 条的短对话里前缀是稳定的（工具定义、system、此前的全部消息逐字相同）。时间标签在消息创建时生成并保存，不是原因。

**改动**（都不减少上下文）：
- `buildMessages` 的窗口分段前移（`steady`，默认开）：每攒够上限的四分之一才整体前移一次，实际携带 N ～ 1.25N 条。上传给唤醒服务的快照不用（`steady: false`）。
- 显式断点：最后一个自定义工具定义；system 改成至多两个文字块各带断点（`buildSystemBlocks`：前一块是其余全部，后一块是 `<notion_pages_read>`）。文字与原来的 system 逐字相同（第二块以 `\n\n` 开头）。加上顶层自动断点，一共至多 4 个，正好是上限。
- 上传给唤醒服务的那份仍然是字符串 system、没有显式断点（Worker 要改写它）。
- 记忆提取、总结这类一次性调用不再带 `cache_control`（写了没人读，只多付写入费）。
- 读取请求里的 system 用 `systemText()`（它可能是数组）。测试里 `reqs()` 会把它还原成字符串放在 `body.system`，原样在 `body.systemBlocks`。

**仍然会让缓存失效的情况**（没有处理，各有取舍，改之前先问用户）：
- 两轮之间超过 5 分钟（默认 TTL）。可以改成 1 小时 TTL，但写入价格是 2 倍，只有「隔 5～60 分钟才回复」的用法才划算。
- `<notion_pages_read>` 在 system 里：模型每次读取或写入 Notion 页面都会更新它（`as_of` 也会变，即使内容没变），之后的 messages 全部重写。
- 记忆保存、表情包变化：system 的前一块变了，之后全部重写（工具定义仍可读）。
- 较早的 `notion_read` / `read_wake_log` 结果在第三个回合换成引用行：从那条结果往后重写。
- 已完成回合的 thinking 块不回传：只影响带工具调用的回合里循环内写下的缓存，下一回合从该回合的第一个请求处续上。
- 唤醒请求与聊天请求的工具集不同，互相不共用缓存；每次唤醒的第一轮是全量写入，同一次唤醒的后续轮次可以读取。

**图片**：`view_sticker` 返回的图片、用户发的表情和照片，都保存在记录里，在窗口内的每一次请求里都会带上（没有像 Notion 读取结果那样换成引用）。内容不变，所以可以被缓存，不是缓存失效的原因。表情最大 320px，约一百多 token；用户发的照片最大 1568px，一张可达一千多 token。

**未验证**：真实 API 下的命中情况——只对比了请求体的前缀是否稳定，开发环境的模拟 API 不模拟缓存。system 文字块之间 API 是否额外插入分隔也没有核实。

### 5.10 「用量」App——已完成

**需求**（用户原话整理）：桌面上独立的「用量」App。今日 / 本月 / 累计切换；预估总费用；聊天、主动唤醒、记忆与总结各自的用量及费用；输入、输出、缓存读取、缓存写入四类 token 明细。直接用 API 返回的 usage，不加模型调用；持久化、不重复入账；后台唤醒按实际模型计费。**尽量轻量**。

**用户明确不要的**（不要自作主张加回来）：调用次数、占比进度条、按模型的明细、按日期查询、价格表页面或编辑、预算提醒、统计数据的备份导入导出、历史补录（从上线当天开始统计）。消息详情不改，聊天、记忆、唤醒的机制不改。

**做法**：
- **条目**：`wake-core.js` 的 `usageEntry(msg)` 把一次响应整理成 `{ model, big, in, out, cr, cw5, cw1, ws }`（`model` 取响应里的，即实际应答的模型；`big` = 提示词超过 10 万 token；`ws` = 联网搜索次数）。`addUsageEntry` 把同模型的合成一行。客户端与 Worker 共用。
- **本机入账**：`anthropic.js` 的 `streamMessage` 包了一层，结束时（成功、中断、出错都算）调用 `usage.js` 的 `recordMessage(kind, msg)`。调用方只传 `kind`：`runTurn` → `chat`，`complete`（记忆提取、总结）→ `memory`，`runWake` → `wake`。**新增的模型请求只要走 `streamMessage` 就不会漏，记得传 `kind`**（不传算 `chat`）。
- **后台入账**：`runWakeLoop` 多返回 `usageList`，Worker 放进 outbox 条目的 `usageList`；手机 `pullOutbox` 时以 outbox 的 id 为 key 入账。更新之前的 Worker 只给合计 `usage`，那时按当前设置的模型估算。
- **存储**：`usage` 表（数据库 v4），行 id 为 `日期|类别|模型|0或1`，只存六个数字。`db.addUsage` 在一个事务里读、加、写；带 key 时同一事务里查并更新 `kv.usageSeen`，所以重复取回不会重复入账。日期按记账时的本机时区。
- **费用**：`pricing.js` 的 `entryCost`，显示时计算（表里只有 token，改价格表会连同历史一起更正）。价格于 2026-11-29 对照官方定价页逐项核对：缓存写入 5 分钟 1.25 倍、1 小时 2 倍；缓存读取 0.1 倍，Fable / Mythos 5.1、5.2 为 0.025 倍，Opus 5.5、Sonnet 5.5 为 0.05 倍；Haiku 5.5 的提示词超过 10 万 token 时按第二档；联网搜索每千次 10 美元。模型 ID 精确匹配（允许日期后缀），**没有收录的模型不估价**，只计 token 并在页面底部注明。**出了新模型要在这里加一行。**
- **界面**：`apps/usage.js`，沿用设置页的分组与行样式，新增的样式只有分段切换和顶部的费用卡片。页面开着时监听 `usage-changed` 自动刷新。

**不精确的地方**（页面底部有一句说明，按用户的要求不为它们加复杂度）：
- 被中断或出错的请求：只有开头 `message_start` 给出的数字，输入一侧是准的，输出一侧偏少。
- 服务端回退（被拒绝后改由其他模型回答）：响应顶层的 `usage` 只覆盖实际应答的那一次，被拒绝的那一次没有计入。完整数字在 `usage.iterations` 里，没有用它（条目的具体形状没有核实）。
- 后台唤醒的结果没被手机取回就被清掉（outbox 超过 50 条、关闭主动消息）时，那部分用量会丢。
- 走中转地址、指定推理地区、加速模式、批量接口的价格与标价不同；本应用不使用后三项。
- 跨时区移动时，「今日」按记账那一刻所在的时区。

**未验证**：真实 API 返回的 `usage` 是否带 `cache_creation` 的细分和 `server_tool_use`（按文档编写；没有细分时全部按 5 分钟写入计价）；真机上的显示效果。

### 5.11 隐私与数据安全审查后的修复——已完成

2026-11-29 做了一次只读的隐私审查（结论：没有向无关第三方泄露，仓库与历史里没有密钥；图片经 canvas 重新编码，不带 EXIF）。用户确认修复下面几项，其余存储、备份、日志、记忆机制保持原样。

1. **关闭主动消息 / 清空数据时连不上唤醒服务**：`disconnectServer` 原来先删本机记着的 `kv.serverLink` 再发 `DELETE /state`，失败就再也无从清除。现在成功后才删；失败时保留，`reconcileLink` 在启动、回到前台、改动主动消息设置时重试（用户刚改设置时失败会提示）。服务端回 401 视为已清除（口令换过，旧数据解不开）。`wipeAll` 没能清除时抛出 `server_not_cleared`，设置页先询问，确认后才 `wipeAll({ force: true })`。`syncServer` 上传完成时如果主动消息已被关闭，立即再清一次。
2. **删除会话不同步**：`deleteConversation` 多发一个 `history-changed`。为了不在删掉最后一个会话后凭空多出一个新会话，`buildSnapshot` 用 `targetConversation(job, { create: false })`（没有会话时上传空的消息列表；后台唤醒有结果要写入时才新建，和原来一样）。
3. **清除之后旧唤醒写回**：state 里加了 `epoch`，`DELETE /state` 时换新值。`runDue` 开始时记下，收尾时重新读取，不一致就整个作废（不写 outbox、日志、预约、计数，不推送），返回 `discarded: true`。这样「清除后立刻重新开启」时，旧唤醒也不会往新状态里写。手动唤醒（上下文随请求带来）同样检查。**局限**：KV 最终一致，收尾时读到的仍可能是清除之前的旧状态（最多约 60 秒），这种情况下拦不住；彻底解决仍然需要 Durable Object（见第 7 节）。
4. **删除带工具调用的回复**：`deleteMessage` 一并删除回答这些 `tool_use` 的工具结果记录。**此前已经留下的孤立工具结果没有清理**（不会发给模型；删除所在会话时会一起删掉）。
5. **只允许 HTTPS**：`settings.js` 的 `secureUrl`（`localhost` / `127.0.0.1` 可用 http，测试靠它）。用在三层：设置页的输入框（`textField` 的 `check`，不合要求不保存）、发请求之前（`anthropic.js` 的 `baseUrl`、`proactive.js` 的 `api`、`notion.js` 的 `call`、`tts.js`）、`index.html` 的 CSP `connect-src`。说明：正式环境（https 页面）里浏览器本来就会拦截 http 请求，这一项主要是给出明确的提示，并覆盖非 https 托管的情况。
6. **Notion 删除权限放到服务端**：审查发现 `/notion/tool` 原来信任请求体里的 `allowDelete`，后台唤醒信任上传的 `config.notionDelete`——模型自己绕不过去（它只控制工具的 `name` 和 `input`，客户端与 Worker 都按设置拦截），但权限的判定在请求方手里。现在权限存在 `state.notion.allowDelete`，只有 `POST /notion/permissions` 能改；`/notion/tool` 和后台唤醒只看它。用户自己在 Notion App 里的删除改走 `POST /notion/trash`（模型的工具调用到不了）。设置里的开关先改服务端、成功后才改本机；「检查 Notion 连接」时本机开关以服务端为准。
   - **口令仍然等于全部权限**：拿到 `AUTH_TOKEN` 的人可以调用这两个接口。要防这一点得把开关放到口令够不着的地方（例如 Worker 的环境变量），用户没有要求，未做。
   - 新旧版本交错的几分钟里（Pages 与 Worker 各自部署、手机还没更新）：旧客户端在 Notion App 里删除会被拒绝；新客户端遇到旧 Worker 时这两个新接口是 404。更新到构建 13 且 Worker 部署完成后恢复。

**未验证**：以上都只有模拟测试；真机上断网时关闭主动消息的提示与重试没有实测。

### 5.12 聊天的 1 小时缓存开关——已完成；费用分析的结论

**背景**（2026-11-29，用户实际使用 `claude-opus-4-6`，自动记忆提取 80 条，携带 60 条）：三轮聊天约 5.2 万 token、$0.11。分析结论：缓存工作正常，没有重复注入；费用主要是「整段重新写入缓存」和输出，读取占 token 的七成但只占费用的两成。

**做了什么**：`api.cacheTtl`（`5m` 默认 / `1h`），「设置 → API → 提示缓存」。`anthropic.js` 的 `cacheMark(long)` 生成断点标记；`buildRequest` 里 `longCache = !wake && 设置为 1h`，同时用在顶层的自动断点、system 的文字块、最后一个工具定义上（**同一个请求里时长必须一致**：API 要求时长较长的断点排在前面，混用会 400）。唤醒（本机、上传给唤醒服务的快照）始终 5 分钟；`complete` 不带缓存。「用量」本来就把 5 分钟 / 1 小时的写入分开记、分开计价。

**用户明确的范围**：只加这个开关。图片、记忆、思考及其他功能保持原样；窗口前移和唤醒的缓存机制「暂不修改」（下面只是分析结论，动之前先问）。

**Opus 4.6 上要知道的几点**（按文档，未对真实 API 核实）：
- 缓存的最小长度是 4,096 token（Opus 5.x 是 512）。工具定义 + system 估计只有 3,000–3,500，所以这两处显式断点在 4.6 上很可能不生效，只有请求末尾的自动断点有效——保存记忆、窗口前移之后是整段重写，连工具定义也读不到。
- 图片每张封顶约 1,600 token（4.7 及之后的模型不封顶，按 宽×高÷750）。
- 不发送 `thinking` 参数时没有思考。
- 价格：输入 5、输出 25、读取 0.50、5 分钟写入 6.25、1 小时写入 10（美元 / 百万）。

**窗口前移的优化空间（当时未做；第 2 种做法已在 5.13 实现）**：携带 N 条时每攒够 N/4 条前移一次（60 条时每 15 条记录，约 7 轮），那一轮消息部分全部重写；只有在缓存本来有效时才是额外开销。按 9,000 token 算，每次多花约 $0.05（5 分钟）或 $0.08（1 小时）。**开了 1 小时缓存之后这是剩下的最大一项重写。** 可行的做法：
1. 前移的步长加大（N/2 或 N）：次数减半或更少，平均多带一些历史。改一个常数。
2. 只在缓存本来就要重建时前移（距上一次请求超过缓存时长）：缓存有效期间窗口只增不移，到上限（例如 2N）才强制前移。需要按会话记住窗口的起点和上一次请求的时间。上下文只会更多、不会更少。
建议做 2（配一个上限）。

**唤醒的缓存重建（未做，空间很小）**：
- 唤醒请求的工具集与聊天不同（`send_message`、`schedule_wake` 在最前，没有 `cancel_wake`），历史里也不带工具块，所以与聊天的缓存从第一个字节起就不同，无法共用。
- 两次唤醒之间也读不到：上一次请求末尾的唤醒通知，在历史里被事件记录取代，前缀在那里分叉（本地模拟确认：第二次唤醒只能读到工具定义 + system，消息全部重写）。同一次唤醒内的后续轮次能读到。
- 唤醒不会破坏聊天的缓存：唤醒的记录追加在后面（本地模拟确认）。
- 要让唤醒之间复用，需要在通知之前加一个断点，并且唤醒用 1 小时缓存、间隔明显小于 1 小时才划算（每小时一次或更少时反而贵 60%）。按现在的频率不值得。
- 能省的只有：唤醒的次数；收尾那一次调用（只发了消息 / 约了时间之后再调用一次，约占一次唤醒的一成，去掉会改变行为）。
- Opus 4.6 上不要为了省钱把「上传最近消息条数」调小：后台唤醒的请求约 5,000 token，刚过 4,096 的门槛；低于门槛后两轮都按全价输入，反而更贵。

**其他已分析、用户决定暂不做的**：较早的历史图片改为占位（建议的做法：等缓存本来要重建时才替换，并提供一个按需查看原图的工具）；记忆更新推迟到缓存重建时再进入 system。

**未验证**：真实 API 对 `ttl: "1h"` 的接受情况与 `usage.cache_creation` 的细分字段（按文档编写；没有细分时「用量」会把 1 小时的写入按 5 分钟的价格低估）。

### 5.13 历史窗口跟着缓存走；1 小时缓存的用量不低估——已完成

**需求**（用户原话整理）：缓存有效期间历史窗口只增不移；缓存自然过期时裁剪回用户设置的条数；设置为 60 条时最多累积到 120 条再强制前移；按会话独立维护窗口状态，兼容 5 分钟和 1 小时缓存。另外检查 1 小时缓存的费用统计，避免「用量」低估。唤醒、图片、记忆及其他机制不变。

**窗口**：
- `context.js` 的 `chatWindow(records, state, { limit, ttl, now })`，纯函数，返回 `{ from, reason }`：
  - `all`：记录数没有超过设置的条数，全部携带（`from = 0`）。
  - `keep`：上一次请求的缓存还有效 → 开头不动。「有效」= 同一个缓存时长、同一个条数设置，且距上一次请求不到缓存时长（`cacheTtlMs`：5 分钟 / 1 小时）。
  - `trim`：缓存已过期（或没有状态、条数设置变了、缓存时长变了）→ 从最近 `limit` 条开始。
  - `cap`：缓存有效，但窗口里已经超过 `2 × limit` 条 → 同样裁剪回 `limit` 条。
- 状态存在会话记录上：`conv.ctxWindow = { from, at, ttl, limit }`（`from` 是窗口第一条记录的时间戳，`at` 是最近一次聊天请求发出的时间）。`buildRequest` 只做决定并在返回值里带上 `window`，**不保存**（设置里的预览也调用它）；`runTurn` 每次调用模型前用 `markWindow` 保存，工具循环里的后续调用只更新 `at`。
- `buildMessages` 多了 `fromTs`：给出时取这个时间戳及之后的记录，不再按条数截取。按时间戳而不是按记录 id 定位，所以起点那条记录被删掉也不要紧。
- **定时唤醒没有变**：本机唤醒仍然按条数分段前移（`steady`），上传给唤醒服务的快照仍然精确截取；它们不读也不写 `ctxWindow`。
- 效果（本地模拟，携带 60 条，连着聊 70 轮）：原来第 38、46、53、61、68 轮各整段重写一次，现在只有第 61 轮（累积超过 120 条）一次。
- 判断「缓存是否有效」只看时间，是估计：估成有效而实际已失效（例如期间保存了记忆）时，只是多带了一些历史；估成过期而实际有效的情况只发生在刚好踩在时长边界上。

**用量**：
- 检查结论：`usageEntry` 原来在响应没有按时长的细分（`usage.cache_creation`）时，把全部写入算作 5 分钟的——开了 1 小时缓存后会低估 37.5%（6.25 对 10）。细分不完整时还可能漏掉一部分写入量。
- 现在：写入总量以 `cache_creation_input_tokens` 为准；细分加起来不够的部分，按**这次请求实际使用的缓存时长**归类（`streamMessage` 从请求体的 `cache_control.ttl` 得知，传给 `recordMessage` / `usageEntry` 的 `long`）。细分完整时仍以细分为准。后台唤醒始终是 5 分钟，不受影响。
- 其余环节核对过没有问题：流式响应里 `message_start` 与 `message_delta` 的 usage 合并时不会丢掉细分；1 小时写入的单价是输入价的 2 倍（与官方定价页一致）；「用量」页的「缓存写入」是两种之和。

**未验证**：真实 API 下的效果（缓存读取是否如预期保持、`usage.cache_creation` 的实际形状）。

### 其他未做的（用户没有要求，仅备忘）
- 音乐功能。
- 多选删除、语音输入、图片点开看大图、单会话导出、自动总结。
- 自动上下文压缩、语义检索、主页图标拖动排序、多设备同步。

---

## 6. 部署

### 6.1 PWA
GitHub Pages 从 `main` 自动发布（仓库的「pages build and deployment」）。无构建命令。

### 6.2 唤醒服务
`.github/workflows/deploy-wake.yml`：**只在 `main` 上**自动触发（改动 `server/**`、`js/wake-core.js`、`js/notion-tools.js`、`package-lock.json` 或工作流本身时），也可手动运行。步骤：安装依赖 → 跑 Worker 测试 → 识别账户 → 创建或复用 KV 命名空间 `ivie-wake-state` → `wrangler deploy` → 上传密钥 → 连通性检查。

- Worker 名称：`ivie`（`server/wrangler.toml`）。地址形如 `https://ivie.<子域>.workers.dev`，在部署日志和 Cloudflare 控制台里能看到。
- KV 绑定：`IVIE`。Cron：`* * * * *`。wrangler 固定为 4.169.0。

### 6.3 GitHub Secrets（仓库 → Settings → Secrets and variables → Actions）

| 名称 | 用途 | 状态 |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | 部署用的 Cloudflare 令牌 | 已配置 |
| `IVIE_AUTH_TOKEN` | 客户端访问唤醒服务的口令 → Worker 的 `AUTH_TOKEN` | 已配置 |
| `ANTHROPIC_API_KEY` | 后台唤醒调用模型 → Worker 的同名 Secret | 已配置 |
| `NOTION_TOKEN` | Notion 内部集成的密钥 → Worker 的同名 Secret | 已配置 |
| `CLOUDFLARE_ACCOUNT_ID` | 可选，令牌能访问多个账户时才需要 | 未配置（自动识别可用） |

Worker 运行时读到的是：`AUTH_TOKEN`、`ANTHROPIC_API_KEY`、`NOTION_TOKEN`，以及可选变量 `ALLOWED_ORIGIN`、`VAPID_SUBJECT`、`ANTHROPIC_BASE_URL`。

### 6.4 另外两个工作流（都只能手动运行）

- **验证 Notion 连接**（`notion-verify.yml`）：用真实 token 直接调用 `server/notion.js`。**会在随笔库里新建名为「ivie 连接测试（可删除）」的页面，结束后移入回收站。**
- **检查线上服务**（`check-service.yml`）：只读。查线上 Worker 的状态，以及它到 Notion 的链路。

### 6.5 注意事项

- **不要从开发分支部署。** 曾经因为工作流里留了分支触发条件，一次推送把未合并的 Worker 代码传到了线上；取消运行时上传已经完成。事后用 `main` 重新部署恢复。现在只有 `main` 会自动部署。
- 需要在合并前验证某个工作流时，可以**临时**给它加一个「只在本分支、只在改动该工作流文件时」的 push 触发，验证完在同一个 PR 里去掉。只对只读检查这样做。
- **仓库的 Actions 日志可能是公开的。** 日志里只输出数量、布尔值、类别；不输出 Notion 的页面标题或正文、不输出任何密钥。
- 密钥上传后新版本要几秒才生效；部署工作流的状态检查会等到一致。
- 换了 `IVIE_AUTH_TOKEN` 之后，KV 里的旧状态无法解密，等同于清空（推送要重新订阅）。
- 开发环境（Claude Code 的云端容器）**访问不了** Notion、Cloudflare 的 API，也拿不到 GitHub Secrets。凡是需要真实凭据的验证，都要通过 GitHub Actions 进行，再用工具读日志。

---

## 7. 已知问题

- **从未用真实的 Anthropic API Key 验证过。** 首次真实使用时留意 400 报错。
- 唤醒服务的状态读写不是原子操作，且 KV 是最终一致的：极端情况下一次上传可能被唤醒收尾覆盖，或到点前一分钟内的修改晚一分钟生效。彻底解决需要 Durable Object。
- 免费版 Workers 每次调用 10ms CPU 的限制是否够用，没有实测。
- 「仅本机」模式下，App 关闭期间不会唤醒（iOS 限制），下次打开时补触发。
- API Key 明文存在本机 IndexedDB（浏览器直连的固有约束）。
- 模型每调用一次客户端工具，多一轮 API 往返。
- Notion：搜索只匹配标题且有索引延迟；开头一级标题与页面标题不同时，页面顶部会多一个空行；范围为页面的路径未经真实验证。
- 模型读过的 Notion 原文有三处副本：本地聊天记录里的工具结果、本机的 `kv.notionRead`、唤醒服务快照里的 `notionRead`（后两处可在设置里关闭 / 清空）。用户已知情并接受。
- 唤醒日志（5.6）里也有工具读到、写入的原文：本机在唤醒事件记录里，后台在 Worker 的 `wakelog` 键里。
- 关闭主动消息会对唤醒服务调用 `DELETE /state`（清掉上下文快照、预约、订阅；Notion 的范围设置保留）。
- 两个官方 Action（checkout、setup-node 的 v4.4.0）基于即将弃用的 Node 20，目前只是警告。
- Notion 验证在用户的 Notion 里留下过 6 个测试页面（都在回收站）。其中第一个因为开发时的误判，建成了某篇随笔的子页面；那篇随笔的正文未被改动。

---

## 8. 给下一个会话的工作约定

- 开发分支：以新会话的环境指定的为准（此前一直是 `claude/minimal-llm-messaging-client-7gx62r`，且只被允许推送这一个分支，所以同一时间只有一个 PR）。每个阶段完成后开 PR，等用户合并；合并后先 `git fetch origin main && git merge --ff-only origin/main` 再继续。分支落后于 `main` 时用合并而不是强制推送。
- 新增前端文件：加进 `sw.js` 的 `SHELL`。**每次发布**都递增 `sw.js` 的 `CACHE` 和 `js/version.js` 的 `BUILD`（两者数字相同，单元测试会检查），否则手机发现不了新版本。
- Notion 的界面与模型工具共用 `/notion/tool`：改 `server/notion.js` 的返回内容时，注意 raw 之外的字段都会进入模型的上下文。
- `js/wake-core.js` 同时运行在浏览器和 Worker 里：不要在里面用 DOM、IndexedDB 或 `S`。改动它会触发唤醒服务的部署。
- 测试：`npm ci && npm test`。跑之前确保没有残留的测试服务（`pkill -f tests/servers.mjs`）。
- 注入给模型的任何新文字都要：客观、可在设置里看到、写进 README 的「模型会收到什么」。
- 向用户汇报时用中文，先说结论，明确列出没验证的部分。

---

## 9. 交接时的线上状态

PR #5 合并后（`main` 为 `9bb08d6`）做了三项验证，全部通过：

| 验证 | 方式 | 结果 |
|---|---|---|
| 部署 | `main` 上的「部署唤醒服务」 | 成功。依赖安装、Worker 测试、部署、密钥上传、连通性检查都通过 |
| 最终版 Notion 模块对真实 API | `main` 上手动运行「验证 Notion 连接」 | 通过 |
| 线上服务 | 「检查线上服务」（只读） | 见下 |

「检查线上服务」的输出：

```text
服务存活：是
口令有效：true
ANTHROPIC_API_KEY：已配置
NOTION_TOKEN：已配置
推送订阅：有
待触发的预约：无
Notion 已配置：true
Notion 访问出错：否
Notion 范围：数据库
Notion 范围图标是 🗝️：true
集成可访问的顶层数量：1
经线上 Worker 列出页面：成功，4 篇
结果：线上服务与 Notion 链路正常
```

说明：那次部署的日志里有一行「未配置 NOTION_TOKEN」，是**误报**——状态检查在密钥上传后 0.2 秒就执行了，新版本还没生效。上面的只读检查确认线上实际已配置。部署工作流的这个检查已改为等到状态一致再下结论（随本文档所在的 PR 一起合并后生效）。

**用户这边还没做的一步**：在 ivie 的「设置 → Notion」里点「检查 Notion 连接」，并打开「向模型提供 Notion 工具」。之后模型在聊天里就能用 Notion 工具。

（以上两步用户已完成：连接已检查，「向模型提供 Notion 工具」已开启，回收站权限保持关闭。）

**下一个会话从这里开始**：等用户合并 PR #17（会触发唤醒服务部署，行为不变）→ 用户更新到构建 15。之后可以在「用量」和消息详情里观察：连着聊时「缓存写入」应当一直很小，不再每隔几轮出现一次整段重写。用户实际用的模型是 `claude-opus-4-6`。5.12 里其余的优化（图片占位、记忆更新推迟、唤醒）用户说了暂不修改，动之前先问。自动唤醒已在真机恢复（5.7），根因仍未确认。
