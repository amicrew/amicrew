/**
 * 目录选择器（`fs.listDirs`）的纯逻辑部分。
 *
 * 钉三件会静默出错的事：
 *   - 只列目录（文件混进去，选目录的人会点到一个选不了的东西）；
 *   - 到文件系统根时 parent 是 null（否则「上一级」按钮在根上原地打转）；
 *   - 目录不存在 / 不是目录 / 没权限时**报得出来**（否则用户只看到一个空列表，
 *     分不清是「真的空」还是「打不开」）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DirPickerError,
  expandHome,
  listDirs,
  listWindowsDrives,
  resolveDirTarget,
} from "../server/runtime/dirPicker.ts";

test("resolveDirTarget：Windows 下裸盘符 D: 补反斜杠，避免解析到进程在 D 盘的 cwd", () => {
  assert.equal(resolveDirTarget("d:", "win32"), path.resolve("d:\\"));
  assert.equal(resolveDirTarget("D:\\foo", "win32"), path.resolve("D:\\foo"));
  assert.equal(resolveDirTarget("~", "win32"), path.resolve(os.homedir()));
  // 非 Windows 不做盘符特判
  assert.equal(resolveDirTarget("d:", "darwin"), path.resolve("d:"));
});

test("listWindowsDrives：非 Windows 返回空数组，Windows 至少包含系统所在盘", async () => {
  assert.deepEqual(await listWindowsDrives("darwin"), []);
  const drives = await listWindowsDrives(process.platform);
  for (const d of drives) assert.match(d, /^[A-Z]:\\$/);
  if (process.platform === "win32") {
    const sysDrive = `${path.parse(process.cwd()).root.toUpperCase()}`;
    assert.ok(drives.includes(sysDrive), `应包含 ${sysDrive}，实际 ${drives.join(", ")}`);
  }
});

test("expandHome：只展开 ~ / ~/x / ~\\x，其余原样", () => {
  assert.equal(expandHome("~"), os.homedir());
  assert.equal(expandHome("~/projects"), path.join(os.homedir(), "projects"));
  assert.equal(expandHome("~\\projects"), path.join(os.homedir(), "projects"));
  assert.equal(expandHome("  ~/a  "), path.join(os.homedir(), "a"));
  assert.equal(expandHome("/abs/path"), "/abs/path");
  assert.equal(expandHome("C:\\Users"), "C:\\Users");
  // ~user 不支持 —— 当字面量，别自作聪明
  assert.equal(expandHome("~root"), "~root");
});

test("listDirs：只列目录、按名排序、给绝对路径与上一级", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "amicrew-dirs-"));
  try {
    await fs.mkdir(path.join(root, "b-dir"));
    await fs.mkdir(path.join(root, "A-dir"));
    await fs.writeFile(path.join(root, "a-file.txt"), "x");

    const res = await listDirs(root);
    assert.equal(res.path, path.resolve(root));
    assert.equal(res.parent, path.dirname(path.resolve(root)));
    assert.equal(res.truncated, false);
    assert.equal(res.home, os.homedir());
    // 文件不进列表；排序不区分大小写（A-dir 在 b-dir 前）
    assert.deepEqual(
      res.entries.map((e) => e.name),
      ["A-dir", "b-dir"],
    );
    const first = res.entries[0];
    assert.ok(first, "应至少有一个子目录");
    assert.equal(first.path, path.join(path.resolve(root), "A-dir"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("listDirs：空目录返回空列表（不是报错）", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "amicrew-dirs-"));
  try {
    const res = await listDirs(root);
    assert.deepEqual(res.entries, []);
    assert.equal(res.truncated, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("listDirs：不传路径 = 用户主目录", async () => {
  const res = await listDirs();
  assert.equal(res.path, path.resolve(os.homedir()));
});

test("listDirs：文件系统根的 parent 是 null", async () => {
  const root = path.parse(os.tmpdir()).root;
  const res = await listDirs(root);
  assert.equal(res.path, path.resolve(root));
  assert.equal(res.parent, null);
});

test("listDirs：不存在 → NOT_FOUND，是文件 → NOT_A_DIR", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "amicrew-dirs-"));
  try {
    await assert.rejects(
      () => listDirs(path.join(root, "nope")),
      (err: unknown) => err instanceof DirPickerError && err.code === "NOT_FOUND",
    );

    const file = path.join(root, "a.txt");
    await fs.writeFile(file, "x");
    await assert.rejects(
      () => listDirs(file),
      (err: unknown) => err instanceof DirPickerError && err.code === "NOT_A_DIR",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
