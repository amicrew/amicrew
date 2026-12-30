/**
 * 首次安装 · 本机模型凭证一键导入。
 *
 * 两个入口：
 *   - `scanLocalSources()`：纯只读扫描本机 pi / [CC] / Codex CLI / CodeBuddy CLI /
 *     Qwen Code / ZCode 的配置文件，不写盘、不联网、不回传任何密钥；
 *   - `applyLocalSources()`：按勾选来源把 API key 与自定义端点**复制**进来（源文件不动）。
 *
 * 落盘规则（与「模型」页手工添加完全一致，所有来源走同一套 targets 合并写入）：
 *   - 内置提供商 key：`loginWithApiKey`（pi 自己的登录流程写 auth.json，0600）；
 *     按 provider 合并 —— 已存在的跳过不覆盖，没存在的照常导入，不整文件复制。
 *   - 自定义端点：`addCustomProvider` 写 `models.json`（不含 key），再 `loginWithApiKey`
 *     把 key 写进 `auth.json` —— 密钥绝不写进 models.json。
 *
 * 一律不导入 OAuth / 订阅登录（pi `auth.json` 的 `type: "oauth"`、CC `.credentials.json`、
 * Codex `tokens.*`、Qwen `oauth_creds.json`、ZCode `access.type !== "api-key"`）：
 * refresh token 会轮换，复制一份过来两边会互相踢下线。这类来源只给行内引导（不可勾选）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { paths, readJsonFile } from "../paths.ts";
import {
  CUSTOM_APIS,
  MAX_CUSTOM_MODELS,
  addCustomProvider,
  ensureDefaultModel,
  loginWithApiKey,
  type CustomApi,
} from "./providers.ts";
import { ensureModelRuntimeFresh, getModelRuntime } from "../runtime/modelRuntime.ts";

export type ImportScanItem = { label: string; detail: string };

export type ImportScanSource = {
  id: string;
  name: string;
  /** 展示用路径（相对 home 的写成 `~/...`，与平台分隔符无关）。 */
  path: string;
  importable: boolean;
  items: ImportScanItem[];
  /** 不可导入原因、或部分条目将被跳过的说明（直接显示在行内）。 */
  note?: string;
};

export type ImportSourceResult = {
  id: string;
  name: string;
  imported: string[];
  skipped: string[];
};

type Env = Record<string, string | undefined>;

type ModelSpecPatch = {
  contextWindow?: number;
  maxTokens?: number;
  input?: ("text" | "image")[];
};

type PlannedTarget =
  | { kind: "builtin"; providerId: string; apiKey: string; label: string }
  | {
      kind: "custom";
      id: string;
      name: string;
      baseUrl: string;
      api: CustomApi;
      apiKey?: string;
      modelIds: string[];
      modelSpecs?: Record<string, ModelSpecPatch>;
      label: string;
    };

type Detection = {
  source: ImportScanSource;
  targets: PlannedTarget[];
  preSkipped: string[];
};

type Ctx = {
  homeDir: string;
  env: Env;
  homeShort: (abs: string) => string;
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function nonEmpty(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

function posNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

function readFileText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** 读 JSON：文件不存在返回 `{ kind: "missing" }`；坏 JSON 返回 `bad`（不把损坏文件改名）。 */
function readJsonStrict(
  file: string,
): { kind: "ok"; value: unknown } | { kind: "missing" } | { kind: "bad"; message: string } {
  const text = readFileText(file);
  if (text === undefined) return { kind: "missing" };
  if (text.trim() === "") return { kind: "missing" };
  try {
    return { kind: "ok", value: JSON.parse(text) as unknown };
  } catch (err) {
    return { kind: "bad", message: err instanceof Error ? err.message : String(err) };
  }
}

function urlHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

function isHttpUrl(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

let builtinIdsCache: Set<string> | undefined;
function builtinIds(): Set<string> {
  builtinIdsCache ??= new Set(getBuiltinProviders());
  return builtinIdsCache;
}

/** 由 host 派生符合 models.json 标识规则的自定义端点 id（确定性，不依赖已存在列表）。 */
function endpointIdFromBaseUrl(baseUrl: string): string {
  let host = "endpoint";
  try {
    const u = new URL(baseUrl);
    host = u.port ? `${u.hostname}-${u.port}` : u.hostname;
  } catch {
    /* fallback 到默认前缀 */
  }
  let slug = host
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 56)
    .replace(/[-_.]+$/, "");
  if (!slug || /^[0-9]/.test(slug)) slug = `ep-${slug || "custom"}`.slice(0, 60);
  if (builtinIds().has(slug)) slug = `${slug}-api`.slice(0, 64);
  return slug;
}

/** Anthropic 协议的 baseUrl：pi 在其后接 `/v1/messages`，末尾的 `/v1` 要去掉，避免拼成 `/v1/v1/...`。 */
function normalizeAnthropicBaseUrl(raw: string): string {
  return raw
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v1$/i, "");
}

function shortHomePath(abs: string, homeDir: string): string {
  const normAbs = abs.replace(/\\/g, "/");
  const normHome = homeDir.replace(/\\/g, "/");
  if (normAbs.startsWith(`${normHome}/`)) return `~/${normAbs.slice(normHome.length + 1)}`;
  return normAbs;
}

function badJsonSource(
  ctx: Ctx,
  id: string,
  name: string,
  file: string,
  message: string,
): Detection {
  return {
    source: {
      id,
      name,
      path: ctx.homeShort(file),
      importable: false,
      items: [],
      note: `配置文件解析失败（${message.slice(0, 80)}），请先修复该文件后再导入。`,
    },
    targets: [],
    preSkipped: [],
  };
}

function builtinLabel(providerId: string): string {
  const known: Record<string, string> = {
    openai: "OpenAI",
    anthropic: "Anthropic",
    deepseek: "DeepSeek",
    openrouter: "OpenRouter",
    "qwen-token-plan-cn": "Qwen Token Plan",
    google: "Google",
  };
  return known[providerId] ?? providerId;
}

// ── 1. pi ────────────────────────────────────────────────────────────────

async function detectPi(ctx: Ctx): Promise<Detection | undefined> {
  const authFile = path.join(ctx.homeDir, ".pi", "agent", "auth.json");
  const modelsFile = path.join(ctx.homeDir, ".pi", "agent", "models.json");
  const authRead = readJsonStrict(authFile);
  if (authRead.kind === "bad") return badJsonSource(ctx, "pi", "pi", authFile, authRead.message);
  const modelsRead = readJsonStrict(modelsFile);
  if (modelsRead.kind === "bad")
    return badJsonSource(ctx, "pi", "pi", modelsFile, modelsRead.message);
  if (authRead.kind === "missing" && modelsRead.kind === "missing") return undefined;

  const authMap = authRead.kind === "ok" && isRecord(authRead.value) ? authRead.value : {};
  const modelsProviders =
    modelsRead.kind === "ok" &&
    isRecord(modelsRead.value) &&
    isRecord(modelsRead.value["providers"])
      ? (modelsRead.value["providers"] as Record<string, unknown>)
      : {};

  const isOauth = (v: unknown): boolean =>
    isRecord(v) && (v["type"] === "oauth" || (!nonEmpty(v["key"]) && !!nonEmpty(v["refresh"])));
  const apiKeyOf = (id: string): string | undefined => {
    const v = authMap[id];
    return isRecord(v) && !isOauth(v) ? nonEmpty(v["key"]) : undefined;
  };

  const items: ImportScanItem[] = [];
  const targets: PlannedTarget[] = [];
  const preSkipped: string[] = [];
  const notes: string[] = [];
  const oauthLabels: string[] = [];

  // 自定义端点（models.json 里的非内置提供商）：key 优先取 auth.json，其次 models.json 的 apiKey。
  const customIds = Object.keys(modelsProviders).filter((k) => !builtinIds().has(k));
  const customSet = new Set(customIds);
  for (const id of customIds) {
    const cfg = isRecord(modelsProviders[id]) ? (modelsProviders[id] as Record<string, unknown>) : {};
    const rawBase = nonEmpty(cfg["baseUrl"]);
    const modelObjs = (Array.isArray(cfg["models"]) ? cfg["models"] : []).filter(isRecord);
    const modelIds = [
      ...new Set(modelObjs.map((m) => nonEmpty(m["id"])).filter((x): x is string => !!x)),
    ].slice(0, MAX_CUSTOM_MODELS);
    if (!rawBase || !isHttpUrl(rawBase) || modelIds.length === 0) {
      preSkipped.push(`${id}（自定义端点缺少有效 baseUrl 或模型 id）`);
      continue;
    }

    let apiKey = apiKeyOf(id);
    if (!apiKey) {
      const rawKey = nonEmpty(cfg["apiKey"]);
      if (rawKey) {
        const envMatch = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(rawKey);
        if (envMatch) {
          apiKey = nonEmpty(ctx.env[envMatch[1]!]);
          if (!apiKey) preSkipped.push(`${id}（环境变量 ${envMatch[1]} 未设置，仅导入端点）`);
        } else {
          apiKey = rawKey;
        }
      }
    }

    const cfgApi = nonEmpty(cfg["api"]);
    const modelApi = modelObjs
      .map((m) => nonEmpty(m["api"]))
      .find((a) => !!a && (CUSTOM_APIS as readonly string[]).includes(a));
    const api: CustomApi = (CUSTOM_APIS as readonly string[]).includes(cfgApi ?? "")
      ? (cfgApi as CustomApi)
      : ((modelApi as CustomApi | undefined) ?? "openai-completions");
    const baseUrl = rawBase.replace(/\/+$/, "");

    const modelSpecs: Record<string, ModelSpecPatch> = {};
    for (const m of modelObjs) {
      const mid = nonEmpty(m["id"]);
      if (!mid || !modelIds.includes(mid)) continue;
      const cw = posNum(m["contextWindow"]);
      const mt = posNum(m["maxTokens"]);
      const input = Array.isArray(m["input"])
        ? m["input"].filter((x): x is "text" | "image" => x === "text" || x === "image")
        : [];
      if (cw || mt || input.length > 0) {
        modelSpecs[mid] = {
          ...(cw ? { contextWindow: cw } : {}),
          ...(mt ? { maxTokens: mt } : {}),
          ...(input.length > 0 ? { input } : {}),
        };
      }
    }

    targets.push({
      kind: "custom",
      id: endpointIdFromBaseUrl(baseUrl),
      name: id,
      baseUrl,
      api,
      ...(apiKey ? { apiKey } : {}),
      modelIds,
      ...(Object.keys(modelSpecs).length > 0 ? { modelSpecs } : {}),
      label: id,
    });
    items.push({
      label: id,
      detail: `自定义端点 · ${modelIds.length} 个模型${apiKey ? "" : "（未带 key）"}`,
    });
  }

  // auth.json 里其余条目：只导 API key；type === "oauth" 一律不导。
  const orphanKeys: string[] = [];
  for (const [id, v] of Object.entries(authMap)) {
    if (customSet.has(id)) continue; // 自定义端点已连同 key 处理
    if (isOauth(v)) {
      oauthLabels.push(builtinLabel(id));
      continue;
    }
    const key = apiKeyOf(id);
    if (!key) continue;
    if (!builtinIds().has(id)) {
      orphanKeys.push(id);
      continue;
    }
    const label = builtinLabel(id);
    targets.push({ kind: "builtin", providerId: id, apiKey: key, label });
    items.push({ label, detail: "API key（内置提供商）" });
  }

  if (oauthLabels.length > 0) {
    notes.push(
      `订阅 OAuth（${[...new Set(oauthLabels)].join("、")}）未导入，避免两边互踢；可在「添加提供商」中手动订阅登录`,
    );
  }
  if (orphanKeys.length > 0) {
    notes.push(`${orphanKeys.join("、")} 在 models.json 中无对应端点定义，已跳过`);
  }
  if (targets.length === 0 && preSkipped.length > 0) {
    notes.push(`未导入：${preSkipped.join("；")}`);
  }

  const base = { id: "pi", name: "pi", path: ctx.homeShort(authFile).replace(/auth\.json$/, "") };
  if (targets.length === 0) {
    if (notes.length === 0) return undefined;
    return {
      source: { ...base, importable: false, items: [], note: notes.join("；") },
      targets: [],
      preSkipped: [],
    };
  }

  return {
    source: {
      ...base,
      importable: true,
      items,
      ...(notes.length > 0 ? { note: notes.join("；") } : {}),
    },
    targets,
    preSkipped,
  };
}

// ── 2. [CC] ─────────────────────────────────────────────────────────────

function detectClaudeCode(ctx: Ctx): Detection | undefined {
  const file = path.join(ctx.homeDir, ".claude", "settings.json");
  const credFile = path.join(ctx.homeDir, ".claude", ".credentials.json");
  const hasOAuth = fs.existsSync(credFile);
  const subNote =
    "检测到订阅登录，请在「添加提供商」中选择 Anthropic 后使用订阅方式登录。";
  const baseSource = { id: "claude-code", name: "[CC]", path: ctx.homeShort(file) };

  const read = readJsonStrict(file);
  if (read.kind === "bad") return badJsonSource(ctx, baseSource.id, baseSource.name, file, read.message);
  if (read.kind === "missing" || !isRecord(read.value)) {
    if (!hasOAuth) return undefined;
    return { source: { ...baseSource, importable: false, items: [], note: subNote }, targets: [], preSkipped: [] };
  }

  const data = read.value;
  const env = isRecord(data["env"]) ? (data["env"] as Record<string, unknown>) : {};
  const rawBase = nonEmpty(env["ANTHROPIC_BASE_URL"]);
  const authToken = nonEmpty(env["ANTHROPIC_AUTH_TOKEN"]);
  const apiKey = nonEmpty(env["ANTHROPIC_API_KEY"]);
  const key = authToken ?? apiKey;
  const modelId = nonEmpty(data["model"]) ?? nonEmpty(env["ANTHROPIC_MODEL"]);

  if (rawBase && key) {
    if (!isHttpUrl(rawBase)) {
      return {
        source: {
          ...baseSource,
          importable: false,
          items: [],
          note: "ANTHROPIC_BASE_URL 不是合法的 http(s) 网址，未导入。",
        },
        targets: [],
        preSkipped: [],
      };
    }
    const baseUrl = normalizeAnthropicBaseUrl(rawBase);
    const host = urlHost(baseUrl);
    const models = [modelId ?? "claude-sonnet-4-5"];
    const label = host;
    return {
      source: {
        ...baseSource,
        importable: true,
        items: [{ label, detail: `Anthropic 兼容${modelId ? ` · ${modelId}` : ""}` }],
      },
      targets: [
        {
          kind: "custom",
          id: endpointIdFromBaseUrl(baseUrl),
          name: host,
          baseUrl,
          api: "anthropic-messages",
          apiKey: key,
          modelIds: models,
          label,
        },
      ],
      preSkipped: [],
    };
  }

  if (!rawBase && apiKey) {
    return {
      source: { ...baseSource, importable: true, items: [{ label: "Anthropic", detail: "API key（内置 anthropic）" }] },
      targets: [{ kind: "builtin", providerId: "anthropic", apiKey, label: "Anthropic" }],
      preSkipped: [],
    };
  }

  if (hasOAuth) {
    return { source: { ...baseSource, importable: false, items: [], note: subNote }, targets: [], preSkipped: [] };
  }
  return undefined;
}

// ── 3. Codex CLI ─────────────────────────────────────────────────────────

function detectCodex(ctx: Ctx): Detection | undefined {
  const file = path.join(ctx.homeDir, ".codex", "auth.json");
  const read = readJsonStrict(file);
  if (read.kind === "missing") return undefined;
  if (read.kind === "bad") return badJsonSource(ctx, "codex", "Codex CLI", file, read.message);

  const data = isRecord(read.value) ? read.value : {};
  const base = { id: "codex", name: "Codex CLI", path: ctx.homeShort(file) };
  const apiKey = nonEmpty(data["OPENAI_API_KEY"]);
  const tokens = isRecord(data["tokens"]) ? data["tokens"] : {};
  const hasTokens = !!(nonEmpty(tokens["access_token"]) || nonEmpty(tokens["refresh_token"]));

  if (apiKey) {
    return {
      source: { ...base, importable: true, items: [{ label: "OpenAI", detail: "API key" }] },
      targets: [{ kind: "builtin", providerId: "openai", apiKey, label: "OpenAI" }],
      preSkipped: [],
    };
  }
  if (hasTokens) {
    return {
      source: {
        ...base,
        importable: false,
        items: [],
        note: "检测到 ChatGPT 订阅登录，请在「添加提供商」中选择 OpenAI 后使用订阅方式登录。",
      },
      targets: [],
      preSkipped: [],
    };
  }
  return undefined;
}

// ── 4. CodeBuddy CLI ─────────────────────────────────────────────────────

function resolveEnvPlaceholder(raw: string | undefined, env: Env): { key?: string; varName?: string } {
  if (!raw) return {};
  const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(raw.trim());
  if (!m) return { key: raw };
  const varName = m[1]!;
  return { key: nonEmpty(env[varName]), varName };
}

function detectCodeBuddy(ctx: Ctx): Detection | undefined {
  const file = path.join(ctx.homeDir, ".codebuddy", "models.json");
  const read = readJsonStrict(file);
  if (read.kind === "missing") return undefined;
  if (read.kind === "bad")
    return badJsonSource(ctx, "codebuddy", "CodeBuddy CLI", file, read.message);

  const base = { id: "codebuddy", name: "CodeBuddy CLI", path: ctx.homeShort(file) };
  const list = isRecord(read.value) ? read.value["models"] : undefined;
  if (!Array.isArray(list) || list.length === 0) return undefined;

  type Group = {
    baseUrl: string;
    apiKey?: string;
    modelIds: string[];
    specs: Record<string, ModelSpecPatch>;
  };
  const groups = new Map<string, Group>();
  const unresolved: string[] = [];

  for (const item of list) {
    if (!isRecord(item)) continue;
    const id = nonEmpty(item["id"]);
    const rawUrl = nonEmpty(item["url"]);
    if (!id || !rawUrl) continue;
    const baseUrl = rawUrl
      .replace(/\/chat\/completions\/?$/i, "")
      .replace(/\/+$/, "");
    if (!isHttpUrl(baseUrl)) continue;
    const { key, varName } = resolveEnvPlaceholder(nonEmpty(item["apiKey"]), ctx.env);
    if (varName && !key) {
      unresolved.push(`${urlHost(baseUrl)}（环境变量 ${varName} 未设置）`);
      continue;
    }
    const gk = `${baseUrl}\n${key ?? ""}`;
    let g = groups.get(gk);
    if (!g) {
      g = { baseUrl, apiKey: key, modelIds: [], specs: {} };
      groups.set(gk, g);
    }
    if (!g.modelIds.includes(id) && g.modelIds.length < MAX_CUSTOM_MODELS) {
      g.modelIds.push(id);
    }
    const cw = posNum(item["maxInputTokens"]);
    const mt = posNum(item["maxOutputTokens"]);
    const input =
      typeof item["supportsImages"] === "boolean"
        ? item["supportsImages"]
          ? (["text", "image"] as ("text" | "image")[])
          : (["text"] as ("text" | "image")[])
        : undefined;
    if (cw || mt || input) g.specs[id] = { ...(cw ? { contextWindow: cw } : {}), ...(mt ? { maxTokens: mt } : {}), ...(input ? { input } : {}) };
  }

  const allGroups = [...groups.values()].filter((g) => g.modelIds.length > 0);
  if (allGroups.length === 0) {
    if (unresolved.length > 0) {
      return {
        source: {
          ...base,
          importable: false,
          items: [],
          note: `API key 环境变量未设置，未导入：${unresolved.join("；")}`,
        },
        targets: [],
        preSkipped: [],
      };
    }
    return undefined;
  }

  const targets: PlannedTarget[] = allGroups.map((g) => {
    const host = urlHost(g.baseUrl);
    return {
      kind: "custom",
      id: endpointIdFromBaseUrl(g.baseUrl),
      name: host,
      baseUrl: g.baseUrl,
      api: "openai-completions",
      ...(g.apiKey ? { apiKey: g.apiKey } : {}),
      modelIds: g.modelIds,
      ...(Object.keys(g.specs).length > 0 ? { modelSpecs: g.specs } : {}),
      label: host,
    };
  });

  return {
    source: {
      ...base,
      importable: true,
      items: targets.map((t) => ({
        label: t.label,
        detail: `OpenAI 兼容 · ${t.kind === "custom" ? t.modelIds.length : 0} 个模型`,
      })),
      ...(unresolved.length > 0 ? { note: `部分端点跳过（环境变量未设置）：${unresolved.join("；")}` } : {}),
    },
    targets,
    preSkipped: unresolved,
  };
}

// ── 5. Qwen Code ─────────────────────────────────────────────────────────

const QWEN_BAILIAN_URL = "https://coding.dashscope.aliyuncs.com/v1";
const QWEN_MAAS_URL = "https://maas.qianwenaiapi.com/compatible-mode/v1";

function detectQwenCode(ctx: Ctx): Detection | undefined {
  const file = path.join(ctx.homeDir, ".qwen", "settings.json");
  const oauthFile = path.join(ctx.homeDir, ".qwen", "oauth_creds.json");
  const hasOAuth = fs.existsSync(oauthFile);
  const base = { id: "qwen-code", name: "Qwen Code", path: ctx.homeShort(file) };
  const read = readJsonStrict(file);
  if (read.kind === "bad") return badJsonSource(ctx, base.id, base.name, file, read.message);
  if (read.kind === "missing") {
    if (hasOAuth) {
      return {
        source: {
          ...base,
          importable: false,
          items: [],
          note: "检测到 Qwen OAuth 订阅登录，未导入 OAuth 凭证（仅支持导入 API key）。",
        },
        targets: [],
        preSkipped: [],
      };
    }
    return undefined;
  }
  const data = isRecord(read.value) ? read.value : {};
  const settingsEnv: Env = {};
  if (isRecord(data["env"])) {
    for (const [k, v] of Object.entries(data["env"])) {
      const s = nonEmpty(v);
      if (s !== undefined) settingsEnv[k] = s;
    }
  }
  // settings.json 的 env 优先于进程环境变量（与 Qwen Code 自身行为一致）。
  const env: Env = { ...ctx.env, ...settingsEnv };
  const unresolved: string[] = [];

  type Group = { baseUrl: string; apiKey: string; modelIds: string[]; label: string };
  const groups = new Map<string, Group>();

  const rawProviders = isRecord(data["modelProviders"]) ? data["modelProviders"]["openai"] : undefined;
  const providerEntries: unknown[] = Array.isArray(rawProviders)
    ? rawProviders
    : isRecord(rawProviders)
      ? Object.values(rawProviders)
      : [];
  for (const entry of providerEntries) {
    if (!isRecord(entry)) continue;
    const rawBase = nonEmpty(entry["baseUrl"]);
    const envKey = nonEmpty(entry["envKey"]);
    if (!rawBase || !envKey || !isHttpUrl(rawBase)) continue;
    const baseUrl = rawBase.replace(/\/+$/, "");
    const key = nonEmpty(env[envKey]);
    if (!key) {
      unresolved.push(`${urlHost(baseUrl)}（环境变量 ${envKey} 未设置）`);
      continue;
    }
    const modelObj = isRecord(entry["model"]) ? entry["model"] : {};
    const modelId =
      nonEmpty(modelObj["name"]) ?? nonEmpty(entry["name"]) ?? nonEmpty(entry["id"]) ?? "qwen-plus";
    const gk = `${baseUrl}\n${key}`;
    const g = groups.get(gk) ?? { baseUrl, apiKey: key, modelIds: [], label: urlHost(baseUrl) };
    if (!g.modelIds.includes(modelId) && g.modelIds.length < MAX_CUSTOM_MODELS) g.modelIds.push(modelId);
    groups.set(gk, g);
  }

  const targets: PlannedTarget[] = [];
  const pushGroupTarget = (g: Group) => {
    if (g.modelIds.length === 0) return;
    const host = urlHost(g.baseUrl);
    targets.push({
      kind: "custom",
      id: endpointIdFromBaseUrl(g.baseUrl),
      name: host,
      baseUrl: g.baseUrl,
      api: "openai-completions",
      apiKey: g.apiKey,
      modelIds: g.modelIds,
      label: host,
    });
  };

  // 1) 百炼 Coding Plan API key
  const bailianKey = nonEmpty(settingsEnv["BAILIAN_CODING_PLAN_API_KEY"]);
  const bailianBase = QWEN_BAILIAN_URL;
  const existingBailian = [...groups.values()].find(
    (g) => g.baseUrl.toLowerCase() === bailianBase.toLowerCase(),
  );
  if (existingBailian) groups.delete(`${existingBailian.baseUrl}\n${existingBailian.apiKey}`);
  const bailianFinal = bailianKey
    ? {
        baseUrl: bailianBase,
        apiKey: bailianKey,
        modelIds: existingBailian?.modelIds.length ? existingBailian.modelIds : ["qwen3-coder-plus"],
        label: "百炼 Coding Plan",
      }
    : existingBailian;
  if (bailianFinal) pushGroupTarget(bailianFinal);

  // 2) 千问云 Token Plan → 内置 qwen-token-plan-cn
  const qwenPlanKey = nonEmpty(settingsEnv["QWENCLOUD_TOKEN_PLAN_API_KEY"]);
  if (qwenPlanKey) {
    targets.push({
      kind: "builtin",
      providerId: "qwen-token-plan-cn",
      apiKey: qwenPlanKey,
      label: "Qwen Token Plan",
    });
  }

  // 3) 千问云 API key
  const maasKey = nonEmpty(settingsEnv["QWENCLOUD_API_KEY"]);
  const existingMaas = [...groups.values()].find(
    (g) => g.baseUrl.toLowerCase() === QWEN_MAAS_URL.toLowerCase(),
  );
  if (existingMaas) groups.delete(`${existingMaas.baseUrl}\n${existingMaas.apiKey}`);
  const maasFinal = maasKey
    ? {
        baseUrl: QWEN_MAAS_URL,
        apiKey: maasKey,
        modelIds: existingMaas?.modelIds.length ? existingMaas.modelIds : ["qwen-plus"],
        label: "千问云 MaaS",
      }
    : existingMaas;
  if (maasFinal) pushGroupTarget(maasFinal);

  for (const g of groups.values()) pushGroupTarget(g);

  if (targets.length === 0) {
    if (unresolved.length > 0) {
      return {
        source: {
          ...base,
          importable: false,
          items: [],
          note: `API key 环境变量未设置，未导入：${unresolved.join("；")}`,
        },
        targets: [],
        preSkipped: [],
      };
    }
    if (hasOAuth) {
      return {
        source: {
          ...base,
          importable: false,
          items: [],
          note: "检测到 Qwen OAuth 订阅登录，未导入 OAuth 凭证（仅支持导入 API key）。",
        },
        targets: [],
        preSkipped: [],
      };
    }
    return undefined;
  }

  return {
    source: {
      ...base,
      importable: true,
      items: targets.map((t) =>
        t.kind === "builtin"
          ? { label: t.label, detail: "内置提供商" }
          : { label: t.label, detail: `OpenAI 兼容 · ${t.modelIds.length} 个模型` },
      ),
      ...(unresolved.length > 0 ? { note: `部分端点跳过（环境变量未设置）：${unresolved.join("；")}` } : {}),
    },
    targets,
    preSkipped: unresolved,
  };
}

// ── 6. ZCode ─────────────────────────────────────────────────────────────

function extractModelIds(cfg: Record<string, unknown>, api: Record<string, unknown>): string[] {
  const raw = cfg["personalModelIds"] ?? api["personalModelIds"] ?? cfg["models"] ?? api["models"];
  const out: string[] = [];
  if (Array.isArray(raw)) {
    for (const m of raw) {
      const id = nonEmpty(typeof m === "string" ? m : isRecord(m) ? m["id"] : undefined);
      if (id && !out.includes(id) && out.length < MAX_CUSTOM_MODELS) out.push(id);
    }
  }
  if (out.length === 0) {
    const single = nonEmpty(cfg["modelId"]) ?? nonEmpty(cfg["model"]) ?? nonEmpty(api["modelId"]);
    if (single) out.push(single);
  }
  return out;
}

function detectZCode(ctx: Ctx): Detection | undefined {
  const v2File = path.join(ctx.homeDir, ".zcode", "v2", "provider_config.json");
  const legacyFile = path.join(ctx.homeDir, ".zcode", "cli", "config.json");
  const v2Read = readJsonStrict(v2File);
  if (v2Read.kind === "bad")
    return badJsonSource(ctx, "zcode", "ZCode", v2File, v2Read.message);

  const targets: PlannedTarget[] = [];
  const skipped: string[] = [];
  const usedLabels = new Set<string>();

  type Group = { baseUrl: string; apiKey: string; api: CustomApi; modelIds: string[] };
  const groups = new Map<string, Group>();
  let oauthRules = 0;

  if (v2Read.kind === "ok" && isRecord(v2Read.value)) {
    const root = v2Read.value;
    const cfgRoot = isRecord(root["config"]) ? root["config"] : {};
    const rulesHolder = isRecord(cfgRoot["providerConfigRules"])
      ? cfgRoot["providerConfigRules"]
      : isRecord(root["providerConfigRules"])
        ? (root["providerConfigRules"] as Record<string, unknown>)
        : undefined;
    const rulesRaw = rulesHolder?.["providerRules"] ?? root["providerRules"];
    const rules = Array.isArray(rulesRaw) ? rulesRaw : [];
    for (const rule of rules) {
      if (!isRecord(rule)) continue;
      const cfg = isRecord(rule["config"]) ? rule["config"] : rule;
      const access = isRecord(cfg["access"]) ? cfg["access"] : undefined;
      if (!access) continue;
      if (access["type"] !== "api-key") {
        oauthRules += 1; // 只导 API key；OAuth 规则记下数量，在列表里说明
        continue;
      }
      const apiKey = nonEmpty(access["apiKey"]);
      const api = isRecord(cfg["api"]) ? cfg["api"] : {};
      const rawBase = nonEmpty(api["baseUrl"]) ?? nonEmpty(cfg["baseUrl"]);
      if (!apiKey || !rawBase || !isHttpUrl(rawBase)) continue;
      const apiKind = nonEmpty(api["type"]);
      const apiType: CustomApi =
        apiKind === "anthropic-messages" ? "anthropic-messages" : "openai-completions";
      const baseUrl =
        apiType === "anthropic-messages"
          ? normalizeAnthropicBaseUrl(rawBase)
          : rawBase.replace(/\/+$/, "");
      const modelIds = extractModelIds(cfg, api);
      const host = urlHost(baseUrl);
      if (modelIds.length === 0) {
        skipped.push(`${host}（未配置模型）`);
        continue;
      }
      const gk = `${baseUrl}\n${apiType}\n${apiKey}`;
      const g = groups.get(gk) ?? { baseUrl, apiKey, api: apiType, modelIds: [] };
      for (const id of modelIds) {
        if (!g.modelIds.includes(id) && g.modelIds.length < MAX_CUSTOM_MODELS) g.modelIds.push(id);
      }
      groups.set(gk, g);
    }
  }

  // 旧版 `~/.zcode/cli/config.json` 仅作兼容读取（v2 没有可导条目时再看旧格式）。
  if (groups.size === 0 && fs.existsSync(legacyFile)) {
    const legacyRead = readJsonStrict(legacyFile);
    if (legacyRead.kind === "bad")
      return badJsonSource(ctx, "zcode", "ZCode", legacyFile, legacyRead.message);
    if (legacyRead.kind === "ok" && isRecord(legacyRead.value)) {
      const lr = legacyRead.value;
      const provs = isRecord(lr["providers"]) ? lr["providers"] : {};
      const candidates: [string, Record<string, unknown>][] = Object.entries(provs)
        .filter((e): e is [string, Record<string, unknown>] => isRecord(e[1]))
        .map(([k, v]) => [k, v]);
      if (nonEmpty(lr["apiKey"]) && (nonEmpty(lr["baseUrl"]) || nonEmpty(lr["baseURL"]))) {
        candidates.push(["zcode", lr]);
      }
      for (const [, p] of candidates) {
        const apiKey = nonEmpty(p["apiKey"]);
        const rawBase = nonEmpty(p["baseUrl"]) ?? nonEmpty(p["baseURL"]);
        if (!apiKey || !rawBase || !isHttpUrl(rawBase)) continue;
        const baseUrl = rawBase.replace(/\/+$/, "");
        const modelIds = extractModelIds(p, {});
        const ids = modelIds.length > 0 ? modelIds : ["default"];
        groups.set(`${baseUrl}\nopenai-completions\n${apiKey}`, {
          baseUrl,
          apiKey,
          api: "openai-completions",
          modelIds: ids,
        });
      }
    }
  }

  for (const g of groups.values()) {
    const host = urlHost(g.baseUrl);
    let label = host;
    if (usedLabels.has(label)) {
      label = `${host}（${g.api === "anthropic-messages" ? "Anthropic" : "[OI]"}）`;
    }
    usedLabels.add(label);
    targets.push({
      kind: "custom",
      id: endpointIdFromBaseUrl(g.baseUrl),
      name: host,
      baseUrl: g.baseUrl,
      api: g.api,
      apiKey: g.apiKey,
      modelIds: g.modelIds,
      label,
    });
  }

  const mainFile = v2Read.kind === "ok" ? v2File : legacyFile;
  const oauthNote = oauthRules > 0 ? `${oauthRules} 条 OAuth 规则未导入（仅支持 API key）` : "";
  if (targets.length === 0) {
    const reason = [
      skipped.length > 0 ? `可导入的规则中没有可用模型：${skipped.join("；")}` : "",
      oauthNote,
    ]
      .filter(Boolean)
      .join("；");
    if (reason) {
      return {
        source: {
          id: "zcode",
          name: "ZCode",
          path: ctx.homeShort(mainFile),
          importable: false,
          items: [],
          note: reason,
        },
        targets: [],
        preSkipped: [],
      };
    }
    return undefined;
  }

  const notes = [
    ...(skipped.length > 0 ? [`部分规则跳过：${skipped.join("；")}`] : []),
    ...(oauthNote ? [oauthNote] : []),
  ];
  return {
    source: {
      id: "zcode",
      name: "ZCode",
      path: ctx.homeShort(mainFile),
      importable: true,
      items: targets.map((t) => ({
        label: t.label,
        detail: `${t.kind === "custom" && t.api === "anthropic-messages" ? "Anthropic" : "OpenAI"} 兼容 · ${t.kind === "custom" ? t.modelIds.length : 0} 个模型`,
      })),
      ...(notes.length > 0 ? { note: notes.join("；") } : {}),
    },
    targets,
    preSkipped: skipped,
  };
}

// ── 汇总入口 ─────────────────────────────────────────────────────────────

type Detector = {
  id: string;
  name: string;
  detect: (ctx: Ctx) => Detection | undefined | Promise<Detection | undefined>;
};

const DETECTORS: Detector[] = [
  { id: "pi", name: "pi", detect: detectPi },
  { id: "claude-code", name: "[CC]", detect: detectClaudeCode },
  { id: "codex", name: "Codex CLI", detect: detectCodex },
  { id: "codebuddy", name: "CodeBuddy CLI", detect: detectCodeBuddy },
  { id: "qwen-code", name: "Qwen Code", detect: detectQwenCode },
  { id: "zcode", name: "ZCode", detect: detectZCode },
];

function makeCtx(homeDir?: string, env?: Env): Ctx {
  const home = homeDir ?? os.homedir();
  return {
    homeDir: home,
    env: env ?? process.env,
    homeShort: (abs) => shortHomePath(abs, home),
  };
}

/** 纯只读扫描：不存在的来源不返回；存在但只能订阅登录 / 文件损坏的返回 `importable: false` + 行内说明。 */
export async function scanLocalSources(opts?: {
  homeDir?: string;
  env?: Env;
}): Promise<ImportScanSource[]> {
  const ctx = makeCtx(opts?.homeDir, opts?.env);
  const out: ImportScanSource[] = [];
  for (const d of DETECTORS) {
    try {
      const r = await d.detect(ctx);
      if (r) out.push(r.source);
    } catch (err) {
      out.push({
        id: d.id,
        name: d.name,
        path: "",
        importable: false,
        items: [],
        note: `检测失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  return out;
}

/** 读取当前 models.json 里的自定义端点（只读，坏 JSON 按无配置处理，交由后续写入函数报错）。 */
function existingCustomEntries(): { ids: Set<string>; baseUrls: Set<string> } {
  const raw = readJsonFile<{ providers?: Record<string, unknown> }>(paths.modelsFile);
  const ids = new Set<string>();
  const baseUrls = new Set<string>();
  for (const [id, v] of Object.entries(raw?.providers ?? {})) {
    ids.add(id);
    if (isRecord(v) && typeof v["baseUrl"] === "string") {
      baseUrls.add(v["baseUrl"].replace(/\/+$/, "").toLowerCase());
    }
  }
  return { ids, baseUrls };
}

export async function applyLocalSources(input: {
  sourceIds: string[];
  homeDir?: string;
  env?: Env;
}): Promise<{ results: ImportSourceResult[] }> {
  const ctx = makeCtx(input.homeDir, input.env);
  const wanted = new Set(input.sourceIds.filter((s) => typeof s === "string" && s.trim() !== ""));
  const results: ImportSourceResult[] = [];

  const usedIds = existingCustomEntries().ids;
  for (const id of builtinIds()) usedIds.add(id);
  const usedBaseUrls = existingCustomEntries().baseUrls;
  // 已有本地存储凭证的内置提供商视为已存在，不覆盖。
  const usedBuiltin = new Set<string>();
  try {
    const runtime = await getModelRuntime();
    for (const c of await runtime.listCredentials()) {
      if (runtime.getProviderAuthStatus(c.providerId).source === "stored") {
        usedBuiltin.add(c.providerId);
      }
    }
  } catch {
    /* 运行时暂不可用时照常尝试写入（loginWithApiKey 会处理） */
  }

  for (const d of DETECTORS) {
    if (!wanted.has(d.id)) continue;
    const name = d.name;
    let det: Detection | undefined;
    try {
      det = await d.detect(ctx);
    } catch (err) {
      results.push({
        id: d.id,
        name,
        imported: [],
        skipped: [err instanceof Error ? err.message : String(err)],
      });
      continue;
    }
    if (!det) {
      results.push({ id: d.id, name, imported: [], skipped: ["未找到可导入的配置"] });
      continue;
    }
    if (!det.source.importable) {
      results.push({
        id: d.id,
        name,
        imported: [],
        skipped: [det.source.note ?? "该来源不可导入"],
      });
      continue;
    }

    const imported: string[] = [];
    const skipped: string[] = [];

    for (const t of det.targets) {
      if (t.kind === "builtin") {
        if (usedBuiltin.has(t.providerId)) {
          skipped.push(`${t.label}（已存在）`);
          continue;
        }
        try {
          const res = await loginWithApiKey(t.providerId, [t.apiKey]);
          if (res.status === "ok" && res.info.configured) {
            imported.push(t.label);
            usedBuiltin.add(t.providerId);
          } else {
            skipped.push(`${t.label}（凭证未完成保存）`);
          }
        } catch (err) {
          skipped.push(`${t.label}（${err instanceof Error ? err.message : String(err)}）`);
        }
        continue;
      }

      const baseKey = t.baseUrl.replace(/\/+$/, "").toLowerCase();
      if (usedIds.has(t.id) || usedBaseUrls.has(baseKey)) {
        skipped.push(`${t.label}（已存在）`);
        continue;
      }
      try {
        await addCustomProvider({
          id: t.id,
          name: t.name,
          baseUrl: t.baseUrl,
          api: t.api,
          models: t.modelIds,
          ...(t.modelSpecs ? { modelSpecs: t.modelSpecs } : {}),
        });
        usedIds.add(t.id);
        usedBaseUrls.add(baseKey);
        if (t.apiKey && t.apiKey.trim() !== "") {
          const res = await loginWithApiKey(t.id, [t.apiKey]);
          if (res.status !== "ok") {
            imported.push(t.label);
            skipped.push(`${t.label} 的 API key 未保存成功`);
            continue;
          }
        }
        imported.push(t.label);
      } catch (err) {
        skipped.push(`${t.label}（${err instanceof Error ? err.message : String(err)}）`);
      }
    }

    skipped.push(...det.preSkipped);
    results.push({
      id: d.id,
      name,
      imported: [...new Set(imported)],
      skipped: [...new Set(skipped.filter((s) => !imported.includes(s.replace(/（已存在）$/, ""))))],
    });
  }

  // 刷新运行时快照 + 自动选定默认模型（settings.json 里带 defaultModelAuto，页面标「自动选择」）。
  await ensureModelRuntimeFresh();
  await ensureDefaultModel();

  return { results };
}
