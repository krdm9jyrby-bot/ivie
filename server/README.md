# ivie 唤醒服务（可选）

> 这个服务现在承担两件事：**后台定时唤醒**（下文大部分内容），以及 **Notion 的服务端代理**（见文末「Notion」一节）。两者互相独立，可以只用其中一个。

只有一种情况需要它：**希望在 PWA 被关闭 / 手机锁屏时，模型仍然能被定时唤醒并通过系统推送给你发消息。**

如果只需要「App 打开时」的主动消息，把「设置 → 主动消息 → 模式」保持为「仅本机」即可，完全不需要任何服务端。

## 为什么需要服务端

iOS 不允许网页（包括添加到主屏幕的 PWA）在后台按时间自行运行代码。唯一的后台入口是 Web Push，而推送必须由一台服务器发出。所以到点唤醒模型这件事，只能交给一个一直在线的小服务来做。

这里的实现尽量轻：一个 Cloudflare Worker（入口 `worker.js`，Notion 部分在 `notion.js`），唯一的依赖是 Notion 官方 SDK，由 wrangler 打包。免费额度足够个人使用。

## 它做什么

```
PWA ──(每次对话结束后)── PUT /state ──▶ Worker(KV)     保存：预约时间 + 唤醒所需的最小上下文
                                         │
                              Cron 每分钟检查是否到点
                                         │ 到点
                                         ▼
                              调用 Anthropic API（带 send_message / schedule_wake 两个工具）
                                         │
                 模型调用 send_message ──┼── 模型什么都不调用
                          │              │
                   Web Push 通知设备     不推送，仅记录
                          │
PWA ◀──(打开时)── GET /outbox ──────────┘   取回结果写入本地历史，然后 POST /ack 让服务端删除
```

- 是否发消息、发什么、何时再被唤醒，全部由模型在那一次调用里决定。服务端没有任何预生成的消息或话术。
- 模型选择不发消息时，不会有任何推送。

## 服务端保存的数据范围

| 数据 | 说明 |
|---|---|
| 最近 N 条消息的**文本** | N 由「上传最近消息条数」决定（默认 30）；图片会被替换为 `[图片]` 占位符 |
| system 内容 | 你的自定义 System Prompt、客户端的时区说明、长期记忆条目、对话总结（取决于你开启了哪些） |
| 模型参数 | 模型 ID、max_tokens、effort 等 |
| 预约信息 | 下一次唤醒时间、模型留的备注 |
| 推送订阅 | 浏览器生成的 endpoint 与公钥，用于给这台设备发通知 |
| 待取回的结果（outbox） | 模型在后台发出的消息，App 取回并确认后立即删除，最多保留 50 条 |
| VAPID 密钥对 | Worker 首次运行时自动生成，用于向推送服务证明身份 |

**不保存、不接收**：Anthropic API Key 不会从客户端上传（它只作为 Secret 存在于你自己的 Worker 中）；完整聊天历史、图片、TTS 密钥、备份都不会上传。

## 安全措施

- **你自己的账号、你自己的 Worker**：没有任何第三方中转，数据只存在你 Cloudflare 账号下的 KV 里。
- **访问口令**：除 `GET /` 外的所有接口都需要 `Authorization: Bearer <AUTH_TOKEN>`，比较时使用摘要对比。
- **静态加密**：全部状态保存在 KV 的一个键里，内容用 `AUTH_TOKEN` 派生的密钥（HKDF-SHA256 → AES-256-GCM）加密后存储；更换口令后旧数据无法解密，等同于清空。（另有一个只含时间戳的运行锁键，不含任何内容。）
- **API Key 只发往 Anthropic**：Worker 调用的地址固定为 `https://api.anthropic.com`（或你显式设置的 `ANTHROPIC_BASE_URL`），客户端无法指定。
- **推送内容端到端加密**：Web Push 载荷按 RFC 8291 加密，Apple / Google 的推送服务看不到消息内容。也可以在客户端关闭「通知中显示消息内容」，这样推送里只有一句「有一条新消息」。
- **随时清除**：客户端「取消订阅并清除服务端数据」会调用 `DELETE /state`，删除上下文快照、预约、订阅和 outbox。在客户端关闭主动消息、改回「仅本机」、更换服务地址或清空全部数据时，也会自动通知原服务清除——不会出现「App 里已经关了，服务端还在继续唤醒」的情况。
- 需要了解的边界：模型在后台被唤醒时，上述上下文会像平时聊天一样发送给 Anthropic；Cloudflare 作为运行环境，理论上能够访问 Worker 的内存与 Secret。

## 部署

需要一个 Cloudflare 账号（免费版即可）。两种方式任选，推荐第一种。（Worker 现在由多个文件和一个依赖组成，不再支持在控制台里直接粘贴代码。）

### 方式 A：GitHub Actions 自动部署（推荐，手机上最省事）

仓库里的 [`.github/workflows/deploy-wake.yml`](../.github/workflows/deploy-wake.yml) 会自动完成：创建并绑定 KV 命名空间、部署代码、设置每分钟一次的定时触发、上传密钥、检查连通性。之后 `main` 分支上每次修改 `server/` 下的文件都会自动重新部署；开发分支上未合并的改动不会被部署。

你只需要做两件事：

1. **创建 Cloudflare API 令牌**：Cloudflare 控制台 → 右上角头像 → **我的个人资料 → API 令牌 → 创建令牌** → 选择模板 **「编辑 Cloudflare Workers」** → 账户资源选你的账户，区域资源选「所有区域」→ 创建并复制令牌。
2. **在 GitHub 仓库里添加 3 个 Secret**：仓库 → **Settings → Secrets and variables → Actions → New repository secret**

   | 名称 | 值 |
   |---|---|
   | `CLOUDFLARE_API_TOKEN` | 上一步复制的令牌 |
   | `IVIE_AUTH_TOKEN` | 自己生成的一长串随机字符（至少 24 位），之后要填进 App |
   | `ANTHROPIC_API_KEY` | 你的 Anthropic API Key |
   | `NOTION_TOKEN` | 可选。Notion 内部集成的密钥，见文末「Notion」一节 |

然后在仓库的 **Actions → 部署唤醒服务** 里运行（或重新运行）工作流。运行结束后，摘要页会显示服务地址（形如 `https://ivie.<你的子域>.workers.dev`）。

说明：

- Worker 的名字取自 `server/wrangler.toml` 里的 `name`（默认 `ivie`）。如果账户里已有同名 Worker，它会被这份代码覆盖。
- 密钥只作为 GitHub 的加密 Secret 保存，工作流通过环境变量把它们传给 Cloudflare，不会写入日志或仓库。
- 如果令牌能访问多个 Cloudflare 账户，再添加一个 Secret：`CLOUDFLARE_ACCOUNT_ID`。
- 如果仓库是公开的，Actions 的运行日志和摘要（包含服务地址，不包含任何密钥）对所有人可见。服务地址本身不是机密——除存活检查外的接口都需要口令。

### 方式 B：命令行

```bash
npm ci                # 在仓库根目录：安装 Notion SDK
cd server
npx wrangler login
npx wrangler kv namespace create ivie-wake-state   # 把输出的 id 填进 wrangler.toml
npx wrangler secret put AUTH_TOKEN
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put NOTION_TOKEN        # 可选
npx wrangler deploy
```

### 在 App 里连接

1. iPhone 上先把 ivie **添加到主屏幕**，并从主屏幕图标打开（iOS 16.4 及以上才支持 Web Push，且仅限主屏幕模式）。
2. 设置 → 主动消息 → 启用 → 模式选「唤醒服务」。
3. 填入服务地址和访问口令（`AUTH_TOKEN`）→「检查服务状态」。
4. 「订阅系统推送」（会请求通知权限）→「发送测试通知」确认能收到。
5. 之后正常聊天即可。模型可以用 `schedule_wake` 预约；也可以设置「默认唤醒间隔」。

## 可选变量

| 变量 | 作用 |
|---|---|
| `ALLOWED_ORIGIN` | 把 CORS 限制为你部署 PWA 的来源，例如 `https://xxx.github.io`。默认 `*`（接口本身仍需口令） |
| `VAPID_SUBJECT` | VAPID 声明里的联系方式（`mailto:` 或 `https:` 地址）。默认使用 Worker 自己的地址 |
| `ANTHROPIC_BASE_URL` | 仅在你需要把请求发往自己的网关时设置 |

## 接口

| 方法与路径 | 说明 |
|---|---|
| `GET /` | 存活检查（无需口令） |
| `GET /status` | VAPID 公钥、当前预约、是否已配置 Key / 订阅 |
| `PUT /state` | 上传预约与上下文快照（整体覆盖） |
| `GET /outbox` | 取回后台唤醒的结果与服务端当前预约 |
| `POST /ack` | 确认已取回，服务端删除对应结果 |
| `POST /run` | 立即执行一次唤醒（客户端「立即唤醒一次」使用） |
| `POST /test-push` | 发送一条测试通知 |
| `DELETE /state` | 清除上下文快照、预约、订阅与 outbox |
| `GET /notion/status` | Notion 是否已配置、当前范围、可选的范围 |
| `POST /notion/root` | 选定范围（只能从集成实际可访问的候选中选） |
| `POST /notion/tool` | 执行一个 Notion 操作（列出 / 搜索 / 读取 / 新建 / 追加 / 修改 / 移入回收站）。带 `raw: true` 时附带页面对象、全文、续页标记和范围信息，供 ivie 的 Notion App 界面使用 |

## 用量与限制

- Cron 每分钟读一次 KV（约 1440 次/天），远低于免费额度的 10 万次读取/天。
- 每次对话结束、每次唤醒各写一次 KV。免费额度是 1000 次写入/天；一天聊几百个回合以上时可能触及，届时同步会失败（不影响本地聊天），可升级付费计划或调低使用频率。
- 触发精度为分钟级。KV 是最终一致的存储：在预约到点前一分钟内才上传的修改，偶尔可能要到下一分钟才被 Cron 读到。
- 状态读写不是原子操作。单人使用下冲突窗口很小（Worker 在写回前会重新读取并合并），但如果恰好在一次唤醒收尾的瞬间上传新状态，这次上传可能被覆盖，下一次对话结束时会再次同步。
- 每次唤醒 = 一次 Anthropic API 调用，费用与平时聊天相同；可用「每日唤醒上限」「最短间隔」「免打扰时段」控制。
- API 调用失败时每 5 分钟重试，最多 2 次，仍失败则把错误作为一条记录交给客户端显示。
- 「每日唤醒上限」为 0 表示不限；达到上限后预约顺延到第二天零点。
- 免费版 Worker 每次调用有 10ms 的 CPU 时间限制（等待网络不计入）。状态解密与推送加密都很轻，但未在真实环境中实测；如果日志里出现 CPU 超限，可调低「上传最近消息条数」。
- 设计为**单用户**：一个 Worker 对应一个人的一台主力设备（多台设备共用时，推送只发给最后订阅的那台）。

## 本地测试

```bash
node tests/worker.test.mjs
```

测试在 Node 里直接运行 `worker.js`，并用独立的 `node:crypto` 实现解密推送载荷、校验 VAPID 签名。另外已在本地的 Workers 运行时（`wrangler dev`）下验证过定时触发、状态加密与唤醒流程。

## Notion

让 ivie 和模型读写你在 Notion 里的随笔。密钥只保存在这个 Worker 里。

### 设置

1. 在 <https://www.notion.so/profile/integrations> 新建一个**内部集成**。权限勾选「读取内容」「更新内容」「插入内容」即可，不需要用户信息和评论。
2. 在 Notion 里打开随笔所在的数据库或页面，右上角菜单 →「连接」→ 添加这个集成。**只连接这一处**：集成能访问的范围就是你连接给它的内容及其下级。
3. 把集成的密钥添加为 GitHub Secret `NOTION_TOKEN`（或 `wrangler secret put NOTION_TOKEN`），重新部署。
4. 在 ivie 的「设置 → Notion」里点「检查 Notion 连接」，然后打开「向模型提供 Notion 工具」。

### 范围

- 集成只能访问一个顶层数据库或页面时，它自动成为范围。能访问多个时，需要在 ivie 里选定一个；选择会保存在 Worker 的状态里。
- 范围是数据库时，「页面」指它的条目；范围是页面时，指它的子页面。条目或子页面内部再嵌套的页面也在范围内。
- 每一次读写，Worker 都会沿页面的上级逐层检查它是否位于范围之内，不在则拒绝——即使集成本身被多连接了别的内容。

### 数据

- Worker **不保存**任何 Notion 页面的内容，只是在 ivie / 模型与 Notion 之间转发。保存的只有选定范围的 id、标题和图标（与其他状态一起加密存入 KV）。
- 读取使用 Notion 的 Markdown 接口，返回的就是页面原文：粗体、斜体、行内代码以 `<b>`、`<i>`、`<code>` 表示，其余是常规 Markdown。
- 修改使用「查找并替换」：只动指定的那段文字，其余内容不变；Notion 会拒绝任何会删除子页面或数据库的修改。从不整页覆盖。
- 删除是把页面移入 Notion 的回收站，可以恢复。模型的删除权限默认关闭，由 ivie 的设置控制。

### 已实测的行为（2026-03-11 版 API）

- 正文开头的一级标题会被 Notion 当成页面标题吞掉。Worker 在它与页面标题不同时，会在前面垫一个空段落来保住它（页面顶部因此多一个空行）；相同时让它自然合并。
- 按标题搜索有索引延迟，刚新建的页面要过一会儿才能搜到；列出条目是即时的。
- 搜索结果可能包含数据库模板，所以列出条目用的是数据库查询而不是搜索。
- 找不到要替换的原文、或原文出现多次时，Notion 会明确报错，Worker 把它转成给模型看的说明。

### 验证

仓库的 Actions 里有一个手动运行的工作流「验证 Notion 连接」。它用真实的 `NOTION_TOKEN` 直接调用 `notion.js`，检查范围识别、列出、分段读取、范围外拒绝、新建、追加、修改、出错说明和删除权限。日志只包含数量和通过与否，不包含你的页面标题或正文。写入测试会新建名为「ivie 连接测试（可删除）」的页面，结束后移入回收站。

