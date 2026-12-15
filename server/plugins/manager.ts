/**
 * 插件管理器 —— 装 / 卸 / 启停 pi 扩展。
 *
 * 复用 pi 的包管理器（`DefaultPackageManager`），不自造安装逻辑：
 *   - 包解析 / npm 安装 / git 克隆 / 本地路径 → pi 的 `parseSource` + `install`
 *   - 安装位置 → `<agentDir>/npm/node_modules`（= `~/.amicrew/npm/node_modules`）
 *   - 扩展装载 → pi 的 `DefaultResourceLoader` 读 `settings.json` 的 packages
 *
 * amicrew 只做两件 pi 不做的事：
 *   1. **清单**（plugins.json）：记录装了哪些、启不启用（pi 的 packages 只有 source 列表）；
 *   2. **同步**：把启用的插件 source 写进 `settings.json.packages`，把禁用的摘掉。
 *
 * 同步是**增量**的：settings.json 里不是 amicrew 登记的包（pi CLI 装的）原样保留，
 * 两边互不覆盖。
 *
 * 为什么自己写 settings.json（而不是 pi 的 `SettingsManager.setPackages`）：
 *   pi 的写入是**异步排队**的（writeQueue），而 loader 可能在写入落地前就
 *   读 settings.json → 插件时有时无。自己同步写文件是确定的。
 */
import fs from "node:fs";
import path from "node:path";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { readPluginFile, upsertPlugin, removePlugin, findPlugin } from "./store.ts";
import { writeFileAtomic } from "../paths.ts";
import type { PluginEntry, PluginStatus } from "./types.ts";

export type PluginManagerOptions = {
  /** 工作目录 —— 只用 user scope（全局），不碰项目级。 */
  cwd: string;
  /** agentDir（= `~/.amicrew`）。 */
  agentDir: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
};

/** 从 source 推导插件 id。 */
export function derivePluginId(source: string): string {
  if (source.startsWith("npm:")) {
    const spec = source.slice("npm:".length).trim();
    // 去掉版本号（`pkg@1.2.3` → `pkg`），保留 scope（`@scope/pkg`）
    const at = spec.lastIndexOf("@");
    return at > 0 ? spec.slice(0, at) : spec;
  }
  if (source.startsWith("git:")) {
    const url = source.slice("git:".length).replace(/\.git$/, "").replace(/\/+$/, "");
    return path.basename(url) || source;
  }
  return path.basename(source.replace(/[\\/]+$/, "")) || source;
}

export class PluginManager {
  #agentDir: string;
  #settings: SettingsManager;
  #pm: DefaultPackageManager;
  #log: (level: "info" | "warn" | "error", message: string) => void;

  constructor(opts: PluginManagerOptions) {
    this.#agentDir = opts.agentDir;
    this.#settings = SettingsManager.create(opts.cwd, opts.agentDir);
    this.#pm = new DefaultPackageManager({
      cwd: opts.cwd,
      agentDir: opts.agentDir,
      settingsManager: this.#settings,
      commandOutput: "inherit",
    });
    this.#log = opts.log ?? (() => {});
  }

  /** 列出插件（清单 + 安装状态）。`errors` 是加载期诊断（source → 原因）。 */
  list(errors?: Map<string, string>): PluginStatus[] {
    const file = readPluginFile();
    return file.plugins.map((entry) => ({
      ...entry,
      installed: this.#isInstalled(entry.source),
      error: errors?.get(entry.source),
    }));
  }

  /** settings.json 里有、但 amicrew 清单没登记的包（通常是 pi CLI 装的）。 */
  listForeign(): string[] {
    const known = new Set(readPluginFile().plugins.map((p) => p.source));
    return this.#readPackageEntries()
      .map((entry) => this.#sourceOf(entry))
      .filter((s) => !known.has(s));
  }

  /**
   * 安装插件。
   *
   * npm 安装会执行包的 install scripts —— 插件代码本来就要以服务权限跑，
   * 但 install script 是**装之前**就执行的额外攻击面，所以默认关掉。
   */
  async install(source: string): Promise<PluginEntry> {
    const prev = process.env.npm_config_ignore_scripts;
    process.env.npm_config_ignore_scripts = "true";
    try {
      // 只装，不写 settings —— packages 由本类统一同步（同步写，确定性）
      await this.#pm.install(source, { local: false });
    } finally {
      if (prev === undefined) delete process.env.npm_config_ignore_scripts;
      else process.env.npm_config_ignore_scripts = prev;
    }
    const entry: PluginEntry = {
      id: derivePluginId(source),
      source,
      enabled: true,
      installedAt: new Date().toISOString(),
    };
    upsertPlugin(entry);
    this.syncEnabledToSettings();
    this.#log("info", `已安装插件 ${entry.id}（${entry.source}）`);
    return entry;
  }

  /** 卸载插件（从 npm 卸掉 + 移出清单）。 */
  async remove(id: string): Promise<void> {
    const file = readPluginFile();
    const entry = findPlugin(file, id);
    if (!entry) throw new Error(`未登记的插件：${id}`);
    await this.#pm.remove(entry.source, { local: false });
    removePlugin(id);
    this.syncEnabledToSettings();
    this.#log("info", `已卸载插件 ${id}`);
  }

  /** 启停插件（只改清单 + settings.packages，**不**动已装文件）。 */
  setEnabled(id: string, enabled: boolean): PluginEntry {
    const file = readPluginFile();
    const entry = findPlugin(file, id);
    if (!entry) throw new Error(`未登记的插件：${id}`);
    const updated = { ...entry, enabled };
    upsertPlugin(updated);
    this.syncEnabledToSettings();
    return updated;
  }

  /**
   * 把清单里**启用**的插件同步进 `settings.json.packages`。
   *
   * 外来包（pi CLI 装的）原样保留 —— amicrew 不接管别人写的东西。
   * 保留的是**原始条目**（可能带 pi 的过滤字段），不是拍平成字符串。
   */
  syncEnabledToSettings(): void {
    const file = readPluginFile();
    const known = new Set(file.plugins.map((p) => p.source));
    const enabled = file.plugins.filter((p) => p.enabled).map((p) => p.source);
    const current = this.#readPackageEntries();
    const foreign = current.filter((entry) => !known.has(this.#sourceOf(entry)));
    const next = [...foreign, ...enabled.filter((s) => !foreign.some((e) => this.#sourceOf(e) === s))];
    // 没变就别碰文件 —— 避免每次启动都重写用户的 settings.json
    if (JSON.stringify(current) === JSON.stringify(next)) return;
    this.#writePackages(next);
  }

  // ── settings.json 读写（同步） ────────────────────────────────────

  #settingsFile(): string {
    return path.join(this.#agentDir, "settings.json");
  }

  /** 读 settings.json 的 packages（原始条目，可能是字符串或带过滤字段的对象）。 */
  #readPackageEntries(): (string | { source: string })[] {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.#settingsFile(), "utf8"));
    } catch {
      return [];
    }
    const packages = (raw as { packages?: unknown }).packages;
    if (!Array.isArray(packages)) return [];
    const out: (string | { source: string })[] = [];
    for (const p of packages) {
      if (typeof p === "string") out.push(p);
      else if (p && typeof p === "object" && typeof (p as { source?: unknown }).source === "string") {
        out.push(p as { source: string });
      }
    }
    return out;
  }

  /** 取条目的 source 字符串。 */
  #sourceOf(entry: string | { source: string }): string {
    return typeof entry === "string" ? entry : entry.source;
  }

  /** 写 settings.json 的 packages（保留其余字段）。 */
  #writePackages(packages: (string | { source: string })[]): void {
    const file = this.#settingsFile();
    let current: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (parsed && typeof parsed === "object") current = parsed as Record<string, unknown>;
    } catch {
      // 文件不存在或损坏 → 从空开始
    }
    current.packages = packages;
    writeFileAtomic(file, `${JSON.stringify(current, null, 2)}\n`);
  }

  #isInstalled(source: string): boolean {
    try {
      if (source.startsWith("npm:")) {
        const installed = this.#pm.getInstalledPath(source, "user");
        return installed ? fs.existsSync(installed) : false;
      }
      return fs.existsSync(source);
    } catch {
      return false;
    }
  }
}
