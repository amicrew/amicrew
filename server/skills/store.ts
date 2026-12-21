/**
 * 技能启停状态 —— `~/.amicrew/skills.json`。
 *
 * 为什么单独存：技能文件（`SKILL.md`）是**用户手写的内容**，
 * 工具只该读它；启停是「运行配置」，两者分开，改启停不会碰用户文件。
 *
 * 格式：
 * ```json
 * {
 *   "version": 1,
 *   "disabled": {
 *     "*": ["pdf-tools"],
 *     "bot_chief": ["excel-tools"]
 *   }
 * }
 * ```
 * - `"*"` = 对**所有** Bot 全局禁用
 * - `<botId>` = 该 Bot 额外禁用（在全局禁用的基础上再禁）
 *
 * 默认：**全部启用**（不写就是不禁用）。
 * 用「禁用清单」而不是「启用清单」—— 因为默认状态是「能用」，
 * 用户装完技能就该能用，不必再去勾一遍。
 */
import { paths, readJsonFile, writeJsonFile } from "../paths.ts";

/** 启停状态文件格式。 */
export type SkillStateFile = {
  version: 1;
  /** botId（或 "*"）→ 被禁用的技能 id 列表。 */
  disabled: Record<string, string[]>;
};

/** 读启停状态；文件缺失 / 损坏 → 空状态（全部启用）。 */
export function readSkillState(): SkillStateFile {
  let raw: unknown;
  try {
    raw = readJsonFile<unknown>(paths.skillsStateFile());
  } catch {
    return { version: 1, disabled: {} };
  }
  if (!raw || typeof raw !== "object") return { version: 1, disabled: {} };
  const disabled = (raw as { disabled?: unknown }).disabled;
  if (!disabled || typeof disabled !== "object") return { version: 1, disabled: {} };
  const out: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(disabled as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    const ids = value.filter((v): v is string => typeof v === "string");
    if (ids.length > 0) out[key] = ids;
  }
  return { version: 1, disabled: out };
}

/** 写启停状态（原子写）。 */
export function writeSkillState(file: SkillStateFile): void {
  writeJsonFile(paths.skillsStateFile(), file);
}

/** 某 Bot 是否禁用了这个技能 id（全局 "*" 也算）。 */
export function isSkillDisabled(state: SkillStateFile, skillId: string, botId?: string): boolean {
  const global = state.disabled["*"];
  if (global?.includes(skillId)) return true;
  if (!botId) return false;
  return state.disabled[botId]?.includes(skillId) ?? false;
}

/**
 * 设置某 Bot 对某技能的启停。
 *
 * `botId` 缺省（或 `"*"`）→ 全局禁用（对所有 Bot 生效）。
 */
export function setSkillDisabled(
  state: SkillStateFile,
  skillId: string,
  botId: string | undefined,
  disabled: boolean,
): SkillStateFile {
  const key = botId && botId !== "*" ? botId : "*";
  const current = new Set(state.disabled[key] ?? []);
  if (disabled) current.add(skillId);
  else current.delete(skillId);
  const next: SkillStateFile = {
    version: 1,
    disabled: { ...state.disabled },
  };
  if (current.size > 0) next.disabled[key] = [...current].sort();
  else delete next.disabled[key];
  return next;
}
