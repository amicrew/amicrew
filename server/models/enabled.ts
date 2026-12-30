/**
 * 已启用的模型清单（`settings.json` 的 `modelEnabled`）。
 *
 * 为什么需要：pi 的内置提供商模型目录在代码里，我们**删不掉**其中的模型 ——
 * 想「只留 DeepSeek 的三个模型」，只能自己记一份启用清单。
 *
 * 键名为什么不叫 `enabledModels`：那是 pi 自己的设置（`string[]`，CLI 切模型用的
 * 模式列表），同文件同键会互相踩。
 *
 * 约定：
 *   - 缺省 = 全选（`modelEnabled` 里没有这个提供商，就是全部启用）；
 *   - 自定义端点**不**走这里 —— 它的清单就是 `models.json` 的 `models` 数组，
 *     改数组即改清单（见 `setEnabledModels`）。
 */
import { paths, readJsonFile, writeJsonFile } from "../paths.ts";

export type EnabledModelsMap = Record<string, string[]>;

const SETTINGS_KEY = "modelEnabled";

function asMap(value: unknown): EnabledModelsMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: EnabledModelsMap = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(v)) continue;
    const ids = v.filter((x): x is string => typeof x === "string" && x !== "");
    if (ids.length > 0) out[k] = ids;
  }
  return out;
}

/** 读启用清单（读不到 / 格式不对 → 空对象 = 全部启用）。 */
export function readEnabledModels(): EnabledModelsMap {
  let raw: Record<string, unknown> | undefined;
  try {
    raw = readJsonFile<Record<string, unknown>>(paths.settingsFile);
  } catch {
    return {};
  }
  return asMap(raw?.[SETTINGS_KEY]);
}

/** 某个模型是不是启用状态。`map` 由调用方读一次传进来，避免逐模型读文件。 */
export function isModelEnabled(providerId: string, modelId: string, map: EnabledModelsMap): boolean {
  const list = map[providerId];
  if (!list) return true;
  return list.includes(modelId);
}

/**
 * 写某个提供商的启用清单。
 *
 * `undefined` / 空数组 = 删掉这一项（回到「全选」）—— 与「全选不留痕」一致，
 * 免得 settings.json 里堆一份和缺省一模一样的数组。
 */
export function writeEnabledModels(providerId: string, modelIds: string[] | undefined): void {
  let raw: Record<string, unknown> = {};
  try {
    raw = readJsonFile<Record<string, unknown>>(paths.settingsFile) ?? {};
  } catch {
    raw = {};
  }
  const current = asMap(raw[SETTINGS_KEY]);
  const ids = [...new Set(modelIds ?? [])].filter(Boolean);
  if (ids.length === 0) delete current[providerId];
  else current[providerId] = ids;

  if (Object.keys(current).length === 0) delete raw[SETTINGS_KEY];
  else raw[SETTINGS_KEY] = current;
  writeJsonFile(paths.settingsFile, raw);
}
