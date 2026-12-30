/**
 * 模型提供商目录与凭证写入 —— 网页端「模型」页的后端。
 *
 * 三件事：
 *   1. 列出 pi 支持的**全部**提供商（内置 40+ 个 + `models.json` 里的自定义端点），
 *      带上「是否已配置 / 凭证从哪来」；
 *   2. 用 pi 自己的登录流程存 API key（`ModelRuntime.login` → `auth.json`），
 *      **不自己拼凭证文件格式** —— 少一处与 pi 漂移的可能；
 *   3. 增删自定义端点（OpenAI 兼容 / Anthropic 兼容），只写 `models.json`，
 *      key 仍然走第 2 步。
 *
 * 为什么自定义端点不把 key 写进 `models.json`：那个文件是**配置**，
 * 用户会截图、会贴进 issue、会提交到自己的仓库；密钥只进 `auth.json`（0600）。
 *
 * 订阅登录（OAuth）**不在这一层**：Anthropic Claude Pro/Max、ChatGPT 订阅、
 * Copilot 等需要浏览器跳转 + 设备码轮询，是另一块 UI。这里只在目录里如实标注
 * 「支持订阅登录」，网页端暂不提供入口。
 */
import { getAllBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { AuthPrompt } from "@earendil-works/pi-ai";
import fs from "node:fs";
import path from "node:path";
import { paths, readJsonFile, writeJsonFile } from "../paths.ts";
import { clearDefaultModelIfProvider } from "./credentials.ts";
import { buildModelEntry, resolveModelSpec } from "./catalog.ts";
import { isModelEnabled, readEnabledModels, writeEnabledModels } from "./enabled.ts";
import { getModelRuntime, ensureModelRuntimeFresh } from "../runtime/modelRuntime.ts";

/** 自定义端点支持的两种协议 —— 与 pi 的 api id 一一对应。 */
export const CUSTOM_APIS = ["openai-completions", "anthropic-messages"] as const;
export type CustomApi = (typeof CUSTOM_APIS)[number];

/** 登录流程里要问用户的一个字段（pi 的 `AuthPrompt` 的 JSON 形态）。 */
export type ProviderPrompt = {
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  options?: { id: string; label: string; description?: string }[];
};

export type ProviderInfo = {
  id: string;
  name: string;
  baseUrl?: string;
  /** pi 内置提供商（否则是 `models.json` 里的自定义端点）。 */
  builtin: boolean;
  /** API key 登录方式的名字（"Anthropic API key"）；没有 = 不能靠填 key 接入。 */
  keyName?: string;
  /** 支持订阅登录（OAuth）时的名字 —— 网页端暂未接入。 */
  subscription?: string;
  modelCount: number;
  sampleModels: string[];
  /** 已配置（能真的发请求）。 */
  configured: boolean;
  /** 凭证来源：`stored` / `environment` / `models_json_key` / … */
  source?: string;
  /** 人类可读的来源标签（"ANTHROPIC_API_KEY"）。 */
  sourceLabel?: string;
  /** 存的是哪种凭证。 */
  credentialType?: "api_key" | "oauth";
  /** 已选（启用）的模型数 —— 未选中的不参与默认模型下拉、对话页模型选择器。 */
  enabledCount: number;
  /** 已配置的提供商才带全量模型（默认模型下拉、展开配上下文用）。 */
  models?: {
    id: string;
    name: string;
    /** 当前生效的最大输入（token）—— 已含 `modelOverrides`。 */
    contextWindow: number;
    /** 当前生效的最大输出（token）—— 已含 `modelOverrides`。 */
    maxTokens: number;
    /** 当前生效的「收不收图」（`input` 里含 image）—— 已含 `modelOverrides`。 */
    vision: boolean;
    /** 我们在 `models.json` 里给它写过 `modelOverrides`（可以「恢复缺省」）。 */
    overridden: boolean;
    /** 是否已选中（启用）。缺省全选；取消勾选后不参与可选模型。 */
    enabled: boolean;
  }[];
};

/** 一次登录的结果：要么成了，要么还缺字段（把 pi 问的问题原样交回前端）。 */
export type LoginOutcome =
  | { status: "ok"; provider: string; info: ProviderInfo }
  | { status: "needs_input"; prompts: ProviderPrompt[]; notices: string[] };

/** 内置提供商 id 集合（判定「自定义」用）。 */
let builtinIds: Set<string> | undefined;
function builtinIdSet(): Set<string> {
  builtinIds ??= new Set(getBuiltinProviders());
  return builtinIds;
}

/** 静态目录里至少有一个对话模型的内置提供商（排除 typesafe 这类纯分类器提供商）。 */
let chatBuiltinIds: Set<string> | undefined;
function chatBuiltinIdSet(): Set<string> {
  if (!chatBuiltinIds) {
    chatBuiltinIds = new Set(
      getBuiltinProviders().filter((id) => {
        try {
          const list = getAllBuiltinModels(id as Parameters<typeof getAllBuiltinModels>[0]) as unknown[];
          return list.some((m) => asRecord(m)?.["type"] === "chat");
        } catch {
          return true; // 静态目录取不到时先保留，不因单个提供商异常误藏入口
        }
      }),
    );
  }
  return chatBuiltinIds;
}

/** `models.json` 里用户自己写的提供商 id。 */
function customProviderIds(): Set<string> {
  const catalog = readModelsJson();
  return new Set(Object.keys(catalog?.providers ?? {}));
}

export type ModelsJson = {
  $schema?: string;
  providers?: Record<string, unknown>;
  [key: string]: unknown;
};

/**
 * 读 `models.json`（**不**用 `readJsonFile`）。
 *
 * `readJsonFile` 遇到坏 JSON 会把文件改名成 `.corrupt-<ts>` 留证 —— 对
 * `state/*.json` 那种我们自己的文件是对的，对 `models.json` 是灾难：
 * 用户手写时允许带注释（pi 用 `stripJsonComments` 读），一旦解析失败，
 * 他的整份模型配置会被改名。所以这里解析失败就**抛错**，让用户自己修。
 */
function readModelsJson(): ModelsJson | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(paths.modelsFile, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  if (raw.trim() === "") return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("顶层必须是对象");
    }
    return parsed as ModelsJson;
  } catch (err) {
    throw new Error(
      `models.json 解析失败（${err instanceof Error ? err.message : String(err)}）。` +
        `这个文件是手写配置，amicrew 不敢替你改 —— 请先修好它：${paths.modelsFile}`,
    );
  }
}

/** 写 `models.json`（保留其它顶层字段与其它提供商）。 */
function writeModelsJson(catalog: ModelsJson): void {
  const file = paths.modelsFile;
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function toPrompt(p: AuthPrompt): ProviderPrompt {
  // select 没有 placeholder（它给的是选项）；其余三种是输入框。
  const placeholder = p.type === "select" ? undefined : p.placeholder;
  const base = { message: p.message, ...(placeholder ? { placeholder } : {}) };
  if (p.type === "select") {
    return {
      type: "select",
      ...base,
      options: p.options.map((o) => ({
        id: o.id,
        label: o.label,
        ...(o.description ? { description: o.description } : {}),
      })),
    };
  }
  return { type: p.type, ...base };
}

/** 单个提供商的展示信息。 */
async function describe(
  id: string,
  includeModels: boolean,
  enabledMapArg?: Record<string, string[]>,
): Promise<ProviderInfo | undefined> {
  const runtime = await getModelRuntime();
  const provider = runtime.getProvider(id);
  if (!provider) return undefined;

  const status = runtime.getProviderAuthStatus(id);
  const models = provider.getModels();
  const custom = !builtinIdSet().has(id) && customProviderIds().has(id);
  // 自定义端点的清单就是 models.json 的 models 数组（没有「启用清单」这一说）。
  const enabledMap = custom ? {} : (enabledMapArg ?? readEnabledModels());

  let credentialType: ProviderInfo["credentialType"];
  if (status.source === "stored") {
    const cred = (await runtime.listCredentials()).find((c) => c.providerId === id);
    credentialType = cred?.type;
  }

  const info: ProviderInfo = {
    id,
    name: provider.name,
    ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
    builtin: !custom,
    ...(provider.auth.apiKey?.name ? { keyName: provider.auth.apiKey.name } : {}),
    ...(provider.auth.oauth ? { subscription: provider.auth.oauth.name } : {}),
    modelCount: models.length,
    enabledCount: models.filter((m) => isModelEnabled(id, m.id, enabledMap)).length,
    sampleModels: models.slice(0, 3).map((m) => m.id),
    configured: status.configured,
    ...(status.source ? { source: status.source } : {}),
    ...(status.label ? { sourceLabel: status.label } : {}),
    ...(credentialType ? { credentialType } : {}),
  };
  if (includeModels && status.configured) {
    // 只读一次 models.json：判断哪些模型被我们改过上下文规格。
    let overrides: Record<string, unknown> = {};
    try {
      const raw = readModelsJson()?.providers?.[id];
      const map = raw && typeof raw === "object" ? (raw as Record<string, unknown>)["modelOverrides"] : undefined;
      if (map && typeof map === "object" && !Array.isArray(map)) {
        overrides = map as Record<string, unknown>;
      }
    } catch {
      /* models.json 坏了 —— 当作没改过，不因为展示层把整页搞崩 */
    }
    info.models = models.map((m) => {
      const entry = overrides[m.id];
      const overridden =
        !!entry &&
        typeof entry === "object" &&
        ("contextWindow" in entry || "maxTokens" in entry || "input" in entry);
      return {
        id: m.id,
        name: m.name,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        // 自定义端点的模型没写 `input` 时 pi 兜底成 ["text"]，运行时也可能压根没这个字段。
        vision: Array.isArray(m.input) && m.input.includes("image"),
        overridden,
        enabled: isModelEnabled(id, m.id, enabledMap),
      };
    });
  }
  return info;
}

export type ModelEntry = {
  id: string;
  provider: string;
  name: string;
  enabled: boolean;
  isDefault: boolean;
};

/**
 * 可用模型列表 —— **以运行时目录为准**，不是读文件。
 *
 * 为什么不能用「models.json + models-store.json 里有条目」当判据：内置提供商
 * （Anthropic / OpenAI / Google…）的模型目录在 pi 的代码里，`models.json` 里
 * 根本没有它们的条目 —— 用户在网页上存了 key 之后，文件判据会得出「一个模型都
 * 没有」。运行时目录（`ModelRuntime`）已经把内置目录、models.json 的自定义端点、
 * 动态刷新的目录合成好了，「能不能用」也由它判定（凭证 / 环境变量 / 配置 key）。
 *
 * 只返回**已配置**提供商的模型：调用方（对话页模型下拉、Bot 模型、塑形摘要模型、
 * `/model` 命令）本来就只渲染 enabled 的，目录里那一千多个未配置的模型只是噪音。
 */
export async function listModels(): Promise<{ models: ModelEntry[] }> {
  await ensureModelRuntimeFresh();
  const runtime = await getModelRuntime();
  const settings = readJsonFile<Record<string, unknown>>(paths.settingsFile) ?? {};
  const defaultProvider =
    typeof settings["defaultProvider"] === "string" ? settings["defaultProvider"] : "";
  const defaultModel =
    typeof settings["defaultModel"] === "string" ? settings["defaultModel"] : "";

  const models: ModelEntry[] = [];
  const enabledMap = readEnabledModels();
  for (const provider of runtime.getProviders()) {
    if (!runtime.getProviderAuthStatus(provider.id).configured) continue;
    for (const m of provider.getModels()) {
      // 只返回**已选**的模型：未选的（用户在模型选择弹窗里取消勾选的）
      // 不进默认模型下拉、对话页模型选择器、`/model`。
      if (!isModelEnabled(provider.id, m.id, enabledMap)) continue;
      models.push({
        id: m.id,
        provider: provider.id,
        name: m.name,
        enabled: true,
        isDefault: provider.id === defaultProvider && m.id === defaultModel,
      });
    }
  }
  return { models };
}

/**
 * 全部提供商 —— 已配置的排前面，其余按「常用优先 + 名字」。
 *
 * 顺序是产品判断，不是技术必需：国内用户打开页面先看到 DeepSeek / Kimi /
 * 智谱 / MiniMax，比先看到 Amazon Bedrock 有用得多。
 */
const POPULAR_ORDER = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
  "moonshotai-cn",
  "zai",
  "minimax-cn",
  "qwen-token-plan-cn",
  "xai",
  "groq",
  "mistral",
];

/** 提供商 id 的展示顺序：常用优先，其余按名字。 */
function sortProviderIds(ids: string[]): string[] {
  const rank = (id: string): number => {
    const i = POPULAR_ORDER.indexOf(id);
    return i === -1 ? POPULAR_ORDER.length : i;
  };
  return [...ids].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });
}

/** settings.json 里的默认模型引用（`provider/modelId`）；没配就 undefined。 */
export function defaultModelRef(): string | undefined {
  const settings = readJsonFile<Record<string, unknown>>(paths.settingsFile) ?? {};
  const provider = typeof settings["defaultProvider"] === "string" ? settings["defaultProvider"] : "";
  const model = typeof settings["defaultModel"] === "string" ? settings["defaultModel"] : "";
  return provider && model ? `${provider}/${model}` : undefined;
}

/**
 * 默认模型为空（或指向的模型已经不可用）时，自动选一个：
 * **已配置的提供商里排第一的那个，取它的第一个模型** —— 与「模型」页「已连接」
 * 里看到的顺序一致。
 *
 * 写回 settings.json，并打上 `defaultModelAuto` 标记 —— 页面的「默认模型」那一栏
 * 旁边显示「自动选择」标记，提醒用户这是系统先挑的、可以按需调整。用户手动选定后标记清掉。
 *
 * 返回自动选中的模型；已经有可用默认模型 / 没有任何已配置提供商时返回 undefined。
 */
export async function ensureDefaultModel(): Promise<{ provider: string; modelId: string } | undefined> {
  await ensureModelRuntimeFresh();
  const settings = readJsonFile<Record<string, unknown>>(paths.settingsFile) ?? {};
  const curProvider = typeof settings["defaultProvider"] === "string" ? settings["defaultProvider"] : "";
  const curModel = typeof settings["defaultModel"] === "string" ? settings["defaultModel"] : "";
  const runtime = await getModelRuntime();
  // 启用清单只读一次：下面的「默认是否仍可用」与「挑第一个」都要判。
  const enabledMap = readEnabledModels();
  if (curProvider && curModel) {
    const existing = runtime.getModel(curProvider, curModel);
    const status = runtime.getProviderAuthStatus(curProvider);
    // 被取消勾选的模型不能再当默认（否则下拉里没它、回合却还在用它）。
    const stillEnabled = existing ? isModelEnabled(curProvider, curModel, enabledMap) : false;
    if (existing && stillEnabled && status.configured) {
      // 自动选中的默认若只是环境变量里的 key（用户没亲手配过），而用户刚亲手存了
      // 凭证 —— 换成用户存的那家。否则「先发一条消息、再配凭证」时默认会一直停在
      // 环境变量那家上（QA 复现：OPENAI_API_KEY 抢占后存了自定义端点也不换）。
      const canRepick = settings["defaultModelAuto"] === true && status.source === "environment";
      if (!canRepick) return undefined;
    }
  }
  // 先挑用户在 AmiCrew 里亲手存过凭证的（stored / runtime）—— 环境变量里那个 key
  // 往往只是本机残留（别的工具的 ANTHROPIC_API_KEY 之类），按常用序抢在前面会
  // 选出用户根本没打算用的模型。一轮优先遍历，没命中再退级到全部已配置提供商。
  const pickFirst = (ids: string[]): { provider: string; modelId: string } | undefined => {
    for (const id of ids) {
      if (!runtime.getProviderAuthStatus(id).configured) continue;
      const first = runtime.getModels(id).find((m) => isModelEnabled(id, m.id, enabledMap));
      if (!first) continue;
      return { provider: id, modelId: first.id };
    }
    return undefined;
  };
  const ids = sortProviderIds(runtime.getProviders().map((p) => p.id));
  const stored = ids.filter((id) => {
    const source = runtime.getProviderAuthStatus(id).source;
    return source === "stored" || source === "runtime";
  });
  const chosen = pickFirst(stored) ?? pickFirst(ids);
  if (chosen && chosen.provider === curProvider && chosen.modelId === curModel) {
    // 重选结果与现有默认相同 —— 不必改写文件（避免每次调用都写盘）。
    return undefined;
  }
  if (chosen) {
    settings["defaultProvider"] = chosen.provider;
    settings["defaultModel"] = chosen.modelId;
    settings["defaultModelAuto"] = true;
    writeJsonFile(paths.settingsFile, settings);
    return chosen;
  }
  return undefined;
}

export async function listProviders(): Promise<{ providers: ProviderInfo[] }> {
  // 凭证 / models.json 可能刚被外部改过（`amicrew auth import`、手改文件）——
  // 不刷的话页面还是旧快照。
  await ensureModelRuntimeFresh();
  const runtime = await getModelRuntime();
  const sorted = sortProviderIds(runtime.getProviders().map((p) => p.id));

  const providers: ProviderInfo[] = [];
  const enabledMap = readEnabledModels();
  const customIds = customProviderIds();
  const chatBuiltins = chatBuiltinIdSet();
  for (const id of sorted) {
    // 纯分类器等非对话提供商（如 typesafe，0 个对话模型）不进对话模型页。
    if (!customIds.has(id) && !chatBuiltins.has(id)) continue;
    const info = await describe(id, true, enabledMap);
    if (info) providers.push(info);
  }
  // 已配置的置顶（保持组内顺序）—— 用户回来先看到「我接了什么」。
  providers.sort((a, b) => Number(b.configured) - Number(a.configured));
  return { providers };
}

/** 内部哨兵：登录流程问了一个我们答不上来的字段。 */
class NeedsInput extends Error {
  readonly prompts: ProviderPrompt[];
  constructor(prompts: ProviderPrompt[]) {
    super("needs_input");
    this.name = "NeedsInput";
    this.prompts = prompts;
  }
}

/**
 * 用 pi 的登录流程给某个提供商存 API key。
 *
 * `answers` 按 pi 提问的顺序给。给不全就返回 `needs_input` + 缺的那个问题
 * （**什么都不写盘** —— pi 只在 login 成功后才落凭证）。
 * 绝大多数提供商只问一个 key；Bedrock / Vertex 这类会先问「用哪种认证方式」，
 * 这个循环天然覆盖它们，不需要为谁写特例。
 */
export async function loginWithApiKey(
  providerId: string,
  answers: string[],
): Promise<LoginOutcome> {
  const runtime = await getModelRuntime();
  const provider = runtime.getProvider(providerId);
  if (!provider) throw new Error(`未知提供商：${providerId}`);
  if (!customProviderIds().has(providerId) && !chatBuiltinIdSet().has(providerId)) {
    throw new Error(`${provider.name} 只提供非对话模型（如分类模型），不能作为对话模型接入`);
  }
  if (!provider.auth.apiKey?.login) {
    throw new Error(
      provider.auth.oauth
        ? `${provider.name} 只能订阅登录，网页端暂未接入`
        : `${provider.name} 不支持 API key 登录`,
    );
  }

  const prompts: ProviderPrompt[] = [];
  const notices: string[] = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  let index = 0;

  const interaction = {
    signal: controller.signal,
    notify: (event: { type: string; message?: string; url?: string }) => {
      if (event.type === "info" || event.type === "progress") {
        if (event.message) notices.push(event.message);
        return;
      }
      // auth_url / device_code 只会出现在订阅登录里 —— 走到这儿说明
      // 这个提供商的 api_key 流程也需要浏览器，如实报错而不是卡住。
      throw new Error(`${provider.name} 的登录需要浏览器跳转，网页端暂未接入`);
    },
    prompt: async (p: AuthPrompt): Promise<string> => {
      const prompt = toPrompt(p);
      const answer = answers[index++];
      if (answer === undefined) {
        prompts.push(prompt);
        throw new NeedsInput(prompts);
      }
      if (answer.trim() === "") {
        throw new Error(`「${prompt.message}」不能为空`);
      }
      if (prompt.type === "select" && !prompt.options?.some((o) => o.id === answer)) {
        throw new Error(`「${prompt.message}」的选项无效：${answer}`);
      }
      return answer;
    },
  };

  try {
    await runtime.login(providerId, "api_key", interaction);
  } catch (err) {
    if (err instanceof NeedsInput) {
      return { status: "needs_input", prompts: err.prompts, notices };
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  const info = await describe(providerId, true);
  if (!info) throw new Error(`登录后读不到提供商：${providerId}`);
  // 还没有默认模型（首次接入）→ 自动选第一个可用模型，免得回对话页发消息时报「模型不可用」。
  await ensureDefaultModel();
  return { status: "ok", provider: providerId, info };
}

/**
 * 删除某个提供商的凭证（`auth.json` 里那条）。
 *
 * 删掉的恰好是默认模型所在的提供商时，立刻重选一个（不然页面下拉会空着，
 * 直到去对话页发一条消息才被动补选）。
 */
export async function logoutProvider(providerId: string): Promise<{ defaultChangedTo?: string }> {
  const runtime = await getModelRuntime();
  if (!runtime.getProvider(providerId)) throw new Error(`未知提供商：${providerId}`);
  await runtime.logout(providerId);
  clearDefaultModelIfProvider(providerId);
  const auto = await ensureDefaultModel();
  return auto ? { defaultChangedTo: `${auto.provider}/${auto.modelId}` } : {};
}

export type CustomProviderInput = {
  id: string;
  name?: string;
  baseUrl: string;
  api: CustomApi;
  models: string[];
  /** 导入外部配置时已知的模型规格；没给的字段仍按目录回填。 */
  modelSpecs?: Record<string, { contextWindow?: number; maxTokens?: number; input?: ("text" | "image")[] }>;
};

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** 校验自定义端点的入参（不写盘）。 */
function validateCustom(input: CustomProviderInput, existing: Set<string>): void {
  if (!ID_PATTERN.test(input.id)) {
    throw new Error("标识只能是小写字母、数字、点、下划线、连字符，且以字母或数字开头");
  }
  if (builtinIdSet().has(input.id)) {
    throw new Error(`${input.id} 是内置提供商，请直接在列表里选它`);
  }
  if (existing.has(input.id)) {
    throw new Error(`${input.id} 已经存在，先移除再添加`);
  }
  let url: URL;
  try {
    url = new URL(input.baseUrl);
  } catch {
    throw new Error("Base URL 不是合法的网址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Base URL 必须是 http 或 https");
  }
  if (!CUSTOM_APIS.includes(input.api)) {
    throw new Error(`协议只能是 ${CUSTOM_APIS.join(" 或 ")}`);
  }
  const models = input.models.map((m) => m.trim()).filter(Boolean);
  if (models.length === 0) throw new Error("至少填一个模型 id");
  if (models.length > MAX_CUSTOM_MODELS) throw new Error(`一次最多 ${MAX_CUSTOM_MODELS} 个模型`);
}

/** 自定义端点一次能选的模型数上限 —— 与 `probeModels` 的返回上限对齐。 */
export const MAX_CUSTOM_MODELS = 200;

/**
 * 加一个自定义端点：写 `models.json`（**不含 key**），刷新运行时。
 *
 * key 由调用方接着走 `loginWithApiKey` —— 顺序上必须先有提供商，
 * pi 的登录流程才知道把凭证存到哪个 id 下。
 */
export async function addCustomProvider(input: CustomProviderInput): Promise<ProviderInfo> {
  const catalog = readModelsJson() ?? {};
  const providers = { ...(catalog.providers ?? {}) } as Record<string, unknown>;
  validateCustom(input, new Set(Object.keys(providers)));

  const models = [...new Set(input.models.map((m) => m.trim()).filter(Boolean))];
  providers[input.id] = {
    name: input.name?.trim() || input.id,
    baseUrl: input.baseUrl.trim().replace(/\/+$/, ""),
    api: input.api,
    // 规格（窗口 / 最大输出 / 官方价）从 pi 内置目录回填 —— 不写的话 pi 会
    // 兜底成 128k / 16k / 零价，页脚的上下文占用就是假数。见 catalog.ts。
    // 导入外部配置时若源文件已写明规格（modelSpecs），优先用源文件的值。
    models: models.map((id) => ({ ...buildModelEntry(id), ...(input.modelSpecs?.[id] ?? {}) })),
  };
  writeModelsJson({ ...catalog, providers });

  const runtime = await getModelRuntime();
  // 重新读 models.json + 重建提供商（不联网）。
  await runtime.refresh({ allowNetwork: false });

  const info = await describe(input.id, true);
  if (!info) throw new Error(`写入后读不到自定义端点：${input.id}`);
  return info;
}

/** 是不是一个能当对象用的值（挡掉 null / 数组）。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export type ModelLimitsInput = {
  providerId: string;
  modelId: string;
  /** `undefined` = 不动；`null` = 删掉这一项（回到缺省）；正整数 = 写入。 */
  contextWindow?: number | null;
  maxTokens?: number | null;
  /** 收不收图：`undefined` = 不动；`null` = 删掉这一项（回到目录缺省）；布尔 = 写死。 */
  vision?: boolean | null;
};

function assertLimit(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} 必须是正整数（token 数）`);
  }
}

/**
 * 改某个模型的规格（最大输入 / 最大输出 / 收不收图）。
 *
 * 统一写 `models.json` 的 `providers.<id>.modelOverrides.<modelId>` —— pi 把
 * `modelOverrides` 当**最上层**叠加（内置目录、自定义 `models`、扩展之后），所以
 * 内置提供商与自定义端点走同一条路，不用为谁写特例。
 *
 * 删干净了就回收空壳：`modelOverrides` 空了就删它，提供商条目只剩空对象也删掉 ——
 * 留一个空条目会让 pi 在加载时抱怨「必须指定 baseUrl / models / modelOverrides 之一」。
 */
export async function setModelLimits(input: ModelLimitsInput): Promise<ProviderInfo> {
  const runtime = await getModelRuntime();
  const provider = runtime.getProvider(input.providerId);
  if (!provider) throw new Error(`未知提供商：${input.providerId}`);
  if (!provider.getModels().some((m) => m.id === input.modelId)) {
    throw new Error(`${input.providerId} 下没有模型 ${input.modelId}`);
  }

  const catalog = readModelsJson() ?? {};
  const providers = { ...(catalog.providers ?? {}) } as Record<string, unknown>;
  const providerConfig = { ...(asRecord(providers[input.providerId]) ?? {}) };
  const overrides = { ...(asRecord(providerConfig["modelOverrides"]) ?? {}) };
  const entry = { ...(asRecord(overrides[input.modelId]) ?? {}) };

  if (input.contextWindow !== undefined) {
    if (input.contextWindow === null) delete entry["contextWindow"];
    else {
      assertLimit(input.contextWindow, "最大输入");
      entry["contextWindow"] = input.contextWindow;
    }
  }
  if (input.maxTokens !== undefined) {
    if (input.maxTokens === null) delete entry["maxTokens"];
    else {
      assertLimit(input.maxTokens, "最大输出");
      entry["maxTokens"] = input.maxTokens;
    }
  }
  if (input.vision !== undefined) {
    // 取消勾选必须写死 ["text"]，不能只删覆盖 —— 内置模型的目录缺省本来就可能收图，
    // 删掉的话勾选框会立刻弹回去。
    if (input.vision === null) delete entry["input"];
    else entry["input"] = input.vision ? ["text", "image"] : ["text"];
  }

  if (Object.keys(entry).length === 0) delete overrides[input.modelId];
  else overrides[input.modelId] = entry;

  if (Object.keys(overrides).length === 0) delete providerConfig["modelOverrides"];
  else providerConfig["modelOverrides"] = overrides;

  if (Object.keys(providerConfig).length === 0) delete providers[input.providerId];
  else providers[input.providerId] = providerConfig;

  writeModelsJson({ ...catalog, providers });

  // 重读 models.json + 重建提供商（不联网）—— 下一个回合的模型对象就是新规格。
  await runtime.refresh({ allowNetwork: false });

  const info = await describe(input.providerId, true);
  if (!info) throw new Error(`写入后读不到提供商：${input.providerId}`);
  return info;
}

export type BackfillResult = { changed: boolean; filled: string[] };

/**
 * 重选某个提供商「已选（启用）的模型」。
 *
 * 两条落盘路径：
 *   - 内置提供商：勾选清单记到 `settings.json` 的 `modelEnabled`（全选时删掉这一项
 *     回到缺省）；另外允许手动添加 pi 目录里还没有的新模型 id —— 这些目录外的 id
 *     写进 `models.json` 的 `models` 数组（pi 会叠加到内置目录之后，api / baseUrl
 *     按 pi 的继承规则显式写进条目，保证独立可加载；找不到可继承的 api 或 baseUrl 时
 *     在写盘前报错、不落任何配置），取消勾选时从该数组移除。`modelOverrides` 保留不动。
 *   - 自定义端点：直接改写 `models.json` 的 `models` 数组（只保留选中的）。
 *     保留原有条目（含手写的 contextWindow / maxTokens / cost），新选的按目录回填。
 *     自定义端点允许选目录里没有的 id（中转站 `/models` 常常不全，弹窗也允许手动加）
 *     —— 这类 id 直接按回填规格写成新条目。
 *
 * 至少要留 1 个模型：清空模型等同于移除凭证，统一走「移除」。
 * 取消勾选的恰好是当前默认模型 → 自动重选一个，并把新默认返回给调用方。
 */
export async function setEnabledModels(
  providerId: string,
  modelIds: string[],
): Promise<{ provider: ProviderInfo; defaultChangedTo?: string }> {
  const runtime = await getModelRuntime();
  const provider = runtime.getProvider(providerId);
  if (!provider) throw new Error(`未知提供商：${providerId}`);

  const all = provider.getModels();
  const known = new Set(all.map((m) => m.id));
  const picked = [...new Set(modelIds.map((m) => m.trim()).filter(Boolean))];
  if (picked.length === 0) {
    throw new Error("至少保留 1 个模型；如需清空请使用「移除」提供商。");
  }
  // 上限只管自定义端点（它的清单来自中转站 `/models`，量不可控）。
  // 内置目录是 pi 固定的（OpenRouter 400+），手动补几个也不该卡 200。
  const custom = !builtinIdSet().has(providerId) && customProviderIds().has(providerId);
  if (custom) {
    if (picked.length > MAX_CUSTOM_MODELS) {
      throw new Error(`一次最多 ${MAX_CUSTOM_MODELS} 个模型`);
    }
    const catalog = readModelsJson() ?? {};
    const providers = { ...(catalog.providers ?? {}) } as Record<string, unknown>;
    const config = { ...(asRecord(providers[providerId]) ?? {}) };
    const existing = Array.isArray(config["models"]) ? (config["models"] as unknown[]) : [];
    const byId = new Map<string, unknown>();
    for (const item of existing) {
      const id = asRecord(item)?.["id"];
      if (typeof id === "string") byId.set(id, item);
    }
    // 已存在的按运行时顺序排（目录顺序），保留原条目；新加的（含目录里没有的）
    // 按用户选的顺序接在后面，用目录回填规格。
    const pickedSet = new Set(picked);
    const existed = all.filter((m) => pickedSet.has(m.id)).map((m) => m.id);
    const added = picked.filter((id) => !known.has(id));
    config["models"] = [...existed, ...added].map((id) => byId.get(id) ?? buildModelEntry(id));
    providers[providerId] = config;
    writeModelsJson({ ...catalog, providers });
    await runtime.refresh({ allowNetwork: false });
  } else {
    // 内置提供商：区分静态目录内的模型与手动补充的模型。
    const staticCatalogIds = new Set<string>();
    const staticChatModels: { id: string; api?: string; baseUrl?: string }[] = [];
    try {
      for (const m of getAllBuiltinModels(providerId as Parameters<typeof getAllBuiltinModels>[0])) {
        const rec = asRecord(m);
        if (rec && rec["type"] === "chat" && typeof rec["id"] === "string") {
          staticCatalogIds.add(rec["id"]);
          staticChatModels.push({
            id: rec["id"],
            ...(typeof rec["api"] === "string" ? { api: rec["api"] } : {}),
            ...(typeof rec["baseUrl"] === "string" ? { baseUrl: rec["baseUrl"] } : {}),
          });
        }
      }
    } catch {
      /* 静态目录取不到时退化为运行时清单判断 */
    }

    const catalog = readModelsJson() ?? {};
    const providers = { ...(catalog.providers ?? {}) } as Record<string, unknown>;
    const prevConfig = asRecord(providers[providerId]) ?? {};
    const prevManual = Array.isArray(prevConfig["models"]) ? (prevConfig["models"] as unknown[]) : [];
    const prevManualIds = new Set<string>();
    const byId = new Map<string, unknown>();
    for (const item of prevManual) {
      const id = asRecord(item)?.["id"];
      if (typeof id === "string") {
        prevManualIds.add(id);
        byId.set(id, item);
      }
    }
    const isCatalogModel = (id: string) =>
      staticCatalogIds.has(id) || (known.has(id) && !prevManualIds.has(id));

    const manualPicked = picked.filter((id) => !isCatalogModel(id));

    // 与 pi 的 findModelDefaults 同一继承顺序：同 id → 同配置 api → openai-completions → 首个对话模型。
    const providerCfgApi = typeof prevConfig["api"] === "string" ? prevConfig["api"] : undefined;
    const providerCfgBaseUrl =
      typeof prevConfig["baseUrl"] === "string" ? prevConfig["baseUrl"] : undefined;
    const inheritPool: { id: string; api?: string; baseUrl?: string }[] =
      all.length > 0
        ? all.map((m) => ({ id: m.id, api: m.api, baseUrl: m.baseUrl }))
        : staticChatModels;
    const defaultsFor = (id: string) =>
      inheritPool.find((m) => m.id === id) ??
      (providerCfgApi ? inheritPool.find((m) => m.api === providerCfgApi) : undefined) ??
      inheritPool.find((m) => m.api === "openai-completions") ??
      inheritPool[0];

    const invalidManual: string[] = [];
    const nextManual = manualPicked.map((id) => {
      const existing = byId.get(id);
      if (existing) return existing;
      const def = defaultsFor(id);
      const api = def?.api ?? providerCfgApi;
      const baseUrl = providerCfgBaseUrl ?? def?.baseUrl ?? provider.baseUrl;
      if (!api || !baseUrl) {
        invalidManual.push(id);
        return { ...buildModelEntry(id), ...(api ? { api } : {}), ...(baseUrl ? { baseUrl } : {}) };
      }
      return { ...buildModelEntry(id), api, baseUrl };
    });
    if (invalidManual.length > 0) {
      // 写盘前拦截：避免出现「提示保存成功但运行时加载失败、残留 modelEnabled」的脏配置。
      throw new Error(
        `无法为「${provider.name}」添加模型 ${invalidManual.join("、")}：该提供商没有可继承的接口协议或地址，请改用自定义端点并填写接口地址与协议。`,
      );
    }
    const config = { ...prevConfig };
    if (nextManual.length > 0) config["models"] = nextManual;
    else delete config["models"];

    if (Object.keys(config).length === 0) delete providers[providerId];
    else providers[providerId] = config;
    writeModelsJson({ ...catalog, providers });
    await runtime.refresh({ allowNetwork: false });

    // 全选（选了当前运行时全部模型）= 删掉 modelEnabled 回到缺省，不留痕。
    const afterAll = provider.getModels().map((m) => m.id);
    const pickedSet = new Set(picked);
    const isFull = afterAll.length > 0 && afterAll.every((id) => pickedSet.has(id));
    writeEnabledModels(providerId, isFull ? undefined : picked);
  }

  // 取消勾选 / 移除的恰好是当前默认模型 → 重选一个。
  const settings = readJsonFile<Record<string, unknown>>(paths.settingsFile) ?? {};
  let defaultChangedTo: string | undefined;
  if (settings["defaultProvider"] === providerId) {
    const cur = typeof settings["defaultModel"] === "string" ? settings["defaultModel"] : "";
    if (!picked.includes(cur)) {
      delete settings["defaultProvider"];
      delete settings["defaultModel"];
      delete settings["defaultModelAuto"];
      writeJsonFile(paths.settingsFile, settings);
      const auto = await ensureDefaultModel();
      if (auto) defaultChangedTo = `${auto.provider}/${auto.modelId}`;
    }
  }

  const info = await describe(providerId, true);
  if (!info) throw new Error(`写入后读不到提供商：${providerId}`);
  return { provider: info, ...(defaultChangedTo ? { defaultChangedTo } : {}) };
}

/** 数值是否「没写 / 写坏了」（写坏了 pi 加载时会直接抛 invalid contextWindow）。 */
function needsNumber(value: unknown): boolean {
  return typeof value !== "number" || !Number.isFinite(value) || value <= 0;
}

/**
 * 给 `models.json` 里**缺规格**的模型补上窗口 / 最大输出 / 官方价。
 *
 * 只补缺的：用户手写的合法值一律不覆盖（他可能知道这个中转站的真实上限）。
 * 启动时跑一次，让老配置（加端点时还没有回填逻辑）也能拿到正确分母。
 *
 * `models.json` 解析失败时**什么都不做**（返回 changed=false）—— 那是用户手写的
 * 配置，坏了要他自己修，不能因为一次回填把服务启动搞崩。
 */
export function backfillCustomModels(): BackfillResult {
  let catalog: ModelsJson | undefined;
  try {
    catalog = readModelsJson();
  } catch {
    return { changed: false, filled: [] };
  }
  if (!catalog?.providers) return { changed: false, filled: [] };

  const filled: string[] = [];
  let changed = false;
  const providers = { ...catalog.providers } as Record<string, unknown>;

  for (const [providerId, raw] of Object.entries(providers)) {
    if (!raw || typeof raw !== "object") continue;
    const provider = { ...(raw as Record<string, unknown>) };
    const models = provider["models"];
    if (!Array.isArray(models)) continue;

    let touched = false;
    provider["models"] = models.map((item) => {
      if (!item || typeof item !== "object") return item;
      const model = { ...(item as Record<string, unknown>) };
      const id = model["id"];
      if (typeof id !== "string" || id === "") return item;

      const spec = resolveModelSpec(id);
      const parts: string[] = [];
      if (needsNumber(model["contextWindow"])) {
        model["contextWindow"] = spec.contextWindow;
        parts.push(`窗口 ${spec.contextWindow}`);
      }
      if (needsNumber(model["maxTokens"])) {
        model["maxTokens"] = spec.maxTokens;
        parts.push(`输出 ${spec.maxTokens}`);
      }
      if (model["cost"] === undefined && spec.cost) {
        model["cost"] = spec.cost;
        parts.push("官方价");
      }
      if (parts.length === 0) return item;
      touched = true;
      filled.push(`${providerId}/${id}：${parts.join("、")}`);
      return model;
    });

    if (touched) {
      providers[providerId] = provider;
      changed = true;
    }
  }

  if (changed) writeModelsJson({ ...catalog, providers });
  return { changed, filled };
}

/** 移除自定义端点（连同它的凭证）。内置提供商不能这样删。 */
export async function removeCustomProvider(providerId: string): Promise<{ defaultChangedTo?: string }> {
  const catalog = readModelsJson();
  const providers = { ...(catalog?.providers ?? {}) } as Record<string, unknown>;
  if (!(providerId in providers)) {
    throw new Error(`${providerId} 不是自定义端点`);
  }
  if (builtinIdSet().has(providerId)) {
    throw new Error(`${providerId} 是内置提供商，只能删除它的凭证`);
  }

  // 先删凭证（此时提供商还在，logout 才知道删哪条），再删配置。
  const runtime = await getModelRuntime();
  try {
    await runtime.logout(providerId);
  } catch {
    /* 本来就没有凭证 */
  }
  delete providers[providerId];
  writeModelsJson({ ...(catalog ?? {}), providers });
  clearDefaultModelIfProvider(providerId);
  await runtime.refresh({ allowNetwork: false });
  const auto = await ensureDefaultModel();
  return auto ? { defaultChangedTo: `${auto.provider}/${auto.modelId}` } : {};
}

/** 探测返回的模型条目（id + 规格，规格取自 pi 内置目录）。 */
export type ProbeModel = { id: string; contextWindow: number; maxTokens: number };

/**
 * 探测端点的模型列表 —— 顺带就是「这个 URL + key 能不能用」的连通性测试。
 *
 * OpenAI 兼容：`GET {baseUrl}/models` + `Authorization: Bearer`
 * Anthropic 兼容：`GET {baseUrl}/v1/models` + `x-api-key`（pi 的 anthropic api
 * 自己会在 baseUrl 后面接 `/v1/...`，所以这里也接）。
 *
 * 两种传参：
 *   - `{ baseUrl, api, apiKey }`：自定义端点表单还没提交时用（现填的 URL + key）；
 *   - `{ provider }`：已连接的端点重新打开模型选择弹窗时用 —— 密钥不回显，
 *     所以走运行时已存凭证（`runtime.getAuth`）与 `models.json` 里的地址。
 */
export async function probeModels(
  input:
    | { provider: string }
    | { baseUrl: string; api: CustomApi; apiKey: string },
): Promise<{ models: ProbeModel[] }> {
  let baseUrl: string;
  let api: CustomApi;
  let apiKey: string;

  if ("provider" in input) {
    const runtime = await getModelRuntime();
    const provider = runtime.getProvider(input.provider);
    if (!provider) throw new Error(`未知提供商：${input.provider}`);
    const auth = await runtime.getAuth(input.provider);
    apiKey = auth?.auth?.apiKey ?? "";
    if (apiKey.trim() === "") {
      throw new Error(`${provider.name} 没有已保存的 API key，无法获取模型列表`);
    }
    baseUrl = provider.baseUrl ?? "";
    // 协议写在 models.json 的 `api` 字段上，运行时落到模型对象里。
    const first = provider.getModels()[0] as { api?: string } | undefined;
    api = (CUSTOM_APIS as readonly string[]).includes(first?.api ?? "")
      ? (first?.api as CustomApi)
      : "openai-completions";
  } else {
    baseUrl = input.baseUrl;
    api = input.api;
    apiKey = input.apiKey;
    if (!CUSTOM_APIS.includes(api)) {
      throw new Error(`协议只能是 ${CUSTOM_APIS.join(" 或 ")}`);
    }
    if (apiKey.trim() === "") throw new Error("API key 不能为空");
  }

  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    throw new Error("Base URL 不是合法的网址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Base URL 必须是 http 或 https");
  }

  const base = baseUrl.trim().replace(/\/+$/, "");
  const endpoint =
    api === "anthropic-messages"
      ? `${base}${base.endsWith("/v1") ? "" : "/v1"}/models`
      : `${base}/models`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (api === "anthropic-messages") {
    headers["x-api-key"] = apiKey.trim();
    headers["anthropic-version"] = "2023-06-01";
  } else {
    headers["authorization"] = `Bearer ${apiKey.trim()}`;
  }

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`连不上 ${endpoint}：${reason}`);
  }
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 200).replace(/\s+/g, " ");
    throw new Error(`${endpoint} 返回 ${res.status}${body ? `：${body}` : ""}`);
  }
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new Error(`${endpoint} 返回的不是 JSON —— 这个端点可能不是 ${api} 协议`);
  }
  const data = (payload as { data?: unknown; models?: unknown })?.data ?? (payload as { models?: unknown })?.models;
  if (!Array.isArray(data)) {
    throw new Error(`${endpoint} 的响应里没有模型列表`);
  }
  const ids = data
    .map((item) => (typeof item === "string" ? item : (item as { id?: unknown })?.id))
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  // 带上规格：模型选择弹窗每一行都要显示「输入 / 输出上限」，
  // 不给的话中转站返回的 id 在弹窗里就只剩一个孤零零的字符串。
  // 规格从 pi 内置目录回填（与添加端点时 `buildModelEntry` 同一套，见 catalog.ts）。
  return {
    models: [...new Set(ids)].slice(0, MAX_CUSTOM_MODELS).map((id) => {
      const spec = resolveModelSpec(id);
      return { id, contextWindow: spec.contextWindow, maxTokens: spec.maxTokens };
    }),
  };
}
