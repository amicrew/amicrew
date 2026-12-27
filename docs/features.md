# 功能行为

## 多 Bot

每个 Bot 独立工作目录、配置、技能、会话。主 Bot 唯一，只有它能自更新与派发。
状态 `idle` / `running` / `completed` / `failed`：回合开始先落盘 `running` 再广播，界面与磁盘一致。

## 会话与回合

一条用户消息 = 一个回合。回合内可多次调工具，过程以事件流推前端。
`turn.abort` 打断（被打断的回合不产出回复），`turn.steer` 插入补充（见「连续对话」）。

### 回合完成提示

终态事件（`turn.completed` / `turn.failed` / `turn.aborted`）带本回合的输入来源 `source`，
前端 `web/src/lib/notify.ts` 据此提示（**不进 reducer、不走 toast**）：

- 只对**用户发起**的回合响（web `user` / 飞书 `channel`）；定时任务、派发、分身、留言、重启通知一律不响；用户点「停止」也不响。
- **声音**：WebAudio 现场合成（成功 880Hz 一声 / 失败 440Hz 两声），默认开；浏览器要求先有用户手势，
  首次点击 / 按键解锁，没解锁就静默跳过。`localStorage` 的 `amicrew.notify.sound` 置 `off` 可静音。
- **tab 标题 + 图标**：只在人不在这个窗口（页面不可见或失焦）时提醒 ——
  高亮态 `🔔 <Bot名>(n) AmiCrew`（n = 还没看的回合数，超 16 字截断），暗相位只有 `AmiCrew`，
  图标在红 / 蓝 A 字标之间切，同相位闪 8 次（约 6 秒）后**停在高亮态**，人回窗口立刻取消清零。
  没失焦时只出声音；tab 背景色网页改不了，靠换标题 / 图标。

### 附件

「＋」选文件或粘贴截图 → 先 `POST /upload?botId=` 拿句柄，发送时只传 `{ref}`。
图片以 base64 图片块**直接进上下文**；其它文件只把绝对路径告诉模型。单文件 ≤ 20MB。
落 Bot 工作目录、**保持原文件名**（重名改 `main (2).ts`，不覆盖），洗掉路径分隔符
（`../../evil.txt` → `evil.txt`）。索引 `bots/<id>/blobs/_index.json`；客户端只给句柄，
不能指定服务端读哪个文件。
## 连续对话（轮内补充 vs 下一轮）

Bot 忙时发消息不报忙，走 `server/runtime/continuity.ts`：小模型单字符判定相关性
（`continuityJudge.ts`，`judgeMaxTokens=512`、单次 5s / 总预算 8s、不重试）。

判定模型**缺省 = 该 Bot 自己的模型**（`judgeThinking: "low"`）；在 `settings.json` 的
`continuity.judgeModel` 里写 `provider/modelId` 可换成专用快模型，配了但不可用时回退到 Bot 自己的。
每次判定打一行 `[continuity] judge ...`（verdict / 模型 / 耗时 / stopReason / 输出 token / 正文）；
**失败也单独打一行**并带模型报错原文（429 / 鉴权 / 模型名写错跟超时长得一样），
最终降级时再汇总一行带全部原因。

| 判定 | 处理 | 界面标记 |
|---|---|---|
| `S` 相关 | steer 插入当前回合，下次模型调用即可见 | 已加入任务 |
| `N` 无关 | 排队，当前回合结束后开新回合 | 下一轮排队 |
| 失败 / 超时 | 一律按下一轮（误 steer 会污染正在跑的任务） | 下一轮排队 |

定时任务与 Bot 派发不参与判定，忙就排队。
开关 `settings.json` 的 `continuity.enabled`，关掉退回旧行为（web 报 `BOT_BUSY`、渠道纯排队）。

「下一轮」队列**落盘**在 `~/.amicrew/state/pending-queue.json`，重启（含自更新）后自动接回
（超过 24h 的项丢弃）；面板上点 X 撤回会同步从盘里抹掉。
**一条起不来不连坐**：某回合启动失败（dispose / 模型不可用 / 429 等）只影响它自己，后面的接着跑。

## 上下文管理（消息塑形 / 记忆）

细节见 context.md（折叠历史 / 摘要时机 / 记忆两区与预算 / 跨天复盘）。

## 渠道（多平台）

支持飞书 / Telegram / Discord / Slack / Mattermost / 钉钉，**一个 Bot 可同时配多条**、各自独立启停。
所有平台都是**长连接**（不需要公网地址）、**只做单聊 + 白名单**（白名单为空 = 拒绝所有人）、v1 只处理文本。
表单结构由 `server/channels/platforms.ts` 下发，前端照着渲染 —— 加平台不用改前端。

入站与 web 输入走同一个调度器，同样有连续对话分流；插入当前回合**不改该回合已有的投递目标**。
web 用户回合完成后顺带把答复发一份到该 Bot 最近会话（接了渠道才发；失败 / 定时 / 派发不同步）。
图片 / 文件 / 语音 / 视频**落盘到 `工作目录/channels/<渠道id>/`**（原名，重名加 `(2)`），提示词给绝对路径；
>20MB 不落盘，清单标「保存失败」。单聊附件下载需有 `im:resource` 权限。

## 定时任务

- 按 Bot 存 `bots/<id>/cron.json`，执行记录 `cron_runs.jsonl`（append-only）。
- 排程：cron 表达式 + 简写 `daily 09:00` / `weekday 09:00` / `weekly Mon 09:00` / `every 30m` / `hourly` / `at <ISO>`。简写只认英文关键字。
- 任务触发的回合里**禁止**创建任务、禁止改**别人**的任务（防套娃）；只允许 `update` / `delete` / `enable` / `disable` **自己**。
- 迟到：平时超 90s 视为服务当时没在跑 → 跳过并推进；**只在重启后 60s 内**放宽到 10 分钟。
- 长流程用「常驻轮询 + 文件里的 NEXT 指针」，别用任务链。
- **执行位置** `target`：
  - `main`（缺省）：投主会话，结果留在会话里；**忙时退避只对它生效**。
  - `session`：独立会话，后台执行、与主会话并发；**默认每次触发用全新会话**（`fresh:false` 才跨天累积）。
    语义是**不干预主会话**：不写 `bot.status`、不推回合事件，摘要进 `cron_runs.jsonl`。
  - **两种位置都不自动发渠道**（`delivery` 已废弃）：要让用户收到消息，在 prompt 里让 Bot 自己调 `amicrew_message`
    —— 缺省发到该 Bot 最近一次入站的会话，换群 / 换渠道不用重建任务。
  - 内部任务（目前只有待办 runner）只能 `main`。
- 触发时正文前统一加 `本次任务由定时任务「<名字>」触发。` + 空行（`internal` 不加；头里不带时刻，由 runtime 注入）。
- 后台结论用 `amicrew_message` `to:"main"`/`to:"<botId>"` 留言（加 `[…留言]` 前缀，**不触发回合、不烧 token**）。

## 时间戳注入

每次请求前 runtime 给用户消息（`role=user` 与 `amicrew.message`：web / 飞书 / 定时任务 / 派发 / 留言）
正文前加 `[YYYY-MM-DD HH:MM] `（本机时区、分钟精度），取消息自己的 `timestamp`。
改的是 pi 的 `context` 深拷贝，**不落盘、页面不显示**，只给模型看。
`server/runtime/timestamp.ts`，装配在 `server/runtime/extensions.ts`。

## 待办（Task）

Bot 的「要干什么」清单（有审批与生命周期）；定时任务是「几点干什么」的闹钟。存 `bots/<id>/tasks.json`。

- 唯一正文 `description`（旧数据的 `title` 读取时拼进正文）。
- 状态：`proposed` → `approved` → `running` → `done` / `failed`；`rejected` 是拒绝 / 撤回终态。
- 审批（`server/tasks/service.ts`）：用户回合里提案 → 直接 `approved`；Bot 在**自治回合**（cron / 重启通知）提案 → `proposed`（不许自己给自己批活）。
- 来源看「谁要的」：界面里让 Bot 拆解 → `{kind:"user",byBot:true}`；自治/派发回合提 → `{kind:"bot"}`。
- 可用队列：`approved` 按 `(priority 降序, proposedAt 升序)`，三档 `blocked` / `normal` / `backlog`。
- **待办 runner**（`server/tasks/runner.ts`）：一条 `internal + taskRunner` 内部定时任务
  （固定 id `cron_taskrunner_<botId>`，每 2 分钟），四级纯代码闸门：
  1. 队列空 → 停用（**零 tick、零落盘**）；2. Bot 忙 → 退避；
  3. 距上回合结束 < 10 分钟 → 退避（例外：上一回合本身就是待办 prompt → 按 2 分钟连跑，标志只在内存）；
  4. 取队首 → 标 `running`（`attempts+1`、打心跳）→ 正文换成待办内容
- **绝不 create/delete**：始终同一个 id，只 `patch({enabled})`，否则会留孤儿任务。
- 心跳 reconcile：启动时与每次同步前，心跳超 30 分钟且 Bot 不忙的 `running` 退回 `approved`；
  `attempts >= 3` 转 `failed` 等人工。
- 回合结束兜底：Bot 忘了 `update` 也能推进 —— 成功 → `done`（note「自动标记」），失败 → `failed` + 错误。
- 工具 `amicrew_task`：`list` / `propose` / `update`（只改自己提的，`status` 仅 done/failed）/ `reject`（只撤回自己提的 proposed）。**无** `create`、`delete`。
- runner 不进定时任务列表；用户感知在「待办」tab 顶部状态条（可用几条 / runner 启停 / 退避原因）。

## 系统提示词怎么拼

`buildPromptPlan()`（`server/runtime/prompts.ts`）每回合重读文件，改完下回合生效。

| 段 | 来源 |
|---|---|
| `global_prompt` | `~/.amicrew/GLOBAL.md`（缺失时按仓库根同名模板初始化） |
| `bots` | 其他 Bot 清单（id / 名称 / 职责，排除自己；`description` 空回退 `tag`；仅主 Bot） |
| `bot_prompt` | 「你是「名字」…工作目录：…」一行 + `bots/<id>/AGENT.md` |
| `user_profile` | `~/.amicrew/USER.md` |
| `memory` | `bots/<id>/MEMORY.md`（两区 + 预算，见 context.md） |

五段按上表顺序注入（即 prompt cache 前缀顺序，越靠后越易变）；
用 section 注入，只让变化的段失效缓存。
无 `bot_identity` 段：身份就是 `AGENT.md`，名字与 cwd 由代码补在 `bot_prompt` 最前。
pi 原生提示词只留 tools / rules / skills：`preamble` 换成 amicrew 开场白，`docs` / `cwd` 请求前摘掉（见 pages.md）。

## 斜杠命令

在建回合之前拦下，不进上下文、不消耗模型调用（额度耗尽时照样能用）。
只接管 `model` / `status` / `stop` / `avatar`，其它 `/xxx` 交给 pi；cron 与派发不走这条旁路。

- `/model` 列已启用模型（标出当前）；`/model <序号|provider/id|名字片段>` 切换，下一轮生效
- `/status` 首行状态摘要，次行 `↑上传 ↓下发 缓存 · 上下文 23%（11.8k/51.2k） · 工具 7 次 · 3 次请求`，口径与回合脚注一致；空闲时报上一轮 + 排队条数
- `/stop` 停当前回合（与界面停止按钮同一个 abort 通道，不清队列）

远程（飞书）价值：两者都只读快照 / 只调 abort。

## 429 额度耗尽

撞额度上限 → 回合失败，提示稍后重试或 `/model` 切模型。不探测、不续跑、不冻结定时任务。

## Bot 派发

仅主 Bot 有 `amicrew_bot`（建 / 改 / 删 Bot + 派活；普通 Bot 不注册，主 Bot 的分身注册）：派出去即返回，结果留言贴回发起方主会话（左侧、算未读、不开回合）；派发回合禁止调 `amicrew_message`（终答复即结果）；记录 `bots/<发起方>/bot_dispatches.jsonl`）。

## 分身（avatar）

另一条并发执行线：提示词/技能/工作目录同源，上下文独立；跑完留言贴回主会话（不开回合，算未读，带 token 开销）；主会话在跑时挂起（侧栏绿勾），空闲后补投；`/avatar` 的 prompt 记右侧。
入口 `/avatar` 或 `amicrew_avatar`；深度 1；并发 ≤ 4；重启遗留 running 标 failed；分身有 `amicrew_bot`（与主 Bot 同源）、无 `amicrew_selfupdate`。

## 自更新

只有主 Bot 有 `amicrew_selfupdate`：独立分支 → 提交 → 验证（单测 / 类型检查 / 前端构建）→ 快进合并 → 重启；不过不重启，定时任务回合禁用。须 supervisor 托管。
npm 形态（`~/.amicrew/app`，无 `.git`）：装 `amicrew@latest` → 75 退出重启，回滚记版本号。

## 重启与消息同步

seq 起点取进程启动时刻，客户端据此识别重启 → `sync.required` → 重拉历史 + `?since=` 补断层。
10s 发 `heartbeat`，30s 无帧即重建（半开连接会挂死不报错）。
