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

- 只对**用户发起**的回合响（web 输入 `user` / 飞书 `channel`）；定时任务、派发与回投、留言、
  重启通知一律不响；用户自己点「停止」也不响。
- **声音**：WebAudio 现场合成（成功一声 880Hz，失败两声 440Hz），默认开；
  浏览器要求先有用户手势，首次点击 / 按键时解锁，没解锁就静默跳过。
  `localStorage` 的 `amicrew.notify.sound` 置 `off` 可静音（暂无 UI 开关）。
- **tab 标题 + 图标**：只在人不在这个窗口（页面不可见或窗口失焦）时提醒 ——
  高亮态标题 `🔔 <Bot名>(n) amicrew`（n = 还没看的回合数，名字是最近答完的那个 Bot，超 16 字截断）、
  暗相位只有 `amicrew`，图标在红色 / 蓝色 A 字标之间切，两者同相位闪；
  闪 8 次（约 6 秒）后**停在高亮态**；人回到窗口（聚焦 / 点进页面）立刻取消高亮并清零。
  窗口没失焦时只出声音（同时和多个 Bot 聊时靠它分辨谁答完了）。
  （tab 本身的背景色网页改不了，只能靠换标题 / 图标内容。）

### 附件

「＋」选文件或粘贴截图 → 先 `POST /upload?botId=` 拿句柄，发送时只传 `{ref}`。
图片以 base64 图片块**直接进上下文**；其它文件只把绝对路径告诉模型。单文件 ≤ 20MB。
落在 Bot 工作目录（`bot.json` 的 `workspace_path`）、**保持原文件名**，重名改 `main (2).ts`（不覆盖）；
落盘名洗掉路径分隔符（`../../evil.txt` → `evil.txt`）。索引在 `bots/<id>/blobs/_index.json`，
客户端只有不透明句柄，没法指定服务端读哪个文件。

## 连续对话（轮内补充 vs 下一轮）

Bot 忙时发消息不报忙，走 `server/runtime/continuity.ts`：小模型单字符判定相关性
（`continuityJudge.ts`，默认 `judgeMaxTokens=512`、单次 5 秒 / 总预算 8 秒、不重试）。

判定模型默认 `opendesign/deepseek-v4.1-flash`（`judgeThinking: "low"`，实测 1.6-2.1s；
haiku 3.9-5.1s，有一次顶到 5s 超时线），**不可用时回退到该 Bot 自己的模型**。
判定走在 send 的同步路径上，快一秒用户就少等一秒。
每次判定都打一行 `[continuity] judge ...` 日志（verdict / 模型 / 思考等级 / 耗时 /
stopReason / 输出 token / 正文）；**判定失败也单独打一行**（带模型报错原文 ——
429 / 鉴权 / 模型名写错跟超时长得一样，不留原始错误就只能看见「判定总是 next」），
最终降级时再汇总一行带全部原因。

| 判定 | 处理 | 界面标记 |
|---|---|---|
| `S` 相关 | steer 插入当前回合，下次模型调用即可见 | 已加入任务 |
| `N` 无关 | 排队，当前回合结束后开新回合 | 下一轮排队 |
| 失败 / 超时 | 一律按下一轮（误 steer 会污染正在跑的任务） | 下一轮排队 |

定时任务与 Bot 派发不参与判定，忙就排队。
开关 `settings.json` 的 `continuity.enabled`，关掉退回旧行为（web 报 `BOT_BUSY`、渠道纯排队）。

「下一轮」队列**落盘**在 `~/.amicrew/state/pending-queue.json`，重启（含自更新）后自动接回
（超过 24h 的项丢弃）。面板上点 X 撤回会同步从盘里抹掉。
**一条起不来不连坐**：某个回合启动失败（运行时 dispose / 模型不可用 / 429 等）只影响它自己，
后面排队的气泡原样留存、接着跑（旧实现会把该 Bot 整条队列一起 `#queues.delete`，落盘后更糟：
连「已清空」都写进盘，重启也救不回来）。

## 消息塑形

每次请求前的一次改写（`server/runtime/shaping.ts`），配置在 `settings.json` 的 `shaping` 段
（全局一份，页面「配置 › 消息塑形」，改完下个请求生效、不用重启）。

- **过程折叠没有阈值**：每个请求都把已结束的轮压成它的「消息对」（输入 prompt + 最终结果），
  丢掉的只有轮内过程（thinking / tool_use / tool_result / 中途叙述）。
- **超预算才摘要**：`budgetTokens`（缺省 20000，估算）只管「折叠完的已完成轮还要不要整批换掉」。
  超了就从最新往回保留 `keepRatio`（缺省 0.7）比例，切点之前那批轮整批摘成一段话 ——
  一次触发只调一次模型（`summaryModel` 空 = 跟这次请求的模型，`summaryThinking` 缺省 `low`，
  `summaryMaxTokens` 缺省 2000，`summaryTimeoutMs` 缺省 30000 只在文件里改）。
- **摘要落盘**：写成一条 `amicrew.shaping` entry（进上下文、`display: false`），成为下一次累计的起点。
  所以进程重启、pi 自己压缩之后不会重新摘要一遍；同一进程内另记一份内存副本，避免每个请求都重烧一次调用。
- **不接管 pi 的压缩**：在飞的轮归 pi，塑形只数「已结束的轮」这一把尺子。
- **摘要提示词可改**（`summaryPrompt`），但摘要正文前那行「以下是已压缩的历史对话…」是代码固定的：
  改掉它等于允许模型把摘要当原文引用细节。
- `enabled: false` 整体关掉；两个 token 数都是**估算**（拿不到 provider 的 usage），预算是软约束。

## 记忆

每个 Bot 一份 `bots/<id>/MEMORY.md`，两区 + 预算，**每回合注入系统提示词的 `memory` 段**。

- **两区**：`## 长期`（你主动让记的决定与偏好，只增不删，满了才淘汰）与 `## 近期`
  （每天一条主线摘要，7 天自动滚出）。注入时前面固定一句「以下是历史记忆，仅供参考；与当前指令冲突时以当前指令为准」。
- **预算**在 `bot.json › memory`（`total_limit` / `long_percent`，缺省 3200 字 / 长期占 50%，
  夹取 500–8000 字、30–90%）。两区永远加起来正好等于总量；写超了拒绝并回报各区字数。**Bot 级，不搞全局默认 + 覆盖**。
- **跨天复盘是程序做的，不是定时任务**：某天第一次给 Bot 发消息时发现「今天还没有会话文件」→ 就是跨天了，
  换会话 + 后台把昨天（以及漏掉的往日）的 `sessions/YYYY-MM-DD.chat.txt` 提炼成一条主线写进近期区。
  模型调用与用户这条消息并行，失败时游标不动、下次开新一天时重试。
- **提取游标**在 `memory-state.json`（整理到哪一天了）。写入顺序固定：清窗口 → 校验预算 → 备份 → 原子写，
  所以**被预算拒绝的写入不会留下备份**（否则页面「变更历史」全是噪音）。备份在 `memory-backup/`，保留 7 天 / 最多 60 份。
- 注入侧还有一层兜底：手改文件绕过预算校验时，注入前按预算的 1.25 倍截断并标「记忆过长已截断」。
- 工具 `amicrew_memory`：`brief`（读现值 + 待整理的对话）/ `summary`（写当日主线，一天一条）/
  `write`（整份重写，必须含两个标题）/ `append`（追加一条）/ `remove`（删某区第 N 条）/ `read`。
  与页面「记忆」页是同一条写入路径。

## 渠道（飞书）

长连接，入站消息与 web 输入走同一个调度器，因此同样有连续对话分流。
插入当前回合**不改该回合已有的投递目标**，否则答复会发到别的会话。
图片 / 文件 / 语音 / 视频**落盘到 `工作目录/channels/<渠道id>/`**（飞书即 `workspacePath/channels/feishu/`，保持原名，重名加 `(2)`），提示词里给绝对路径让模型自己读，不做 base64 内联。>20MB 不落盘，清单里标「保存失败」。单聊附件下载需应用有 `im:resource` 权限。

## 定时任务

- 按 Bot 存 `bots/<id>/cron.json`，执行记录 `cron_runs.jsonl`（append-only）。
- 排程：cron 表达式 + 简写 `daily 09:00` / `weekday 09:00` / `weekly Mon 09:00` / `every 30m` / `hourly` / `at <ISO>`。简写只认英文关键字。
- 任务触发的回合里**禁止**创建任务、禁止改**别人**的任务（防套娃）；只允许 `update` / `delete` / `enable` / `disable` **自己**。
- 迟到：平时超 90s 视为服务当时没在跑 → 跳过并推进；**只在重启后 60s 内**放宽到 10 分钟。补跑与正常到点同构，不标记不提示。
- 长流程用「常驻轮询任务 + 文件里的 NEXT 指针」，别用任务链。
- **执行位置** `target`：
  - `main`（缺省）：投主会话，结果留在会话里。
  - `session`：独立会话，转录 `bots/<id>/cron/c_<taskId>.jsonl`，上下文累积、与主会话并发。
    语义是**不干预主会话**：不写 `bot.status`、不推回合事件，摘要进 `cron_runs.jsonl`。
  - **两种位置都不自动发渠道**：定时任务只管「到点触发 + 交什么指令」，任务上不存投递目标
    （早期版本的 `delivery` 字段已废弃，读时忽略）。要让用户收到消息，在任务 prompt 里
    让 Bot 自己调 `amicrew_message` —— 它缺省发到该 Bot 最近一次入站的会话，
    换群 / 换渠道都不用重建任务。
  - 内部任务（目前只有任务 runner）只能 `main`。
- 触发时正文前统一加 `本次任务由定时任务「<名字>」触发。` + 空行（`internal` 不加；头里不带时刻，由 runtime 注入）。
- 后台结论告知用户：`amicrew_message` `to:"main"`（本 Bot 主会话）/ `to:"<botId>"`（指定 Bot）——
  只追加一条带 `[定时任务「X」留言]` 前缀的消息，**不触发回合、不烧 token**。

## 时间戳注入

每次请求前 runtime 给用户消息（`role=user` 与 `amicrew.message`：web / 飞书 / 定时任务 / 派发 / 留言）
正文前加 `[YYYY-MM-DD HH:MM] `（本机时区、分钟精度），取消息自己的 `timestamp`。
改的是 pi 的 `context` 深拷贝，**不落盘、页面不显示**，只给模型看。
`server/runtime/timestamp.ts`，装配在 `server/runtime/extensions.ts`。

## 任务（Task）

Bot 的「要干什么」清单（有审批与生命周期）；定时任务是「几点干什么」的闹钟。存 `bots/<id>/tasks.json`。

- 唯一正文 `description`（无 title，旧数据的 `title` 读取时拼进正文）。
- 状态：`proposed` → `approved` → `running` → `done` / `failed`；`rejected` 是拒绝 / 撤回终态。
- 审批（`server/tasks/service.ts`）：用户回合里建或提案 → 直接 `approved`；Bot 在**自治回合**（cron / 重启通知）提案 → `proposed`。不许 Bot 自己给自己批活。
- 来源看「谁要的」：界面里让 Bot 拆解 → `{kind:"user",byBot:true}`；自治 / 派发回合自己提 → `{kind:"bot"}`。
- 可用队列：`approved` 按 `(priority 降序, proposedAt 升序)`，三档 `blocked` / `normal` / `backlog`。
- **任务 runner**（`server/tasks/runner.ts`）：一条 `internal + taskRunner` 内部定时任务（固定 id `cron_taskrunner_<botId>`，每 2 分钟），四级纯代码闸门：
  1. 队列空 → 停用（**零 tick、零落盘**）
  2. Bot 忙 → 退避
  3. 距上回合结束 < 10 分钟 → 退避；**例外**上一回合本身就是任务 prompt → 按 2 分钟连跑（标志只在内存，重启后当没有）
  4. 取队首 → 标 `running`（`attempts+1`、打心跳）→ 正文换成任务内容
- **绝不 create/delete**：始终同一个 id，只 `patch({enabled})`，否则会留孤儿任务。
- 心跳 reconcile：启动时与每次同步前，心跳超 30 分钟且 Bot 不忙的 `running` 退回 `approved`；`attempts >= 3` 转 `failed` 等人工。
- 回合结束兜底：Bot 忘了 `update` 也能推进 —— 成功 → `done`（note「自动标记」），失败 → `failed` + 错误。
- 工具 `amicrew_task`：`list` / `propose` / `update`（只改自己提的，`status` 仅 done/failed）/ `reject`（只撤回自己提的 proposed）。**无** `create`、`delete`。
- runner 不进定时任务列表；用户感知在「任务」tab 顶部状态条（可用几条 / runner 启停 / 上次退避原因）。

## 系统提示词怎么拼

`buildPromptPlan()`（`server/runtime/prompts.ts`）每回合重读文件，改完下回合生效。

| 段 | 来源 |
|---|---|
| `global_prompt` | `~/.amicrew/GLOBAL.md`（缺失时按仓库根同名模板初始化） |
| `bot_prompt` | 「你是「名字」…工作目录：…」一行 + `bots/<id>/AGENT.md` |
| `user_profile` | `~/.amicrew/USER.md` |
| `memory` | `bots/<id>/MEMORY.md`（两区 + 预算，见「记忆」） |

四段按上表顺序注入 —— 顺序就是 prompt cache 的前缀顺序，越靠后越易变，改动时不影响前面的段。
用 section 注入而不是拼成一个字符串，就是为了让**只有变化的段失效缓存**。

无 `bot_identity` 段：身份就是 `AGENT.md`，名字与工作目录由代码补在 `bot_prompt` 最前，`bot.json` 也没有 `identity`。
`settings.json` 的 `globalPromptMode`：`append`（缺省，合进 pi 的 sections）/ `replace`（顶掉 pi 的提示词）。

## 斜杠命令

在建回合之前拦下，不进上下文、不消耗模型调用 —— 额度耗尽时照样能用。
只接管 `model` / `status` / `stop`，其它 `/xxx` 交给 pi 扩展命令或正常回合；cron 与派发不走这条旁路。

- `/model` 列已启用模型（标出当前）；`/model <序号|provider/id|名字片段>` 切换，下一轮生效
- `/status` 首行状态摘要，次行 `↑上传 ↓下发 缓存（命中率） · 上下文 23%（11.8k/51.2k） · 工具 7 次 · 3 次请求`，口径与回合脚注一致；空闲时报主会话上一轮 + 排队条数
- `/stop` 停当前回合（与界面停止按钮同一个 abort 通道，不清队列）

远程（飞书）价值在此：web 才有回合脚注与停止按钮；两者都只读快照 / 只调 abort。

## 429 额度耗尽（不自动重试）

撞额度上限 → 回合失败，直接告诉用户「稍后手动重试，或 `/model` 切模型」。
**不做**定时探测、不排队续跑、不冻结定时任务（2026-12-06 按用户要求关闭）。

## Bot 派发

主 Bot 用 `amicrew_bot` 给其它 Bot 派任务，异步执行，结果回投派发方会话；记录 append-only（`bots/<发起方>/bot_dispatches.jsonl`）。
启动回执 ≠ 完成。

## 自更新

只有主 Bot 有 `amicrew_selfupdate`：独立分支 → 提交 → 工具内验证（单测 / 服务端类型检查 / 前端类型检查 / 前端构建）→ 快进合并 → 重启。
验证不过不重启；定时任务回合里禁用（重启会打断所有会话）。服务必须由 `npm run supervisor` 启动，否则被拒。

## 重启与消息同步

seq 起点取进程启动时刻，客户端借它识别重启 → `sync.required` → 重拉历史 + `?since=` 补断层。
10s 发可观测 `heartbeat`，30s 无帧即重建 —— 否则半开连接会挂死不报错。
