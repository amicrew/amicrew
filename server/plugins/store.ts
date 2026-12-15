/**
 * 插件清单读写 —— `~/.amicrew/plugins.json`。
 *
 * 读：文件不存在 / 损坏 → 空清单（不让一个坏 JSON 挡住服务启动）。
 * 写：原子写（paths.writeFileAtomic），避免崩溃留半截 JSON。
 */
import { paths, readJsonFile, writeFileAtomic } from "../paths.ts";
import type { PluginEntry, PluginFile } from "./types.ts";

function isPluginEntry(v: unknown): v is PluginEntry {
  if (!v || typeof v !== "object") return false;
  const e = v as Record<string, unknown>;
  return typeof e.id === "string" && typeof e.source === "string";
}

/** 读插件清单。文件缺失或损坏时返回空清单。 */
export function readPluginFile(): PluginFile {
  let raw: unknown;
  try {
    raw = readJsonFile<unknown>(paths.pluginsFile());
  } catch {
    // 清单损坏：当作空清单，不阻断启动（用户可手改修复）
    return { version: 1, plugins: [] };
  }
  if (!raw || typeof raw !== "object") return { version: 1, plugins: [] };
  const list = (raw as { plugins?: unknown }).plugins;
  if (!Array.isArray(list)) return { version: 1, plugins: [] };
  return {
    version: 1,
    plugins: list.filter(isPluginEntry).map((e) => ({
      id: e.id,
      source: e.source,
      enabled: e.enabled !== false,
      installedAt: typeof e.installedAt === "string" ? e.installedAt : "",
    })),
  };
}

/** 写插件清单（原子写）。 */
export function writePluginFile(file: PluginFile): void {
  writeFileAtomic(paths.pluginsFile(), `${JSON.stringify(file, null, 2)}\n`);
}

/** 按 id 找插件。 */
export function findPlugin(file: PluginFile, id: string): PluginEntry | undefined {
  return file.plugins.find((p) => p.id === id);
}

/** 新增或覆盖一个插件条目（按 id）。 */
export function upsertPlugin(entry: PluginEntry): PluginFile {
  const file = readPluginFile();
  const idx = file.plugins.findIndex((p) => p.id === entry.id);
  if (idx >= 0) file.plugins[idx] = { ...file.plugins[idx], ...entry };
  else file.plugins.push(entry);
  writePluginFile(file);
  return file;
}

/** 移除一个插件条目。 */
export function removePlugin(id: string): PluginFile {
  const file = readPluginFile();
  file.plugins = file.plugins.filter((p) => p.id !== id);
  writePluginFile(file);
  return file;
}
