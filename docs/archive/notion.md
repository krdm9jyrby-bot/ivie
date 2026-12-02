# Notion（已停用，归档）

> **2026-12-02 用户停用了 Notion：模型几乎不主动使用，之后的方案不再依赖它。** 代码、工具、设置里的开关和 Worker 的 `NOTION_TOKEN` 都还在，只是不再提供给模型。只有要改 Notion 相关的代码（`js/notion*.js`、`js/apps/notion.js`、`server/notion.js`）或重新启用时才需要读。回到索引：[`docs/HANDOVER.md`](../HANDOVER.md)。

## 实测行为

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

## 用户的需求（原话整理）

1. 采用通用页面结构，但**目前只接入 🗝️ 及其下级**，不访问其他页面。
2. 模型可以自主**阅读、新建、追加、编辑**；🗝️ 下**现有的随笔也视为模型自己的内容**，同样可以追加和编辑。**删除权限默认关闭。**
3. （2026-11-28 改过的一条）需要记忆连续性，模型读过的 Notion 内容要自动进入后续对话、新会话和唤醒的上下文，不必反复读取；是否再次查阅由模型自己决定。实现见 notion.md「读过的页面」。（对话记录里较早的读取结果仍然只留引用，原文改由 system 的 `<notion_pages_read>` 提供。）
4. 没读过的随笔不自动放进上下文，按需读取。（读过的见上一条。）
5. **保留原文和第一人称表达，不自动总结或改写。**
6. **Notion 是唯一权威来源**，不另建数据库。（读过的页面在本机和唤醒服务各有一份副本，只是「模型当时读到的样子」，每页标着时间；用户已接受唤醒服务加密保存这些原文。）
7. 通过现有的 Cloudflare Worker 代理，**密钥只在服务端**。
8. **正常聊天和后台唤醒时都要能调用 Notion 工具。**（都已完成，见 wake.md「唤醒的工具循环」。）
9. 要能在 ivie 内**浏览、阅读、编辑**已授权的页面。（已完成：Notion App，见 notion.md「Notion App」。）

## Notion App（原 5.1）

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
代价是只覆盖常见语法；认不出的一律按原文显示。格式依据：notion.md「实测行为」 的实测结果，加上 Notion 官方连接器自带的格式说明（`notion://docs/notion-flavored-markdown-spec`，开发环境里读得到；`developers.notion.com` 被网络策略拦住，读不到）。

**未验证 / 已知的局限**（都只有模拟测试）：
- 真实 Notion 对「跨多行的 `old_text`」（重复文字时才会用到）和「`new_text` 为空」的处理。
- 真实页面的渲染效果：公开 API 的 `markdown_version: 'v2'` 与连接器的格式说明是否完全一致没有核实；嵌套块的缩进方式也没有实测。出现偏差时的表现是「按原文显示」，不会丢内容。
- 图片、文件等媒体只显示占位；行内公式（`$…$`）按原文显示（避免把金额误判为公式）。
- 子页面（`<page url>`）可以点开，但只在根为页面、且子页面在范围内时才读得到。
- 真机上的键盘、下拉手势、文字选择与点按之间的手感。

## 读过的页面进入之后的上下文（原 5.5）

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

## 删除权限（原 5.11 第 6 条）

6. **Notion 删除权限放到服务端**：审查发现 `/notion/tool` 原来信任请求体里的 `allowDelete`，后台唤醒信任上传的 `config.notionDelete`——模型自己绕不过去（它只控制工具的 `name` 和 `input`，客户端与 Worker 都按设置拦截），但权限的判定在请求方手里。现在权限存在 `state.notion.allowDelete`，只有 `POST /notion/permissions` 能改；`/notion/tool` 和后台唤醒只看它。用户自己在 Notion App 里的删除改走 `POST /notion/trash`（模型的工具调用到不了）。设置里的开关先改服务端、成功后才改本机；「检查 Notion 连接」时本机开关以服务端为准。
   - **口令仍然等于全部权限**：拿到 `AUTH_TOKEN` 的人可以调用这两个接口。要防这一点得把开关放到口令够不着的地方（例如 Worker 的环境变量），用户没有要求，未做。
   - 新旧版本交错的几分钟里（Pages 与 Worker 各自部署、手机还没更新）：旧客户端在 Notion App 里删除会被拒绝；新客户端遇到旧 Worker 时这两个新接口是 404。更新到构建 13 且 Worker 部署完成后恢复。

## 其他

- `notion_search` 并入 `notion_list` 的想法（2026-12-02 讨论过）随停用作废。
- **验证 Notion 连接**（`notion-verify.yml`）：用真实 token 直接调用 `server/notion.js`。**会在随笔库里新建名为「ivie 连接测试（可删除）」的页面，结束后移入回收站。**
- Notion 的界面与模型工具共用 `/notion/tool`：改 `server/notion.js` 的返回内容时，注意 raw 之外的字段都会进入模型的上下文。
- Notion：搜索只匹配标题且有索引延迟；开头一级标题与页面标题不同时，页面顶部会多一个空行；范围为页面的路径未经真实验证。
- 模型读过的 Notion 原文有三处副本：本地聊天记录里的工具结果、本机的 `kv.notionRead`、唤醒服务快照里的 `notionRead`（后两处可在设置里关闭 / 清空）。用户已知情并接受。
- Notion 验证在用户的 Notion 里留下过 6 个测试页面（都在回收站）。其中第一个因为开发时的误判，建成了某篇随笔的子页面；那篇随笔的正文未被改动。
