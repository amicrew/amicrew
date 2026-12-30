/**
 * 模型提供商目录与凭证写入 —— `model.providers` / `auth.login` / `auth.logout` /
 * `model.provider.add` / `model.provider.remove` 的真实行为（落到 auth.json / models.json）。
 *
 * 覆盖的重点是**边界**，不是 happy path：
 *   - 问不全（`needs_input`）时**什么都不写盘** —— 半截凭证比没有凭证更糟；
 *   - 自定义端点**不把 key 写进 models.json**（那个文件会被截图 / 贴 issue / 提交）；
 *   - 只能订阅登录的提供商如实报错，而不是让用户对着一个永远存不进去的输入框。
 *
 * `model.probe` 要联网，不在这里测。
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
import { getModelRuntime, resetModelRuntime } from "../server/runtime/modelRuntime.ts";
import { setEnabledModels, type ProviderInfo } from "../server/models/providers.ts";

type Registry = ReturnType<typeof createRegistry>;

/** 临时 agentDir + 干净的模型运行时（单例会把上一个用例的目录带过来）。 */
async function withProviderHome<T>(fn: (home: string, registry: Registry) => Promise<T>): Promise<T> {
  resetModelRuntime();
  try {
    return await withTempHome(async (home) => {
      const registry = createRegistry({
        bots: new BotRegistry(),
        bus: new EventBus(),
        index: new SessionIndex(),
        startedAt: Date.now(),
        version: "test",
      });
      return await fn(home, registry);
    });
  } finally {
    resetModelRuntime();
  }
}

const ctx = () => ({ bus: new EventBus(), requestId: 1 });

function readJson(file: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

async function codeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "(没有报错)";
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
}

test("model.providers：列出内置提供商，未配置的一并列出", async () => {
  await withProviderHome(async (_home, registry) => {
    const res = (await registry.call("model.providers", {}, ctx())) as { providers: ProviderInfo[] };
    assert.ok(res.providers.length > 20, "pi 内置提供商应当有二三十个");

    const anthropic = res.providers.find((p) => p.id === "anthropic");
    assert.ok(anthropic, "应当有 anthropic");
    assert.equal(anthropic.builtin, true);
    assert.equal(anthropic.configured, false);
    assert.equal(anthropic.keyName, "Anthropic API key");
    assert.ok(anthropic.subscription, "anthropic 支持订阅登录，目录里要如实标出来");
    assert.ok(anthropic.modelCount > 0);
    assert.equal(anthropic.models, undefined, "未配置的提供商不带全量模型");

    // 没有任何凭证时，一个都不该是「已配置」
    assert.equal(res.providers.filter((p) => p.configured).length, 0);
  });
});

test("auth.login：不给答案 → needs_input，且什么都不写盘", async () => {
  await withProviderHome(async (home, registry) => {
    const res = (await registry.call("auth.login", { provider: "anthropic", answers: [] }, ctx())) as {
      status: string;
      prompts: { type: string; message: string }[];
    };
    assert.equal(res.status, "needs_input");
    assert.equal(res.prompts[0]?.type, "secret");

    const auth = readJson(path.join(home, "auth.json"));
    assert.deepEqual(auth ?? {}, {}, "问不全时不能留下半截凭证");
  });
});

test("auth.login：给了 key → 落 auth.json，模型变为可用", async () => {
  await withProviderHome(async (home, registry) => {
    const res = (await registry.call(
      "auth.login",
      { provider: "anthropic", answers: ["sk-ant-test-key"] },
      ctx(),
    )) as { status: string; info: ProviderInfo };
    assert.equal(res.status, "ok");
    assert.equal(res.info.configured, true);
    assert.equal(res.info.credentialType, "api_key");
    assert.ok((res.info.models?.length ?? 0) > 0, "已配置的提供商要带全量模型");

    const auth = readJson(path.join(home, "auth.json")) as Record<string, { type: string; key: string }>;
    assert.deepEqual(auth.anthropic, { type: "api_key", key: "sk-ant-test-key" });

    const { models } = (await registry.call("model.list", {}, ctx())) as {
      models: { provider: string; enabled: boolean }[];
    };
    const mine = models.filter((m) => m.provider === "anthropic");
    assert.ok(mine.length > 0);
    assert.ok(mine.every((m) => m.enabled), "有凭证的提供商，模型应当全部可用");
  });
});

test("auth.login：空答案 / 只能订阅登录 / 未知提供商 → INVALID_ARGUMENT", async () => {
  await withProviderHome(async (_home, registry) => {
    assert.equal(
      await codeOf(() => registry.call("auth.login", { provider: "anthropic", answers: [""] }, ctx())),
      "INVALID_ARGUMENT",
    );
    assert.equal(
      await codeOf(() => registry.call("auth.login", { provider: "openai-codex", answers: ["x"] }, ctx())),
      "INVALID_ARGUMENT",
      "只能订阅登录的提供商要如实报错",
    );
    assert.equal(
      await codeOf(() => registry.call("auth.login", { provider: "nope", answers: ["x"] }, ctx())),
      "INVALID_ARGUMENT",
    );
  });
});

test("auth.logout：删掉凭证，模型回到不可用", async () => {
  await withProviderHome(async (home, registry) => {
    await registry.call("auth.login", { provider: "anthropic", answers: ["k"] }, ctx());
    await registry.call("auth.logout", { provider: "anthropic" }, ctx());
    assert.deepEqual(readJson(path.join(home, "auth.json")) ?? {}, {});

    const { providers } = (await registry.call("model.providers", {}, ctx())) as { providers: ProviderInfo[] };
    assert.equal(providers.find((p) => p.id === "anthropic")?.configured, false);
  });
});

test("model.provider.add：只写端点配置，key 另走 auth.login", async () => {
  await withProviderHome(async (home, registry) => {
    const res = (await registry.call(
      "model.provider.add",
      {
        id: "my-vllm",
        name: "My vLLM",
        baseUrl: "https://llm.example.com/v1/",
        api: "openai-completions",
        models: ["qwen-7b", " qwen-7b ", "llama-3"],
      },
      ctx(),
    )) as { provider: ProviderInfo };

    assert.equal(res.provider.builtin, false);
    assert.equal(res.provider.configured, false, "没给 key 就该是未配置");
    assert.equal(res.provider.baseUrl, "https://llm.example.com/v1", "结尾的斜杠要去掉");
    assert.equal(res.provider.modelCount, 2, "模型 id 要去重、去空格");

    const catalog = readJson(path.join(home, "models.json")) as {
      providers: Record<string, { baseUrl: string; api: string; models: { id: string }[]; apiKey?: string }>;
    };
    assert.equal(catalog.providers["my-vllm"]?.api, "openai-completions");
    assert.equal(catalog.providers["my-vllm"]?.apiKey, undefined, "key 绝不能写进 models.json");

    // 接着存 key
    const login = (await registry.call(
      "auth.login",
      { provider: "my-vllm", answers: ["sk-local"] },
      ctx(),
    )) as { status: string; info: ProviderInfo };
    assert.equal(login.status, "ok");
    assert.equal(login.info.configured, true);

    const auth = readJson(path.join(home, "auth.json")) as Record<string, { key: string }>;
    assert.equal(auth["my-vllm"]?.key, "sk-local");

    const { models } = (await registry.call("model.list", {}, ctx())) as {
      models: { provider: string; id: string; enabled: boolean }[];
    };
    assert.deepEqual(
      models.filter((m) => m.provider === "my-vllm").map((m) => `${m.id}:${m.enabled}`),
      ["qwen-7b:true", "llama-3:true"],
    );
  });
});

test("model.provider.add：给了 apiKey 就一步到位", async () => {
  await withProviderHome(async (home, registry) => {
    const res = (await registry.call(
      "model.provider.add",
      {
        id: "my-anthropic",
        baseUrl: "https://proxy.example.com",
        api: "anthropic-messages",
        models: ["claude-x"],
        apiKey: "sk-proxy",
      },
      ctx(),
    )) as { provider: ProviderInfo };
    assert.equal(res.provider.configured, true);
    const auth = readJson(path.join(home, "auth.json")) as Record<string, { key: string }>;
    assert.equal(auth["my-anthropic"]?.key, "sk-proxy");
  });
});

test("model.provider.add：非法入参一律 INVALID_ARGUMENT", async () => {
  await withProviderHome(async (_home, registry) => {
    const base = { api: "openai-completions", models: ["m"] };
    const cases: Record<string, unknown>[] = [
      { ...base, id: "openai", baseUrl: "https://x.example.com" }, // 撞内置
      { ...base, id: "Bad Id", baseUrl: "https://x.example.com" },
      { ...base, id: "ok", baseUrl: "ftp://x.example.com" },
      { ...base, id: "ok", baseUrl: "不是网址" },
      { ...base, id: "ok", baseUrl: "https://x.example.com", models: [] },
      { id: "ok", baseUrl: "https://x.example.com", api: "google-generative-ai", models: ["m"] },
    ];
    for (const params of cases) {
      assert.equal(
        await codeOf(() => registry.call("model.provider.add", params, ctx())),
        "INVALID_ARGUMENT",
        `应当拒绝：${JSON.stringify(params)}`,
      );
    }
  });
});

test("model.provider.remove：端点与凭证一起删；内置提供商不能这样删", async () => {
  await withProviderHome(async (home, registry) => {
    await registry.call(
      "model.provider.add",
      {
        id: "my-vllm",
        baseUrl: "https://llm.example.com/v1",
        api: "openai-completions",
        models: ["m1"],
        apiKey: "sk-1",
      },
      ctx(),
    );
    await registry.call("model.provider.remove", { provider: "my-vllm" }, ctx());

    const catalog = readJson(path.join(home, "models.json")) as { providers: Record<string, unknown> };
    assert.deepEqual(catalog.providers, {});
    assert.deepEqual(readJson(path.join(home, "auth.json")) ?? {}, {}, "凭证也要一起删掉");

    assert.equal(
      await codeOf(() => registry.call("model.provider.remove", { provider: "anthropic" }, ctx())),
      "INVALID_ARGUMENT",
    );
  });
});

test("model.provider.add：重复 id 会被拒绝（不覆盖已有端点）", async () => {
  await withProviderHome(async (_home, registry) => {
    const params = {
      id: "dup",
      baseUrl: "https://a.example.com/v1",
      api: "openai-completions",
      models: ["m"],
    };
    await registry.call("model.provider.add", params, ctx());
    assert.equal(
      await codeOf(() => registry.call("model.provider.add", params, ctx())),
      "INVALID_ARGUMENT",
    );
  });
});

test("删凭证 / 移除端点时，默认模型跟着清掉（不留一个解析不出来的默认）", async () => {
  await withProviderHome(async (home, registry) => {
    // 内置：先接入 + 设为默认，再删凭证
    await registry.call("auth.login", { provider: "anthropic", answers: ["k"] }, ctx());
    await registry.call("model.default", { provider: "anthropic", modelId: "claude-haiku-4-5" }, ctx());
    assert.equal(readJson(path.join(home, "settings.json"))?.["defaultModel"], "claude-haiku-4-5");

    await registry.call("auth.logout", { provider: "anthropic" }, ctx());
    const afterLogout = readJson(path.join(home, "settings.json")) ?? {};
    assert.equal(afterLogout["defaultProvider"], undefined, "默认提供商应当被清掉");
    assert.equal(afterLogout["defaultModel"], undefined);

    // 自定义端点同理
    await registry.call(
      "model.provider.add",
      {
        id: "my-vllm",
        baseUrl: "https://llm.example.com/v1",
        api: "openai-completions",
        models: ["qwen-7b"],
        apiKey: "sk-1",
      },
      ctx(),
    );
    await registry.call("model.default", { provider: "my-vllm", modelId: "qwen-7b" }, ctx());
    await registry.call("model.provider.remove", { provider: "my-vllm" }, ctx());
    const afterRemove = readJson(path.join(home, "settings.json")) ?? {};
    assert.equal(afterRemove["defaultProvider"], undefined);
    assert.equal(afterRemove["defaultModel"], undefined);
  });
});

test("删别的提供商的凭证，不动默认模型", async () => {
  await withProviderHome(async (home, registry) => {
    await registry.call("auth.login", { provider: "anthropic", answers: ["k"] }, ctx());
    await registry.call("auth.login", { provider: "openai", answers: ["k2"] }, ctx());
    await registry.call("model.default", { provider: "anthropic", modelId: "claude-haiku-4-5" }, ctx());
    await registry.call("auth.logout", { provider: "openai" }, ctx());

    const settings = readJson(path.join(home, "settings.json")) ?? {};
    assert.equal(settings["defaultProvider"], "anthropic");
    assert.equal(settings["defaultModel"], "claude-haiku-4-5");
  });
});

test("首次接上提供商：默认模型自动选第一个，并打「自动选择」标记", async () => {
  await withProviderHome(async (home, registry) => {
    await registry.call("auth.login", { provider: "anthropic", answers: ["k"] }, ctx());
    const settings = readJson(path.join(home, "settings.json")) ?? {};
    assert.equal(settings["defaultProvider"], "anthropic", "没配默认模型时自动选第一个");
    assert.equal(typeof settings["defaultModel"], "string");
    assert.equal(settings["defaultModelAuto"], true, "自动选择要有标记，页面才显示「自动选择」");

    // 用户手动选一次 → 标记消失（不再是「自动选择」）
    await registry.call("model.default", { provider: "anthropic", modelId: "claude-haiku-4-5" }, ctx());
    const after = readJson(path.join(home, "settings.json")) ?? {};
    assert.equal(after["defaultModel"], "claude-haiku-4-5");
    assert.equal(after["defaultModelAuto"], undefined);
  });
});

test("已有可用默认模型时，再登录别的提供商不覆盖它", async () => {
  await withProviderHome(async (home, registry) => {
    await registry.call("auth.login", { provider: "anthropic", answers: ["k"] }, ctx());
    await registry.call("model.default", { provider: "anthropic", modelId: "claude-haiku-4-5" }, ctx());
    await registry.call("auth.login", { provider: "openai", answers: ["k2"] }, ctx());

    const settings = readJson(path.join(home, "settings.json")) ?? {};
    assert.equal(settings["defaultProvider"], "anthropic");
    assert.equal(settings["defaultModel"], "claude-haiku-4-5");
  });
});

test("model.enable.set：内置提供商写 settings.json 的 modelEnabled，model.list 跟着过滤", async () => {
  await withProviderHome(async (home, registry) => {
    await registry.call("auth.login", { provider: "anthropic", answers: ["k"] }, ctx());
    const all = (await registry.call("model.list", {}, ctx())) as {
      models: { id: string; provider: string }[];
    };
    const anthropicIds = all.models.filter((m) => m.provider === "anthropic").map((m) => m.id);
    assert.ok(anthropicIds.length > 1, "anthropic 应当有多个模型");

    const picked = anthropicIds.slice(0, 2);
    const res = (await registry.call(
      "model.enable.set",
      { provider: "anthropic", modelIds: picked },
      ctx(),
    )) as { provider: ProviderInfo; defaultChangedTo?: string };
    assert.equal(res.provider.enabledCount, 2, "enabledCount 跟着变");
    assert.deepEqual(
      (res.provider.models ?? []).filter((m) => m.enabled).map((m) => m.id),
      picked,
    );

    const settings = readJson(path.join(home, "settings.json")) ?? {};
    assert.deepEqual(settings["modelEnabled"], { anthropic: picked });

    const after = (await registry.call("model.list", {}, ctx())) as {
      models: { id: string; provider: string }[];
    };
    assert.deepEqual(
      after.models.filter((m) => m.provider === "anthropic").map((m) => m.id),
      picked,
      "model.list 只返回已选的模型",
    );
  });
});

test("model.enable.set：全选不留痕；清空 / 取消默认模型要重选", async () => {
  await withProviderHome(async (home, registry) => {
    await registry.call("auth.login", { provider: "anthropic", answers: ["k"] }, ctx());
    const { models } = (await registry.call("model.list", {}, ctx())) as {
      models: { id: string; provider: string }[];
    };
    const ids = models.filter((m) => m.provider === "anthropic").map((m) => m.id);

    // 清空 → 拒绝（至少留 1 个）
    await assert.rejects(
      () => registry.call("model.enable.set", { provider: "anthropic", modelIds: [] }, ctx()),
      /至少保留 1 个模型/,
    );

    // 只留第 2 个（默认是自动选的第一个）→ 默认自动重选
    const res = (await registry.call(
      "model.enable.set",
      { provider: "anthropic", modelIds: [ids[1]] },
      ctx(),
    )) as { defaultChangedTo?: string };
    assert.equal(res.defaultChangedTo, `anthropic/${ids[1]}`);

    // 全选 → 删掉 modelEnabled 这一项（回到缺省）
    await registry.call("model.enable.set", { provider: "anthropic", modelIds: ids }, ctx());
    const settings = readJson(path.join(home, "settings.json")) ?? {};
    assert.equal(settings["modelEnabled"], undefined);
  });
});

test("model.enable.set：自定义端点改写 models.json 的 models 数组，保留原条目", async () => {
  await withProviderHome(async (home, registry) => {
    await registry.call(
      "model.provider.add",
      {
        id: "my-vllm",
        baseUrl: "https://llm.example.com/v1",
        api: "openai-completions",
        models: ["qwen-7b", "qwen-14b", "qwen-72b"],
        apiKey: "sk-1",
      },
      ctx(),
    );
    // 先改一条规格，验证重选时不被抹掉
    await registry.call(
      "model.limits.set",
      { provider: "my-vllm", modelId: "qwen-7b", contextWindow: 64000 },
      ctx(),
    );

    await registry.call(
      "model.enable.set",
      { provider: "my-vllm", modelIds: ["qwen-7b", "qwen-72b"] },
      ctx(),
    );

    const catalog = readJson(path.join(home, "models.json")) as {
      providers: Record<
        string,
        { models: { id: string; name?: string }[]; modelOverrides?: Record<string, { contextWindow?: number }> }
      >;
    };
    const entry = catalog.providers["my-vllm"];
    assert.ok(entry, "models.json 里应当有 my-vllm");
    assert.deepEqual(
      entry.models.map((m) => m.id),
      ["qwen-7b", "qwen-72b"],
    );
    assert.ok(
      entry.modelOverrides?.["qwen-7b"]?.contextWindow === 64000,
      "规格覆盖（modelOverrides）要保留",
    );

    const providers = (await registry.call("model.providers", {}, ctx())) as {
      providers: ProviderInfo[];
    };
    const p = providers.providers.find((x) => x.id === "my-vllm");
    assert.equal(p?.enabledCount, 2);
    assert.equal(p?.modelCount, 2);
  });
});

test("model.enable.set：自定义端点允许选目录里没有的模型（手动添加）", async () => {
  await withProviderHome(async (home, registry) => {
    await registry.call(
      "model.provider.add",
      {
        id: "my-vllm",
        baseUrl: "https://llm.example.com/v1",
        api: "openai-completions",
        models: ["qwen-7b"],
        apiKey: "sk-1",
      },
      ctx(),
    );

    const res = (await registry.call(
      "model.enable.set",
      { provider: "my-vllm", modelIds: ["qwen-7b", "kimi-k3.2-flash"] },
      ctx(),
    )) as { provider: ProviderInfo };
    assert.deepEqual(
      (res.provider.models ?? []).filter((m) => m.enabled).map((m) => m.id),
      ["qwen-7b", "kimi-k3.2-flash"],
    );

    const catalog = readJson(path.join(home, "models.json")) as {
      providers: Record<string, { models: { id: string; contextWindow: number }[] }>;
    };
    const models = catalog.providers["my-vllm"]!.models;
    assert.deepEqual(
      models.map((m) => m.id),
      ["qwen-7b", "kimi-k3.2-flash"],
    );
    assert.ok(models[1]!.contextWindow > 0, "新条目要带上回填的规格");
  });
});

test("model.enable.set：内置提供商允许手动添加目录外的模型 id（随更新补新模型）", async () => {
  await withProviderHome(async (home, registry) => {
    await registry.call("auth.login", { provider: "anthropic", answers: ["k"] }, ctx());
    const { models } = (await registry.call("model.list", {}, ctx())) as {
      models: { id: string; provider: string }[];
    };
    const catalogIds = models.filter((m) => m.provider === "anthropic").map((m) => m.id);

    // 目录内 2 个 + 目录外手动 1 个
    const res = (await registry.call(
      "model.enable.set",
      { provider: "anthropic", modelIds: [catalogIds[0]!, "claude-next-unreleased", catalogIds[1]!] },
      ctx(),
    )) as { provider: ProviderInfo };
    assert.deepEqual(
      (res.provider.models ?? []).filter((m) => m.enabled).map((m) => m.id),
      [catalogIds[0]!, catalogIds[1]!, "claude-next-unreleased"],
    );

    // models.json 只写目录外的手动条目，目录内模型不重复写进去；key 不在 models.json
    const catalogJson = readJson(path.join(home, "models.json")) as {
      providers: Record<string, { models?: { id: string; api?: string; baseUrl?: string }[] }>;
    };
    assert.deepEqual(
      catalogJson.providers["anthropic"]?.models?.map((m) => m.id),
      ["claude-next-unreleased"],
    );
    // 手动条目显式带上 api 与 baseUrl（按 pi 继承规则写入，条目本身自包含）
    assert.equal(catalogJson.providers["anthropic"]?.models?.[0]?.api, "anthropic-messages");
    assert.equal(catalogJson.providers["anthropic"]?.models?.[0]?.baseUrl, "https://api.anthropic.com");
    assert.ok(!fs.readFileSync(path.join(home, "models.json"), "utf8").includes('"k"'));

    // pi 运行时能继承该提供商的 api 与 baseUrl（真能调通，不是纸面条目）
    const runtimeModel = (await getModelRuntime()).getProvider("anthropic")?.getModels()
      .find((m) => m.id === "claude-next-unreleased");
    assert.ok(runtimeModel, "手动添加的模型应进入 pi 运行时目录");
    assert.equal(runtimeModel.api, "anthropic-messages");
    assert.ok(runtimeModel.baseUrl.includes("anthropic.com"), `baseUrl 继承内置地址，实际 ${runtimeModel.baseUrl}`);

    // model.list（默认模型 / 对话下拉）包含手动模型
    const afterList = (await registry.call("model.list", {}, ctx())) as {
      models: { id: string; provider: string }[];
    };
    assert.ok(afterList.models.some((m) => m.provider === "anthropic" && m.id === "claude-next-unreleased"));

    // 手动模型同样支持行内改规格（写 modelOverrides，重选不丢）
    const limited = (await registry.call(
      "model.limits.set",
      { provider: "anthropic", modelId: "claude-next-unreleased", contextWindow: 200000 },
      ctx(),
    )) as { provider: ProviderInfo };
    assert.equal(
      limited.provider.models?.find((m) => m.id === "claude-next-unreleased")?.contextWindow,
      200000,
    );

    // 取消勾选手动模型 → 从 models.json 的 models 里清掉，只保留 modelOverrides；重选目录内模型时不丢覆盖
    await registry.call(
      "model.enable.set",
      { provider: "anthropic", modelIds: [catalogIds[0]!] },
      ctx(),
    );
    const cleaned = readJson(path.join(home, "models.json")) as {
      providers: Record<string, { models?: { id: string }[]; modelOverrides?: Record<string, { contextWindow?: number }> }>;
    };
    assert.equal(cleaned.providers["anthropic"]?.models, undefined, "未勾选的手动条目应从 models.json 移除");
    assert.equal(cleaned.providers["anthropic"]?.modelOverrides?.["claude-next-unreleased"]?.contextWindow, 200000);

    // 全选（含再次手动加回未发布模型）→ modelEnabled 不留痕
    await registry.call(
      "model.enable.set",
      { provider: "anthropic", modelIds: [...catalogIds, "claude-next-unreleased"] },
      ctx(),
    );
    const settings = readJson(path.join(home, "settings.json")) ?? {};
    assert.equal(settings["modelEnabled"], undefined, "含手动模型全选时 modelEnabled 也不留痕");
    const allAfter = (await registry.call("model.list", {}, ctx())) as {
      models: { id: string; provider: string }[];
    };
    assert.ok(allAfter.models.some((m) => m.id === "claude-next-unreleased"));
  });
});

test("非对话提供商（typesafe）不进目录、不能接入，手动加模型报错且零落盘", async () => {
  await withProviderHome(async (home, registry) => {
    const { providers } = (await registry.call("model.providers", {}, ctx())) as {
      providers: ProviderInfo[];
    };
    assert.ok(!providers.some((p) => p.id === "typesafe"), "纯分类器提供商 typesafe 不应出现在模型页列表");
    assert.ok(
      providers.filter((p) => p.builtin).every((p) => p.modelCount > 0),
      "列出的内置提供商都应至少有 1 个对话模型",
    );

    // 直接调登录也拒绝、不写 auth.json
    await assert.rejects(
      registry.call("auth.login", { provider: "typesafe", answers: ["sk-fake"] }, ctx()),
      /非对话模型/,
    );

    // 直接调 setEnabledModels 手动加 id：写盘前报错，models.json / settings.json 不留残骸
    await assert.rejects(setEnabledModels("typesafe", ["ts-manual-1"]), /没有可继承的接口协议或地址/);
    const modelsJson = readJson(path.join(home, "models.json")) as
      | { providers?: Record<string, unknown> }
      | undefined;
    assert.equal(modelsJson?.providers?.["typesafe"], undefined, "失败时不应在 models.json 写入 typesafe 条目");
    const settingsJson = readJson(path.join(home, "settings.json")) as
      | { modelEnabled?: Record<string, string[]> }
      | undefined;
    assert.equal(settingsJson?.modelEnabled?.["typesafe"], undefined, "失败时不应写 modelEnabled");
    const authJson = readJson(path.join(home, "auth.json")) as Record<string, unknown> | undefined;
    assert.equal(authJson?.["typesafe"], undefined, "不应写入 typesafe 凭证");
  });
});

test("model.enable.set：多协议内置提供商的手动模型继承规则与 pi 一致（优先 openai-completions）", async () => {
  await withProviderHome(async (home, registry) => {
    await registry.call("auth.login", { provider: "openrouter", answers: ["k"] }, ctx());
    await setEnabledModels("openrouter", ["vendor/unreleased-custom"]);
    const catalogJson = readJson(path.join(home, "models.json")) as {
      providers: Record<string, { models?: { id: string; api?: string; baseUrl?: string }[] }>;
    };
    const entry = catalogJson.providers["openrouter"]?.models?.find(
      (m) => m.id === "vendor/unreleased-custom",
    );
    assert.ok(entry, "手动模型写入 models.json");
    assert.equal(
      entry.api,
      "openai-completions",
      "目录首个模型虽是 anthropic-messages，仍与 pi findModelDefaults 一致优先继承 openai-completions",
    );
    assert.ok(entry.baseUrl && entry.baseUrl.length > 0, "显式带 baseUrl");
    const runtimeModel = (await getModelRuntime()).getProvider("openrouter")?.getModels()
      .find((m) => m.id === "vendor/unreleased-custom");
    assert.ok(runtimeModel, "运行时能正常加载手动模型");
    assert.equal(runtimeModel.api, "openai-completions");
    assert.equal(runtimeModel.baseUrl, entry.baseUrl);
  });
});

test("model.enable.set：内置提供商超过 200 个模型也能保存（上限只管自定义端点）", async () => {
  await withProviderHome(async (_home, registry) => {
    await registry.call("auth.login", { provider: "openrouter", answers: ["k"] }, ctx());
    const { providers } = (await registry.call("model.providers", {}, ctx())) as {
      providers: ProviderInfo[];
    };
    const p = providers.find((x) => x.id === "openrouter");
    const all = (p?.models ?? []).filter((m) => m.enabled).map((m) => m.id);
    assert.ok(all.length > 200, `openrouter 应当超过 200 个模型（实际 ${all.length}）`);

    // 全选 → 不应报「一次最多 200 个模型」
    await registry.call("model.enable.set", { provider: "openrouter", modelIds: all }, ctx());
    // 移除一个（提交 400+ 个）→ 同样能存
    const res = (await registry.call(
      "model.enable.set",
      { provider: "openrouter", modelIds: all.slice(1) },
      ctx(),
    )) as { provider: ProviderInfo };
    assert.equal(res.provider.enabledCount, all.length - 1);
  });
});

test("删凭证 / 移除端点时立刻重选默认模型并返回 defaultChangedTo", async () => {
  await withProviderHome(async (_home, registry) => {
    await registry.call("auth.login", { provider: "anthropic", answers: ["k"] }, ctx());
    await registry.call("auth.login", { provider: "openai", answers: ["k2"] }, ctx());
    await registry.call("model.default", { provider: "anthropic", modelId: "claude-haiku-4-5" }, ctx());

    const res = (await registry.call("auth.logout", { provider: "anthropic" }, ctx())) as {
      defaultChangedTo?: string;
    };
    assert.ok(res.defaultChangedTo, "删掉默认模型所在的提供商后要返回重选结果");
    assert.ok(res.defaultChangedTo!.startsWith("openai/"), `应当重选到还剩下的 openai，实际 ${res.defaultChangedTo}`);

    // 自定义端点同理
    await registry.call(
      "model.provider.add",
      {
        id: "my-vllm",
        baseUrl: "https://llm.example.com/v1",
        api: "openai-completions",
        models: ["qwen-7b"],
        apiKey: "sk-1",
      },
      ctx(),
    );
    await registry.call("model.default", { provider: "my-vllm", modelId: "qwen-7b" }, ctx());
    const removed = (await registry.call("model.provider.remove", { provider: "my-vllm" }, ctx())) as {
      defaultChangedTo?: string;
    };
    assert.ok(removed.defaultChangedTo, "移除端点后要返回重选结果");
    assert.ok(removed.defaultChangedTo!.startsWith("openai/"));
  });
});
