/**
 * 工作目录浏览 —— 右栏文件树的唯一数据源。
 *
 * 只列**一层**：前端按需展开，点开哪个目录才请求哪一层。理由是最直接的那个——
 * `node_modules` 递归一次就够卡死页面，而用户可能永远不看它。
 *
 * 安全约束（两条，都有测试钉住）：
 *   1. 解析后的真实路径必须仍在 Bot 工作目录内（`../` 出不去）；
 *   2. 符号链接一律不跟随目录 —— 否则一个指向 `/` 的软链就能把整台机器列出来，
 *      软链成环还会让递归展开永远转圈。
 */
import fs from "node:fs/promises";
import path from "node:path";

export type WorkspaceEntryKind = "dir" | "file";

export interface WorkspaceEntry {
  name: string;
  kind: WorkspaceEntryKind;
  /** 字节数；目录不带。 */
  size?: number;
  /** 软链目标是否可解析（断链时 false，前端置灰）。 */
  broken?: boolean;
}

export interface WorkspaceListing {
  /** 相对工作目录的当前路径（"" = 根）。 */
  path: string;
  entries: WorkspaceEntry[];
}

/** 路径越界 / 不是目录时抛这个，由 RPC 层转成协议错误。 */
export class WorkspaceError extends Error {
  // 显式字段而非参数属性：Node 24 的原生 TS 只做类型擦除（strip-only），
  // 参数属性会在加载时直接抛 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX。
  readonly code: "OUT_OF_SCOPE" | "NOT_A_DIR" | "NOT_FOUND";

  constructor(code: "OUT_OF_SCOPE" | "NOT_A_DIR" | "NOT_FOUND", message: string) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

/**
 * 把前端传来的相对路径解析成绝对路径，并确认没跑出工作目录。
 *
 * 用 `path.resolve` 而不是字符串拼接前缀判断：`/root/w` 与 `/root/w2` 用
 * `startsWith` 会误判，加上分隔符才准。
 */
function resolveInside(workspacePath: string, relPath: string): string {
  const root = path.resolve(workspacePath);
  const target = path.resolve(root, relPath);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new WorkspaceError("OUT_OF_SCOPE", "路径超出工作目录");
  }
  return target;
}

/**
 * 列一层目录。
 *
 * 排序：目录在前、文件在后，各自按名字不区分大小写升序 —— 与资源管理器一致，
 * 免得用户在一堆文件里找目录。
 */
export async function listDirectory(
  workspacePath: string,
  relPath = "",
): Promise<WorkspaceListing> {
  const target = resolveInside(workspacePath, relPath);

  let stat;
  try {
    stat = await fs.stat(target);
  } catch {
    throw new WorkspaceError("NOT_FOUND", "目录不存在");
  }
  if (!stat.isDirectory()) {
    throw new WorkspaceError("NOT_A_DIR", "不是目录");
  }

  let raw;
  try {
    // withFileTypes 让目录项直接带类型，省掉每个条目一次 stat。
    raw = await fs.readdir(target, { withFileTypes: true });
  } catch {
    throw new WorkspaceError("NOT_FOUND", "目录无法读取");
  }

  const entries: WorkspaceEntry[] = [];
  for (const d of raw) {
    // 软链：判断它指向什么，但不跟随进目录（见文件头第 2 条）。
    if (d.isSymbolicLink()) {
      try {
        const real = await fs.stat(path.join(target, d.name));
        entries.push({
          name: d.name,
          kind: real.isDirectory() ? "dir" : "file",
          ...(real.isFile() ? { size: real.size } : {}),
        });
      } catch {
        // 断链 —— 列出来但标 broken，前端置灰不可展开。
        entries.push({ name: d.name, kind: "file", broken: true });
      }
      continue;
    }
    if (d.isDirectory()) {
      entries.push({ name: d.name, kind: "dir" });
      continue;
    }
    if (d.isFile()) {
      let size: number | undefined;
      try {
        size = (await fs.stat(path.join(target, d.name))).size;
      } catch {
        size = undefined;
      }
      entries.push({ name: d.name, kind: "file", ...(size !== undefined ? { size } : {}) });
    }
    // 其它类型（socket / fifo / 设备文件）不列 —— 点开也没意义，还会让前端困惑。
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  return { path: relPath, entries };
}
