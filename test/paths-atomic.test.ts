/**
 * 原子 / 耐久读写：`writeFileAtomic`（fsync 落盘后 rename）与
 * `readJsonFile`（损坏不抛，改名留证后按「不存在」返回）。
 *
 * 背景：2026-12-04 事故 —— state/ 下两个 JSON 掉电后变成「大小正确、内容全 NUL」，
 * supervisor 启动即崩。fsync 保证数据在 rename 之前落盘；读侧保证一个坏文件
 * 不会挡住整个服务启动。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonFile, writeFileAtomic, writeJsonFile } from "../server/paths.ts";

/** 临时目录 + 静音告警（损坏用例会打 console.warn）。 */
function withTempDir<T>(fn: (dir: string, warnings: string[]) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicrew-paths-"));
  const warnings: string[] = [];
  const prevWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    return fn(dir, warnings);
  } finally {
    console.warn = prevWarn;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 列出目录下的 .corrupt-* 留证文件。 */
function corruptFiles(dir: string): string[] {
  return fs.readdirSync(dir).filter((name) => name.includes(".corrupt-"));
}

test("writeFileAtomic：内容完整读回，且不留临时文件", () => {
  withTempDir((dir) => {
    const file = path.join(dir, "a.json");
    writeFileAtomic(file, '{"k":1}');
    assert.equal(fs.readFileSync(file, "utf8"), '{"k":1}');
    assert.deepEqual(fs.readdirSync(dir), ["a.json"], "不应残留 .tmp-*");
  });
});

test("writeFileAtomic：父目录不存在时自动创建", () => {
  withTempDir((dir) => {
    const file = path.join(dir, "state", "deep", "b.json");
    writeFileAtomic(file, "x");
    assert.equal(fs.readFileSync(file, "utf8"), "x");
  });
});

test("writeFileAtomic：覆盖写旧内容被整体替换", () => {
  withTempDir((dir) => {
    const file = path.join(dir, "c.json");
    writeFileAtomic(file, "很长的旧内容".repeat(50));
    writeFileAtomic(file, "短");
    assert.equal(fs.readFileSync(file, "utf8"), "短");
    assert.deepEqual(fs.readdirSync(dir), ["c.json"]);
  });
});

test("readJsonFile：正常 JSON 读回", () => {
  withTempDir((dir) => {
    const file = path.join(dir, "ok.json");
    writeJsonFile(file, { a: 1, b: ["x"] });
    assert.deepEqual(readJsonFile<{ a: number; b: string[] }>(file), { a: 1, b: ["x"] });
  });
});

test("readJsonFile：文件不存在 → undefined（且不产生留证文件）", () => {
  withTempDir((dir, warnings) => {
    assert.equal(readJsonFile(path.join(dir, "missing.json")), undefined);
    assert.deepEqual(corruptFiles(dir), []);
    assert.deepEqual(warnings, [], "缺失不算损坏，不应告警");
  });
});

test("readJsonFile：半截 JSON → undefined + 改名留证（原始内容保留）", () => {
  withTempDir((dir, warnings) => {
    const file = path.join(dir, "half.json");
    fs.writeFileSync(file, '{"a":1,"b":');
    assert.equal(readJsonFile(file), undefined);
    const kept = corruptFiles(dir);
    assert.equal(kept.length, 1, "应留下一个 .corrupt-* 文件");
    assert.equal(fs.readFileSync(path.join(dir, kept[0]!), "utf8"), '{"a":1,"b":');
    assert.equal(fs.existsSync(file), false, "原路径应已让出，避免下次再读同一份坏数据");
    assert.equal(warnings.length, 1);
  });
});

test("readJsonFile：全 NUL 文件（12-04 事故形态）→ undefined + 留证", () => {
  withTempDir((dir) => {
    const file = path.join(dir, "state.json");
    fs.writeFileSync(file, Buffer.alloc(64)); // 大小正确、内容全 0
    assert.equal(readJsonFile(file), undefined);
    assert.equal(corruptFiles(dir).length, 1);
  });
});

test("readJsonFile：空文件 → undefined + 留证", () => {
  withTempDir((dir) => {
    const file = path.join(dir, "empty.json");
    fs.writeFileSync(file, "");
    assert.equal(readJsonFile(file), undefined);
    assert.equal(corruptFiles(dir).length, 1);
  });
});

test("readJsonFile：读失败（非 ENOENT）仍然抛，不静默吞掉", () => {
  withTempDir((dir) => {
    const dirPath = path.join(dir, "not-a-file");
    fs.mkdirSync(dirPath);
    assert.throws(() => readJsonFile(dirPath), (err: NodeJS.ErrnoException) => {
      assert.notEqual(err.code, "ENOENT");
      return true;
    });
  });
});

test("损坏后再次写入可恢复：读回新内容、无残留留证引用", () => {
  withTempDir((dir) => {
    const file = path.join(dir, "recover.json");
    fs.writeFileSync(file, "garbage");
    assert.equal(readJsonFile(file), undefined);
    writeJsonFile(file, { ok: true });
    assert.deepEqual(readJsonFile<{ ok: boolean }>(file), { ok: true });
  });
});
