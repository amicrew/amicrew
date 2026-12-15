/**
 * 全局配置读取（settings.json）—— 目前只有默认思考强度。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { readGlobalSettings } from "../server/settings.ts";

test("settings：读 settings.json 的 defaultThinkingLevel", async () => {
  await withTempHome((home) => {
    fs.writeFileSync(
      path.join(home, "settings.json"),
      JSON.stringify({ defaultThinkingLevel: "high", theme: "dark" }),
    );
    assert.deepEqual(readGlobalSettings(), { defaultThinkingLevel: "high" });
  });
});

test("settings：没有配置文件时返回空对象", async () => {
  await withTempHome(() => {
    assert.deepEqual(readGlobalSettings(), {});
  });
});

test("settings：配置文件损坏时不让调用方崩掉", async () => {
  await withTempHome((home) => {
    fs.writeFileSync(path.join(home, "settings.json"), "{ 这不是 json");
    assert.deepEqual(readGlobalSettings(), {});
  });
});
