/**
 * 技能市场来源记录 —— `~/.amicrew/skills-market.json`。
 *
 * 记的是「这个本地技能是从市场哪个源装来的」，
 * 用来做两件事：
 *   - 页面显示「已安装」并给出卸载入口
 *   - 重新安装时知道该覆盖哪个目录（而不是被 id 冲突挡住）
 *
 * 单独存，不塞进 `skills.json`（那是**启停**状态）——
 * 一个是「从哪来」，一个是「开不开」，两码事。
 */
import { paths, readJsonFile, writeJsonFile } from "../paths.ts";

/** 一个已安装技能的来源记录。 */
export type MarketSource = {
  /** 市场里的 owner（如 `@anthropics`）。 */
  owner: string;
  /** 市场里的名字。 */
  name: string;
  /** 来源仓库分支（ModelScope 侧恒为 master）。 */
  revision: string;
  /** 原始地址（GitHub 同步来的技能会有）。 */
  sourceUrl?: string;
  /** 安装时间（epoch ms）。 */
  installedAt: number;
  /** 装了多少个文件。 */
  fileCount: number;
};

export type MarketStateFile = {
  version: 1;
  /** 本地技能 id → 来源记录。 */
  installed: Record<string, MarketSource>;
};

const EMPTY: MarketStateFile = { version: 1, installed: {} };

/** 读来源记录；文件缺失 / 损坏 → 空。 */
export function readMarketState(): MarketStateFile {
  let raw: unknown;
  try {
    raw = readJsonFile<unknown>(paths.skillsMarketFile());
  } catch {
    return { ...EMPTY, installed: {} };
  }
  if (!raw || typeof raw !== "object") return { ...EMPTY, installed: {} };
  const installed = (raw as { installed?: unknown }).installed;
  if (!installed || typeof installed !== "object") return { ...EMPTY, installed: {} };
  const out: Record<string, MarketSource> = {};
  for (const [id, v] of Object.entries(installed as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const s = v as Partial<MarketSource>;
    if (typeof s.owner !== "string" || typeof s.name !== "string") continue;
    out[id] = {
      owner: s.owner,
      name: s.name,
      revision: typeof s.revision === "string" ? s.revision : "master",
      ...(typeof s.sourceUrl === "string" ? { sourceUrl: s.sourceUrl } : {}),
      installedAt: typeof s.installedAt === "number" ? s.installedAt : Date.now(),
      fileCount: typeof s.fileCount === "number" ? s.fileCount : 0,
    };
  }
  return { version: 1, installed: out };
}

/** 写来源记录（原子写）。 */
export function writeMarketState(file: MarketStateFile): void {
  writeJsonFile(paths.skillsMarketFile(), file);
}

/** 记一条安装来源。 */
export function recordMarketSource(id: string, source: MarketSource): MarketStateFile {
  const state = readMarketState();
  state.installed[id] = source;
  writeMarketState(state);
  return state;
}

/** 删一条安装来源（卸载时）。 */
export function forgetMarketSource(id: string): MarketStateFile {
  const state = readMarketState();
  delete state.installed[id];
  writeMarketState(state);
  return state;
}

/** 某个市场源（owner/name）对应的本地 id；没装过 → undefined。 */
export function findInstalledId(state: MarketStateFile, owner: string, name: string): string | undefined {
  for (const [id, s] of Object.entries(state.installed)) {
    if (s.owner === owner && s.name === name) return id;
  }
  return undefined;
}
