/**
 * 在工作目录上打开系统文件管理器。
 *
 * 浏览器没有任何办法调起资源管理器 —— 只能由服务端 spawn 一个。两条约束：
 *
 *   1. **只接受 Bot 的工作目录**：RPC 收的是 `botId` 而不是路径，前端无法指定
 *      任意目录。否则这个接口就成了「在服务端打开任意位置」的通用入口，
 *      比它带来的便利危险得多。
 *   2. **不看子进程退出码**：`explorer.exe` 打开成功也返回 1，用退出码判断
 *      成败只会稳定误报失败。
 *
 * 失败（spawn 不起来 / 目录不存在）走事件里的 "error"，不影响调用方 ——
 * 窗口开没开是给用户看的，不是给协议判断的。
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { WorkspaceError } from "./workspace.ts";

export interface RevealCommand {
  cmd: string;
  args: string[];
}

/** 各平台的开目录命令。参数按数组传，不经 shell —— 路径带空格也不会被拆开。 */
export function revealCommand(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): RevealCommand {
  if (platform === "win32") return { cmd: "explorer.exe", args: [dir] };
  if (platform === "darwin") return { cmd: "open", args: [dir] };
  return { cmd: "xdg-open", args: [dir] };
}

/** 目录存在性检查 —— 不存在时报得清楚，而不是弹出一个空的资源管理器。 */
export async function assertDirectory(dir: string): Promise<void> {
  let stat;
  try {
    stat = await fs.stat(dir);
  } catch {
    throw new WorkspaceError("NOT_FOUND", "目录不存在");
  }
  if (!stat.isDirectory()) throw new WorkspaceError("NOT_A_DIR", "不是目录");
}

/**
 * 拉起文件管理器。
 *
 * `detached` + `unref` + `stdio: "ignore"`：管理器是用户的窗口，不该跟着 amicrew
 * 进程一起生老病死，也不该往我们的日志里吐字节。
 */
export function openInFileManager(dir: string): void {
  const { cmd, args } = revealCommand(dir);
  const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: false });
  child.on("error", () => {
    /* 交给用户看：没装 xdg-open 之类的情况，窗口自然不出现 */
  });
  child.unref();
}
