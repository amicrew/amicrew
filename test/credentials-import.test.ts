/**
 * `amicrew auth import` —— 目标文件是**空壳**时也要覆盖。
 *
 * 覆盖的边界：
 *   - `ModelRuntime` 一创建就会写出空的 `auth.json` / `models-store.json`（`{}`），
 *     按「文件存在就跳过」判，首次导入会一条凭证都导不进来，命令行还报「凭证就绪」；
 *   - 有内容的目标文件仍然跳过，不误伤用户改动；
 *   - 「凭证就绪」按内容判，不按文件存在判。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { importCredentials, credentialsStatus } from "../server/models/credentials.ts";

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
}

/** 一个「有内容」的源目录（模拟 ~/.pi/agent）。 */
function makeSource(home: string): string {
  const src = path.join(home, "pi-agent");
  writeJson(path.join(src, "auth.json"), { deepseek: { type: "api_key", key: "sk-src" } });
  writeJson(path.join(src, "models.json"), { providers: { deepseek: { baseUrl: "https://x" } } });
  writeJson(path.join(src, "models-store.json"), { models: ["deepseek/v4"] });
  writeJson(path.join(src, "settings.json"), { defaultProvider: "deepseek", defaultModel: "v4" });
  return src;
}

test("目标是空壳（{}）时照样导入", async () => {
  await withTempHome((home) => {
    const src = makeSource(home);
    // 运行时空跑出来的占位文件
    writeJson(path.join(home, "auth.json"), {});
    writeJson(path.join(home, "models-store.json"), {});
    writeJson(path.join(home, "models.json"), { providers: {} });
    writeJson(path.join(home, "settings.json"), {});

    const res = importCredentials(src);
    assert.deepEqual(res.imported.sort(), ["auth.json", "models-store.json", "models.json", "settings.json"]);
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(res.missing, []);
    assert.deepEqual(readJson(path.join(home, "auth.json")), {
      deepseek: { type: "api_key", key: "sk-src" },
    });
  });
});

test("目标有内容时跳过，不误伤用户改动", async () => {
  await withTempHome((home) => {
    const src = makeSource(home);
    writeJson(path.join(home, "auth.json"), { opendesign: { type: "api_key", key: "sk-mine" } });

    const res = importCredentials(src);
    assert.deepEqual(res.skipped, ["auth.json"]);
    assert.ok(!res.imported.includes("auth.json"));
    assert.deepEqual(readJson(path.join(home, "auth.json")), {
      opendesign: { type: "api_key", key: "sk-mine" },
    });
  });
});

test("--overwrite 覆盖有内容的目标", async () => {
  await withTempHome((home) => {
    const src = makeSource(home);
    writeJson(path.join(home, "auth.json"), { opendesign: { type: "api_key", key: "sk-mine" } });

    const res = importCredentials(src, { overwrite: true });
    assert.ok(res.imported.includes("auth.json"));
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(readJson(path.join(home, "auth.json")), {
      deepseek: { type: "api_key", key: "sk-src" },
    });
  });
});

test("源目录缺文件记入 missing，目标不动", async () => {
  await withTempHome((home) => {
    const src = path.join(home, "pi-agent");
    writeJson(path.join(src, "auth.json"), { deepseek: { type: "api_key", key: "sk-src" } });

    const res = importCredentials(src);
    assert.deepEqual(res.imported, ["auth.json"]);
    assert.deepEqual(res.missing.sort(), ["models-store.json", "models.json", "settings.json"]);
    assert.equal(fs.existsSync(path.join(home, "models.json")), false);
  });
});

test("解析不了的目标文件按有内容处理，不覆盖", async () => {
  await withTempHome((home) => {
    const src = makeSource(home);
    fs.writeFileSync(path.join(home, "auth.json"), "{ 这不是 JSON", "utf8");

    const res = importCredentials(src);
    assert.deepEqual(res.skipped, ["auth.json"]);
    assert.equal(fs.readFileSync(path.join(home, "auth.json"), "utf8"), "{ 这不是 JSON");
  });
});

test("凭证就绪按内容判：空 auth.json 不算就绪", async () => {
  await withTempHome((home) => {
    writeJson(path.join(home, "auth.json"), {});
    writeJson(path.join(home, "models.json"), { providers: { deepseek: { baseUrl: "https://x" } } });

    const status = credentialsStatus();
    assert.equal(status.hasAuth, false);
    assert.equal(status.ready, false);
    assert.deepEqual(status.providers, []);
  });
});

test("凭证就绪：有 key + 有模型才算就绪", async () => {
  await withTempHome((home) => {
    const src = makeSource(home);
    importCredentials(src);

    const status = credentialsStatus();
    assert.equal(status.ready, true);
    assert.deepEqual(status.providers, ["deepseek"]);
  });
});
