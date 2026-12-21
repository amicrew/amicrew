/**
 * 主 Bot id 迁移：`amy` → `bot_chief`（启动时跑一次，幂等）。
 *
 * 为什么需要：主 Bot 的默认工作目录是 `bots/<id>/workspace`，要让新装落在
 * `bots/bot_chief/workspace`，主 Bot 的 id 就得跟着改。可老安装（v0.1.x）已经用
 * `amy` 攒了会话、记忆、渠道凭证 —— 只改常量的话，这些数据会原地失联。
 *
 * 口径：
 *   - **幂等**：每一步都比过内容才落盘，跑第二遍什么都不写。
 *   - 只动「主 Bot 自己的目录 + 明确存了 bot id 的那几个文件」。
 *   - **会话记录不改**（`sessions/*.jsonl`）：那是历史，而且读会话只按目录名找
 *     文件、不按条目里的 botId 过滤（见 `storage/index.ts`），留着旧 id 不影响功能。
 *   - 新旧目录**同时存在**就什么都不做：这是人为改过的现场，猜不出用户想要哪个。
 *
 * 改写的文件（值恰好等于旧 id、且挂在 id 类字段下才会改；自由文本一律不碰）：
 *   - `bots/<主Bot>/bot.json`（id + workspace_path）
 *   - 每个 Bot 目录下的 `cron.json` / `tasks.json` / `cron_runs.jsonl` /
 *     `bot_dispatches.jsonl`（别的 Bot 的派发记录里也可能指向主 Bot）
 *   - `skills.json`（按 botId 分键的禁用清单）
 *   - `state/pending-queue.json`、`state/restart-recovery.json`、`state/pending-restart.json`
 */
import fs from "node:fs";
import path from "node:path";
import { agentDir, paths, writeFileAtomic, writeJsonFile } from "../paths.ts";
import { PRIMARY_BOT_ID } from "./registry.ts";

/** v0.1.x 的主 Bot id。 */
export const LEGACY_PRIMARY_BOT_ID = "amy";

/** 存 bot id 的字段名（落盘 snake_case + 运行时快照 camelCase）。 */
const ID_KEYS = new Set([
  "bot_id",
  "botId",
  "requester_bot_id",
  "target_bot_id",
  "requesterBotId",
  "targetBotId",
]);

export type PrimaryIdMigration = {
  /** 目录改名是否真的发生了。 */
  renamed: boolean;
  /** 内容被改写的文件（相对 agentDir，给人看的）。 */
  rewritten: string[];
  /** 有值 = 什么都没动，原因在这。 */
  skipped?: string;
};

/** 缺失 / 损坏都当没有 —— 迁移不该替正常读路径去处理坏文件。 */
function readJsonSafe<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/**
 * 深度遍历：挂在 id 类字段下、值恰好等于旧 id 的字符串换成新 id。
 *
 * 只认「字段名 + 值全等」这一种组合 —— 提示词、摘要、错误信息里出现 "amy"
 * 一律不动（那是用户/模型写的文本，不是引用）。
 */
function rewriteIds(value: unknown): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const r = rewriteIds(item);
      if (r.changed) changed = true;
      return r.value;
    });
    return changed ? { value: next, changed } : { value, changed: false };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (ID_KEYS.has(key) && item === LEGACY_PRIMARY_BOT_ID) {
        next[key] = PRIMARY_BOT_ID;
        changed = true;
        continue;
      }
      const r = rewriteIds(item);
      if (r.changed) changed = true;
      next[key] = r.value;
    }
    return changed ? { value: next, changed } : { value, changed: false };
  }
  return { value, changed: false };
}

function rel(file: string): string {
  return path.relative(agentDir(), file) || file;
}

function rewriteJsonFile(file: string, out: PrimaryIdMigration): void {
  const raw = readJsonSafe<unknown>(file);
  if (raw === undefined) return;
  const r = rewriteIds(raw);
  if (!r.changed) return;
  writeJsonFile(file, r.value);
  out.rewritten.push(rel(file));
}

/**
 * JSONL：逐行处理，**只重写变了的行**，其余原样保留。
 *
 * 坏行（不是合法 JSON）原样留着 —— 流水文件宁可留个坏行，也不能因为迁移丢历史。
 */
function rewriteJsonlFile(file: string, out: PrimaryIdMigration): void {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  let changed = false;
  const lines = raw.split("\n").map((line) => {
    if (!line.trim()) return line;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return line;
    }
    const r = rewriteIds(parsed);
    if (!r.changed) return line;
    changed = true;
    return JSON.stringify(r.value);
  });
  if (!changed) return;
  writeFileAtomic(file, lines.join("\n"));
  out.rewritten.push(rel(file));
}

/** p 是否就是 dir、或在 dir 里面（Windows 不分大小写）。 */
function isUnder(p: string, dir: string): boolean {
  const np = path.resolve(p);
  const nd = path.resolve(dir);
  const a = process.platform === "win32" ? np.toLowerCase() : np;
  const b = process.platform === "win32" ? nd.toLowerCase() : nd;
  return a === b || a.startsWith(b + path.sep);
}

/** 把「dir 里面的路径」搬到另一个目录下（调用方保证 isUnder 成立）。 */
function rewriteUnder(p: string, from: string, to: string): string {
  const rest = path.resolve(p).slice(path.resolve(from).length).replace(/^[\\/]+/, "");
  return rest ? path.join(to, rest) : to;
}

/**
 * `bot.json`：id 改成新 id；工作目录跟着搬。
 *
 * 工作目录只在两种情况下动：空的（补默认），或指在旧 Bot 目录里面（整体搬过去）。
 * 用户自己填的目录（比如 `D:\work`）**不碰** —— 迁移不该替人改配置。
 */
function fixBotConfig(out: PrimaryIdMigration): void {
  const file = paths.botConfigFile(PRIMARY_BOT_ID);
  const cfg = readJsonSafe<Record<string, unknown>>(file);
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return;

  let changed = false;
  if (cfg.id !== PRIMARY_BOT_ID) {
    cfg.id = PRIMARY_BOT_ID;
    changed = true;
  }

  const legacyDir = paths.botDir(LEGACY_PRIMARY_BOT_ID);
  const newDir = paths.botDir(PRIMARY_BOT_ID);
  const ws = typeof cfg.workspace_path === "string" ? cfg.workspace_path : "";
  if (!ws.trim()) {
    cfg.workspace_path = paths.botWorkspaceDir(PRIMARY_BOT_ID);
    changed = true;
  } else if (isUnder(ws, legacyDir)) {
    const next = rewriteUnder(ws, legacyDir, newDir);
    if (next !== ws) {
      cfg.workspace_path = next;
      changed = true;
    }
  }

  if (!changed) return;
  writeJsonFile(file, cfg);
  out.rewritten.push(rel(file));
}

/** `skills.json`：`disabled` 是按 botId 分键的字典 —— 旧键并到新键上。 */
function fixSkillState(out: PrimaryIdMigration): void {
  const file = paths.skillsStateFile();
  const state = readJsonSafe<{ disabled?: Record<string, unknown> }>(file);
  const disabled = state?.disabled;
  if (!disabled || typeof disabled !== "object" || Array.isArray(disabled)) return;
  if (!(LEGACY_PRIMARY_BOT_ID in disabled)) return;

  const next: Record<string, unknown> = { ...disabled };
  const legacy = next[LEGACY_PRIMARY_BOT_ID];
  delete next[LEGACY_PRIMARY_BOT_ID];
  const current = next[PRIMARY_BOT_ID];
  if (current === undefined) {
    next[PRIMARY_BOT_ID] = legacy;
  } else if (Array.isArray(current) && Array.isArray(legacy)) {
    next[PRIMARY_BOT_ID] = [...new Set([...current, ...legacy])];
  }
  writeJsonFile(file, { ...state, disabled: next });
  out.rewritten.push(rel(file));
}

/** 所有 Bot 目录名（没有 bots/ 目录 = 空）。 */
function botDirNames(): string[] {
  try {
    return fs
      .readdirSync(paths.botsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/**
 * 执行迁移。返回发生了什么（给启动日志用）。
 *
 * 全新安装 / 已经迁过的安装：什么都不写，直接返回空结果。
 */
export function migratePrimaryBotId(): PrimaryIdMigration {
  const out: PrimaryIdMigration = { renamed: false, rewritten: [] };
  const legacyDir = paths.botDir(LEGACY_PRIMARY_BOT_ID);
  const newDir = paths.botDir(PRIMARY_BOT_ID);

  if (fs.existsSync(legacyDir)) {
    if (fs.existsSync(newDir)) {
      out.skipped = `bots/${LEGACY_PRIMARY_BOT_ID} 与 bots/${PRIMARY_BOT_ID} 同时存在，未自动迁移（需人工处理）`;
      return out;
    }
    fs.renameSync(legacyDir, newDir);
    out.renamed = true;
  }

  // 走到这里：新目录要么本来就在（已迁移 / 全新安装），要么刚改名过来。
  // 统一再过一遍「修正」—— 半途崩过一次的现场也能被这一遍修好。
  fixBotConfig(out);
  for (const botId of botDirNames()) {
    rewriteJsonFile(paths.cronConfigFile(botId), out);
    rewriteJsonFile(paths.botTasksFile(botId), out);
    rewriteJsonlFile(paths.cronRunsFile(botId), out);
    rewriteJsonlFile(paths.botDispatchesFile(botId), out);
  }
  fixSkillState(out);
  rewriteJsonFile(paths.pendingQueueFile, out);
  rewriteJsonFile(paths.recoveryFile, out);
  rewriteJsonFile(paths.pendingRestartFile, out);

  return out;
}
