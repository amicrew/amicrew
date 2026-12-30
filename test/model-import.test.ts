/**
 * 首次安装 · 本机模型配置一键导入（`server/models/importScan.ts` + RPC `model.import.*`）。
 *
 * 覆盖：
 *   - 六家 JSON 来源各自的识别规则与不可导入分支（订阅 OAuth、坏 JSON、环境变量未设置）；
 *   - 落盘格式与手工添加一致：自定义端点 key 只进 auth.json（不进 models.json），
 *     内置 key 进 auth.json；pi 来源不带入 pi 的 settings.json（packages 等）；
 *   - 复制而非移动（源文件不变）、按端点 id / baseUrl 去重、导入后自动选定默认模型；
 *   - scan / apply 返回值里绝不出现密钥原文。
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
import { readDefaultModel } from "../server/models/credentials.ts";
import {
  applyLocalSources,
  scanLocalSources,
} from "../server/models/importScan.ts";

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

function customProviders(home: string): Record<string, Record<string, unknown>> {
  const m = readJson(path.join(home, "models.json"));
  return (m["providers"] as Record<string, Record<string, unknown>>) ?? {};
}

async function withImportHome<T>(
  fn: (ctx: { home: string; srcHome: string }) => Promise<T>,
): Promise<T> {
  resetModelRuntime();
  try {
    return await withTempHome(async (home) => {
      // AMICREW_HOME 是 home（写入目标），srcHome 模拟用户家目录（源文件），两者完全隔离。
      const srcHome = path.join(home, "userhome");
      fs.mkdirSync(srcHome, { recursive: true });
      return await fn({ home, srcHome });
    });
  } finally {
    resetModelRuntime();
  }
}

test("干净的机器：scan 返回空数组", async () => {
  await withImportHome(async ({ srcHome }) => {
    const sources = await scanLocalSources({ homeDir: srcHome, env: {} });
    assert.deepEqual(sources, []);
  });
});

test("scan 是纯只读：不写目标目录任何文件", async () => {
  await withImportHome(async ({ home, srcHome }) => {
    writeJson(path.join(srcHome, ".codex", "auth.json"), { OPENAI_API_KEY: "sk-readonly" });
    const before = fs.readdirSync(home);
    const sources = await scanLocalSources({ homeDir: srcHome, env: {} });
    assert.equal(sources.length, 1);
    assert.equal(sources[0]!.importable, true);
    assert.deepEqual(fs.readdirSync(home), before);
    assert.ok(!JSON.stringify(sources).includes("sk-readonly"));
  });
});

test("[CC]：BASE_URL + AUTH_TOKEN + model → Anthropic 自定义端点，key 只进 auth.json，AmiCrew settings 不被覆盖", async () => {
  await withImportHome(async ({ home, srcHome }) => {
    writeJson(path.join(home, "settings.json"), { defaultThinkingLevel: "low" });
    writeJson(path.join(srcHome, ".claude", "settings.json"), {
      env: {
        ANTHROPIC_BASE_URL: "https://amr-link.open-design.ai/",
        ANTHROPIC_AUTH_TOKEN: "tok-cc-secret-001",
      },
      model: "deepseek-v4.1-flash",
    });
    const srcBefore = fs.readFileSync(
      path.join(srcHome, ".claude", "settings.json"),
      "utf8",
    );

    const sources = await scanLocalSources({ homeDir: srcHome, env: {} });
    const cc = sources.find((s) => s.id === "claude-code")!;
    assert.equal(cc.importable, true);
    assert.equal(cc.items[0]!.label, "amr-link.open-design.ai");

    const { results } = await applyLocalSources({
      sourceIds: ["claude-code"],
      homeDir: srcHome,
      env: {},
    });
    assert.equal(results.length, 1);
    assert.deepEqual(results[0]!.skipped, []);
    assert.equal(results[0]!.imported.length, 1);
    assert.ok(!JSON.stringify(results).includes("tok-cc-secret-001"));

    const provs = customProviders(home);
    const entry = provs["amr-link.open-design.ai"];
    assert.ok(entry, "应生成自定义端点");
    assert.equal(entry["api"], "anthropic-messages");
    assert.equal(entry["baseUrl"], "https://amr-link.open-design.ai");
    const models = entry["models"] as { id: string }[];
    assert.ok(models.some((m) => m.id === "deepseek-v4.1-flash"));

    const authText = fs.readFileSync(path.join(home, "auth.json"), "utf8");
    assert.ok(authText.includes("tok-cc-secret-001"), "key 应写进 auth.json");
    const modelsText = fs.readFileSync(path.join(home, "models.json"), "utf8");
    assert.ok(!modelsText.includes("tok-cc-secret-001"), "key 绝不能写进 models.json");

    // AmiCrew 原有 settings 保留 + 自动选定默认模型（带「自动选择」标记）。
    const settings = readJson(path.join(home, "settings.json"));
    assert.equal(settings["defaultThinkingLevel"], "low");
    assert.equal(settings["defaultModelAuto"], true);
    assert.ok(readDefaultModel());

    // 复制而非移动：源文件原样保留。
    assert.equal(
      fs.readFileSync(path.join(srcHome, ".claude", "settings.json"), "utf8"),
      srcBefore,
    );
  });
});

test("[CC]：仅订阅登录（.credentials.json）不出现在导入来源；仅有 ANTHROPIC_API_KEY 存内置 anthropic", async () => {
  await withImportHome(async ({ home, srcHome }) => {
    writeJson(path.join(srcHome, ".claude", ".credentials.json"), {
      claudeAiOauth: { accessToken: "oauth-at", refreshToken: "oauth-rt" },
    });
    const onlyOauth = await scanLocalSources({ homeDir: srcHome, env: {} });
    assert.equal(onlyOauth.length, 0, "纯订阅登录不应出现在导入来源里");

    const r1 = await applyLocalSources({ sourceIds: ["claude-code"], homeDir: srcHome, env: {} });
    assert.equal(r1.results[0]!.imported.length, 0);
    // ModelRuntime 启动会写一个空的 auth.json（{}）占位 —— 关键是不能写入任何凭证。
    const authAfterSkip = fs.existsSync(path.join(home, "auth.json"))
      ? readJson(path.join(home, "auth.json"))
      : {};
    assert.deepEqual(authAfterSkip, {}, "不可导入时不应写入任何凭证");

    // 清掉订阅文件，换成官方 API key。
    fs.rmSync(path.join(srcHome, ".claude", ".credentials.json"));
    writeJson(path.join(srcHome, ".claude", "settings.json"), {
      env: { ANTHROPIC_API_KEY: "sk-ant-official" },
    });
    const r2 = await applyLocalSources({ sourceIds: ["claude-code"], homeDir: srcHome, env: {} });
    assert.equal(r2.results[0]!.skipped.length, 0);
    const auth = readJson(path.join(home, "auth.json"));
    assert.ok(auth["anthropic"]);
  });
});

test("Codex CLI：OPENAI_API_KEY 可导入；ChatGPT tokens 订阅登录不可导入", async () => {
  await withImportHome(async ({ home, srcHome }) => {
    writeJson(path.join(srcHome, ".codex", "auth.json"), {
      tokens: { access_token: "at-secret", refresh_token: "rt-secret" },
    });
    const s1 = await scanLocalSources({ homeDir: srcHome, env: {} });
    assert.equal(s1.length, 0, "ChatGPT 订阅 tokens 不应出现在导入来源里");

    writeJson(path.join(srcHome, ".codex", "auth.json"), {
      OPENAI_API_KEY: "sk-codex-api-key",
      tokens: { access_token: "at-secret", refresh_token: "rt-secret" },
    });
    const s2 = await scanLocalSources({ homeDir: srcHome, env: {} });
    assert.equal(s2[0]!.importable, true);
    await applyLocalSources({ sourceIds: ["codex"], homeDir: srcHome, env: {} });

    const authText = fs.readFileSync(path.join(home, "auth.json"), "utf8");
    assert.ok(authText.includes("sk-codex-api-key"));
    assert.ok(!authText.includes("rt-secret"), "ChatGPT refresh token 绝不能被带入");
  });
});

test("CodeBuddy CLI：按 url+apiKey 分组、去 /chat/completions 后缀、映射规格、解析 ${VAR}", async () => {
  await withImportHome(async ({ home, srcHome }) => {
    writeJson(path.join(srcHome, ".codebuddy", "models.json"), {
      models: [
        {
          id: "model-a",
          url: "https://cb.example.com/v1/chat/completions",
          apiKey: "sk-cb-shared",
          maxInputTokens: 200000,
          maxOutputTokens: 32768,
          supportsImages: true,
        },
        {
          id: "model-b",
          url: "https://cb.example.com/v1/chat/completions",
          apiKey: "sk-cb-shared",
        },
        {
          id: "model-env",
          url: "https://envcb.example.com/v1/chat/completions",
          apiKey: "${CB_TEST_KEY}",
        },
        {
          id: "model-missing",
          url: "https://misscb.example.com/v1/chat/completions",
          apiKey: "${CB_TEST_MISSING}",
        },
      ],
    });

    const env = { CB_TEST_KEY: "sk-from-env-cb" };
    const sources = await scanLocalSources({ homeDir: srcHome, env });
    const cb = sources.find((s) => s.id === "codebuddy")!;
    assert.equal(cb.importable, true);
    assert.equal(cb.items.length, 2, "同 url+key 的两个模型合成一个端点，另一个是 env 组");

    const { results } = await applyLocalSources({
      sourceIds: ["codebuddy"],
      homeDir: srcHome,
      env,
    });
    const r = results[0]!;
    assert.equal(r.imported.length, 2);
    assert.ok(r.skipped.some((x) => x.includes("CB_TEST_MISSING")));

    const provs = customProviders(home);
    const cbProv = provs["cb.example.com"]!;
    assert.equal(cbProv["baseUrl"], "https://cb.example.com/v1");
    assert.equal(cbProv["api"], "openai-completions");
    const ms = cbProv["models"] as Record<string, unknown>[];
    assert.equal(ms.length, 2);
    assert.equal(ms[0]!["contextWindow"], 200000);
    assert.equal(ms[0]!["maxTokens"], 32768);
    assert.deepEqual(ms[0]!["input"], ["text", "image"]);

    const authText = fs.readFileSync(path.join(home, "auth.json"), "utf8");
    assert.ok(authText.includes("sk-cb-shared"));
    assert.ok(authText.includes("sk-from-env-cb"));
    assert.ok(!fs.readFileSync(path.join(home, "models.json"), "utf8").includes("sk-cb-shared"));
  });
});

test("Qwen Code：env 三种 key + modelProviders.openai 按 envKey 解析；OAuth 不导入", async () => {
  await withImportHome(async ({ home, srcHome }) => {
    writeJson(path.join(srcHome, ".qwen", "oauth_creds.json"), { access_token: "qwen-oauth-at" });
    writeJson(path.join(srcHome, ".qwen", "settings.json"), {
      env: {
        BAILIAN_CODING_PLAN_API_KEY: "sk-bailian-cp",
        QWENCLOUD_TOKEN_PLAN_API_KEY: "sk-qwen-plan",
        MY_QWEN_ENV: "sk-qwen-custom",
      },
      modelProviders: {
        openai: [
          { baseUrl: "https://myqwen.example.com/v1", envKey: "MY_QWEN_ENV", name: "qwen-custom-1" },
          { baseUrl: "https://myqwen.example.com/v1", envKey: "MY_QWEN_ENV", model: { name: "qwen-custom-2" } },
        ],
      },
    });

    const { results } = await applyLocalSources({ sourceIds: ["qwen-code"], homeDir: srcHome, env: {} });
    const r = results[0]!;
    assert.equal(r.skipped.length, 0);

    const authText = fs.readFileSync(path.join(home, "auth.json"), "utf8");
    assert.ok(authText.includes("qwen-token-plan-cn"));
    assert.ok(authText.includes("sk-bailian-cp"));
    assert.ok(authText.includes("sk-qwen-plan"));
    assert.ok(authText.includes("sk-qwen-custom"));
    assert.ok(!authText.includes("qwen-oauth-at"), "Qwen OAuth 凭据不能导入");

    const provs = customProviders(home);
    const customEntry = Object.values(provs).find(
      (p) => p["baseUrl"] === "https://myqwen.example.com/v1",
    )!;
    assert.ok(customEntry);
    const ids = (customEntry["models"] as { id: string }[]).map((m) => m.id);
    assert.deepEqual(ids.sort(), ["qwen-custom-1", "qwen-custom-2"]);
  });
});

test("ZCode：只导 access.type === 'api-key'，区分两种协议", async () => {
  await withImportHome(async ({ home, srcHome }) => {
    writeJson(path.join(srcHome, ".zcode", "v2", "provider_config.json"), {
      config: {
        providerConfigRules: {
          providerRules: [
            {
              id: "z-oai",
              config: {
                access: { type: "api-key", apiKey: "sk-z-oai" },
                api: { baseUrl: "https://z1.example.com/v1", type: "openai-chat-completions" },
                personalModelIds: ["zm-1", "zm-2"],
              },
            },
            {
              id: "z-ant",
              config: {
                access: { type: "api-key", apiKey: "sk-z-ant" },
                api: { baseUrl: "https://z2.example.com", type: "anthropic-messages" },
                personalModelIds: ["z-ant-model"],
              },
            },
            {
              id: "z-oauth",
              config: {
                access: { type: "oauth", token: "oauth-should-not-import" },
                api: { baseUrl: "https://z3.example.com/v1" },
                personalModelIds: ["z3"],
              },
            },
          ],
        },
      },
    });

    const { results } = await applyLocalSources({ sourceIds: ["zcode"], homeDir: srcHome, env: {} });
    assert.equal(results[0]!.imported.length, 2);
    assert.equal(results[0]!.skipped.length, 0);

    const provs = customProviders(home);
    assert.equal(provs["z1.example.com"]!["api"], "openai-completions");
    assert.equal(provs["z2.example.com"]!["api"], "anthropic-messages");
    assert.ok(!("z3.example.com" in provs));
    const authText = fs.readFileSync(path.join(home, "auth.json"), "utf8");
    assert.ok(authText.includes("sk-z-oai") && authText.includes("sk-z-ant"));
    assert.ok(!authText.includes("oauth-should-not-import"));
  });
});

test("pi：按 provider 合并写入，key 只进 auth.json，不带 pi 的 settings.json（packages/theme）", async () => {
  await withImportHome(async ({ home, srcHome }) => {
    writeJson(path.join(home, "settings.json"), { defaultThinkingLevel: "medium" });

    writeJson(path.join(srcHome, ".pi", "agent", "auth.json"), {
      deepseek: { type: "api_key", key: "sk-pi-deepseek" },
      myendpoint: { type: "api_key", key: "sk-pi-ep1" },
    });
    writeJson(path.join(srcHome, ".pi", "agent", "models.json"), {
      providers: {
        myendpoint: {
          baseUrl: "https://pi-ep.example.com/v1",
          models: [
            { id: "", name: "空占位模型", api: "anthropic-messages" },
            {
              id: "m-1",
              name: "m-1",
              api: "anthropic-messages",
              contextWindow: 64000,
              maxTokens: 8192,
              input: ["text", "image"],
            },
          ],
        },
        ep2: {
          baseUrl: "https://pi-ep2.example.com/v1/",
          api: "openai-completions",
          apiKey: "sk-pi-ep2",
          models: [{ id: "m-2" }],
        },
      },
    });
    writeJson(path.join(srcHome, ".pi", "agent", "settings.json"), {
      defaultProvider: "deepseek",
      defaultModel: "deepseek-chat",
      packages: ["npm:some-pi-package"],
      theme: "dark",
    });

    const { results } = await applyLocalSources({ sourceIds: ["pi"], homeDir: srcHome, env: {} });
    const r = results[0]!;
    assert.ok(r.imported.includes("DeepSeek"));
    assert.ok(r.imported.includes("myendpoint"));
    assert.ok(r.imported.includes("ep2"));

    const settings = readJson(path.join(home, "settings.json"));
    assert.equal(settings["packages"], undefined, "pi 的 packages 绝不能混进 AmiCrew");
    assert.equal(settings["theme"], undefined);
    assert.equal(settings["defaultThinkingLevel"], "medium");
    assert.ok(readDefaultModel(), "导入后应自动选定默认模型");

    const auth = readJson(path.join(home, "auth.json")) as Record<string, { key?: string }>;
    assert.equal(auth["deepseek"]?.key, "sk-pi-deepseek");
    assert.equal(auth["pi-ep.example.com"]?.key, "sk-pi-ep1");
    assert.equal(auth["pi-ep2.example.com"]?.key, "sk-pi-ep2", "models.json 里的 apiKey 也应转存进 auth.json");

    const provs = customProviders(home);
    const ep1 = provs["pi-ep.example.com"];
    assert.ok(ep1);
    assert.equal(ep1["api"], "anthropic-messages", "provider 级无 api 时取模型级 api");
    const epModels = ep1["models"] as Array<Record<string, unknown>>;
    assert.equal(epModels.length, 1, "id 为空的占位模型应被过滤");
    assert.equal(epModels[0]!["id"], "m-1");
    assert.equal(epModels[0]!["contextWindow"], 64000);
    assert.equal(epModels[0]!["maxTokens"], 8192);
    assert.deepEqual(epModels[0]!["input"], ["text", "image"]);

    const modelsText = fs.readFileSync(path.join(home, "models.json"), "utf8");
    assert.ok(!modelsText.includes("sk-"), "models.json 里绝不能出现 key");
  });
});

test("pi：OAuth 凭据一律不导入也不显示（混合时只列 API key；仅 OAuth 时不出现 pi 行）", async () => {
  await withImportHome(async ({ home, srcHome }) => {
    writeJson(path.join(srcHome, ".pi", "agent", "auth.json"), {
      anthropic: {
        type: "oauth",
        access: "pi-anth-access",
        refresh: "pi-anth-refresh",
        expires: 1900000000000,
      },
      deepseek: { type: "api_key", key: "sk-pi-ds" },
    });

    const sources = await scanLocalSources({ homeDir: srcHome, env: {} });
    const pi = sources.find((s) => s.id === "pi")!;
    assert.equal(pi.importable, true);
    assert.ok(!pi.items.some((i) => i.label === "Anthropic"), "OAuth 提供商不应显示为可导入的内置项");
    assert.ok(pi.items.some((i) => i.label === "DeepSeek"));
    assert.ok(!pi.note?.includes("OAuth") && !pi.note?.includes("Anthropic"), "note 里也不显示订阅信息");

    await applyLocalSources({ sourceIds: ["pi"], homeDir: srcHome, env: {} });
    const authText = fs.readFileSync(path.join(home, "auth.json"), "utf8");
    assert.ok(authText.includes("sk-pi-ds"));
    assert.ok(!authText.includes("pi-anth-access") && !authText.includes("pi-anth-refresh"));
    assert.equal(readJson(path.join(home, "auth.json"))["anthropic"], undefined);
  });

  await withImportHome(async ({ home, srcHome }) => {
    writeJson(path.join(srcHome, ".pi", "agent", "auth.json"), {
      anthropic: { type: "oauth", access: "a", refresh: "r", expires: 1900000000000 },
    });
    const sources = await scanLocalSources({ homeDir: srcHome, env: {} });
    assert.equal(sources.find((s) => s.id === "pi"), undefined, "只有 OAuth 的 pi 不出现在导入框");
  });
});

test("pi 与 Codex 提供同一内置提供商时后者记已存在，不覆盖前者的 key", async () => {
  await withImportHome(async ({ home, srcHome }) => {
    writeJson(path.join(srcHome, ".pi", "agent", "auth.json"), {
      openai: { type: "api_key", key: "sk-from-pi-openai" },
      deepseek: { type: "api_key", key: "sk-from-pi-ds" },
    });
    writeJson(path.join(srcHome, ".codex", "auth.json"), {
      OPENAI_API_KEY: "sk-from-codex",
    });

    const { results } = await applyLocalSources({
      sourceIds: ["pi", "codex"],
      homeDir: srcHome,
      env: {},
    });
    const pi = results.find((r) => r.id === "pi")!;
    const codex = results.find((r) => r.id === "codex")!;
    assert.ok(pi.imported.includes("\u004fpenAI"), JSON.stringify(pi));
    assert.deepEqual(codex.imported, [], JSON.stringify(codex));
    assert.ok(codex.skipped.some((s) => s.includes("已存在")));

    const auth = readJson(path.join(home, "auth.json")) as Record<string, { key?: string }>;
    assert.equal(auth["openai"]?.key, "sk-from-pi-openai", "pi 的 openai key 不应被 codex 覆盖");
  });
});


test("部分内置 provider 已存在时只跳过已存在的，其余新 provider 照常导入", async () => {
  await withImportHome(async ({ home, srcHome }) => {
    // 先初始化一次运行时，让已存在的 deepseek 凭证进入运行时存储快照。
    const { loginWithApiKey } = await import("../server/models/providers.ts");
    await loginWithApiKey("deepseek", ["sk-existing-ds"]);

    writeJson(path.join(srcHome, ".pi", "agent", "auth.json"), {
      deepseek: { type: "api_key", key: "sk-pi-new-ds" },
      openai: { type: "api_key", key: "sk-pi-new-openai" },
      anthropic: { type: "api_key", key: "sk-pi-new-anth" },
    });

    const { results } = await applyLocalSources({ sourceIds: ["pi"], homeDir: srcHome, env: {} });
    const r = results[0]!;
    assert.ok(r.imported.includes("\u004fpenAI"), JSON.stringify(r));
    assert.ok(r.imported.includes("Anthropic"), JSON.stringify(r));
    assert.ok(!r.imported.includes("DeepSeek"));
    assert.ok(r.skipped.some((s) => s === "DeepSeek（已存在）"));
    assert.ok(!r.skipped.some((s) => s.startsWith("\u004fpenAI") || s.startsWith("Anthropic")));

    const auth = readJson(path.join(home, "auth.json")) as Record<string, { key?: string }>;
    assert.equal(auth["deepseek"]?.key, "sk-existing-ds", "已存在的 key 不能被覆盖");
    assert.equal(auth["openai"]?.key, "sk-pi-new-openai", "未存在的 key 必须照常写入");
    assert.equal(auth["anthropic"]?.key, "sk-pi-new-anth", "未存在的 key 必须照常写入");
  });
});

test("ZCode：仅 OAuth 规则不出现在 scan 结果中；端点 name 与 host 一致", async () => {
  await withImportHome(async ({ srcHome }) => {
    writeJson(path.join(srcHome, ".zcode", "v2", "provider_config.json"), {
      config: {
        providerConfigRules: {
          providerRules: [
            {
              id: "zcode-anthropic",
              config: {
                access: { type: "oauth", token: "z-oauth-token" },
                api: { baseUrl: "https://z-oauth.example.com/v1" },
                personalModelIds: ["zm"],
              },
            },
          ],
        },
      },
    });
    const sources = await scanLocalSources({ homeDir: srcHome, env: {} });
    assert.equal(sources.find((s) => s.id === "zcode"), undefined, "只有 OAuth 规则的 ZCode 不出现在导入框");
  });

  await withImportHome(async ({ home, srcHome }) => {
    writeJson(path.join(srcHome, ".zcode", "v2", "provider_config.json"), {
      config: {
        providerConfigRules: {
          providerRules: [
            {
              id: "zcode-openai",
              config: {
                access: { type: "api-key", apiKey: "sk-z" },
                api: { baseUrl: "https://z-named.example.com/v1", type: "openai-chat-completions" },
                personalModelIds: ["zm1"],
              },
            },
          ],
        },
      },
    });
    await applyLocalSources({ sourceIds: ["zcode"], homeDir: srcHome, env: {} });
    assert.equal(customProviders(home)["z-named.example.com"]?.["name"], "z-named.example.com");
  });
});

test("跨来源去重与跳过：同一端点被 pi 和 CodeBuddy 同时提供时后者记为跳过", async () => {
  await withImportHome(async ({ home, srcHome }) => {
    writeJson(path.join(srcHome, ".pi", "agent", "models.json"), {
      providers: {
        shared: {
          baseUrl: "https://shared.example.com/v1",
          api: "openai-completions",
          models: [{ id: "s-1" }],
        },
      },
    });
    writeJson(path.join(srcHome, ".codebuddy", "models.json"), {
      models: [
        { id: "s-2", url: "https://shared.example.com/v1/chat/completions", apiKey: "sk-cb-dup" },
      ],
    });

    const { results } = await applyLocalSources({
      sourceIds: ["pi", "codebuddy"],
      homeDir: srcHome,
      env: {},
    });
    assert.equal(results.length, 2);
    const cb = results.find((r) => r.id === "codebuddy")!;
    assert.equal(cb.imported.length, 0);
    assert.equal(cb.skipped.length, 1);
    assert.ok(cb.skipped[0]!.includes("baseUrl"), "baseUrl 去重原因要写清楚，不只说「已存在」");
    assert.equal(Object.keys(customProviders(home)).length, 1, "同一端点只导入一次");
  });
});

test("坏 JSON 只影响该来源，不影响其它来源导入", async () => {
  await withImportHome(async ({ home, srcHome }) => {
    fs.mkdirSync(path.join(srcHome, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(srcHome, ".claude", "settings.json"), "{ 这不是 JSON", "utf8");
    writeJson(path.join(srcHome, ".codex", "auth.json"), { OPENAI_API_KEY: "sk-good-codex" });

    const sources = await scanLocalSources({ homeDir: srcHome, env: {} });
    assert.equal(sources.length, 2);
    assert.equal(sources.find((s) => s.id === "claude-code")!.importable, false);
    assert.equal(sources.find((s) => s.id === "codex")!.importable, true);

    const { results } = await applyLocalSources({
      sourceIds: ["claude-code", "codex"],
      homeDir: srcHome,
      env: {},
    });
    const cc = results.find((r) => r.id === "claude-code")!;
    assert.equal(cc.imported.length, 0);
    assert.ok(cc.skipped.length > 0);
    const codex = results.find((r) => r.id === "codex")!;
    assert.equal(codex.imported.length, 1);
  });
});

test("RPC model.import.apply 校验 sourceIds；重复导入记为已存在（幂等）", async () => {
  resetModelRuntime();
  await withTempHome(async (home) => {
    try {
      const registry = createRegistry({
        bots: new BotRegistry(),
        bus: new EventBus(),
        index: new SessionIndex(),
        startedAt: Date.now(),
        version: "test",
      });
      const ctx = { bus: new EventBus(), requestId: 1 };
      assert.equal(registry.has("model.import.scan"), true);
      assert.equal(registry.has("model.import.apply"), true);

      await assert.rejects(
        () => registry.call("model.import.apply", { sourceIds: "codex" }, ctx),
        (err: unknown) => (err as { code?: string }).code === "INVALID_ARGUMENT",
      );

      // 已有 openai 凭证时导入 Codex 的 OPENAI_API_KEY：应记为已存在，不覆盖原 key。
      writeJson(path.join(home, "auth.json"), { openai: { type: "api_key", key: "sk-existing" } });
      const srcHome = path.join(home, "userhome");
      writeJson(path.join(srcHome, ".codex", "auth.json"), { OPENAI_API_KEY: "sk-new-codex" });
      const r = await applyLocalSources({ sourceIds: ["codex"], homeDir: srcHome, env: {} });
      assert.equal(r.results[0]!.imported.length, 0);
      assert.ok(r.results[0]!.skipped.some((s) => s.includes("已存在")));
      const auth = readJson(path.join(home, "auth.json"));
      assert.equal((auth["openai"] as { key: string })["key"], "sk-existing");
    } finally {
      resetModelRuntime();
    }
  });
});

test("Qwen：仅有 oauth_creds.json 订阅登录时不出现在 scan 结果中", async () => {
  await withImportHome(async ({ srcHome }) => {
    writeJson(path.join(srcHome, ".qwen", "oauth_creds.json"), {
      access_token: "qwen-only-oauth-at",
      refresh_token: "qwen-only-oauth-rt",
    });
    const sources = await scanLocalSources({ homeDir: srcHome, env: {} });
    assert.equal(sources.length, 0);
  });
});

test("ZCode 两条同 baseUrl 规则：scan 都列出，导入时第二条说明 baseUrl 重复跳过（不写成「已存在」）", async () => {
  await withImportHome(async ({ srcHome }) => {
    writeJson(path.join(srcHome, ".zcode", "v2", "provider_config.json"), {
      config: {
        providerConfigRules: {
          providerRules: [
            {
              id: "r-openai",
              config: {
                access: { type: "api-key", apiKey: "sk-z-1" },
                api: { baseUrl: "https://same.example.com/v1", type: "openai-chat-completions" },
                personalModelIds: ["m-openai"],
              },
            },
            {
              id: "r-anth",
              config: {
                access: { type: "api-key", apiKey: "sk-z-1" },
                api: { baseUrl: "https://same.example.com", type: "anthropic-messages" },
                personalModelIds: ["m-anth"],
              },
            },
          ],
        },
      },
    });
    const sources = await scanLocalSources({ homeDir: srcHome, env: {} });
    assert.equal(sources.length, 1);
    assert.equal(sources[0]!.items.length, 2);

    const { results } = await applyLocalSources({ sourceIds: ["zcode"], homeDir: srcHome, env: {} });
    assert.equal(results[0]!.imported.length, 1);
    assert.equal(results[0]!.skipped.length, 1);
    assert.ok(results[0]!.skipped[0]!.includes("baseUrl"));
    assert.ok(results[0]!.skipped[0]!.includes("跳过"));
    assert.ok(!results[0]!.skipped[0]!.endsWith("（已存在）"));
  });
});
