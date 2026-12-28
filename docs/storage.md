# ~/.amicrew 目录布局（agentDir）

路径统一定义在 `server/paths.ts`。测试用 `AMICREW_HOME` 覆盖，避免污染真实配置。

## 顶层

仓库 `prompts/` 里放着两个提示词模板：`GLOBAL.md` → 全局提示词、`BOTCHIEF.md` → 主 Bot 提示词；仓库 `skills/` 里放着内置技能模板。`~/.amicrew/GLOBAL.md` / `bots/<主Bot>/AGENT.md` / 技能目录缺失时按模板初始化，`{{DOCS_DIR}}` 等占位符注入时才解析，文件里不烤死绝对路径；仓库位置走环境变量 `AMICREW_REPO_ROOT`（启动时自动设好）。

| 路径 | 作用 |
|---|---|
| `GLOBAL.md` | 全局提示词。**不能**叫 `SYSTEM.md`（会被 pi 当成自定义 system prompt 顶掉默认提示词）；缺失时按仓库 `prompts/GLOBAL.md` 模板初始化 |
| `USER.md` | 用户画像段 |
| `auth.json` | 模型凭证（网页「配置 › 模型」写入；**只存 key，不进 git / 日志**） |
| `models.json` / `models-store.json` | 自定义 provider 定义（网页「配置 › 模型 › 自定义端点」写入，**不含 key**）/ pi 动态刷新的目录缓存 |
| `settings.json` | 全局设置：`defaultThinkingLevel`、`continuity`、`shaping`（消息塑形：`enabled`、`budgetTokens`、`keepRatio`、`summaryPrompt`、`summaryMaxTokens`、`summaryModel`、`summaryThinking`、`summaryTimeoutMs`；每个请求读一次，缺省即默认值）。历史键 `globalPromptMode` 已废弃（写了也不读） |
| `mcp.json` / `mcp-auth.json` | 全局 MCP 服务器（pi 原生读）/ 其认证缓存 |
| `websearch.json` | 联网搜索配置（0600）：`defaultProvider` + `providers`（`deepseek` / `exa` 各自的 `enabled` / `apiKey` / `baseUrl` / `maxResults`）。key 不回显前端 |
| `env.json` | 环境变量补丁（平铺字符串，启动时并进 `process.env`，已存在的不覆盖）。给 MCP 的 `${VAR}` 用 |
| `skills/` / `skills.json` | 全局技能目录 / **禁用清单**（默认全启用） |
| `skills-market.json` / `mcp-market.json` | 市场安装来源（与启停状态分开记：一个「从哪来」，一个「开不开」） |
| `plugins.json` | pi 扩展清单（amicrew 的真相）；`settings.json.packages` 由它同步 |
| `tinycompact.json` | 外部 tinycompact 扩展的残留配置（已从 amicrew 移除，文件可删） |
| `quota.json` | 额度窗口状态，按 provider 分键（额度是账号级的） |
| `idempotency.jsonl` | 幂等记录 |
| `state/` | `last-good-commit.json`（自更新回滚点）、`restart-attempts.json`、`pending-restart.json`、`restart-recovery.json`、`instance.lock`、`pending-queue.json`（「下一轮」排队，重启后自动接回）、`read-watermarks.json`（侧栏已读水位，botId → 时间戳，只增不减） |
| `app/` | **npx 安装形态**的程序本体（`npx amicrew` 装到这里；`app/node_modules/amicrew` 就是程序根，`dist/` 是编译后的 JS）。源码部署没这个目录 |

## 每个 Bot `bots/<botId>/`

| 路径 | 作用 |
|---|---|
| `bot.json` | 配置（snake_case）：`model_id`、`thinking_level`、`workspace_path`、`description`、`channels`、`mcp_ids`、`cron_task_ids`、`session_id`、`status`、`last_input_at`、`last_duration_ms`。**没有 `identity`** —— 角色与规则在 `AGENT.md` |
| `AGENT.md` | Bot 级提示词段。用**单数**（pi 只认复数 `AGENTS.md`）。**规范：必含「身份 / 使命 / 沟通风格 / 边界」四节**（主 Bot 用 `amicrew_bot` 建 / 改 Bot 时按此校验，缺节拒绝；页面手改不拦）。主 Bot 首次创建按仓库 `prompts/BOTCHIEF.md` 初始化（名称 Amy / 头像 sunny / 描述 / 不带标签） |
| `skills/` | Bot 专属技能（同 id 覆盖全局）。主 Bot 的 `amicrew-selfupdate`（自我改进流程）缺失时从仓库模板复制 —— 其他 Bot 看不到这条 |
| `MEMORY.md` / `memory-state.json` / `memory-backup/` | 长期记忆（两区）/ 提取游标与上次复盘结果 / 变更备份 |
| `tasks.json` | 待办列表 + 运行时状态（`state.last_turn_end_at` 静默锚点、`state.runner_disabled_reason`） |
| `mcp.json` | Bot 专属 MCP（不受 `mcp_ids` 白名单影响，由 loader 在 `session_start` 时合并） |
| `sessions/` | 会话转录（JSONL，pi 格式，`<时间>_<sessionId>.jsonl`）+ 每日对话导出 `YYYY-MM-DD.chat.txt`（记忆原料）+ 每日主线摘要 `YYYY-MM-DD.summary.txt`（跨天复盘产物；索引只认 `.jsonl`） |
| `cron/` | 定时任务**独立会话**转录：默认每天一份 `c_<taskId>_<YYYYMMDD>.jsonl`（显式 `fresh:false` 才是固定的 `c_<taskId>.jsonl`、上下文跨天累积）。故意不放 `sessions/` —— 索引只扫那边，所以它不进主对话视图 |
| `blobs/` | 附件索引 `_index.json`（名字 / MIME / 大小 / 落盘绝对路径），按需创建。附件本体在工作目录（老附件仍是 `<id>.bin`，索引有兼容读法） |
| `<platform>.json` | 渠道凭证（0600）：`feishu.json` / `telegram.json` / `discord.json` / `slack.json` / `mattermost.json` / `dingtalk.json`；形状 `{ platform, enabled, allowedUsers, credentials }`（旧的扁平飞书形状仍可读） |
| `cron.json` / `cron_runs.jsonl` | 定时任务配置 / 执行记录（append-only） |
| `bot_dispatches.jsonl` | Bot 派发记录（按**发起方**存） |
| `avatar/` | 分身**独立会话**转录（`a_<avatarId>.jsonl`，一个分身一份、用完即弃）；同样在 `sessions/` 之外、不进主对话视图 |
| `avatars.jsonl` | 分身记录（append-only，两行式：创建 / 终结） |
| `last-chat.json` | 最近一次入站所在会话（带 `channel_id`）—— 必须落盘，否则重启后回不了渠道 |

## 工作目录（不在 agentDir 内）

`bot.json` 的 `workspace_path`，缺省主 Bot 用 `os.homedir()`、新建 Bot 由创建时指定。
附件落在这里、保持原文件名 —— 模型以它为家，人也直接能在编辑器里看到。

## 会话转录里的 amicrew 条目

pi 原生条目之外，amicrew 往 session JSONL 里追加五种 `custom` 条目，常量集中在 `server/storage/amicrewTypes.ts`。
**进不进模型上下文不一样**，别一律当「只给界面看」：

| customType | pi 条目类型 | 进上下文？ | 干什么 |
|---|---|---|---|
| `amicrew.message` | `custom_message` | ✅ 进（带来源标注） | 用户输入。amicrew 的用户消息不走 pi 的 `user`，全走这条 —— 扩展靠 customType 才认得出「用户说的话」；`details` 存结构化来源（source / messageId / turnId / platformEventId）与 `amicrew_message` 留言 |
| `amicrew.shaping` | `custom_message` | ✅ 进（`display: false`） | 消息塑形的摘要，塑形的「起点」：它之前的消息已被它代表，下一个请求从它之后开始累计。读取侧只认 `amicrew.message` 作消息，所以它不进网页的回合列表 |
| `amicrew.turn` | `custom` | ❌ 不进 | 回合元数据，只供 UI 与查询 |
| `amicrew.steer` | `custom` | ❌ 不进 | 轮内补充的那句话 —— pi 已把 steer 原文写进上下文，这条只是给 UI 看的（不认它，用户在 web 上看不到自己插的那句话，刷新后也没有） |
| `amicrew.steer.cancelled` | `custom` | ❌ 不进 | 轮内补充被撤回（排队面板点了 X）。单独一个 customType 而不是「再写一条 `amicrew.steer` + cancelled」—— 同一 messageId 落两条会让消息列表出现两条；读侧读到就把对应消息标成 cancelled |

成对分页时 `amicrew.steer` **不能**当锚点，否则会把一对消息劈开。
