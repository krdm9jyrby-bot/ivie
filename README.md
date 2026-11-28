# ivie

一个极简、可扩展的 LLM 通讯客户端。

它为模型提供**通讯能力与工具环境**，而不是角色扮演平台：提供能力，不规定行为；不模拟人类生活，不预设人格、身份、关系或情感。

- 静态 PWA：HTML / CSS / 原生 ES Modules，**没有构建步骤，没有运行时依赖**（可选的唤醒服务使用 Notion 官方 SDK）
- 适配 iPhone Safari，可「添加到主屏幕」全屏使用
- 浏览器直连原生 Anthropic API，不经过任何中转
- 所有私人数据默认只保存在本机浏览器（IndexedDB）

> 本仓库此前是角色扮演向的「Miya 小手机」。那套代码已被整体移除并重写为现在的轻量核心，详见文末「与旧版的关系」。

---

## 功能

| 模块 | 说明 |
|---|---|
| **主页** | 独立主页、全屏壁纸、App 图标网格。初始只有「聊天」和「设置」，其余位置留空；通过注册机制添加新 App |
| **聊天** | Anthropic Messages API：流式回复、多轮对话、图片输入、多会话、完整历史持久化；消息可编辑、引用、重新生成、删除；聊天记录全文搜索并定位 |
| **表情包** | 本地表情包库（静态图片，可命名、写说明、分组）。你在输入区点选发送；模型通过 `send_sticker` 工具发送，不依赖任何回复格式 |
| **Tool Use** | 原生工具调用循环，工具通过注册表扩展；可选开启 Anthropic 服务端联网搜索 |
| **时间感知** | 向模型提供真实的时区、每条消息的发送时间、距上一条消息的间隔——只有客观信息 |
| **Notion** | 通过你自己的唤醒服务接入 Notion 里的随笔库（一个数据库或页面及其下级）。模型用工具按需列出、读取、新建、追加、修改；内容原样读写，不自动总结或改写；Notion 是唯一的数据来源 |
| **记忆** | 长期记忆（模型可自行写入、自动提取、手动添加）与对话总结；均可查看 / 编辑 / 删除，且不覆盖原始记录 |
| **主动消息** | 定时唤醒模型，由模型自己决定是否发消息、发什么、何时再被唤醒；支持系统推送 |
| **TTS** | 系统语音、OpenAI 兼容接口、ElevenLabs、MiniMax；可配置音色，可自动朗读 |
| **外观** | 壁纸、头像、字体（含自定义字体文件）、字号、聊天气泡颜色与圆角、自定义 CSS、深浅色 |
| **数据** | 本地 JSON 备份导出 / 导入（默认不含密钥）、清空 |

---

## 快速开始

### 本地运行

任意静态文件服务器都可以（需要 `http://localhost` 或 HTTPS，不能用 `file://` 打开）：

```bash
python3 -m http.server 8080
# 或：npx --yes serve -l 8080
```

打开 `http://127.0.0.1:8080/`，进入 **设置 → API** 填入 Anthropic API Key，点「测试连接并刷新模型列表」，然后回到主页打开 **聊天**。

### 部署到手机

把仓库部署到任意 **HTTPS** 静态托管（GitHub Pages、Cloudflare Pages、自己的 Nginx 等），不需要任何构建命令，发布目录就是仓库根目录。

在 iPhone 的 Safari 中打开部署地址 → 分享 → **添加到主屏幕**，之后从主屏幕图标启动。

> 聊天记录保存在「这个域名 + 这个浏览器」里。更换域名或清除网站数据前，请先在 **设置 → 数据** 导出备份。

---

## 模型会收到什么

没有隐藏提示词。发给模型的全部内容都可以在 **设置 → 提示词与上下文 → 透明度** 里查看（包括上一次实际发送的完整请求）。

**自定义 System Prompt 默认为空。** 留空时，`system` 里只有下面这些由开关控制的客观信息；全部关闭时 `system` 字段不会发送。

| 开关 | 注入内容 |
|---|---|
| 时间感知 | `system` 中说明用户时区；每条用户消息前加 `<meta time="2026-11-28 16:40 星期六" since_last_message="3 小时 12 分钟"/>` |
| 长期记忆 | `system` 中的 `<long_term_memory>` 列表 + `save_memory` 工具 |
| 对话总结与会话列表 | `system` 中的 `<conversation_summaries>`（本会话与最近其他会话的总结）和 `<other_conversations>`（其他会话的标题与 id） |
| 历史检索工具 | `search_history`、`read_history` 工具 |
| 引用回复 | 你引用某条消息时，在该条用户消息里加 `<quote from="assistant" time="…">被引用内容的摘录</quote>`；只有用过引用的会话才会在 `system` 里说明这个标签 |
| 表情包 | `system` 中的 `<stickers>` 名称清单（含你写的说明）+ `send_sticker`、`view_sticker` 工具；你发送的表情是一张图片，前面带 `<sticker name="…"/>`。表情包库为空时什么都不注入 |
| Notion | 只有工具（见下表），`system` 里不放任何随笔内容。模型读取时拿到原文；之后的对话里，较早的读取结果只保留一行页面引用，需要时由模型重新读取 |
| 主动消息 | `schedule_wake`、`cancel_wake` 工具；历史中的唤醒事件以 `<system_event type="scheduled_wake" time="…" outcome="message_sent\|no_message"/>` 记录 |

时间标签和引用标记在消息创建时生成并保存，之后不再变化。编辑消息只改正文；原始内容会保留，可在消息的「详情」里查看。

客户端**不会**加入：人设、角色卡、世界书、语气或情感引导、回复格式要求、思考格式要求、任何模拟的社交 / 生活数据。

### 内置工具

| 工具 | 作用 |
|---|---|
| `save_memory` | 写入一条长期记忆 |
| `search_history` | 按关键词检索全部会话的聊天记录 |
| `read_history` | 读取某个会话的原始记录 |
| `send_sticker` | 发送表情包库中的一张表情（按名称） |
| `view_sticker` | 查看某张表情的图片 |
| `schedule_wake` | 预约一次定时唤醒（分钟数 + 可选备注） |
| `cancel_wake` | 取消预约 |
| `send_message` | 仅在唤醒回合提供：向用户发送一条消息 |
| `notion_list` | 列出随笔库中的页面（标题、id、时间），不含正文 |
| `notion_search` | 按标题搜索随笔库 |
| `notion_read` | 读取一页的原文（Markdown），长页面分段 |
| `notion_create` | 新建一页，内容原样写入 |
| `notion_append` | 在一页末尾追加，已有内容不变 |
| `notion_edit` | 把一段原文替换成新的文字，和/或改标题；其余内容不变 |
| `notion_delete` | 把一页移入回收站。**默认不提供**，需在设置里开启 |
| `web_search` | 可选，Anthropic 服务端工具，默认关闭 |

工具描述只说明能力，不规定何时使用。

---

## 主动消息

开启后，模型可以用 `schedule_wake` 自己预约下一次被唤醒的时间；也可以设置一个「默认唤醒间隔」作为兜底。

到点时客户端（或唤醒服务）调用一次模型，附带一条客观通知：当前时间、距上一条消息多久、这次唤醒的来源（模型预约 / 默认间隔 / 手动）、之后的唤醒安排（已有预约 / 会按默认间隔再唤醒 / 不预约就不会再唤醒），以及可用的两个操作。通知不要求发送，也不暗示保持沉默。然后：

- 模型调用 `send_message` → 消息出现在对话里，并触发系统通知；
- 模型不调用 → 什么都不发，只在历史里留下一条「未发送消息」的事件记录；
- 模型调用 `schedule_wake` → 安排下一次唤醒。这与是否发消息无关：不发消息也可以预约。

没有任何预生成的消息、固定话术或情感模板。可用「最短间隔」「每日上限」「免打扰时段」控制频率与费用。调用失败时预约不会丢失：5 分钟后重试，最多两次。

| 模式 | 触发条件 | 需要部署 |
|---|---|---|
| **仅本机** | App 处于打开状态时由本地定时器触发；关闭期间到点的预约在下次打开时补触发 | 无 |
| **唤醒服务** | 后台也能触发，并通过 Web Push 通知 | 一个单文件 Cloudflare Worker，见 [`server/README.md`](server/README.md) |

iOS 不允许网页在后台按时间运行代码，所以「关闭 PWA 后仍能被唤醒」必须依赖一个在线的小服务。它的数据范围和安全措施在 [`server/README.md`](server/README.md) 中有完整说明。

---

## Notion

ivie 不另建随笔数据库，而是通过 Notion 官方 API 读写你在 Notion 里已有的内容。

- **密钥只在服务端**：Notion 的集成密钥作为 Secret 保存在你自己的唤醒服务（Worker）里。ivie 和模型都通过它访问 Notion，本机不保存密钥。
- **范围受限**：只使用一个选定的「根」——一个数据库，或一个页面——及其下级页面。集成只能访问你在 Notion 里连接给它的内容；在此之上，Worker 对每次读写再检查一遍页面是否在选定的范围内。
- **按需读取**：`system` 里不放任何随笔。模型想看的时候用工具读取。
- **原样读写**：读到的是 Notion 返回的原文，写入的是模型给出的原文，中间没有总结或改写。本应用的记忆提取和对话总结只处理对话文字，不处理工具读到的内容。
- **不在本地另存一份**：页面内容不缓存。例外是聊天记录本身——模型读过的内容会作为那一次工具调用的结果留在本地聊天记录里，但从第三个回合起，发给模型的上下文里它只是一行页面引用。
- **权限**：范围内的页面，模型都可以阅读、追加、修改（修改是「把这段原文换成那段」，不会整页覆盖）。删除默认关闭；开启后也只是移入 Notion 的回收站。

设置方法见 [`server/README.md`](server/README.md) 的「Notion」一节。目前 Notion 工具只在普通聊天回合可用；主屏幕上的 Notion App 和定时唤醒回合里的 Notion 工具在后续版本加入。

---

## 数据与安全

- **本地优先**：设置、API Key、聊天记录、记忆、总结、壁纸等全部保存在本机浏览器的 IndexedDB 中。
- **API Key**：只保存在本机，只随请求发往你在「API 地址」中填写的主机（默认 `https://api.anthropic.com`）。Anthropic 对浏览器直连的要求是带上 `anthropic-dangerous-direct-browser-access` 头——这意味着 Key 对「能操作这台设备上这个浏览器的人」可见，请只在自己的设备上使用。
- **会离开设备的数据**：
  - 聊天内容 → Anthropic API（必然）；
  - 被朗读的文字 → 你配置的 TTS 服务（仅当使用非系统语音时）；
  - 唤醒所需的最小上下文 → 你自建的唤醒服务（仅当开启「唤醒服务」模式时，范围见 `server/README.md`）；
  - 模型通过工具读写的随笔 → 经你自建的唤醒服务转发给 Notion（仅当开启 Notion 时；唤醒服务不保存这些内容）。
- **除此之外没有任何网络请求**：没有统计、没有第三方脚本、没有 CDN 资源。页面带有 CSP，脚本只允许同源加载。
- **备份**：导出为本地 JSON 文件，默认不含任何密钥。
- **仓库里没有私人数据**：`.gitignore` 排除了备份文件、`.env`、`.dev.vars`。请不要把 Key 写进任何会提交的文件。

iOS 可能清理长期未使用的网站数据；添加到主屏幕并定期导出备份可以避免丢失。

---

## 目录结构

```text
index.html            外壳
manifest.json  sw.js  PWA 清单与 Service Worker（离线外壳 + 推送通知）
css/app.css           全部样式（CSS 变量驱动）
js/
  main.js             入口：主页渲染、启动各模块
  apps.js             App 注册表
  apps/chat.js        「聊天」App
  apps/settings.js    「设置」App
  engine.js           会话 / 消息持久化、请求构建、流式回合与工具循环
  anthropic.js        Anthropic Messages API 客户端（fetch + SSE）
  context.js          system / messages 的构建（唯一的注入点）
  tools.js            工具注册表与内置工具
  search.js  text.js  聊天记录搜索（基于只含文字的索引表）
  stickers.js         表情包库
  notion.js           Notion 工具（转发给唤醒服务）
  notion-tools.js     Notion 工具的定义（客户端与唤醒服务共用）
  memory.js           长期记忆、自动提取、总结
  proactive.js        定时唤醒、通知、与唤醒服务的同步
  wake-core.js        唤醒相关的纯函数（Worker 中有一份相同副本）
  tts.js  backup.js  appearance.js  db.js  settings.js  ui.js  form.js  markdown.js  ...
server/               可选的唤醒服务（Cloudflare Worker）：worker.js 为入口，notion.js 为 Notion 模块
tests/                单元测试、Worker 测试、端到端测试与模拟 API
```

## 扩展

**添加一个 App**（出现在主页上）：

```js
// js/apps/notes.js
import { registerApp } from '../apps.js';
import { makePage, pushPage } from '../ui.js';

registerApp({
  id: 'notes', name: '备忘', icon: 'chat',          // icon：ui.js 里的图标名、一段 <svg>，或图片 URL
  open() { const p = makePage({ title: '备忘' }); pushPage(p.el, { kind: 'app' }); },
});
```

然后在 `js/main.js` 里 `import './apps/notes.js';`，并把文件加进 `sw.js` 的 `SHELL` 清单。

**添加一个工具**（模型可调用）：

```js
import { registerTool } from './tools.js';

registerTool({
  name: 'get_battery',
  description: '读取设备当前电量。',
  input_schema: { type: 'object', properties: {} },
  enabled: (settings) => true,                       // 可选：按设置决定是否提供
  async handler(input, ctx) { return '82%'; },       // 返回字符串，作为 tool_result
});
```

## 测试

```bash
npm test          # 单元测试 + Worker 测试 + 端到端测试
npm start         # 启动本地静态服务(8080) + 模拟 Anthropic API(8081) + 本地 Worker(8082)
```

- 测试前需要 `npm ci`（安装唯一的依赖：Notion 官方 SDK，供唤醒服务使用）。
- 测试不需要真实的 API Key：`tests/servers.mjs` 提供了一个会校验请求格式的模拟 Anthropic API，`tests/fake-notion.mjs` 是按真实 API 实测行为编写的模拟 Notion。
- 仓库里另有一个手动运行的工作流「验证 Notion 连接」，用真实的 `NOTION_TOKEN` 检查范围与读写（日志不含页面标题或正文）。
- 端到端测试需要可用的 Playwright + Chromium（未随仓库安装）。
- 运行 PWA 本身不需要 Node，也不需要 `npm install`；依赖只用于唤醒服务和测试。

---

## 已知限制

- 「仅本机」模式下，App 被关闭或被系统挂起时不会触发唤醒（iOS 的限制），会在下次打开时补触发。
- 后台推送需要 iOS 16.4+、添加到主屏幕，并自行部署唤醒服务。
- 没有账号与多设备同步；跨设备迁移使用备份导出 / 导入。
- 每次请求默认携带最近 80 条消息（可调，`0` 为全部）。更早的内容通过总结、长期记忆和历史检索工具提供；没有自动的上下文压缩。
- 聊天记录搜索和历史检索工具都是关键词匹配（多个词需全部命中），不是语义检索。
- Notion 的搜索只匹配标题，不能全文检索（官方 API 的限制）；刚新建的页面要过一会儿才能搜到。
- Notion 工具目前只在普通聊天回合可用；定时唤醒回合和主屏幕上的 Notion App 尚未实现。
- 表情包只支持静态图片（动图取第一帧）；目前只在普通聊天回合可用，定时唤醒回合里模型还不能发表情。
- 模型每调用一次客户端工具（包括发表情），会多一轮 API 往返。
- 音乐功能尚未实现。

## 与旧版的关系

旧版「Miya 小手机」的角色卡、人设、世界书、运转 / 思考 / 回复格式规则、模拟的微信 / 朋友圈 / 抖音 / 论坛、钱包、健康、日程、情侣空间、线下剧情等全部功能及其提示词已从代码库中删除，不存在残留的上下文注入路径。

旧版保存在浏览器里的数据不会被读取，也不会被迁移。如果新旧版本部署在同一个域名下，可以在 **设置 → 数据 → 清除旧版应用的遗留数据** 中把它们从浏览器里删掉。

## 开发

继续开发前请先读 [`docs/HANDOVER.md`](docs/HANDOVER.md)：设计原则、架构、已完成与未完成的工作、部署与注意事项。

## 许可协议

[GNU Affero General Public License v3.0](./LICENSE)（AGPL-3.0），沿用上游仓库的许可。
