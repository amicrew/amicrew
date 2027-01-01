/**
 * 目录选择器的数据源 —— 列**任意**目录下的一层子目录。
 *
 * 与 `workspace.ts` 的分工：那个被钉死在 Bot 工作目录里（`../` 出不去），
 * 这个要能走遍整台机器 —— 选工作目录本来就该能选到任何地方。
 *
 * 因此它只给「目录名 + 绝对路径」两样东西：不读文件内容、不返回大小、
 * 不提供任何写操作（不建目录、不删目录）。选目录这件事不该有副作用。
 *
 * 安全边界：这是**本机回环**上的能力（serve 默认 `--host 127.0.0.1`）。
 * 一旦把服务绑到公网地址，这个方法等于把整台机器的目录结构送出去 ——
 * 与 `file.reveal` 同级别的问题，只是它只读。
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** 一个可选的子目录。 */
export interface DirEntry {
  name: string;
  /** 绝对路径（已 resolve）。 */
  path: string;
}

export interface DirListing {
  /** 当前目录的绝对路径。 */
  path: string;
  /** 上一级；已在文件系统根（`/` 或 `C:\`）时为 null。 */
  parent: string | null;
  entries: DirEntry[];
  /** 子目录太多，只列了前 MAX_ENTRIES 个。 */
  truncated: boolean;
  /** 用户主目录（前端「主目录」按钮用，免得一上来就猜）。 */
  home: string;
  /** Windows 可用盘符（如 `C:\\`、`D:\\`）；非 Windows 为空数组。 */
  drives: string[];
}

export type DirPickerErrorCode = "NOT_FOUND" | "NOT_A_DIR" | "DENIED";

/** 目录不存在 / 不是目录 / 没权限 —— 由 RPC 层转成协议错误。 */
export class DirPickerError extends Error {
  // 显式字段而非参数属性：Node 的原生 TS 只做类型擦除（strip-only），
  // 参数属性会在加载时直接抛 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX。
  readonly code: DirPickerErrorCode;

  constructor(code: DirPickerErrorCode, message: string) {
    super(message);
    this.name = "DirPickerError";
    this.code = code;
  }
}

/**
 * 一次最多列多少个子目录。
 *
 * 正常目录远达不到；防的是 `C:\Windows\System32` 这种几千项的目录把弹窗拖垮。
 * 截断了就告诉前端，让它提示「用地址栏直接跳」。
 */
const MAX_ENTRIES = 500;

/**
 * 展开 `~`（只认 `~` / `~/x` / `~\x`；`~user` 不支持，直接当字面量）。
 *
 * 用户在地址栏里敲 `~/projects` 是很自然的事 —— 不展开的话只会得到一个
 * 「目录不存在」，而真实原因是他少打了一层。
 */
export function expandHome(input: string): string {
  const t = input.trim();
  if (t === "~") return os.homedir();
  if (t.startsWith("~/") || t.startsWith("~\\")) return path.join(os.homedir(), t.slice(2));
  return t;
}

/**
 * 列一层子目录（只列目录，文件不列 —— 选目录的弹窗里文件没有意义）。
 *
 * 软链：指向目录的软链算目录（macOS 的 `/tmp` 就是软链，不跟随会很难用）；
 * 断链直接跳过。
 */
export function resolveDirTarget(input?: string, platform: NodeJS.Platform = process.platform): string {
  let expanded = expandHome(input ?? "").trim();
  // Windows 的 `D:` 在 Node 里解析为「进程在 D 盘的当前目录」，不是 D 盘根；补反斜杠才对齐用户直觉。
  if (platform === "win32" && /^[A-Za-z]:$/.test(expanded)) expanded += "\\";
  return path.resolve(expanded || os.homedir());
}

/** 枚举本机存在的盘符（只查 C–Z，跳过软驱 A/B，避免无效设备探测卡顿）。 */
export async function listWindowsDrives(platform: NodeJS.Platform = process.platform): Promise<string[]> {
  if (platform !== "win32") return [];
  const candidates = Array.from({ length: 24 }, (_, i) => `${String.fromCharCode(67 + i)}:\\`);
  const found = await Promise.all(
    candidates.map(async (root) => {
      try {
        await fs.access(root);
        return root;
      } catch {
        return null;
      }
    }),
  );
  return found.filter((r): r is string => r !== null);
}

export async function listDirs(input?: string): Promise<DirListing> {
  const target = resolveDirTarget(input);

  let raw;
  try {
    raw = await fs.readdir(target, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new DirPickerError("NOT_FOUND", `目录不存在：${target}`);
    if (code === "ENOTDIR") throw new DirPickerError("NOT_A_DIR", `不是目录：${target}`);
    if (code === "EACCES" || code === "EPERM") {
      throw new DirPickerError("DENIED", `没有权限读取：${target}`);
    }
    throw err;
  }

  const entries: DirEntry[] = [];
  let truncated = false;
  for (const d of raw) {
    if (entries.length >= MAX_ENTRIES) {
      truncated = true;
      break;
    }
    const full = path.join(target, d.name);
    if (d.isDirectory()) {
      entries.push({ name: d.name, path: full });
      continue;
    }
    if (d.isSymbolicLink()) {
      try {
        if ((await fs.stat(full)).isDirectory()) entries.push({ name: d.name, path: full });
      } catch {
        // 断链 —— 不是可选目录，跳过。
      }
    }
  }

  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const parent = path.dirname(target);
  return {
    path: target,
    // 根目录的 dirname 是它自己 —— 那就是「到顶了」，不是「还能再上一层」。
    parent: parent === target ? null : parent,
    entries,
    truncated,
    home: os.homedir(),
    drives: await listWindowsDrives(),
  };
}
