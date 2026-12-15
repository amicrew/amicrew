/**
 * 打开工作目录（`file.reveal`）的纯逻辑部分。
 *
 * 不真的 spawn —— 在测试里弹资源管理器窗口既没意义也会干扰跑测试的人。
 * 只钉两件会静默出错的事：
 *   - 各平台该调什么命令；
 *   - 目录不存在 / 不是目录时能不能报得出来（否则用户看到一个空窗口）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { assertDirectory, revealCommand } from "../server/runtime/reveal.ts";
import { WorkspaceError } from "../server/runtime/workspace.ts";

test("revealCommand：Windows 用 explorer.exe，macOS 用 open，其它用 xdg-open", () => {
  assert.deepEqual(revealCommand("C:\\a b\\c", "win32"), {
    cmd: "explorer.exe",
    args: ["C:\\a b\\c"],
  });
  assert.deepEqual(revealCommand("/Users/x/w", "darwin"), { cmd: "open", args: ["/Users/x/w"] });
  assert.deepEqual(revealCommand("/home/x/w", "linux"), {
    cmd: "xdg-open",
    args: ["/home/x/w"],
  });
});

test("assertDirectory：不存在报 NOT_FOUND，不是目录报 NOT_A_DIR，目录放行", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "amicrew-reveal-"));
  try {
    const missing = path.join(root, "nope");
    await assert.rejects(
      () => assertDirectory(missing),
      (err: unknown) => err instanceof WorkspaceError && err.code === "NOT_FOUND",
    );

    const file = path.join(root, "a.txt");
    await fs.writeFile(file, "x");
    await assert.rejects(
      () => assertDirectory(file),
      (err: unknown) => err instanceof WorkspaceError && err.code === "NOT_A_DIR",
    );

    await assert.doesNotReject(() => assertDirectory(root));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
