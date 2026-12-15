/**
 * 技能（Skill）类型 —— pi 的 Agent Skills 规范。
 *
 * 一个技能 = 一个含 `SKILL.md` 的目录（或技能目录根下的独立 `.md` 文件）。
 * `SKILL.md` 的 frontmatter 至少要有 `name` 与 `description`：
 * `description` 决定模型什么时候会加载这个技能，缺了 pi 直接不加载。
 *
 * 位置（两种 scope）：
 *   - 全局：`~/.amicrew/skills/<id>/SKILL.md` —— 所有 Bot 可见
 *   - Bot 专属：`~/.amicrew/bots/<botId>/skills/<id>/SKILL.md` —— 只有该 Bot 可见
 *
 * 启停状态**不在**技能文件里，而是单独存 `~/.amicrew/skills.json`
 * （见 `store.ts`）—— 技能文件是用户手写的内容，不该被工具改写。
 */

/** 技能作用域。 */
export type SkillScope = "global" | "bot";

/**
 * 一个技能的元信息（不含正文）。
 *
 * `id` 是**目录名**（独立 `.md` 技能则是去掉后缀的文件名）——
 * 它是启停状态与路径的稳定主键；frontmatter 的 `name` 是展示名，
 * 两者可以不同（pi 也允许）。
 */
export type SkillEntry = {
  id: string;
  /** frontmatter 的 name（缺省回退成 id）。 */
  name: string;
  description: string;
  scope: SkillScope;
  /** scope === "bot" 时是拥有它的 Bot。 */
  botId?: string;
  /** SKILL.md 的绝对路径。 */
  filePath: string;
  /** 技能根目录（SKILL.md 的父目录）。 */
  baseDir: string;
  /** `disable-model-invocation: true` → 只能 `/skill:name` 显式调用。 */
  disableModelInvocation: boolean;
  /** 对当前查询的 Bot 是否启用。 */
  enabled: boolean;
  /** 解析/加载诊断（如缺少 description）—— 有值说明这个技能 pi 不会加载。 */
  error?: string;
};

/** 技能正文（读取单个技能时返回）。 */
export type SkillDetail = SkillEntry & {
  /** SKILL.md 全文（含 frontmatter）。 */
  content: string;
  /** 去掉 frontmatter 的正文 —— 编辑器改这个。 */
  body: string;
};
