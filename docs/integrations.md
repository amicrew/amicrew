# 集成：技能与 MCP

## 技能

pi 的 Agent Skills（含 `SKILL.md` 的目录）。全局 `~/.amicrew/skills/` + Bot 级 `~/.amicrew/bots/<id>/skills/`，同 id 时 Bot 级覆盖全局。
默认全启用，`~/.amicrew/skills.json` 只存**禁用清单**；停用的不进模型上下文。
pi 不允许流式输出中重载资源，改动在 Bot 忙时推迟到下回合开始前生效。
内置技能模板在仓库 `skills/<name>/SKILL.md`，启动时缺失才复制（已存在不动）。全局内置技能：`amicrew-greet`（落到 `~/.amicrew/skills/`，全 Bot 可见）；主 Bot 专属内置技能：`amicrew-selfupdate`（落到 `bots/<主Bot>/skills/`，其他 Bot 看不到）。

### 技能市场

来源 **只对接** ModelScope（`modelscope.cn/skills`，匿名可访问）。
装到 `~/.amicrew/skills/<id>/` 或 Bot 级目录，目录里必须有 `SKILL.md`（pi 只认这个）。
来源记 `~/.amicrew/skills-market.json`。与手写的同名技能不冲突（换成 `<名>-<owner>` 目录）；重装同一源 = 更新。
页面：技能页「已安装 / 市场」两标签。

## MCP

两层作用域，**两层都能装自己的服务器**：

| 作用域 | 文件 | 谁生效 | 在哪改 |
|---|---|---|---|
| 全局 | `~/.amicrew/mcp.json` | 所有 Bot 按各自白名单继承 | 配置 › MCP |
| Bot 专属 | `~/.amicrew/bots/<id>/mcp.json` | 只有这个 Bot，**不受白名单影响** | Bot 配置 › MCP |

pi 原生只读全局那份；Bot 专属那份由 `loadConfig` 钩子在 `session_start` 时合并进去（同名时 Bot 条目覆盖全局），pi 不知道它存在。
分文件是为了「只装给这个 Bot」：写全局会影响所有人，卸载还会连带删掉别人在用的条目。

Bot 级白名单 `bot.mcpIds` 只管「从全局继承哪些」：空数组 = 全部；`["*"]` = 不继承任何全局（Bot 专属的仍生效）；否则只继承列出的。
非法条目照列但标错误，不隐藏。

### MCP 市场

来源 **只对接** ModelScope「MCP 广场」（`modelscope.cn/mcp`，匿名可访问）。
安装 = 写一条配置（不是下载目录），所以「装了」等于「pi 真会连」。装哪个作用域由「从哪个页面进」决定。
来源记 `~/.amicrew/mcp-market.json`（键按作用域分开）；重装同一源 = 更新，不覆盖手写同名配置（自动换名 `-2`）。
**托管型（Hosted）装不了** —— 需先在 ModelScope 部署并登录，匿名拿不到地址，页面会明确报错。
上游配置里的路径多是 macOS 占位符（`/Users/username/...`），页面上会展开展参数输入框让你改。
页面：MCP 页「已配置 / 市场」两标签（全局页与 Bot 页都有）。

## 联网搜索

工具 `amicrew_websearch`（所有 Bot）：`action=search`（查询，可 `withContent`）/ `action=fetch`（读网页正文）。
两家的适配器在 `server/websearch/providers.ts`（`exa` 语义 / `deepseek` 关键词），配置 `~/.amicrew/websearch.json`；
不填服务商用默认，默认失败自动回退另一家（结果带 `fallbackReason`）。

**Exa 免费通道**：不填 API Key 也能用 —— 走官方免 key 的 MCP 端点 `https://mcp.exa.ai/mcp`
（`web_search_exa` / `web_fetch_exa`），所以 `exa` 默认启用、且排在自动选择的第一位，开箱即用。
免费通道**并发受限**（约 3 并发）：超限时返回 HTTP 429，或 HTTP 200 但 `_meta["ai.exa/rateLimited"]=true`，
两种都会转成带注册指引的提示（去 https://dashboard.exa.ai/mcp-key 申请免费 key 填到配置里可提高额度）。
填了 API Key 就走 REST（`api.exa.ai`），不走免费通道。
