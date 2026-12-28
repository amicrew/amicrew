/**
 * 模型运行时 —— 共享的 ModelRuntime 单例。
 *
 * 为什么需要：
 *   - `Bot.modelId` 必须真正生效（每个 Bot 可以用不同模型），但 pi 的
 *     `createAgentSession` 只接受**模型对象**，不接受字符串。
 *   - 每个 Bot 各建一个 ModelRuntime 会重复加载 provider 目录（内存 × N）。
 *
 * 约定：`Bot.modelId` 用 `provider/modelId` 形式（与 pi 的 `provider/model` 一致），
 * 例如 `minimax-cn/MiniMax-M3.1-Flash`。
 */
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import { paths } from "../paths.ts";

export type ResolvedModel = {
  provider: string;
  modelId: string;
  /** pi 的模型对象 */
  model: unknown;
};

let runtimePromise: Promise<ModelRuntime> | undefined;

/** 共享的 ModelRuntime（懒加载）。 */
export function getModelRuntime(): Promise<ModelRuntime> {
  runtimePromise ??= ModelRuntime.create({
    authPath: paths.authFile,
    modelsPath: paths.modelsFile,
    modelsStorePath: paths.modelsStoreFile,
  });
  return runtimePromise;
}

/**
 * 丢掉缓存的运行时（下一个 `getModelRuntime()` 重新读文件）。
 *
 * 生产上不需要：`ModelRuntime.refresh()` 自己会重读 `models.json`，
 * 凭证也是每次请求现解析。测试需要 —— 每个用例换一个临时 `AMICREW_HOME`，
 * 单例会把上一个用例的目录带过来。
 */
export function resetModelRuntime(): void {
  runtimePromise = undefined;
  lastStamp = "";
}

/**
 * 凭证 / 模型目录文件的「指纹」—— 变了说明外部动过（`amicrew auth import`、
 * 手改 auth.json / models.json），运行时的快照该重读了。
 */
function credentialStamp(): string {
  const one = (file: string): string => {
    try {
      const st = fs.statSync(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "-";
    }
  };
  return [one(paths.authFile), one(paths.modelsFile), one(paths.modelsStoreFile)].join("|");
}

let lastStamp = "";
let refreshing: Promise<void> | undefined;

/**
 * 重读凭证与模型目录的快照（不联网）。
 *
 * 什么时候需要：用户刚 `auth import` / 刚在「模型」页存了 key —— 单例持有的是
 * 创建时的快照，不刷新的话 `getProviderAuthStatus` 还是「未配置」，配置好了还得重启。
 */
export async function refreshModelRuntime(): Promise<void> {
  refreshing ??= (async () => {
    const runtime = await getModelRuntime();
    try {
      await runtime.refresh({ allowNetwork: false });
      lastStamp = credentialStamp();
    } catch {
      /* 刷新失败就按旧快照走 */
    } finally {
      refreshing = undefined;
    }
  })();
  return refreshing;
}

/**
 * 凭证 / 模型文件变过就刷新快照（没变什么都不做，只做几次 stat）。
 *
 * 为什么需要：单例持有的是创建时的快照。服务已经在跑的时候用户 `amicrew auth import`
 * 或在终端改了 auth.json —— 不刷的话这个进程里还是「未配置」，配好了也得重启才能对话。
 */
export async function ensureModelRuntimeFresh(): Promise<void> {
  const stamp = credentialStamp();
  if (stamp === lastStamp) return;
  await refreshModelRuntime();
}

/**
 * 解析 `provider/modelId`，且该提供商确实有可用凭证（能真的发请求）。
 *
 * `resolveModel` 只看模型在不在目录里；凭证刚存进去（快照还没刷新）时这里会刷新一次再判。
 */
export async function resolveUsableModel(
  modelRef: string | undefined,
): Promise<ResolvedModel | undefined> {
  if (!modelRef) return undefined;
  await ensureModelRuntimeFresh();
  const resolved = await resolveModel(modelRef);
  if (!resolved) return undefined;
  const runtime = await getModelRuntime();
  return runtime.getProviderAuthStatus(resolved.provider).configured ? resolved : undefined;
}

/**
 * 解析 `provider/modelId`。
 *
 * 解析不出来时返回 undefined —— 调用方应回退到全局默认模型，
 * 而不是让整个 Bot 不可用。
 */
export async function resolveModel(modelRef: string | undefined): Promise<ResolvedModel | undefined> {
  if (!modelRef) return undefined;
  const slash = modelRef.indexOf("/");
  if (slash <= 0 || slash === modelRef.length - 1) return undefined;
  const provider = modelRef.slice(0, slash);
  const modelId = modelRef.slice(slash + 1);
  try {
    const runtime = await getModelRuntime();
    let model = runtime.getModel(provider, modelId);
    if (!model) {
      // 模型目录可能刚被改（从 pi 同步 models-store.json、手工加模型）：
      // 运行时持有的是启动时的快照，重读一次 store 再试，不必等重启。
      // 只针对单个厂商，不联网；刷新失败就按「解析不出来」处理。
      try {
        await runtime.refresh({ allowNetwork: false, providers: [provider] });
      } catch {
        /* ignore */
      }
      model = runtime.getModel(provider, modelId);
    }
    if (!model) return undefined;
    return { provider, modelId, model };
  } catch {
    return undefined;
  }
}

/** 列出当前可用的模型（已启用 + 目录），供 `model.list` 使用。 */
export async function listRuntimeModels(): Promise<
  { provider: string; modelId: string; name: string }[]
> {
  try {
    const runtime = await getModelRuntime();
    const out: { provider: string; modelId: string; name: string }[] = [];
    for (const provider of runtime.getProviders()) {
      for (const model of runtime.getModels(provider.id)) {
        out.push({ provider: provider.id, modelId: model.id, name: model.name });
      }
    }
    return out;
  } catch {
    return [];
  }
}
