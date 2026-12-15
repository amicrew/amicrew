/**
 * MCP 市场来源记录 —— `~/.amicrew/mcp-market.json`。
 *
 * 记的是「哪个 mcp.json 里的哪个 server 是从市场哪个源装来的」，用途：
 *   - 市场列表能标出「已安装」（并给卸载入口）
 *   - 重新安装时知道该覆盖哪条配置，而不是被重名挡住
 *
 * 单独存，不塞进 `mcp.json` —— 那是 pi 原生读的**配置**文件，
 * 往里加 amicrew 私有的键会污染 pi 的 schema。来源信息是 amicrew 的账，
 * 自己记一份。
 *
 * **两种作用域**：全局（键 = `serverName`）与 Bot 专属（键 = `bot:<id>/<serverName>`）。
 * 必须分开 —— 全局装过 `fetch` 不代表某个 Bot 自己也装了（它可能是继承来的）。
 * 老文件里的记录没有 `botId` 字段，一律当全局（向下兼容）。
 */
import { paths, readJsonFile, writeJsonFile } from "../paths.ts";

/** 一个已安装 MCP 的来源记录。 */
export type McpMarketSource = {
  /** 市场里的 owner（`@modelcontextprotocol` 这种）。 */
  owner: string;
  /** 市场里的名字。 */
  name: string;
  /** 来源仓库地址（GitHub 同步来的会有）。 */
  sourceUrl?: string;
  /** 安装时间（epoch ms）。 */
  installedAt: number;
  /** 装给哪个 Bot（缺省 = 全局）。 */
  botId?: string;
};

export type McpMarketStateFile = {
  version: 1;
  /** 键 → 来源记录（键见 `sourceKey`）。 */
  installed: Record<string, McpMarketSource>;
};

/** 记录键：全局用 server 名，Bot 专属加前缀（server 名不可能含 `:` `/`）。 */
export function sourceKey(serverName: string, botId?: string): string {
  return botId ? `bot:${botId}/${serverName}` : serverName;
}

const EMPTY: McpMarketStateFile = { version: 1, installed: {} };

/** 读来源记录；文件缺失 / 损坏 → 空。 */
export function readMcpMarketState(): McpMarketStateFile {
  let raw: unknown;
  try {
    raw = readJsonFile<unknown>(paths.mcpMarketFile);
  } catch {
    return { ...EMPTY, installed: {} };
  }
  if (!raw || typeof raw !== "object") return { ...EMPTY, installed: {} };
  const installed = (raw as { installed?: unknown }).installed;
  if (!installed || typeof installed !== "object") return { ...EMPTY, installed: {} };
  const out: Record<string, McpMarketSource> = {};
  for (const [serverName, v] of Object.entries(installed as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const s = v as Partial<McpMarketSource>;
    if (typeof s.owner !== "string" || typeof s.name !== "string") continue;
    out[serverName] = {
      owner: s.owner,
      name: s.name,
      ...(typeof s.sourceUrl === "string" ? { sourceUrl: s.sourceUrl } : {}),
      installedAt: typeof s.installedAt === "number" ? s.installedAt : Date.now(),
      ...(typeof s.botId === "string" ? { botId: s.botId } : {}),
    };
  }
  return { version: 1, installed: out };
}

/** 写来源记录（原子写）。 */
export function writeMcpMarketState(file: McpMarketStateFile): void {
  writeJsonFile(paths.mcpMarketFile, file);
}

/** 记录键 → 源文件里的 server 名（server 名不可能含 `/`）。 */
function serverNameFromKey(key: string): string {
  const slash = key.indexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

/** 记一条安装来源。 */
export function recordMcpSource(serverName: string, source: McpMarketSource): void {
  const state = readMcpMarketState();
  state.installed[sourceKey(serverName, source.botId)] = source;
  writeMcpMarketState(state);
}

/** 删一条安装来源（卸载时）。 */
export function forgetMcpSource(serverName: string, botId?: string): void {
  const state = readMcpMarketState();
  const key = sourceKey(serverName, botId);
  if (!(key in state.installed)) return;
  delete state.installed[key];
  writeMcpMarketState(state);
}

/**
 * 某个市场源（owner/name）在指定作用域里装出来的 server 名；没装过 → undefined。
 *
 * `botId` 不传 = 只看全局；传了 = 只看那个 Bot 自己的。两个作用域故意不互认：
 * 全局装了 `fetch`，也不应该让某个 Bot 的页面显示「已安装」（它可能是继承的，
 * 也可能是被白名单排除的）。
 */
export function findInstalledName(
  state: McpMarketStateFile,
  owner: string,
  name: string,
  botId?: string,
): string | undefined {
  for (const [key, s] of Object.entries(state.installed)) {
    if ((s.botId ?? undefined) !== botId) continue;
    if (s.owner === owner && s.name === name) return serverNameFromKey(key);
  }
  return undefined;
}
