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
