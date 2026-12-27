/**
 * 内置技能模板 —— 仓库 `skills/<name>/SKILL.md` 是模板，`~/.amicrew/skills/<name>/` 是落地位置。
 *
 * 为什么走「模板 + 缺失才复制」（照 `prompts/store.ts` 的 `GLOBAL.md` 手法）：
 *   - 技能内容用户可读可改，不能写死在代码里；
 *   - **已存在一律不动** —— 用户改过的版本永远优先，升级不会覆盖人家的调整。
 *
 * 只管全局技能目录：pi 的默认发现路径就是 `<agentDir>/skills/`，且技能过滤走
 * 「启用清单」而不是白名单（见 `skills/service.ts`），所以放进去全 Bot 自动继承。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDir, paths, writeFileAtomic } from "../paths.ts";

/** 仓库根：本文件位于 `<repo>/server/skills/templates.ts`。 */
function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

/** 全局内置技能清单（目录名 = 技能名，落到 `~/.amicrew/skills/<name>/`，全 Bot 继承）。
 *
 * 原来的 `amicrew_dream`（每日记忆整理）已搬进程序 —— 记忆复盘由「当天第一条消息」触发
 * （见 `server/memory/rollover.ts`），不再需要技能，也不再需要专门的定时任务。
 *
 * 只给主 Bot 的技能见 `PRIMARY_SKILLS`（写到 `bots/<主Bot>/skills/`，其他 Bot 看不到）。
 */
export const BUILTIN_SKILLS: readonly string[] = ["amicrew-greet"];

/** 只给主 Bot 的内置技能清单（落到 `~/.amicrew/bots/<主Bot>/skills/<name>/`）。 */
export const PRIMARY_SKILLS: readonly string[] = ["amicrew-selfupdate"];

/** 读仓库里的技能模板；缺失返回 undefined（删掉模板不该让启动失败）。 */
export function skillTemplate(name: string): string | undefined {
  try {
    return fs.readFileSync(path.join(repoRoot(), "skills", name, "SKILL.md"), "utf8");
  } catch {
    return undefined;
  }
}

/** 该技能在 `~/.amicrew/skills/` 下的落地路径。 */
export function globalSkillFile(name: string): string {
  return path.join(paths.globalSkillsDir, name, "SKILL.md");
}

/** 该技能在某个 Bot 专属目录下的落地路径（`~/.amicrew/bots/<botId>/skills/`）。 */
export function botSkillFile(botId: string, name: string): string {
  return path.join(paths.botSkillsDir(botId), name, "SKILL.md");
}

/**
 * 缺失才复制。
 *
 * @returns 本次新建的技能名（用于启动日志；已存在的不在列表里）
 */
export function ensureBuiltinSkills(): string[] {
  const created: string[] = [];
  for (const name of BUILTIN_SKILLS) {
    const target = globalSkillFile(name);
    if (fs.existsSync(target)) continue;
    const template = skillTemplate(name);
    if (template === undefined) continue;
    ensureDir(path.dirname(target));
    writeFileAtomic(target, template);
    created.push(name);
  }
  return created;
}

/**
 * 只给主 Bot 的内置技能：缺失才复制到 `~/.amicrew/bots/<主Bot>/skills/<name>/SKILL.md`。
 *
 * 与全局技能同一手法（模板在仓库 `skills/<name>/SKILL.md`，已存在一律不动）；
 * 区别是落地目录是主 Bot 专属 —— 其他 Bot 的提示词里看不到这条技能。
 *
 * @returns 本次新建的技能名（用于启动日志）
 */
export function ensurePrimarySkills(botId: string): string[] {
  const created: string[] = [];
  for (const name of PRIMARY_SKILLS) {
    const target = botSkillFile(botId, name);
    if (fs.existsSync(target)) continue;
    const template = skillTemplate(name);
    if (template === undefined) continue;
    ensureDir(path.dirname(target));
    writeFileAtomic(target, template);
    created.push(name);
  }
  return created;
}
