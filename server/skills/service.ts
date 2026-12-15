/**
 * 技能服务 —— 列出 / 读取 / 新建 / 修改 / 删除技能，以及按 Bot 启停。
 *
 * **发现逻辑直接用 pi 的**（`loadSkillsFromDir`）——
 * 自己再写一套扫描 + frontmatter 解析，迟早和 pi 的判定不一致
 * （pi 对「缺 description」直接不加载、对独立 `.md` 也有特殊规则）。
 * 这里只做 amicrew 需要的那一层：把 pi 的发现结果映射成 amicrew 的条目，
 * 并叠加 amicrew 自己的「启停」语义。
 *
 * 作用域与优先级：
 *   - 全局 `~/.amicrew/skills/` —— 所有 Bot 可见（pi 也会自动发现这个目录）
 *   - Bot 专属 `~/.amicrew/bots/<botId>/skills/` —— 只有该 Bot 可见
 *   - **同 id 时 Bot 专属覆盖全局**（amicrew 的继承模型：Bot 级配置优先）
 */
import fs from "node:fs";
import path from "node:path";
import { loadSkillsFromDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type { ResourceDiagnostic, Skill as PiSkill } from "@earendil-works/pi-coding-agent";
import { ensureDir, paths, writeFileAtomic } from "../paths.ts";
import {
  isSkillDisabled,
  readSkillState,
  setSkillDisabled,
  writeSkillState,
  type SkillStateFile,
} from "./store.ts";
import { forgetMarketSource } from "./marketStore.ts";
import type { SkillDetail, SkillEntry, SkillScope } from "./types.ts";

/**
 * 技能 id 规则：小写字母 / 数字 / 下划线 / 连字符，首字符不能是分隔符。
 *
 * Agent Skills 规范只要求小写字母 / 数字 / 连字符，下划线是放宽项：内置技能
 * （`amicrew_dream`、`amicrew_greet`）用的就是下划线，用连字符会让技能名和代码里的
 * 既定名字对不上；pi 本身也不校验 name 的字符集，只要求与目录名一致即可移植。
 */
const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;

export type SkillServiceOptions = {
  /** agentDir 根（默认 `~/.amicrew`）。 */
  agentDir?: string;
};

export class SkillService {
  /** 读启停状态的钩子（测试可替换）。 */
  #readState: () => SkillStateFile = readSkillState;

  constructor(_opts: SkillServiceOptions = {}) {
    // 目前只有一种布局（相对 paths），保留参数是为了将来支持自定义根目录。
  }

  /** 替换状态读取（测试用）。 */
  setStateReader(fn: () => SkillStateFile): void {
    this.#readState = fn;
  }

  // ── 发现 ────────────────────────────────────────────────────────────────

  /**
   * 扫描一个目录里的技能。
   *
   * 用 pi 的 loader，但把 id 换成**目录名**（独立 `.md` 则是文件名）——
   * frontmatter 的 name 可以随便改，id 得稳定（启停状态按 id 记）。
   */
  #scan(dir: string, scope: SkillScope, botId?: string): SkillEntry[] {
    if (!fs.existsSync(dir)) return [];
    const { skills, diagnostics } = loadSkillsFromDir({
      dir,
      source: scope === "global" ? "user" : "path",
    });
    const out: SkillEntry[] = [];
    const seen = new Set<string>();
    for (const s of skills) {
      const id = skillIdOf(s.filePath);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        name: s.name,
        description: s.description,
        scope,
        ...(botId ? { botId } : {}),
        filePath: path.resolve(s.filePath),
        baseDir: path.resolve(s.baseDir),
        disableModelInvocation: s.disableModelInvocation,
        enabled: true,
      });
    }
    // 诊断（缺 description 等）→ 变成「有问题的条目」，让用户看得见。
    for (const d of diagnostics) {
      if (!d.path) continue;
      const id = skillIdOf(d.path);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        name: id,
        description: "",
        scope,
        ...(botId ? { botId } : {}),
        filePath: path.resolve(d.path),
        baseDir: path.resolve(path.dirname(d.path)),
        disableModelInvocation: false,
        enabled: true,
        error: d.message,
      });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  /** 全局技能条目。 */
  #globalEntries(): SkillEntry[] {
    return this.#scan(paths.globalSkillsDir, "global");
  }

  /** 某 Bot 的专属技能条目。 */
  #botEntries(botId: string): SkillEntry[] {
    return this.#scan(paths.botSkillsDir(botId), "bot", botId);
  }

  /**
   * 列出技能。
   *
   * - 传 `botId` → 该 Bot **可见**的技能（全局 + 该 Bot 专属，同 id 专属优先），
   *   并带上对该 Bot 的启停状态。
   * - 不传 `botId` → 全部技能（全局 + 每个 Bot 的专属），用于全局管理页。
   */
  list(opts: { botId?: string } = {}): SkillEntry[] {
    const state = this.#readState();
    if (opts.botId) {
      const merged = new Map<string, SkillEntry>();
      for (const e of this.#globalEntries()) merged.set(e.id, e);
      for (const e of this.#botEntries(opts.botId)) merged.set(e.id, e);
      return [...merged.values()]
        .map((e) => ({ ...e, enabled: !isSkillDisabled(state, e.id, opts.botId) }))
        .sort((a, b) => a.id.localeCompare(b.id));
    }
    const all: SkillEntry[] = [];
    const seen = new Set<string>();
    for (const e of this.#globalEntries()) {
      all.push(e);
      seen.add(`${e.scope}:${e.id}`);
    }
    let botsDir: string[] = [];
    try {
      botsDir = fs.readdirSync(paths.botsDir);
    } catch {
      botsDir = [];
    }
    for (const botId of botsDir) {
      for (const e of this.#botEntries(botId)) {
        const key = `${e.scope}:${e.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        all.push(e);
      }
    }
    return all.map((e) => ({
      ...e,
      enabled: !isSkillDisabled(state, e.id, e.scope === "bot" ? e.botId : undefined),
    }));
  }

  /** 找单个技能条目（同 id 时 Bot 专属优先）。 */
  get(id: string, opts: { botId?: string } = {}): SkillEntry | undefined {
    return this.list(opts).find((e) => e.id === id);
  }

  /** 读技能全文（含 frontmatter）。 */
  read(id: string, opts: { botId?: string } = {}): SkillDetail | undefined {
    const entry = this.get(id, opts);
    if (!entry) return undefined;
    let content = "";
    try {
      content = fs.readFileSync(entry.filePath, "utf8");
    } catch {
      content = "";
    }
    return { ...entry, content, body: readFrontmatter(content).body };
  }

  // ── 写入 ────────────────────────────────────────────────────────────────

  /** 技能所在目录：全局或某 Bot 的专属目录。 */
  #dirFor(opts: { botId?: string }): string {
    return opts.botId ? paths.botSkillsDir(opts.botId) : paths.globalSkillsDir;
  }

  /**
   * 新建 / 更新一个技能。
   *
   * 落盘形态：`<dir>/<id>/SKILL.md`（目录式，Agent Skills 的可移植形态）。
   * `content` 是**正文**（不含 frontmatter）—— frontmatter 由本方法统一生成，
   * 避免用户手改把 `description` 改没了导致 pi 直接不加载这个技能。
   */
  save(input: {
    id: string;
    botId?: string;
    name?: string;
    description: string;
    content: string;
    disableModelInvocation?: boolean;
  }): SkillEntry {
    const id = input.id.trim();
    if (!ID_RE.test(id)) {
      throw new Error(
        `技能 id 不合法：${id}（只允许小写字母、数字、下划线、连字符，且不能以分隔符开头）`,
      );
    }
    const description = input.description.trim();
    if (!description) {
      throw new Error("技能必须有 description —— 模型靠它决定什么时候加载这个技能");
    }
    const dir = path.join(this.#dirFor(input), id);
    ensureDir(dir);
    const name = (input.name ?? id).trim() || id;
    const file = path.join(dir, "SKILL.md");
    const fm: string[] = ["---", `name: ${name}`, `description: ${description}`];
    if (input.disableModelInvocation) fm.push("disable-model-invocation: true");
    fm.push("---", "");
    const body = input.content.startsWith("\n") ? input.content.slice(1) : input.content;
    writeFileAtomic(file, `${fm.join("\n")}${body}\n`);
    const entry = this.get(id, { ...(input.botId ? { botId: input.botId } : {}) });
    if (!entry) {
      throw new Error(`技能写入后仍读不到：${id}`);
    }
    return entry;
  }

  /**
   * 删除技能（连目录一起删）。
   *
   * 传了 `botId` 时**只能删该 Bot 的专属技能**：全局技能属于所有 Bot，
   * 从 Bot 页删会连带别的 Bot 一起失去它（写的是全局目录）。
   */
  remove(id: string, opts: { botId?: string } = {}): boolean {
    const entry = this.get(id, opts);
    if (!entry) return false;
    if (opts.botId && entry.scope === "global") {
      throw new Error(`「${id}」是全局技能，请在「配置 › 技能」里删除，不要在这个 Bot 上删`);
    }
    // 只删技能自己的目录（`<dir>/<id>`），不碰同级其它技能。
    const target = path.join(this.#dirFor(opts), id);
    fs.rmSync(target, { recursive: true, force: true });
    // 删了市场装的技能 → 同步清掉来源记录，
    // 否则市场页还会以为「已安装」。
    forgetMarketSource(id);
    return true;
  }

  // ── 启停 ────────────────────────────────────────────────────────────────

  /**
   * 设置启停。
   *
   * `botId` 缺省 → 全局启停（对所有 Bot 生效）。
   * 启停只影响**模型能否看到**这个技能，不动技能文件。
   */
  setEnabled(id: string, enabled: boolean, opts: { botId?: string } = {}): SkillEntry | undefined {
    const state = this.#readState();
    const next = setSkillDisabled(state, id, opts.botId, !enabled);
    writeSkillState(next);
    return this.get(id, opts);
  }

  /** 该技能对某 Bot 是否启用。 */
  isEnabled(id: string, botId?: string): boolean {
    return !isSkillDisabled(this.#readState(), id, botId);
  }

  /**
   * pi 的 `skillsOverride` 回调 —— 只放行**启用中**的技能。
   *
   * pi 会把发现的技能全塞进系统提示；这里用「允许清单」把被禁用的挡在外面。
   * 按**文件路径**过滤而不是按 name —— 名字会重复（pi 只保留先发现的那个），
   * 按名字过滤会错杀另一个目录里的同名技能。
   *
   * 闭包每次都重新读盘 → 启停改了立刻反映（reload 时重新调用）。
   */
  skillsOverride(
    botId: string,
  ): (base: { skills: PiSkill[]; diagnostics: ResourceDiagnostic[] }) => {
    skills: PiSkill[];
    diagnostics: ResourceDiagnostic[];
  } {
    return (base) => {
      const allowed = this.enabledPaths(botId);
      return {
        skills: base.skills.filter((s) => allowed.has(path.resolve(s.filePath))),
        diagnostics: base.diagnostics,
      };
    };
  }

  /**
   * 某 Bot **可见且启用**的技能文件路径集合 —— 给运行时的技能过滤用。
   *
   * pi 的 loader 会把发现的技能全塞进系统提示；这里用「允许清单」把
   * 被禁用的挡在外面。**按文件路径**比对而不是按 name：
   * 名字会重复（pi 只保留先发现的那个），路径才是唯一标识。
   */
  enabledPaths(botId: string): Set<string> {
    const out = new Set<string>();
    for (const e of this.list({ botId })) {
      if (!e.enabled) continue;
      if (e.error) continue; // 有诊断的技能 pi 本身就不会加载
      out.add(path.resolve(e.filePath));
    }
    return out;
  }
}

/**
 * 从技能文件路径推出 id。
 *
 * `<dir>/<id>/SKILL.md` → `<id>`；`<dir>/<id>.md` → `<id>`。
 */
export function skillIdOf(filePath: string): string | undefined {
  const base = path.basename(filePath);
  if (base === "SKILL.md") {
    const parent = path.basename(path.dirname(filePath));
    return parent && parent !== "." ? parent : undefined;
  }
  if (base.endsWith(".md")) {
    return base.slice(0, -3);
  }
  return undefined;
}

/**
 * 解析 SKILL.md 的 frontmatter（只取我们关心的字段）。
 *
 * 用 pi 的 parser（`parseFrontmatter`）—— 与 pi 加载技能时的判定完全一致。
 */
export function readFrontmatter(content: string): {
  name?: string;
  description?: string;
  disableModelInvocation: boolean;
  body: string;
} {
  let data: Record<string, unknown> = {};
  try {
    const parsed = parseFrontmatter(content) as { frontmatter?: Record<string, unknown> };
    data = parsed.frontmatter ?? {};
  } catch {
    data = {};
  }
  const name = typeof data.name === "string" ? data.name : undefined;
  const description = typeof data.description === "string" ? data.description : undefined;
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    disableModelInvocation: data["disable-model-invocation"] === true,
    body: stripFrontmatterSafe(content),
  };
}

/** 去掉 frontmatter，只留正文。 */
function stripFrontmatterSafe(content: string): string {
  if (!content.startsWith("---")) return content;
  const end = content.indexOf("\n---", 3);
  if (end < 0) return content;
  return content.slice(end + 4).replace(/^\r?\n/, "");
}
