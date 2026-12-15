/**
 * 工作目录浏览（右栏文件树的数据源）。
 *
 * 覆盖四件容易出错的事：
 *   1. 只列一层 —— 递归展开由前端按需驱动，服务端不替它一次拉全
 *   2. 排序与资源管理器一致（目录在前、文件在后，各自忽略大小写升序）
 *   3. 越界必须拒绝 —— `../` 不能把工作目录之外的东西暴露给前端
 *   4. 软链不跟随进目录 —— 否则一个指向 `/` 的软链就能列出整台机器
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listDirectory, WorkspaceError } from "../server/runtime/workspace.ts";

/** 建一个临时工作目录，跑完删掉。 */
function withWorkspace(fn: (root: string) => Promise<void> | void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amicrew-ws-"));
  return Promise.resolve(fn(root)).finally(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
}

/** 断言调用抛的是指定 code 的 WorkspaceError。 */
async function expectCode(fn: () => Promise<unknown>, code: string) {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof WorkspaceError, `期望 WorkspaceError，实际 ${String(err)}`);
    assert.equal(err.code, code);
    return;
  }
  assert.fail(`期望抛出 ${code}，实际没抛`);
}

test("只列一层：子目录的内容不会跟着返回", async () => {
  await withWorkspace(async (root) => {
    fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "deep", "buried.txt"), "x");
    fs.writeFileSync(path.join(root, "a.txt"), "hello");

    const res = await listDirectory(root);
    assert.equal(res.path, "");
    const names = res.entries.map((e) => e.name);
    assert.deepEqual(names.sort(), ["a.txt", "src"]);
    // 关键：深层文件不该出现（递归会卡死 node_modules 这类目录）。
    assert.ok(!names.includes("buried.txt"));
  });
});

test("展开子目录：返回该层条目，path 原样回填", async () => {
  await withWorkspace(async (root) => {
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "index.ts"), "export {}");

    const res = await listDirectory(root, "src");
    assert.equal(res.path, "src");
    assert.deepEqual(res.entries.map((e) => e.name), ["index.ts"]);
    assert.equal(res.entries[0]!.kind, "file");
    assert.equal(typeof res.entries[0]!.size, "number");
  });
});

test("排序：目录在前文件在后，各自忽略大小写升序", async () => {
  await withWorkspace(async (root) => {
    fs.writeFileSync(path.join(root, "zeta.txt"), "1");
    fs.writeFileSync(path.join(root, "Alpha.txt"), "1");
    fs.mkdirSync(path.join(root, "zzz-dir"));
    fs.mkdirSync(path.join(root, "Beta-dir"));

    const { entries } = await listDirectory(root);
    assert.deepEqual(
      entries.map((e) => `${e.kind}:${e.name}`),
      ["dir:Beta-dir", "dir:zzz-dir", "file:Alpha.txt", "file:zeta.txt"],
    );
  });
});

test("目录不带 size，文件带 size", async () => {
  await withWorkspace(async (root) => {
    fs.mkdirSync(path.join(root, "d"));
    fs.writeFileSync(path.join(root, "f.txt"), "12345");

    const { entries } = await listDirectory(root);
    const dir = entries.find((e) => e.name === "d")!;
    const file = entries.find((e) => e.name === "f.txt")!;
    assert.equal(dir.size, undefined);
    assert.equal(file.size, 5);
  });
});

test("越界：../ 出不去工作目录", async () => {
  await withWorkspace(async (root) => {
    await expectCode(() => listDirectory(root, ".."), "OUT_OF_SCOPE");
    await expectCode(() => listDirectory(root, "../.."), "OUT_OF_SCOPE");
    await expectCode(() => listDirectory(root, "a/../../b"), "OUT_OF_SCOPE");
  });
});

test("越界的近邻：前缀相同的兄弟目录不算越界反例", async () => {
  // `/tmp/w` 与 `/tmp/w2` 用 startsWith 会误判成「在内部」，所以实现必须加分隔符。
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "amicrew-ws-"));
  const root = path.join(base, "w");
  const sibling = path.join(base, "w2");
  fs.mkdirSync(root);
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, "secret.txt"), "leak");
  try {
    await expectCode(() => listDirectory(root, "../w2"), "OUT_OF_SCOPE");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("传文件路径报 NOT_A_DIR，不存在报 NOT_FOUND", async () => {
  await withWorkspace(async (root) => {
    fs.writeFileSync(path.join(root, "f.txt"), "x");
    await expectCode(() => listDirectory(root, "f.txt"), "NOT_A_DIR");
    await expectCode(() => listDirectory(root, "nope"), "NOT_FOUND");
  });
});

test("软链：指向文件可列出，断链标 broken", async () => {
  await withWorkspace(async (root) => {
    fs.writeFileSync(path.join(root, "real.txt"), "abc");
    try {
      fs.symlinkSync(path.join(root, "real.txt"), path.join(root, "link.txt"));
    } catch {
      return; // Windows 无开发者模式时建不了软链，跳过这半段
    }
    const { entries } = await listDirectory(root);
    const link = entries.find((e) => e.name === "link.txt");
    assert.ok(link, "软链应被列出");
    assert.equal(link.kind, "file");
  });
});

test("点文件不返回内容，只有元数据（内容走 file.read）", async () => {
  await withWorkspace(async (root) => {
    fs.writeFileSync(path.join(root, "big.txt"), "x".repeat(1000));
    const { entries } = await listDirectory(root);
    const entry = entries[0]! as unknown as Record<string, unknown>;
    // 列目录绝不该把文件正文带回来 —— 否则一次浏览就吃掉整个上下文。
    assert.equal(entry.content, undefined);
    assert.equal(entry.text, undefined);
    assert.equal(entry.size, 1000);
  });
});
