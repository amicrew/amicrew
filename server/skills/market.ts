/**
 * 技能市场 —— ModelScope 技能市场（`modelscope.cn/skills`）。
 *
 * 只对接 ModelScope 一家：接口简单、可匿名访问、不需要账号。
 *
 * 用到的接口（全部实测可用，匿名 200）：
 *
 * | 用途     | 方法 | 路径 |
 * |----------|------|------|
 * | 搜索列表 | PUT  | `/api/v1/dolphin/skills` |
 * | 详情     | GET  | `/api/v1/skills/{owner}/{name}` |
 * | 文件树   | GET  | `/api/v1/skills/{owner}/{name}/repo/files?Revision=master[&Root=dir]` |
 * | 文件内容 | GET  | `/skills/{owner}/{name}/resolve/master/{path}` |
 * | 分类目录 | GET  | `/api/v1/catalogues?Business=skills` |
 *
 * 两个坑（都踩过）：
 *
 * 1. **列表是 PUT 不是 GET**，且请求体字段名首字母大写（`PageSize`/`Query`…）。
 *    `WithTopCollection` 还会**改变响应结构**：
 *    `true` → `Data.SkillCollection`（元素是 `{Skill,Type}` 包装），
 *    `false` → `Data.SkillList`（元素就是技能本体）。这里固定用 `false`。
 * 2. **owner 可能是 `@anthropics` 这种带 @ 的**（GitHub 同步来的技能），
 *    URL 里要编码成 `%40anthropics`；分支恒为 `master`（ModelScope 侧统一过）。
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir, paths } from "../paths.ts";
import {
  findInstalledId,
  forgetMarketSource,
  readMarketState,
  recordMarketSource,
} from "./marketStore.ts";

/** 市场默认站点。 */
const DEFAULT_BASE = "https://modelscope.cn";

/** 单个技能的安装体积上限（防止装个巨型仓库把磁盘塞满）。 */
const MAX_FILES = 200;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
/** 单文件上限。 */
const MAX_FILE_BYTES = 8 * 1024 * 1024;

/** 市场里的一个技能（列表项）。 */
export type MarketSkill = {
  owner: string;
  name: string;
  /** frontmatter 里的展示名（可能为空）。 */
  displayName: string;
  description: string;
  downloads: number;
  likes: number;
  /** 一级分类（CatalogID）。 */
  category?: string;
  /** 一级分类中文名。 */
  categoryName?: string;
  /** 来源：ModelScope / github 等。 */
  source: string;
  sourceUrl?: string;
  /** 最后更新时间（epoch 秒）。 */
  updatedAt?: number;
  /** 已安装到本地时的本地技能 id。 */
  installedId?: string;
};

/** 搜索结果。 */
export type MarketSearchResult = {
  total: number;
  items: MarketSkill[];
};

/** 市场技能的详情（含文件清单）。 */
export type MarketSkillDetail = MarketSkill & {
  /** 仓库里的全部文件（相对路径）。 */
  files: string[];
};

export type SkillMarketOptions = {
  /** 站点根地址（测试可指向本地 mock）。 */
  baseUrl?: string;
  /** 注入的 fetch（测试用）。 */
  fetchImpl?: typeof fetch;
  /** 安装作用域：全局或某个 Bot。 */
  scope?: "global" | "bot";
};

/** 市场里的一条原始记录（后端字段名很杂，只取用得上的）。 */
type RawSkill = {
  Path?: string;
  Name?: string;
  DisplayName?: string;
  NickName?: string;
  Description?: string;
  DownloadCount?: number;
  Likes?: number;
  Source?: string;
  SourceURL?: string;
  GmtModify?: number;
  L1?: { CatalogID?: string; ChineseName?: string } | null;
};

type ApiEnvelope<T> = {
  Code?: number;
  Success?: boolean;
  Message?: string;
  Data?: T;
};

export class SkillMarket {
  #base: string;
  #fetch: typeof fetch;

  constructor(opts: SkillMarketOptions = {}) {
    this.#base = (opts.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
    this.#fetch = opts.fetchImpl ?? fetch;
  }

  // ── HTTP ────────────────────────────────────────────────────────────────

  async #json<T>(pathname: string, init?: RequestInit): Promise<T> {
    const res = await this.#fetch(`${this.#base}${pathname}`, init);
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`ModelScope 返回了非 JSON 内容（HTTP ${res.status}）：${text.slice(0, 120)}`);
    }
    const env = body as ApiEnvelope<T>;
    if (!res.ok || env.Success === false) {
      throw new Error(
        `ModelScope 接口失败（HTTP ${res.status}）：${env.Message ?? text.slice(0, 160)}`,
      );
    }
    return (env.Data ?? ({} as T)) as T;
  }

  // ── 查询 ────────────────────────────────────────────────────────────────

  /**
   * 搜索技能。
   *
   * @param query  关键词（空 = 全部）
   * @param page   页码，从 1 开始
   * @param size   每页条数
   * @param category 一级分类 CatalogID（可选）
   */
  async search(opts: {
    query?: string;
    page?: number;
    size?: number;
    category?: string;
  } = {}): Promise<MarketSearchResult> {
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const size = Math.min(60, Math.max(1, Math.floor(opts.size ?? 24)));
    const criterion: unknown[] = [];
    if (opts.category) {
      criterion.push({
        Category: "L1",
        Predicate: "contains",
        StringValues: [opts.category],
      });
    }
    const body = {
      PageSize: size,
      PageNumber: page,
      Query: opts.query?.trim() ?? "",
      Sort: "Default",
      Criterion: criterion,
      // 固定 false —— 响应结构更简单（Data.SkillList）。
      WithTopCollection: false,
    };
    const data = await this.#json<{ SkillList?: RawSkill[]; TotalCount?: number }>(
      "/api/v1/dolphin/skills",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    const state = readMarketState();
    const items = (data.SkillList ?? []).map((raw) => this.#toEntry(raw, state));
    return { total: data.TotalCount ?? items.length, items };
  }

  /** 分类目录（一级分类列表）。 */
  async categories(): Promise<{ id: string; name: string }[]> {
    const data = await this.#json<{
      Catalogues?: { CatalogID?: string; ChineseName?: string; Name?: string }[];
    }>("/api/v1/catalogues?Business=skills");
    const out: { id: string; name: string }[] = [];
    for (const c of data.Catalogues ?? []) {
      if (!c.CatalogID) continue;
      out.push({ id: c.CatalogID, name: c.ChineseName ?? c.Name ?? c.CatalogID });
    }
    return out;
  }

  /** 技能详情（含文件清单）。 */
  async detail(owner: string, name: string): Promise<MarketSkillDetail> {
    const raw = await this.#json<RawSkill>(
      `/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
    );
    const state = readMarketState();
    const entry = this.#toEntry(raw, state);
    const files = await this.#listFiles(owner, name);
    return { ...entry, files };
  }

  // ── 安装 ────────────────────────────────────────────────────────────────

  /**
   * 从市场安装一个技能。
   *
   * 装到 `~/.amicrew/skills/<id>/`（全局）或 `~/.amicrew/bots/<botId>/skills/<id>/`。
   * 目录名 = 技能名的 slug；与已有本地技能冲突时，
   * 若那是**同一个源的旧版本** → 直接覆盖（= 更新）；
   * 否则换个名字（`name-owner`），绝不覆盖用户自己写的技能。
   */
  async install(
    owner: string,
    name: string,
    opts: { scope?: "global" | "bot"; botId?: string } = {},
  ): Promise<{ id: string; dir: string; files: string[]; sourceUrl?: string }> {
    const scope = opts.scope ?? "global";
    const root = scope === "bot" ? paths.botSkillsDir(opts.botId ?? "") : paths.globalSkillsDir;
    if (scope === "bot" && !opts.botId) {
      throw new Error("安装到 Bot 作用域时必须提供 botId");
    }

    const state = readMarketState();
    const existingId = findInstalledId(state, owner, name);
    const base = slugify(name);
    let id = base;
    if (!existingId) {
      // 目录已被占用（用户自己写的技能）→ 换一个名字，不覆盖。
      if (fs.existsSync(path.join(root, id)) || fs.existsSync(path.join(paths.globalSkillsDir, id))) {
        id = `${base}-${slugify(owner.replace(/^@/, "")) || "market"}`;
      }
    } else {
      id = existingId;
    }

    const files = await this.#listFiles(owner, name);
    if (files.length === 0) {
      throw new Error(`技能 ${owner}/${name} 没有任何文件`);
    }
    if (files.length > MAX_FILES) {
      throw new Error(`技能文件过多（${files.length} 个，上限 ${MAX_FILES}）`);
    }

    const dir = path.join(root, id);
    // 先装到临时目录，成功后再整体替换 —— 装一半失败不会留下半个技能。
    const tmp = `${dir}.installing`;
    fs.rmSync(tmp, { recursive: true, force: true });
    ensureDir(tmp);
    let total = 0;
    const written: string[] = [];
    try {
      for (const rel of files) {
        const content = await this.#fetchFile(owner, name, rel);
        total += content.byteLength;
        if (total > MAX_TOTAL_BYTES) {
          throw new Error(`技能体积超出上限（${MAX_TOTAL_BYTES / 1024 / 1024} MB）`);
        }
        const dest = path.join(tmp, rel);
        ensureDir(path.dirname(dest));
        // 装在临时目录里、最后整体 rename，所以单文件不需要原子写；
        // 直接写二进制 —— 技能里可能有图片等二进制资源。
        fs.writeFileSync(dest, content);
        written.push(rel);
      }
    } catch (err) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw err;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);

    const detail = await this.#detailSafe(owner, name);
    recordMarketSource(id, {
      owner,
      name,
      revision: "master",
      ...(detail?.sourceUrl ? { sourceUrl: detail.sourceUrl } : {}),
      installedAt: Date.now(),
      fileCount: written.length,
    });
    return {
      id,
      dir,
      files: written,
      ...(detail?.sourceUrl ? { sourceUrl: detail.sourceUrl } : {}),
    };
  }

  /** 详情取不到就算了（不影响安装结果）。 */
  async #detailSafe(owner: string, name: string): Promise<MarketSkillDetail | undefined> {
    try {
      return await this.detail(owner, name);
    } catch {
      return undefined;
    }
  }

  /**
   * 卸载（删除本地技能目录 + 清掉来源记录）。
   *
   * 只删**从市场装来的**技能 —— 用户自己写的技能没有来源记录，
   * 页面上的「删除」按钮走的是 skill.delete（另一条路）。
   */
  uninstall(
    id: string,
    opts: { scope?: "global" | "bot"; botId?: string } = {},
  ): { ok: boolean; dir?: string } {
    const scope = opts.scope ?? "global";
    const root = scope === "bot" ? paths.botSkillsDir(opts.botId ?? "") : paths.globalSkillsDir;
    const dir = path.join(root, id);
    if (!fs.existsSync(dir)) return { ok: false };
    fs.rmSync(dir, { recursive: true, force: true });
    forgetMarketSource(id);
    return { ok: true, dir };
  }

  // ── 内部 ────────────────────────────────────────────────────────────────

  #toEntry(raw: RawSkill, state: ReturnType<typeof readMarketState>): MarketSkill {
    const owner = raw.Path ?? "";
    const name = raw.Name ?? "";
    const installedId = findInstalledId(state, owner, name);
    return {
      owner,
      name,
      displayName: raw.DisplayName || raw.NickName || "",
      description: raw.Description ?? "",
      downloads: raw.DownloadCount ?? 0,
      likes: raw.Likes ?? 0,
      ...(raw.L1?.CatalogID ? { category: raw.L1.CatalogID } : {}),
      ...(raw.L1?.ChineseName ? { categoryName: raw.L1.ChineseName } : {}),
      source: raw.Source ?? "",
      ...(raw.SourceURL ? { sourceUrl: raw.SourceURL } : {}),
      ...(typeof raw.GmtModify === "number" ? { updatedAt: raw.GmtModify } : {}),
      ...(installedId ? { installedId } : {}),
    };
  }

  /** 递归列出仓库里的所有文件（相对路径）。 */
  async #listFiles(owner: string, name: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (root: string): Promise<void> => {
      const q = root
        ? `?Revision=master&Root=${encodeURIComponent(root)}`
        : "?Revision=master";
      const data = await this.#json<{
        Files?: { Type?: string; Path?: string; Size?: number }[];
      }>(`/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/repo/files${q}`);
      for (const f of data.Files ?? []) {
        if (!f.Path) continue;
        if (f.Type === "tree") {
          await walk(f.Path);
        } else if (f.Type === "blob") {
          if (f.Path === "SKILL.md" || out.length < MAX_FILES) out.push(f.Path);
        }
      }
    };
    await walk("");
    return out;
  }

  /** 下载一个文件的内容。 */
  async #fetchFile(owner: string, name: string, rel: string): Promise<Buffer> {
    if (rel.includes("..")) throw new Error(`非法路径：${rel}`);
    const encoded = rel.split("/").map(encodeURIComponent).join("/");
    const url = `${this.#base}/skills/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/resolve/master/${encoded}`;
    const res = await this.#fetch(url);
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw new Error(`下载 ${rel} 失败（HTTP ${res.status}）${t.slice(0, 100)}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > MAX_FILE_BYTES) {
      throw new Error(`文件 ${rel} 超出单文件上限`);
    }
    return buf;
  }
}

/** 名字 → 目录名（小写字母 / 数字 / 连字符，Agent Skills 规范）。 */
export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || "skill";
}
