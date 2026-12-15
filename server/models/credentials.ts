/**
 * 模型凭证管理 —— 把 pi 的 auth.json / models.json 导入 amicrew 的 agentDir。
 *
 * amicrew 用 `agentDir = ~/.amicrew`，pi 原生的模型凭证读取路径是
 * `<agentDir>/auth.json` 与 `<agentDir>/models.json`。
 * 所以首次使用需要把凭证放到 ~/.amicrew 下 —— 本模块提供显式导入命令，
 * **不**做隐式拷贝（避免用户不知道自己的密钥被复制到了哪里）。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { paths, readJsonFile, writeJsonFile } from "../paths.ts";

/** 需要导入的文件。 */
const FILES = ["auth.json", "models.json", "models-store.json", "settings.json"] as const;

export type ImportResult = {
  imported: string[];
  skipped: string[];
  missing: string[];
};

/**
 * 从源目录导入凭证。
 *
 * - 目标已存在 → 跳过（不覆盖，避免误伤用户改动）；`overwrite` 为 true 时才覆盖。
 * - 源文件不存在 → 记入 missing。
 */
export function importCredentials(
  sourceDir: string,
  opts: { overwrite?: boolean } = {},
): ImportResult {
  const result: ImportResult = { imported: [], skipped: [], missing: [] };
  for (const name of FILES) {
    const src = path.join(sourceDir, name);
    const dst = path.join(paths.root, name);
    if (!fs.existsSync(src)) {
      result.missing.push(name);
      continue;
    }
    if (fs.existsSync(dst) && !opts.overwrite) {
      result.skipped.push(name);
      continue;
    }
    // 凭证文件保持 0600
    // 注意：目标目录可能不存在（AMICREW_HOME 指向新目录时）—— 不建目录的话
    // copyFileSync 会报 ENOENT，而且报错信息里的 path 是**源**文件，极难定位。
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    try {
      fs.chmodSync(dst, 0o600);
    } catch {
      /* Windows 上 chmod 语义不同，失败可忽略 */
    }
    result.imported.push(name);
  }
  return result;
}

/** 默认源目录：pi 的默认 agentDir（~/.pi/agent）。 */
export function defaultSourceDir(): string {
  return path.join(os.homedir(), ".pi", "agent");
}

/** 凭证是否就绪。 */
export function credentialsStatus(): {
  ready: boolean;
  agentDir: string;
  hasAuth: boolean;
  hasModels: boolean;
  providers: string[];
} {
  const hasAuth = fs.existsSync(paths.authFile);
  const hasModels =
    fs.existsSync(paths.modelsFile) || fs.existsSync(paths.modelsStoreFile);
  const providers: string[] = [];
  const auth = readJsonFile<Record<string, unknown>>(paths.authFile);
  if (auth && typeof auth === "object") {
    providers.push(...Object.keys(auth));
  }
  return {
    ready: hasAuth && hasModels,
    agentDir: paths.root,
    hasAuth,
    hasModels,
    providers,
  };
}

export type ModelEntry = {
  id: string;
  provider: string;
  name: string;
  enabled: boolean;
  isDefault: boolean;
};

/**
 * 读取模型列表。
 *
 * pi 的三个文件分工：
 *   - `models.json`      —— 模型目录（`providers` 下每个厂商一份 models 数组）
 *   - `models-store.json` —— pi 的 `FileModelsStore`：**动态刷新过的 provider 目录缓存**
 *     （源码原话：*storage for dynamically refreshed provider catalogs*），
 *     **不是**启用开关。只有带 `refreshModels` 的 provider 才会被写进去；
 *     手写在 models.json 里的静态 provider 永远没有条目。
 *   - `settings.json`    —— `defaultProvider` / `defaultModel` 指向默认模型
 *
 * 可用性判据 = **该 provider 有凭证**（`auth.json` 有条目），或 pi 刷新过它的目录（store 有条目）。
 *
 * 早先的判据是「store 里有 = 已启用」，等于把静态 provider 全判成未启用 ——
 * opendesign 这类手写 provider 因此从对话页的模型下拉里消失（前端只渲染 enabled）。
 * store 里有条目但 auth 没凭证的情形（如本地 llama.cpp）仍按可用处理，保持原行为。
 */
export function readModels(): { models: ModelEntry[] } {
  const settings = readJsonFile<Record<string, unknown>>(paths.settingsFile) ?? {};
  const defaultProvider =
    typeof settings["defaultProvider"] === "string" ? settings["defaultProvider"] : "";
  const defaultModel =
    typeof settings["defaultModel"] === "string" ? settings["defaultModel"] : "";

  // 有凭证的 provider —— 与 pi 的「provider configured」同义
  const authed = new Set<string>();
  const auth = readJsonFile<Record<string, unknown>>(paths.authFile);
  if (auth && typeof auth === "object") {
    for (const provider of Object.keys(auth)) authed.add(provider);
  }

  const models = new Map<string, ModelEntry>();

  // 1) 模型目录（models.json → providers）
  const catalog = readJsonFile<Record<string, unknown>>(paths.modelsFile);
  if (catalog && typeof catalog === "object") {
    const providers = catalog["providers"];
    if (providers && typeof providers === "object") {
      for (const [provider, value] of Object.entries(providers)) {
        const group = value as { models?: unknown };
        if (!Array.isArray(group.models)) continue;
        for (const item of group.models) {
          const entry = toEntry(provider, item);
          if (entry) models.set(`${provider}/${entry.id}`, entry);
        }
      }
    }
  }

  // 2) pi 刷新过的 provider（models-store.json）—— 既补目录，也算可用
  const refreshed = new Set<string>();
  const store = readJsonFile<Record<string, unknown>>(paths.modelsStoreFile);
  if (store && typeof store === "object") {
    for (const [provider, value] of Object.entries(store)) {
      refreshed.add(provider);
      const group = value as { models?: unknown };
      const list = Array.isArray(group.models) ? group.models : [];
      for (const item of list) {
        const entry = toEntry(provider, item);
        if (!entry) continue;
        models.set(`${provider}/${entry.id}`, entry);
      }
    }
  }

  const result = [...models.values()];
  for (const m of result) {
    m.enabled = authed.has(m.provider) || refreshed.has(m.provider);
    m.isDefault = m.provider === defaultProvider && m.id === defaultModel;
  }
  return { models: result };
}

function toEntry(provider: string, item: unknown): ModelEntry | undefined {
  if (!item || typeof item !== "object") return undefined;
  const m = item as Record<string, unknown>;
  const id = typeof m.id === "string" ? m.id : undefined;
  if (!id) return undefined;
  return {
    id,
    provider: typeof m.provider === "string" ? m.provider : provider,
    name: typeof m.name === "string" ? m.name : id,
    enabled: false,
    isDefault: false,
  };
}

/** 写默认模型到 settings.json（协议 `model.default`）。 */
export function setDefaultModel(provider: string, modelId: string): void {
  const file = paths.settingsFile;
  const settings = readJsonFile<Record<string, unknown>>(file) ?? {};
  settings["defaultProvider"] = provider;
  settings["defaultModel"] = modelId;
  writeJsonFile(file, settings);
}
