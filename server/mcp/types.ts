/**
 * MCP（Model Context Protocol）服务器类型。
 *
 * MCP 服务器的配置**只有一个权威文件**：`~/.amicrew/mcp.json`（`paths.mcpFile`）。
 * pi 原生就读这个文件（`agentDir/mcp.json`），内建 MCP 扩展在 `session_start`
 * 时读它并连接 server —— 所以 amicrew 不另造一套存储，直接管这一个文件。
 *
 * 格式与其他 MCP 客户端兼容：
 * ```json
 * {
 *   "mcpServers": {
 *     "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] },
 *     "docs": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } }
 *   }
 * }
 * ```
 */

/** 传输方式：`stdio`（本地进程）或 `http`（streamable HTTP）。 */
export type McpTransport = "stdio" | "http";

/**
 * 工具暴露方式（pi 的语义）：
 * - `codemode`：只在 codemode 脚本里可调用（默认）
 * - `deferred`：模型通过 tool_search 加载后才声明
 * - `direct`：直接声明给模型
 * - `hidden`：注册但不可达
 */
export type McpExposure = "codemode" | "deferred" | "direct" | "hidden";

/** 一个 MCP 服务器的展示信息（不含密钥之外的原文配置）。 */
export type McpServerSummary = {
  name: string;
  transport: McpTransport;
  /** stdio → `command args...`；http → url。 */
  target: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  cwd?: string;
  /** 是否启用（停用的条目仍保留在文件里，随时可再启用）。 */
  enabled: boolean;
  exposure: McpExposure;
  description?: string;
  /** 单次请求超时（秒）。 */
  timeout?: number;
  /**
   * 条目来源 —— 只在「某个 Bot 的生效列表」里出现：
   * - `global`：来自 `~/.amicrew/mcp.json`，按白名单继承
   * - `bot`：来自 `bots/<id>/mcp.json`，本 Bot 专属
   *
   * 全局页的列表不带这个字段（那里没有「来源」可言）。
   */
  scope?: "global" | "bot";
  /**
   * 校验错误 —— 有值说明 **pi 会跳过这条配置**（连不上）。
   * 仍然列出来，让用户看得见「为什么没生效」。
   */
  error?: string;
};

/** 新建 / 修改 MCP 服务器的入参。 */
export type McpServerInput = {
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  cwd?: string;
  enabled?: boolean;
  exposure?: McpExposure;
  description?: string;
  timeout?: number;
};

/**
 * Bot 级白名单里的「显式不使用」哨兵。
 *
 * `bot.mcpIds` 为空数组 = **继承全局全部**（默认）；非空 = 白名单。
 * 但「一个都不用」也需要能表达 —— 空数组表达不了，于是用这个哨兵。
 *
 * 选 `*` 是因为 pi 规定 server 名只能含字母 / 数字 / `_` / `-`，
 * `*` 不可能是合法的 server 名。
 */
export const MCP_NONE = "*";
