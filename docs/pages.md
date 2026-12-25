# 页面与交互位置

Web 端是单页应用，三栏布局，入口 `web/src/App.tsx`。

## 布局

| 区域 | 组件 | 有什么 |
|---|---|---|
| 顶栏 | `TopBar.tsx` | 品牌（A 字标 + AmiCrew）、连接状态灯。没有头像 —— 本地服务、无登录 |
| 左栏 | `Sidebar.tsx` | Bot 列表 + 顶部四个入口（新建 Bot / 配置 / 用量 / 派发） |
| 中栏 | `ChatHeader.tsx` → `ConfigBar.tsx` → 消息区 → `Composer.tsx` | 见下 |
| 右栏 | `RightPanel.tsx` | 工作目录文件树，点中栏与右栏之间分隔条可收起/展开 |

## 左栏 Bot 列表（仿 IM）

- **头像 40px** 钉在最左，角标在头像左上角：`未读 + 任务 + 提案`，全 0 不显示，`99+` 封顶。
  - 未读 = 主会话里**每轮终答复** + **分身结果留言**的时间 > 本机已读水位（`localStorage` 的 `amicrew:readAt`，切到该 Bot 且页面可见时推进到主会话最后一条消息时间）。分身结果以 Bot 名义发出，同样算未读。
  - 任务 = `approved + running`，提案 = `proposed`（来自 `inbox.summary`）。悬停看三项拆分。
- 按 `lastMessageAt` 倒序，新消息靠上；没有消息的沉底。
- 每行：名字、标签、王冠（主 Bot，仅图标，不再挂「主 bot」标签）、⋯（打开 Bot 配置）、最后输入预览、状态点 + 时间 + 耗时。
  运行中时该栏显示**本轮已消耗时长**（每秒走），不再显示上一轮完成时间。
  正在跑的**异步任务**（定时 / 分身）在**头像下方**逐条列出（条数不限）：种类标签（`定时` 紫 / `分身` 黄，配色同消息列表徽标，右缘对齐头像）+ 转圈 + 任务名 / 分身标题 + 已运行时长。
  它们不写 `bot.status`，靠 `cron.run.*` / `avatar.*` 事件维护（页面重载时由 `cron.list` + `avatar.list` 恢复初值）。

## 中栏自上而下

- **ChatHeader**：Bot 名称、标签、状态气泡（运行中 / 空闲）、**botId**。
- **ConfigBar**：一行「本 Bot 生效」的 chip —— 技能 / MCP / 渠道 / 任务 / 提案 / 定时，显示**真实数量**，点开对应配置页。
  - 渠道：接入 1 个时显示平台名（如「飞书」），多于 1 个显示「N 个已接入」，未接入显示「未接入」。
  - 任务 = `approved` 条数，提案 = `proposed` 条数；只有这两项 > 0 时高亮（满屏彩色等于没重点）。
- **消息区** `StreamView.tsx` + `MessageStream.tsx`，右下角叠 `PendingQueue.tsx`。
  分身结果不进回合，作为一条左侧 Bot 消息渲染（徽标「分身 · 标题」+ 耗时 + 正文）。
- **输入区** `Composer.tsx`：发送按钮上方 █ = 模型选择、思考强度下拉、发送。

## 配置浮层 `ConfigOverlay.tsx`

全局页：模型 / 联网搜索 / 技能 / MCP / 系统提示词 / USER 偏好 / 消息塑形。
Bot 页：基础 / 提示词 / 记忆 / 技能 / MCP / 渠道 / 任务 / 定时任务。
独立浮层：用量（左栏「用量」）、派发记录（左栏「派发」）。

| 页面 | 组件 | 功能 |
|---|---|---|
| 技能 | `SkillsPage.tsx` | 「已安装 / 市场」两标签；市场（`SkillMarketView.tsx`）搜索、分类、安装 / 更新 / 卸载。全局页只列**全局**技能（开关 / 新建 / 编辑 / 删除；各 Bot 专属技能去 Bot 页看）；Bot 页分**继承自全局**（只有开关，写 `skills.json` 的 `disabled[botId]`）与**本 Bot 专属**（可改可删，写 `bots/<id>/skills/`） |
| MCP | `McpPage.tsx` | 两页共用同一行组件与编辑表单。全局页只列**全局** `mcp.json` 条目 + 启停 + 增删改 +「市场」标签（Bot 专属去 Bot 页）。Bot 页分**继承自全局**（开关 = 写该 Bot 的 `mcpIds`，行内不可编辑）与**本 Bot 专属**（写 `bots/<id>/mcp.json`） |
| 基础 | `ConfigOverlay.tsx` | **ID**（只读，显示在名称上方）/ 名称 / 图标 / 模型 / 思考级别 / 工作目录（可手打，也可点「浏览…」用目录选择器选）/ 删除 Bot。**没有身份字段** —— 角色与规则写在「提示词」页 |
| 渠道 | `ConfigOverlay.tsx` | 多平台渠道：平台选择、凭证（按后端下发的字段规格渲染）、白名单、启停、「测试连接」、接入步骤 |
| 定时任务 | `CronPanel.tsx` | 左侧任务列表（磁贴新建、行内启停 / 编辑 / 删除），右侧详情：提示词（限高 500px 内部滚动）、`target` 说明、执行记录表（每页 5 条）。输出摘要列露 3 行，超长给「查看全文」弹窗 |
| 任务 | `TasksPage.tsx` | 列表（ID · 描述 · 原因 · 来源 · 状态 · 提出 · 完成 · 操作）+ 顶部状态条（可用几条 / runner 启停 / 上次退避原因）。`proposed` 可同意 / 拒绝，`failed` 可重试，`running` 显示心跳相对时间。描述 100 字截断（悬停看全文）；新建弹窗填描述 / 原因 / 优先级 |
| 派发记录 | `DispatchPanel.tsx` | 只读。列表（时间 · 发起→目标 · 状态 · 耗时 · 指令/结论）按时间倒序、每页 10 条 + 分页条；顶栏可按 Bot 筛选 + 刷新。点一行右侧滑出详情抽屉：发起/目标/开始/结束/耗时/回合/会话 + 指令全文 + 结论 + 错误（Esc 或 ✕ 关闭）。指令/结论列表里 100 字截断 |
| 模型（全局） | `ModelsPage.tsx` | 三段：**已连接**（凭证来源 / 模型数 / 设为默认 / 删除凭证；自定义端点可整条移除）、**添加提供商**（搜索 + 卡片网格，选中后右侧内联接入面板，按该提供商需要的步骤动态提问，密钥输入框保存后不回显）、**自定义端点**（协议选 OpenAI 或 Anthropic 兼容 + 名称 / Base URL / Key / 模型 ID，「获取列表」调 `model.probe` 拉模型）。只能订阅登录（OAuth）的提供商在卡片上如实标注，网页不提供登录入口 |
| 系统提示词（全局） | `ConfigOverlay.tsx` | 只编辑 `~/.amicrew/GLOBAL.md` 正文（没有注入方式开关，见下方「系统提示词怎么拼」） |
| 联网搜索（全局） | `WebsearchPage.tsx` | `websearch.json`：默认服务商 + DeepSeek / Exa 各自的启停 / API Key / Base URL / 默认返回条数；「测试」用已保存配置搜一次。key 不回显，留空保存 = 保留原 key |
| 消息塑形（全局） | `ShapingPage.tsx` | `settings.json` 的 `shaping` 段：开关、预算 / 保留比例 / 摘要长度（都带「约多少字」换算；预算与摘要长度单位 token，保留比例在页面上按**百分比**读写、落盘仍是 `(0,1)` 的比例）、摘要模型与思考强度、摘要提示词。「恢复默认」只把**摘要提示词**换回服务端 `defaults` 里的那一份；`summaryTimeoutMs` 不在页面上，只能改文件。改完下个请求生效 |
| 记忆 | `MemoryPage.tsx` | 该 Bot 的 `MEMORY.md`（等宽编辑 + 两区实时字数）、预算（总上限 / 长期占比）、提取状态、变更历史（`memory-backup/` 只读）。**Bot 级，无 Bot 选择器**；保存与 `amicrew_memory` 同一条写入路径（超预算拒绝并标红） |

## 系统提示词怎么拼

页面上只有一个正文框，没有「追加 / 替换」开关（历史上 `settings.json` 的 `globalPromptMode` 已删，文件里留着也不再读）。实际口径：

- amicrew 自己的四段（`global_prompt` / `bot_prompt` / `user_profile` / `memory`）合进 pi 的 sections，pi 的段顺序不动；
- pi 原生只留 `tools` / `rules` / `skills`（工具清单、行为规则、技能索引 —— 模型会用工具、会把技能调起来的前提）；
- `preamble` 换成 amicrew 自己的开场白 `AMICREW_PREAMBLE`，`docs`（pi 文档索引）与 `cwd`（工作目录，`bot_prompt` 里已写）摘掉。

摘段在 `context_with_system` 里做（`server/runtime/prompts.ts` 的 `trimPiSystemPrompt`）：pi 进这个事件前已经 `structuredClone`，所以**只影响这一次请求** —— 会话记录里 pi 的完整 sections 照旧落盘，pi 自己的段状态不漂移。头部那条 system 消息带着 `toolsAdded`（工具声明），只删 key、不能删消息；后面的补丁消息（`Updated/Removed system prompt section`）里若又冒出这三段，一并整键删掉。

## 消息区行为

- 默认只显示**最近 5 对**（一对 = 一条用户消息 + 它开启的那一轮，含中间过程事件）。
- 滚到最顶自动加载更早 5 对；按「对」切，不会劈开一对。
- Bot 输出时跟随到底部；手动上滚即停止跟随，滚回底部恢复。
- **排队面板**（右下角）：上半「已加入任务」、下半「下一轮排队」；消息被消费即消失，两栏都空时整个面板不显示。

## 发送区行为

- 「＋」选文件或粘贴截图 → **立即上传**拿句柄，发送时只交句柄。
- 已选附件在输入框上方：图片是 120px 缩略图（`contain`），其它是「图标 + 文件名 + 大小」；悬停「×」移除。
- 图片预览用本地 `URL.createObjectURL`（服务端只回句柄，无 URL），移除 / 发送 / 卸载三处都 `revoke`。

## 尚未实现的占位

- 审阅（`review.*`）：协议已登记，功能属 v3。
- 记忆的**条目级** RPC（`memory.list` / `create` / `update` / `archive` / `restore` / `source`）：属于「一条条记忆 + 审阅流」模型，与当前单文件两区的 `MEMORY.md` 不是一回事。
