/**
 * 图片输入守卫 + 自动默认重选。
 *
 * 钉住两件事（QA 2026-12-29 验收发现）：
 *   1. 模型未启用图片输入时发图**必须报错**，不能静默丢图（pi 会把图换成占位符）；
 *   2. 自动选中的默认模型若是环境变量里的 key，用户后来亲手存了凭证 → 换成用户那家。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { resetModelRuntime } from "../server/runtime/modelRuntime.ts";
import { BotRuntime } from "../server/runtime/botRuntime.ts";
import { uploads } from "../server/storage/uploads.ts";
import { paths } from "../server/paths.ts";

const ctx = () => ({ bus: new EventBus(), requestId: 1 });

function readJson(file: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

/** 1x1 透明 PNG。 */
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("自动默认来自环境变量 key 时，用户亲手存凭证后改为用户那家", async () => {
  resetModelRuntime();
  const prev = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-fake-env";
  try {
    await withTempHome(async (home) => {
      const registry = createRegistry({
        bots: new BotRegistry(),
        bus: new EventBus(),
        index: new SessionIndex(),
        startedAt: Date.now(),
        version: "test",
      });
      // 先触发一次自动选择 → 落到环境变量的 openai
      await registry.call(
        "model.provider.add",
        {
          id: "opendesign",
          baseUrl: "https://llm.example.com/v1",
          api: "openai-completions",
          models: ["deepseek-v4.1-flash"],
          apiKey: "sk-stored",
        },
        ctx(),
      );
      const settings = readJson(path.join(home, "settings.json")) ?? {};
      assert.equal(settings["defaultProvider"], "opendesign", "用户存的凭证应优先于环境变量");
      assert.equal(settings["defaultModel"], "deepseek-v4.1-flash");

      // 模拟 QA 的路径：先写一个「环境变量 provider 的自动默认」，再存用户凭证
      fs.writeFileSync(
        path.join(home, "settings.json"),
        JSON.stringify({ defaultProvider: "openai", defaultModel: "chat-latest", defaultModelAuto: true }),
      );
      await registry.call("auth.login", { provider: "opendesign", answers: ["sk-stored"] }, ctx());
      const after = readJson(path.join(home, "settings.json")) ?? {};
      assert.equal(after["defaultProvider"], "opendesign", "自动默认不该被环境变量那家占住");
    });
  } finally {
    if (prev === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prev;
    resetModelRuntime();
  }
});

test("模型未启用图片输入时发图报 UNSUPPORTED，启用后可发", async () => {
  resetModelRuntime();
  try {
    await withTempHome(async (home) => {
      const bots = new BotRegistry();
      const bus = new EventBus();
      const registry = createRegistry({
        bots,
        bus,
        index: new SessionIndex(),
        startedAt: Date.now(),
        version: "test",
      });
      await registry.call(
        "model.provider.add",
        {
          id: "opendesign",
          baseUrl: "https://llm.example.com/v1",
          api: "openai-completions",
          models: ["deepseek-v4.1-flash"],
          apiKey: "sk-stored",
        },
        ctx(),
      );
      await registry.call("model.default", { provider: "opendesign", modelId: "deepseek-v4.1-flash" }, ctx());

      const bot = bots.create({ name: "Probe", workspacePath: path.join(home, "ws") });
      const sessionId = bots.ensureSessionId(bot.id);
      const att = uploads.save(bot.id, { name: "dot.png", mimeType: "image/png", bytes: PNG_1X1 });

      const rt = await BotRuntime.create({ bot, sessionId, bus });
      try {
        await assert.rejects(
          () => rt.send({ text: "看图", source: { kind: "user" }, attachmentRefs: [att.ref] }),
          (err: { code?: string }) => err.code === "UNSUPPORTED",
        );

        // 启用图片输入后不该再被守卫拦下（网络会失败，但那是回合内的事）
        await registry.call(
          "model.limits.set",
          { provider: "opendesign", modelId: "deepseek-v4.1-flash", vision: true },
          ctx(),
        );
        const sent = await rt.send({ text: "再看", source: { kind: "user" }, attachmentRefs: [att.ref] });
        assert.ok(sent.turnId, "启用图片输入后应正常开回合");
      } finally {
        rt.dispose();
      }
    });
  } finally {
    resetModelRuntime();
  }
});
