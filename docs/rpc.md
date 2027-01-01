# RPC 方法与事件主题

传输：`POST /rpc`（JSON-RPC 2.0 单对象：`{ jsonrpc, id, method, params }`，不批量），事件走 `GET /events`（SSE）。方法名与相位登记在 `server/rpc/registry.ts`（单一来源），实现在 `server/rpc/methods.ts`。
另有两个非 RPC 端点：`GET /events`（SSE）、`POST /upload?botId=<id>`（原始二进制 + `X-File-Name` 头，返回 `Attachment`）。

## 已实现的方法域

| 域 | 方法 | 用途 |
|---|---|---|
| auth | `auth.status` / `auth.login` / `auth.logout` | 连接身份（本地服务，无登录）；模型凭证写入 / 删除（`logout` 删掉的是默认模型所在的提供商时立刻重选，返回 `defaultChangedTo`）。`login` 收 `{ provider, answers }`：pi 问几步就答几步，答不全返回 `{ status: "needs_input", prompts }` 且**不写盘**；成功返回 `{ status: "ok", info }`。密钥只落 `auth.json`，不回显、不进日志
| health | `health` | 健康检查 |
| state | `state.snapshot`、`sync.since` | 全量快照 / 增量补事件（重连与重启后同步） |
| bot | `bot.list` / `bot.get` / `bot.create` / `bot.update` / `bot.delete` / `bot.status` | 增删改查与工作状态。`description` 是一句话职责（进 bots 段）。`create` 的 `prompt`、`update` 的 `patch.prompt` 写 `bots/<id>/AGENT.md`（**不是** bot.json 字段）。`avatar` 必须是预设 id（空 / 不传 = 名称首字头像）；模型与思考等级不传 = 跟随全局默认 |
| inbox | `inbox.summary` / `inbox.markRead` | 侧栏聚合（一次拉全部 Bot）：`lastMessageAt`（按「最后一条对外可见的答复」排序：终答复 endedAt / 结果类留言 createdAt，回合进行中的中间产物不算）、`replyAts`（主会话每轮**终答复**时间线，外加结果类留言 — `note` 留言 / 不带 `turnId` 的分身结果与派发回投，以 Bot 名义发出、同样算未读（自动继续触发的结果输入带 `turnId`，由对应回合的终答复计入，不重复计）；被派发来的回合（`source.kind=bot, role=dispatch` 开的回合）不算未读也不抬排序）、`tasks`（approved + running）、`proposals`（待批）、`readAt`（已读水位，存 `state/read-watermarks.json`）。`inbox.markRead` 收 `{ botId, at }`，水位**只增不减**，返回整份 `readAt`。未读数 = `replyAts` 里大于 `readAt[botId]` 的条数。只读主会话，定时任务独立会话不计入 |
| message | `message.send`、`message.list` | 发消息（返回 `disposition`：`started` / `steer` / `queued`；`attachments: [{ref}]` 只传句柄）、按「对」分页取历史 |
| turn | `turn.get` / `turn.abort` / `turn.steer` | 取回合、打断、插入补充 |
| queue | `queue.list` / `queue.cancel` | 两套队列快照（已加入任务 / 下一轮排队）/ 撤回还没被模型看到的输入（`bucket` = `steer` / `next`） |
| model | `model.list` / `model.default` / `model.providers` / `model.provider.add` / `model.provider.remove` / `model.probe` / `model.limits.set` / `model.enable.set` / `model.import.scan` / `model.import.apply` | `list` = **已配置**提供商里**已选**的模型（以运行时目录为准，再按 `settings.json` 的 `modelEnabled` 过滤）；`providers` = 全量提供商目录（内置 + 自定义，带配置状态 / 凭证来源 / 提问步骤 / 模型总数与 `enabledCount`，已配置项附带模型清单：每个模型带当前生效的 `contextWindow` / `maxTokens`、是否被我们改过、是否 `enabled`）；`provider.add` 写自定义端点到 `models.json`（`api` 只收 `openai-completions` / `anthropic-messages`，key 可选、给了也只进 `auth.json`）；`provider.remove` 连端点带凭证一起删（同样返回 `defaultChangedTo`）；`probe` 两种传参 —— `{ baseUrl, api, apiKey }` 探未提交的表单，`{ provider }` 用已存凭证探已连接端点（密钥不回显），返回 `models: [{ id, contextWindow, maxTokens }]`；`limits.set` 拿 `{ provider, modelId, contextWindow?, maxTokens? }` 改上下文规格 —— 字段不传 = 不动，传 `null` = 删掉这一项回到缺省，正整数 = 写进 `models.json` 的 `providers.<id>.modelOverrides.<modelId>`（pi 的最上层覆盖），写完重读目录并返回刷新后的提供商信息；`enable.set` 拿 `{ provider, modelIds }` 重选已启用模型 —— 勾选清单内置写 `settings.json` 的 `modelEnabled`（全选删掉该项）、自定义改写 `models.json` 的 `models`（只留选中项，允许目录外 id 按回填规格新增）；内置目录外手动 id 也写进 `models.json` 的 `models`（显式带继承的 `api`/`baseUrl`，无可继承值时报错不落盘；取消即移除，`modelOverrides` 保留）；至少留 1 个；取消默认模型时自动重选并返回 `defaultChangedTo`。200 上限**只管自定义端点**；`import.scan` 纯只读扫本机 pi/[CC]/Codex/CodeBuddy/Qwen/ZCode 的本地 API key 配置（不联网、不含 key；订阅 OAuth 不返回也不显示），返回 `{ sources: [{ id, name, path, importable, items: [{ label, detail }], note? }] }`（坏 JSON / 环境变量未设置等本地 API key 配置异常置 `importable: false` + `note`）；`import.apply` 收 `{ sourceIds }` 复制导入，返回 `{ results: [{ id, name, imported, skipped }] }`（不含 key）：内置 key 走 `loginWithApiKey` 入 `auth.json`（已存在的内置 key 记「（已存在）」跳过不覆盖；pi 的 `settings.json` 不带入），自定义端点入 `models.json` + key 入 `auth.json`，按端点 id/baseUrl 去重（重复记 baseUrl 相同跳过原因），完成后 `ensureDefaultModel()` |
| prompt | `prompt.get` / `prompt.set` | 三个作用域（`global` / `user` / `bot`）的提示词读写。`global` 额外带 `mode`（`append` / `replace`，落 `settings.json`）；给别的 scope 传 `mode` 报 `INVALID_ARGUMENT` |
| memory | `memory.get` / `memory.set` / `memory.setBudget` / `memory.history` / `memory.backup` | `MEMORY.md` 读写，全部 **Bot 级**。`get` 返回正文 + 预算 + 各区字数 + `memory-state` + 备份份数；`set` 与 `amicrew_memory` 同一写入路径（超预算报 `INVALID_ARGUMENT`，`details.usage` 带字数）；`setBudget` 夹取 500–8000 / 30–90% 并广播 `bot.updated`；`backup.name` 有白名单校验 |
| task | `task.list` / `task.create` / `task.update` / `task.decide` / `task.retry` / `task.delete` | 待办管理。`list` 返回 `tasks` + `state` + `available` + `proposed`；`decide` 传 `approve`（缺省 true）+ `reason` |
| settings | `settings.get` / `settings.update` | 全局设置（含连续对话开关）。两者返回的都是**实际生效**值：没配置过 `defaultThinkingLevel` 时为缺省 `high`。`update` 收 `{ patch }`，目前只认 `defaultThinkingLevel`：`null` / 空串 = 删掉这个键（回到缺省 `high`），其余必须是 pi 认的档位（`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`），写完返回新的全局配置 |
| websearch | `websearch.get` / `websearch.update` / `websearch.test` | 联网搜索配置（`websearch.json`，全局一份）。`get` 只给 `hasKey`，**永不下发 apiKey**；`update` 收 `{ patch }`（「apiKey 空串=保留、null=清空、非法值不落盘」）；`test` 用已保存配置搜一次，返回 `{ ok, provider, resultCount, sample }` 或 `{ ok:false, error }` |
| shaping | `shaping.get` / `shaping.update` | 消息塑形配置（`settings.json` 的 `shaping` 段，**全局一份**）。`get` 同时返回 `defaults`（引擎里的默认值，「恢复默认」不必前端硬编码）；`update` 收 `{ patch }`，逐个校验（预算非负整数、比例 `(0,1)`、摘要长度 ≥200、摘要思考强度只能 `low/medium/high`、摘要模型必须在**可用模型列表**里），非法报 `INVALID_ARGUMENT` 且**不落盘**。改完不用重启，下个请求生效 |
| skill | `skill.list` / `skill.get` / `skill.save` / `skill.setEnabled` / `skill.delete` | 技能管理 |
| skill.market | `skill.market.search` / `categories` / `detail` / `install` / `uninstall` | 技能市场（ModelScope） |
| mcp | `mcp.list` / `mcp.get` / `mcp.save` / `mcp.setEnabled` / `mcp.remove` / `mcp.setBotServers` | MCP 服务器与 Bot 级范围。前五个可选传 `botId`：传了=读写该 Bot 的 `bots/<id>/mcp.json`；`mcp.list` 传了返回**生效列表**（每条带 `scope: global\|bot`） |
| mcp.market | `mcp.market.search` / `categories` / `variants` / `install` / `uninstall` | MCP 市场（ModelScope）。`search` / `install` / `uninstall` 可选传 `botId`：传了=装到该 Bot 专属文件 |
| channel | `channel.list` / `channel.configure` / `channel.setEnabled` / `channel.test` | 渠道（多平台：飞书 / Telegram / Discord / Slack / Mattermost / 钉钉；`platform` 缺省 = 飞书，`channel.list` 返回全部平台） |
| cron | `cron.list` / `cron.create` / `cron.update` / `cron.delete` / `cron.toggle` / `cron.runs` | 定时任务与运行记录 |
| avatar | `avatar.list` | 列某 Bot 的分身记录（最新在前；只读，分身由 `/avatar` 或 `amicrew_avatar` 发起） |
| file | `file.tree` / `file.reveal` | `tree` 列一层（`path` 相对工作目录，`""` = 根）；`reveal` 在系统文件管理器打开该 Bot 工作目录（**只收 `botId`，不收路径**） |
| fs | `fs.listDirs` | 目录选择器（「工作目录」旁边的「浏览…」）。列**任意**目录下的一层**子目录**（文件不列）：返回 `{ path, parent, entries: [{name, path}], truncated, home }`；不传 `path` = 用户主目录，支持 `~` 展开；到文件系统根时 `parent` 为 `null`；超过 500 项截断并置 `truncated`。**只读目录名，不读内容、不写** —— 所以服务不要绑到公网地址（默认 `--host 127.0.0.1`） |
| usage | `usage.query` | 用量统计 |
| ui | `ui.respond` | 扩展弹的 `ui.request` 回包 |

## 已登记但未实现

- `file.read` / `file.stat`（右栏只用 `file.tree` / `file.reveal`）
- `turn.stop`（用 `turn.abort`）、`turn.tool.result`
- 记忆条目级：`memory.list` / `create` / `update` / `archive` / `restore` / `source`；`review.*`（v3）

## 事件主题

登记在 `server/protocol/topics.ts`：

- Bot：`bot.created` / `bot.updated` / `bot.deleted` / `bot.status`
- 派发：`bot.dispatch.started` / `bot.dispatch.completed`
- 分身：`avatar.started` / `avatar.completed` / `avatar.delivered`（data 带 `avatar: AvatarTask`；`completed` 的 `avatar.pendingDelivery=true` 表示主会话忙、结果暂未投递；`delivered` 在结果投进主会话后发）
- 消息与回合：`message.created`、`message.updated`（目前只用于「已撤回」）、`turn.created` / `turn.started` / `turn.output.delta` / `turn.output.snapshot` / `turn.usage` / `turn.thinking` / `turn.tool.started` / `turn.tool.updated` / `turn.tool.ended` / `turn.completed` / `turn.failed` / `turn.aborted` / `turn.delivered`
- 排队：`queue.updated`（全量快照，前端直接替换）
- 待办：`task.changed`
- 模型额度：`model.quota_exhausted`
- 定时任务：`cron.task.created` / `cron.task.updated` / `cron.task.deleted` / `cron.run.started` / `cron.run.completed`
- 文件：`file.changed`
- 系统：`usage.updated`、`notice`、`heartbeat`、`presence.updated`、`sync.required`
- 扩展交互：`ui.request`
- v3 预留：`memory.entry.*`、`review.batch.ready`、`review.item.updated`

终态事件（`turn.completed` / `turn.failed` / `turn.aborted`）的 data 除 `turn` 快照外还带 `source`（本回合的输入来源，`MessageSource`）—— 前端据此判断这一轮是不是用户自己发起的（完成提示只对 `user` / `channel` 响）。

## 内存缓冲区注意

前端具名事件表（`web/src/lib/events.ts`）必须登记每个要处理的 topic —— 漏登记会静默丢弃，界面不刷新（曾漏过 `model.resume.*` 与 `bot.dispatch.*`、`task.changed`）。
