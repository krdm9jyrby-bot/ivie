# 部署

> 按需查阅：改部署工作流、`server/wrangler.toml`、密钥配置时读。部署相关的**规则**（不从开发分支部署、日志不输出内容等）在 `CLAUDE.md`。回到索引：[`docs/HANDOVER.md`](../HANDOVER.md)。

## PWA

GitHub Pages 从 `main` 自动发布（仓库的「pages build and deployment」）。无构建命令。

## 唤醒服务

`.github/workflows/deploy-wake.yml`：**只在 `main` 上**自动触发（改动 `server/**`、`js/wake-core.js`、`js/notion-tools.js`、`package-lock.json` 或工作流本身时），也可手动运行。步骤：安装依赖 → 跑 Worker 测试 → 识别账户 → 创建或复用 KV 命名空间 `ivie-wake-state` → `wrangler deploy` → 上传密钥 → 连通性检查。

- Worker 名称：`ivie`（`server/wrangler.toml`）。地址形如 `https://ivie.<子域>.workers.dev`，在部署日志和 Cloudflare 控制台里能看到。
- KV 绑定：`IVIE`。Cron：`* * * * *`。wrangler 固定为 4.169.0。

## GitHub Secrets（仓库 → Settings → Secrets and variables → Actions）

| 名称 | 用途 | 状态 |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | 部署用的 Cloudflare 令牌 | 已配置 |
| `IVIE_AUTH_TOKEN` | 客户端访问唤醒服务的口令 → Worker 的 `AUTH_TOKEN` | 已配置 |
| `ANTHROPIC_API_KEY` | 后台唤醒调用模型 → Worker 的同名 Secret | 已配置 |
| `NOTION_TOKEN` | Notion 内部集成的密钥 → Worker 的同名 Secret | 已配置 |
| `CLOUDFLARE_ACCOUNT_ID` | 可选，令牌能访问多个账户时才需要 | 未配置（自动识别可用） |

Worker 运行时读到的是：`AUTH_TOKEN`、`ANTHROPIC_API_KEY`、`NOTION_TOKEN`，以及可选变量 `ALLOWED_ORIGIN`、`VAPID_SUBJECT`、`ANTHROPIC_BASE_URL`。

## 另外两个工作流（都只能手动运行）

- **验证 Notion 连接**（`notion-verify.yml`）：用真实 token 直接调用 `server/notion.js`。**会在随笔库里新建名为「ivie 连接测试（可删除）」的页面，结束后移入回收站。**
- **检查线上服务**（`check-service.yml`）：只读。查线上 Worker 的状态，以及它到 Notion 的链路。

## 要知道的事实

- 密钥上传后新版本要几秒才生效；部署工作流的状态检查会等到一致。
- 换了 `IVIE_AUTH_TOKEN` 之后，KV 里的旧状态无法解密，等同于清空（推送要重新订阅）。
- 曾经因为工作流里留了分支触发条件，一次推送把未合并的 Worker 代码传到了线上；取消运行时上传已经完成，事后用 `main` 重新部署恢复。这是「不从开发分支部署」那条规则的来历。
