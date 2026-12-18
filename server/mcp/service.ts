/**
 * MCP 服务 —— 管理 `~/.amicrew/mcp.json`（全局）与 `bots/<id>/mcp.json`（Bot 专属），
 * 并给 pi 的 MCP 扩展提供**按 Bot 过滤后**的配置。
 *
 * 为什么不自己造存储：pi 原生就读 `agentDir/mcp.json`，内建 MCP 扩展在
 * `session_start` 时读它并连接 server。amicrew 另存一份 → pi 连的是旧的、
 * 界面显示的是新的，两边永远对不上。所以**全局只管这一个文件**。
 *
 * Bot 级另有一个文件（`bots/<id>/mcp.json`），pi 不知道它存在 —— 它由
 * `createLoader` 在 `session_start` 时合并进「这个会话该连哪些 server」。
 * pi 的 `loadConfig` 钩子返回值完全由我们决定，所以合并是官方路径。
 * 分文件是为了「装给这个 Bot 自己用」：写全局会影响所有 Bot，卸载还会
 * 连带删掉别人在用的条目。
 *
 * 校验规则照抄 pi 的文档（pi 的 `validateMcpServerConfig` 没有从包入口导出，
 * 运行时拿不到，只能按文档重写一份）：
 *   - 名字只能含字母 / 数字 / `_` / `-`；只差 `-`/`_` 的两个名字算同名（冲突）
 *   - stdio 要 `command`（可执行文件名，不是 shell 字符串），`args` 是字符串数组
 *   - http 要 `url`；`sse` 不支持
 *   - `exposure` ∈ codemode | deferred | direct | hidden
 *
 * Per-Bot 过滤用 pi 官方的 `createMcpExtension({ loadConfig })` 钩子 ——
 * 扩展在 `session_start` 时调它拿到该会话该连哪些 server。
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LoadedMcpConfig, McpServerConfig, McpServerEntry } from "@earendil-works/pi-coding-agent";
import { paths, writeJsonFile } from "../paths.ts";
import { MCP_NONE, type McpExposure, type McpServerInput, type McpServerSummary } from "./types.ts";

/** pi 的项目级配置目录（`.pi`）。 */
const PROJECT_CONFIG_DIR = ".pi";

/** 名字里 `-` 与 `_` 视为同一个（pi 的命名空间规则）。 */
function namespaceOf(name: string): string {
  return name.replace(/[-_]/g, "_").toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") return undefined;
    out[k] = v;
  }
  return out;
}

/** 一条配置项的原始形态（mcp.json 里的一条）。 */
type RawEntry = Record<string, unknown>;

/** mcp.json 的顶层结构。 */
type McpFile = {
  mcpServers?: Record<string, RawEntry>;
  autoEnableCodemode?: boolean;
  [key: string]: unknown;
};

export class McpService {
  /** 全局配置文件路径（`~/.amicrew/mcp.json`）。 */
  get file(): string {
    return paths.mcpFile;
  }

  /** 某个 Bot 的专属配置文件路径（`~/.amicrew/bots/<id>/mcp.json`）。 */
  botFile(botId: string): string {
    return paths.botMcpFile(botId);
  }

  /** 目标文件：不传 botId = 全局。 */
  #fileOf(botId?: string): string {
    return botId ? this.botFile(botId) : this.file;
  }

  /** 读配置文件（不存在 → 空）。 */
  #readFile(filePath: string = this.file): { file: McpFile; parseError?: string } {
    let text: string;
    try {
      text = fs.readFileSync(filePath, "utf8");
    } catch {
      return { file: {} };
    }
    try {
      const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
      if (!isRecord(parsed)) return { file: {}, parseError: "mcp.json 顶层不是对象" };
      return { file: parsed as McpFile };
    } catch (err) {
      return {
        file: {},
        parseError: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** 写回配置文件（保留顶层其它键，如 autoEnableCodemode）。 */
  #writeFile(file: McpFile, filePath: string = this.file): void {
    writeJsonFile(filePath, file);
  }

  /**
   * 校验一条配置 → 返回规范化后的条目，或错误信息。
   *
   * 错误信息格式与 pi 一致（`name: 原因`），便于用户对照 pi 的报错。
   */
  #validate(name: string, raw: RawEntry): { config: McpServerConfig } | { error: string } {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      return { error: `${name}: 名字只能包含字母、数字、下划线和连字符` };
    }
    const transport =
      raw.type === "http" || raw.type === "streamable-http"
        ? "http"
        : raw.type === "stdio"
          ? "stdio"
          : raw.command
            ? "stdio"
            : raw.url
              ? "http"
              : undefined;
    if (!transport) {
      return { error: `${name}: 需要 command（stdio）或 url（http）` };
    }
    if (raw.type === "sse") {
      return { error: `${name}: 不支持 sse，请改用 streamable HTTP（通常是 /mcp）` };
    }

    const config: Record<string, unknown> = {};
    if (transport === "stdio") {
      if (typeof raw.command !== "string" || raw.command.trim() === "") {
        return { error: `${name}: stdio 需要 command（可执行文件名，不是 shell 字符串）` };
      }
      config.command = raw.command;
      if (raw.args !== undefined) {
        if (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== "string")) {
          return { error: `${name}: args 必须是字符串数组` };
        }
        config.args = raw.args;
      }
      if (raw.env !== undefined) {
        const env = asStringRecord(raw.env);
        if (!env) return { error: `${name}: env 必须是字符串字典` };
        config.env = env;
      }
      if (raw.cwd !== undefined) {
        if (typeof raw.cwd !== "string") return { error: `${name}: cwd 必须是字符串` };
        config.cwd = raw.cwd;
      }
    } else {
      if (typeof raw.url !== "string" || raw.url.trim() === "") {
        return { error: `${name}: http 需要 url` };
      }
      let parsed: URL;
      try {
        parsed = new URL(raw.url);
      } catch {
        return { error: `${name}: url 不是合法 URL` };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { error: `${name}: url 只支持 http / https` };
      }
      config.url = raw.url;
      if (raw.headers !== undefined) {
        const headers = asStringRecord(raw.headers);
        if (!headers) return { error: `${name}: headers 必须是字符串字典` };
        config.headers = headers;
      }
    }

    if (raw.enabled !== undefined) {
      if (typeof raw.enabled !== "boolean") return { error: `${name}: enabled 必须是布尔值` };
      config.enabled = raw.enabled;
    }
    if (raw.exposure !== undefined) {
      const exposure = raw.exposure;
      if (
        exposure !== "codemode" &&
        exposure !== "deferred" &&
        exposure !== "direct" &&
        exposure !== "hidden"
      ) {
        return { error: `${name}: exposure 只能是 codemode / deferred / direct / hidden` };
      }
      config.exposure = exposure;
    }
    if (raw.timeout !== undefined) {
      if (typeof raw.timeout !== "number" || !Number.isFinite(raw.timeout) || raw.timeout <= 0) {
        return { error: `${name}: timeout 必须是正数（秒）` };
      }
      config.timeout = raw.timeout;
    }
    if (raw.description !== undefined) {
      if (typeof raw.description !== "string") return { error: `${name}: description 必须是字符串` };
      config.description = raw.description;
    }
    if (raw.toolExposure !== undefined && !isRecord(raw.toolExposure)) {
      return { error: `${name}: toolExposure 必须是对象` };
    }
    if (raw.toolExposure !== undefined) config.toolExposure = raw.toolExposure;

    return { config: config as unknown as McpServerConfig };
  }

  /** 把一条原始配置转成展示条目（带校验错误）。 */
  #toSummary(name: string, raw: RawEntry): McpServerSummary {
    const validated = this.#validate(name, raw);
    if ("error" in validated) {
      return {
        name,
        transport: raw.command ? "stdio" : "http",
        target: typeof raw.command === "string" ? raw.command : String(raw.url ?? ""),
        enabled: raw.enabled !== false,
        exposure: (raw.exposure as McpExposure) ?? "codemode",
        error: validated.error,
      };
    }
    const config = validated.config as unknown as Record<string, unknown>;
    const transport = config.command ? "stdio" : "http";
    const args = Array.isArray(config.args) ? (config.args as string[]) : undefined;
    const summary: McpServerSummary = {
      name,
      transport,
      target:
        transport === "stdio"
          ? [config.command as string, ...(args ?? [])].join(" ")
          : String(config.url ?? ""),
      enabled: config.enabled !== false,
      exposure: (config.exposure as McpExposure) ?? "codemode",
    };
    if (config.command !== undefined) summary.command = config.command as string;
    if (args) summary.args = args;
    if (config.url !== undefined) summary.url = config.url as string;
    if (config.env) summary.env = config.env as Record<string, string>;
    if (config.headers) summary.headers = config.headers as Record<string, string>;
    if (config.cwd !== undefined) summary.cwd = config.cwd as string;
    if (config.description !== undefined) summary.description = config.description as string;
    if (config.timeout !== undefined) summary.timeout = config.timeout as number;
    return summary;
  }

  /**
   * 列出*单个文件*里的 MCP 服务器（含校验失败的条目）。
   *
   * @param botId 传了 = 列该 Bot 的专属文件；不传 = 列全局。
   */
  list(botId?: string): { servers: McpServerSummary[]; error?: string } {
    const { file, parseError } = this.#readFile(this.#fileOf(botId));
    const raw = file.mcpServers ?? {};
    const servers: McpServerSummary[] = [];
    const seen = new Map<string, string>();
    for (const [name, entry] of Object.entries(raw)) {
      const summary = this.#toSummary(name, isRecord(entry) ? entry : {});
      // 命名空间冲突：pi 会拒绝后一个
      const ns = namespaceOf(name);
      const clash = seen.get(ns);
      if (clash) {
        summary.error = `${name}: 与 "${clash}" 命名冲突（名字只差 - / _）`;
      } else {
        seen.set(ns, name);
      }
      servers.push(summary);
    }
    servers.sort((a, b) => a.name.localeCompare(b.name));
    return parseError ? { servers, error: parseError } : { servers };
  }

  /** 取单个条目（不传 botId = 全局）。 */
  get(name: string, botId?: string): McpServerSummary | undefined {
    return this.list(botId).servers.find((s) => s.name === name);
  }

  /**
   * 某个 Bot **实际会连**的 MCP 列表。
   *
   * = 本 Bot 专属条目（`scope: "bot"`，不受白名单影响 —— 它是明确装给它的）
   * + 全局条目（按 `mcpIds` 白名单过滤，`scope: "global"`）。
   *
   * 口径与运行时 loader 一致：页面上列的就是 pi 真正会连的。
   * 同名时 Bot 条目覆盖全局（loader 里也是这个顺序）。
   */
  effective(
    botId: string,
    mcpIds: string[] | undefined,
  ): { servers: McpServerSummary[]; error?: string } {
    const own = this.list(botId);
    const global = this.list();
    const allowed = new Set(this.allowedFor(mcpIds, global.servers.map((s) => s.name)));
    const ownNames = new Set(own.servers.map((s) => s.name));
    const servers: McpServerSummary[] = [
      ...own.servers.map((s) => ({ ...s, scope: "bot" as const })),
      ...global.servers
        .filter((s) => allowed.has(s.name) && !ownNames.has(s.name))
        .map((s) => ({ ...s, scope: "global" as const })),
    ];
    const error = own.error ?? global.error;
    return error ? { servers, error } : { servers };
  }

  /** 新建 / 覆盖一个 MCP 服务器（不传 botId = 写全局）。 */
  save(input: McpServerInput, botId?: string): McpServerSummary {
    const filePath = this.#fileOf(botId);
    const name = input.name.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      throw new Error("名字只能包含字母、数字、下划线和连字符");
    }
    const raw: RawEntry = {};
    if (input.transport === "stdio") {
      if (!input.command?.trim()) throw new Error("stdio 方式需要 command");
      raw.command = input.command.trim();
      if (input.args?.length) raw.args = input.args;
      if (input.env && Object.keys(input.env).length) raw.env = input.env;
      if (input.cwd?.trim()) raw.cwd = input.cwd.trim();
    } else {
      if (!input.url?.trim()) throw new Error("http 方式需要 url");
      raw.url = input.url.trim();
      if (input.headers && Object.keys(input.headers).length) raw.headers = input.headers;
    }
    if (input.enabled !== undefined) raw.enabled = input.enabled;
    if (input.exposure) raw.exposure = input.exposure;
    if (input.description?.trim()) raw.description = input.description.trim();
    if (input.timeout !== undefined) raw.timeout = input.timeout;

    const validated = this.#validate(name, raw);
    if ("error" in validated) throw new Error(validated.error);

    // 命名空间冲突检查：Bot 文件里的条目会和它继承的全局条目共存，
    // 所以两边都得看（同名是故意覆盖，不算冲突）。
    const ns = namespaceOf(name);
    const others = new Set<string>([
      ...Object.keys(this.#readFile(filePath).file.mcpServers ?? {}),
      ...(botId ? Object.keys(this.#readFile().file.mcpServers ?? {}) : []),
    ]);
    for (const other of others) {
      if (other !== name && namespaceOf(other) === ns) {
        throw new Error(`与 "${other}" 命名冲突（名字只差 - / _）`);
      }
    }

    const { file } = this.#readFile(filePath);
    const servers = { ...(file.mcpServers ?? {}) };
    servers[name] = raw;
    this.#writeFile({ ...file, mcpServers: servers }, filePath);
    return this.#toSummary(name, raw);
  }

  /** 启用 / 停用（停用的条目仍留在文件里）。不传 botId = 改全局。 */
  setEnabled(name: string, enabled: boolean, botId?: string): McpServerSummary {
    const filePath = this.#fileOf(botId);
    const { file } = this.#readFile(filePath);
    const servers = { ...(file.mcpServers ?? {}) };
    const raw = servers[name];
    if (!raw) throw new Error(this.#missingMessage(name, botId));
    const next: RawEntry = { ...raw };
    if (enabled) delete next.enabled;
    else next.enabled = false;
    servers[name] = next;
    this.#writeFile({ ...file, mcpServers: servers }, filePath);
    return this.#toSummary(name, next);
  }

  /** 删除一个 MCP 服务器。不传 botId = 删全局。 */
  remove(name: string, botId?: string): boolean {
    const filePath = this.#fileOf(botId);
    const { file } = this.#readFile(filePath);
    const servers = { ...(file.mcpServers ?? {}) };
    if (!(name in servers)) return false;
    delete servers[name];
    this.#writeFile({ ...file, mcpServers: servers }, filePath);
    return true;
  }

  /**
   * 「找不到」时给一句能指路的错误。
   *
   * Bot 页上看到的条目可能来自全局（继承），在那里删/停会被误以为是本 Bot 操作 ——
   * 而写全局会影响所有 Bot，所以直接拒绝并告诉用户去哪儿改。
   */
  #missingMessage(name: string, botId?: string): string {
    if (!botId) return `MCP 服务器不存在：${name}`;
    if (this.get(name)) {
      return `「${name}」继承自全局配置，请在「配置 › MCP」里修改，不要在这个 Bot 上改`;
    }
    return `MCP 服务器不存在：${name}`;
  }

  /**
   * 某 Bot 允许使用哪些 server。
   *
   * - `undefined` / `[]` → **继承全局全部**（默认）
   * - `[MCP_NONE]` → 显式一个都不用
   * - 其它 → 白名单
   */
  allowedFor(botMcpIds: string[] | undefined, allNames: string[]): string[] {
    if (!botMcpIds || botMcpIds.length === 0) return [...allNames];
    if (botMcpIds.includes(MCP_NONE)) return [];
    return allNames.filter((n) => botMcpIds.includes(n));
  }

  /**
   * 给 pi 的 MCP 扩展用的配置加载器。
   *
   * pi 在 `session_start` 时调它；返回的 servers 就是这个会话会连接的 server。
   *
   * 合并顺序（同名后者覆盖前者）：
   *   1. 全局 `mcp.json`（按 `mcpIds` 白名单过滤，空 = 继承全部）
   *   2. 该项目级 `.pi/mcp.json` 覆盖（pi 自己的规则）
   *   3. 该 Bot 的 `bots/<id>/mcp.json`（总是生效，不受白名单影响）
   */
  createLoader(
    getBot: () => { id: string; mcpIds: string[] } | undefined,
  ): (ctx: ExtensionContext) => LoadedMcpConfig {
    return (ctx: ExtensionContext): LoadedMcpConfig => {
      const loaded = this.#loadEntries(ctx);
      const errors = [...loaded.errors];
      const bot = getBot();
      const byName = new Map<string, McpServerEntry>();
      const allowed = new Set(this.allowedFor(bot?.mcpIds, loaded.servers.map((s) => s.name)));
      for (const entry of loaded.servers) {
        if (!bot || allowed.has(entry.name)) byName.set(entry.name, entry);
      }
      if (bot) {
        for (const entry of this.#loadBotEntries(bot.id, errors)) byName.set(entry.name, entry);
      }
      return {
        servers: [...byName.values()],
        errors,
        ...(loaded.autoEnableCodemode === undefined
          ? {}
          : { autoEnableCodemode: loaded.autoEnableCodemode }),
      };
    };
  }

  /**
   * 读某个 Bot 的专属配置（`bots/<id>/mcp.json`）。
   *
   * 文件不存在 = 正常（大多数 Bot 没有专属 MCP），不记错误。
   */
  #loadBotEntries(botId: string, errors: string[]): McpServerEntry[] {
    const filePath = this.botFile(botId);
    if (!fs.existsSync(filePath)) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    } catch (err) {
      errors.push(`${filePath}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
    if (!isRecord(parsed)) {
      errors.push(`${filePath}: 顶层不是对象`);
      return [];
    }
    const rawServers = isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
    const out: McpServerEntry[] = [];
    for (const [name, value] of Object.entries(rawServers)) {
      if (!isRecord(value)) {
        errors.push(`${filePath}: "${name}" 不是对象`);
        continue;
      }
      const validated = this.#validate(name, value);
      if ("error" in validated) {
        errors.push(`${filePath}: ${validated.error}`);
        continue;
      }
      out.push({ name, config: validated.config, source: filePath });
    }
    return out;
  }

  /**
   * 读全局 + 项目级配置（项目级仅在信任时读）。
   *
   * 项目级条目只覆盖同名全局条目的 `enabled` / `exposure` / `toolExposure`
   * （pi 的规则）—— 其余字段仍取全局。
   */
  #loadEntries(ctx: ExtensionContext): LoadedMcpConfig {
    const errors: string[] = [];
    const entries = new Map<string, McpServerEntry>();

    const readInto = (filePath: string, scope: "global" | "project") => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
      } catch (err) {
        // 文件不存在 = 还没配过 MCP，**不是错误**。
        // 全新安装的第一次对话会撞上它：只要 errors 非空，pi 就会弹
        // 「MCP servers need attention … Run /mcp to fix」。
        // 只静默 ENOENT —— 权限不足 / 是目录 / JSON 坏了仍然要报。
        if ((err as { code?: string } | null)?.code === "ENOENT") return;
        errors.push(`${filePath}: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      if (!isRecord(parsed)) {
        errors.push(`${filePath}: 顶层不是对象`);
        return;
      }
      const rawServers = isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
      for (const [name, value] of Object.entries(rawServers)) {
        if (!isRecord(value)) {
          errors.push(`${filePath}: "${name}" 不是对象`);
          continue;
        }
        if (scope === "project" && !value.command && !value.url && !value.type) {
          // 项目级覆盖条目：只允许改 enabled / exposure / toolExposure
          const base = entries.get(name);
          if (!base) {
            errors.push(`${filePath}: "${name}" 需要 command 或 url，或有同名全局条目可覆盖`);
            continue;
          }
          const extra = Object.keys(value).filter(
            (k) => k !== "enabled" && k !== "exposure" && k !== "toolExposure",
          );
          if (extra.length > 0) {
            errors.push(`${filePath}: "${name}" 的覆盖只能设置 enabled / exposure / toolExposure`);
            continue;
          }
          const merged = { ...(base.config as unknown as Record<string, unknown>), ...value };
          const validated = this.#validate(name, merged);
          if ("error" in validated) {
            errors.push(`${filePath}: ${validated.error}`);
            continue;
          }
          entries.set(name, { ...base, config: validated.config, override: filePath });
          continue;
        }
        const validated = this.#validate(name, value);
        if ("error" in validated) {
          errors.push(`${filePath}: ${validated.error}`);
          continue;
        }
        entries.set(name, {
          name,
          config: validated.config,
          source: filePath,
          scope,
        });
      }
    };

    readInto(this.file, "global");

    let projectConfig: string | undefined;
    if (ctx.isProjectTrusted()) {
      const candidate = path.join(ctx.cwd, PROJECT_CONFIG_DIR, "mcp.json");
      if (fs.existsSync(candidate)) {
        projectConfig = candidate;
        readInto(candidate, "project");
      }
    }

    let autoEnableCodemode: boolean | undefined;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8").replace(/^\uFEFF/, "")) as McpFile;
      if (typeof raw.autoEnableCodemode === "boolean") autoEnableCodemode = raw.autoEnableCodemode;
    } catch {
      /* 读不到就不管：不存在 = 没配过；解析失败已在上面报过 */
    }

    return {
      servers: [...entries.values()],
      errors,
      ...(autoEnableCodemode === undefined ? {} : { autoEnableCodemode }),
      ...(projectConfig ? { projectConfig } : {}),
    };
  }
}
