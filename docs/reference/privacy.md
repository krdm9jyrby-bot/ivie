# 隐私与数据安全

> 按需查阅：改数据清除、同步、接口地址校验时读。回到索引：[`docs/HANDOVER.md`](../HANDOVER.md)。

## 2026-11-29 隐私审查后的修复（原 5.11）

2026-11-29 做了一次只读的隐私审查（结论：没有向无关第三方泄露，仓库与历史里没有密钥；图片经 canvas 重新编码，不带 EXIF）。用户确认修复下面几项，其余存储、备份、日志、记忆机制保持原样。

1. **关闭主动消息 / 清空数据时连不上唤醒服务**：`disconnectServer` 原来先删本机记着的 `kv.serverLink` 再发 `DELETE /state`，失败就再也无从清除。现在成功后才删；失败时保留，`reconcileLink` 在启动、回到前台、改动主动消息设置时重试（用户刚改设置时失败会提示）。服务端回 401 视为已清除（口令换过，旧数据解不开）。`wipeAll` 没能清除时抛出 `server_not_cleared`，设置页先询问，确认后才 `wipeAll({ force: true })`。`syncServer` 上传完成时如果主动消息已被关闭，立即再清一次。
2. **删除会话不同步**：`deleteConversation` 多发一个 `history-changed`。为了不在删掉最后一个会话后凭空多出一个新会话，`buildSnapshot` 用 `targetConversation(job, { create: false })`（没有会话时上传空的消息列表；后台唤醒有结果要写入时才新建，和原来一样）。
3. **清除之后旧唤醒写回**：state 里加了 `epoch`，`DELETE /state` 时换新值。`runDue` 开始时记下，收尾时重新读取，不一致就整个作废（不写 outbox、日志、预约、计数，不推送），返回 `discarded: true`。这样「清除后立刻重新开启」时，旧唤醒也不会往新状态里写。手动唤醒（上下文随请求带来）同样检查。**局限**：KV 最终一致，收尾时读到的仍可能是清除之前的旧状态（最多约 60 秒），这种情况下拦不住；彻底解决仍然需要 Durable Object（见status.md「已知问题」）。
4. **删除带工具调用的回复**：`deleteMessage` 一并删除回答这些 `tool_use` 的工具结果记录。**此前已经留下的孤立工具结果没有清理**（不会发给模型；删除所在会话时会一起删掉）。
5. **只允许 HTTPS**：`settings.js` 的 `secureUrl`（`localhost` / `127.0.0.1` 可用 http，测试靠它）。用在三层：设置页的输入框（`textField` 的 `check`，不合要求不保存）、发请求之前（`anthropic.js` 的 `baseUrl`、`proactive.js` 的 `api`、`notion.js` 的 `call`、`tts.js`）、`index.html` 的 CSP `connect-src`。说明：正式环境（https 页面）里浏览器本来就会拦截 http 请求，这一项主要是给出明确的提示，并覆盖非 https 托管的情况。
6. Notion 删除权限放到服务端：见 `notion.md`「删除权限」。

**未验证**：以上都只有模拟测试；真机上断网时关闭主动消息的提示与重试没有实测。
