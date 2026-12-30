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
import { expandHome } from "../runtime/dirPicker.ts";

/** 需要导入的文件。 */
const FILES = ["auth.json", "models.json", "models-store.json", "settings.json"] as const;

export type ImportResult = {
  imported: string[];
  skipped: string[];
  missing: string[];
};

/** 读 JSON，读不到 / 解析不了都返回 undefined（不改名、不抛错）。 */
function readJsonQuiet(file: string): unknown {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  if (raw.trim() === "") return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * 目标文件是不是「空壳」—— 存在但里面什么都没有。
 *
 * 为什么要区分：`ModelRuntime` 一创建就会写出空的 `auth.json`（`{}`）与
 * `models-store.json`，而服务一启动（或用户打开「模型」页）就会创建它。
 * 之后用户再 `auth import`，四个文件全被判成「已存在，跳过」——
 * 结果是**一条凭证都没导进来**，命令行却说「凭证就绪」，对话直接失败。
 *
 * 空壳等于没有，该被源文件覆盖；解析不了的（用户手写带注释等）按有内容处理，不覆盖。
 */
function isEmptyJsonFile(file: string): boolean {
  if (!fs.existsSync(file)) return true;
  const raw = fs.readFileSync(file, "utf8");
  if (raw.trim() === "") return true;
  const parsed = readJsonQuiet(file);
  if (parsed === undefined || parsed === null || typeof parsed !== "object") return false;
  if (Array.isArray(parsed)) return false;
  const keys = Object.keys(parsed as Record<string, unknown>);
  if (keys.length === 0) return true;
  // models.json 的空壳：{ "providers": {} }
  if (keys.length === 1 && keys[0] === "providers") {
    const providers = (parsed as { providers?: unknown }).providers;
    if (providers && typeof providers === "object" && Object.keys(providers as object).length === 0) {
      return true;
    }
  }
  return false;
}

/**
 * 从源目录导入凭证。
 *
 * - 目标已存在且**有内容** → 跳过（不覆盖，避免误伤用户改动）；`overwrite` 为 true 时才覆盖。
 * - 目标存在但为空壳（`{}`，运行时空跑出来的占位）→ 照样覆盖，否则首次导入等于没导。
 * - 源文件不存在 → 记入 missing。
 */
export function importCredentials(
  sourceDir: string,
  opts: { overwrite?: boolean; files?: readonly string[] } = {},
): ImportResult {
  const result: ImportResult = { imported: [], skipped: [], missing: [] };
  // `--from ~/.pi/agent`：cmd / PowerShell 不会把 `~` 展开成家目录，Node 也不认 ——
  // 不展开的话四个文件全会报「缺少」，而目录其实就在那儿。
  const dir = expandHome(sourceDir);
  // `files` 用来只导模型凭证与端点（网页「导入本机配置」不带 pi 的 settings.json，
  // 避免把 pi 的 packages / theme 混进 AmiCrew 的 settings.json）。
  const names = opts.files ? FILES.filter((n) => opts.files!.includes(n)) : FILES;
  for (const name of names) {
    const src = path.join(dir, name);
    const dst = path.join(paths.root, name);
    if (!fs.existsSync(src)) {
      result.missing.push(name);
      continue;
    }
    if (fs.existsSync(dst) && !opts.overwrite && !isEmptyJsonFile(dst)) {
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
  // 「文件存在」不等于「有凭证」：运行时会写出空的 auth.json（{}），
  // 按存在判会让命令行报「凭证就绪」，实际一条 key 都没有。这里按内容判。
  const auth = readJsonQuiet(paths.authFile) as Record<string, unknown> | undefined;
  const providers = auth && typeof auth === "object" ? Object.keys(auth) : [];
  const hasAuth = providers.length > 0;
  const hasModels = !isEmptyJsonFile(paths.modelsFile) || !isEmptyJsonFile(paths.modelsStoreFile);
  return {
    ready: hasAuth && hasModels,
    agentDir: paths.root,
    hasAuth,
    hasModels,
    providers,
  };
}

/**
 * 默认模型指向的提供商没了凭证 / 端点被移除时，把默认模型一起清掉。
 *
 * 不清的话 settings.json 里会留一个解析不出来的默认模型：页面下拉里已经没这一项，
 * 新回合却还会去用它 —— 用户看到的是「我明明把它删了，为什么还在报错」。
 */
export function clearDefaultModelIfProvider(provider: string): void {
  const settings = readJsonFile<Record<string, unknown>>(paths.settingsFile);
  if (!settings || settings["defaultProvider"] !== provider) return;
  delete settings["defaultProvider"];
  delete settings["defaultModel"];
  writeJsonFile(paths.settingsFile, settings);
}

/** settings.json 里的默认模型（`defaultProvider` / `defaultModel`）；没配就 undefined。 */
export function readDefaultModel(): { provider: string; modelId: string } | undefined {
  const settings = readJsonFile<Record<string, unknown>>(paths.settingsFile) ?? {};
  const provider = typeof settings["defaultProvider"] === "string" ? settings["defaultProvider"] : "";
  const modelId = typeof settings["defaultModel"] === "string" ? settings["defaultModel"] : "";
  return provider && modelId ? { provider, modelId } : undefined;
}

/** 写默认模型到 settings.json（协议 `model.default`）。 */
export function setDefaultModel(provider: string, modelId: string): void {
  const file = paths.settingsFile;
  const settings = readJsonFile<Record<string, unknown>>(file) ?? {};
  settings["defaultProvider"] = provider;
  settings["defaultModel"] = modelId;
  // 用户亲手选定的 —— 不再是「自动选择的待确认」，清掉提醒标记。
  delete settings["defaultModelAuto"];
  writeJsonFile(file, settings);
}
