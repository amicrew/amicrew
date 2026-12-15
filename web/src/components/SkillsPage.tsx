/**
 * 技能页 —— 配置 › 技能（全局）与 Bot 配置 › 技能（Bot 级）。
 *
 * 技能 = pi 的 Agent Skills：一个含 `SKILL.md` 的目录。
 * `SKILL.md` 的 frontmatter 里的 `description` 决定模型什么时候加载它 ——
 * 所以 description 是**必填**，页面不给留空的机会。
 *
 * 两层作用域：
 *   - 全局（`~/.amicrew/skills/`）—— 所有 Bot 可见
 *   - Bot 专属（`~/.amicrew/bots/<botId>/skills/`）—— 只有该 Bot 可见
 *
 * 启停是**独立的运行配置**（`~/.amicrew/skills.json`），
 * 改启停不会动用户手写的 SKILL.md。
 *
 * Bot 页拆成两段，遵守同一条规则：
 *   - 「继承自全局」—— 只有启用开关（写 `disabled[botId]`，只影响本 Bot）
 *   - 「本 Bot 专属」—— 可改、可删
 * 全局技能是**多个 Bot 共用的**，从 Bot 页改它等于跨越作用域写原文，不做。
 */
import { useCallback, useEffect, useState } from "react";
import { rpc, type Skill } from "../lib/rpc";
import { useApp } from "../state/store";
import { SkillMarketView } from "./SkillMarketView";
import s from "./config.module.css";
import { Icon } from "./Icon";

type Props = {
  /** 传了 = Bot 级页面（该 Bot 可见的技能 + 该 Bot 的启停）。 */
  botId?: string;
};

/** 编辑器状态。 */
type Draft = {
  id: string;
  name: string;
  description: string;
  content: string;
  /** 编辑已有技能时为 true（id 不可改）。 */
  existing: boolean;
};

const EMPTY_DRAFT: Draft = {
  id: "",
  name: "",
  description: "",
  content: "",
  existing: false,
};

/**
 * 一行技能。全局页与 Bot 页共用，保证「展示效果一致」。
 *
 * 不传 `onEdit` / `onRemove` 就是这行只能启停 —— Bot 页上继承自全局的条目
 * 正是这样：启停只对本 Bot 生效，改原文得去全局页。
 */
function SkillRow({
  skill,
  note,
  toggleTitle,
  onToggle,
  onEdit,
  onRemove,
}: {
  skill: Skill;
  note?: string;
  toggleTitle?: string;
  onToggle?: () => void;
  onEdit?: () => void;
  onRemove?: () => void;
}) {
  return (
    <div className={s.brow}>
      <div className={s.bico}><Icon name="sparkle" size={14} /></div>
      <div className={s.binfo}>
        <div className={s.bname}>
          {skill.name}
          {note ? <span className={s.muted}> · {note}</span> : null}
        </div>
        <div className={s.bpath} title={skill.filePath}>
          {skill.error ? `⚠ ${skill.error}` : skill.description || "（没有描述）"}
        </div>
      </div>
      {onToggle ? (
        <label className={s.check} title={toggleTitle ?? (skill.enabled ? "停用" : "启用")}>
          <input type="checkbox" checked={skill.enabled} onChange={onToggle} />
          <span>{skill.enabled ? "启用" : "停用"}</span>
        </label>
      ) : null}
      {onEdit ? (
        <button className={s.btn} type="button" onClick={onEdit}>
          编辑
        </button>
      ) : null}
      {onRemove ? (
        <button className={s.btn} type="button" onClick={onRemove} title="删除技能目录">
          删除
        </button>
      ) : null}
    </div>
  );
}

/** 新建 / 编辑表单（全局页与 Bot 页共用）。 */
function SkillEditor({
  draft,
  busy,
  onChange,
  onCancel,
  onSave,
}: {
  draft: Draft;
  busy: boolean;
  onChange: (next: Draft) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  return (
    <div className={`${s.card} ${s.pad}`} style={{ marginTop: 12 }}>
      <div className={s.frow}>
        <label>技能 id</label>
        <div className={s.fld}>
          <input
            type="text"
            value={draft.id}
            disabled={draft.existing}
            placeholder="pdf-tools"
            onChange={(e) => onChange({ ...draft, id: e.target.value })}
          />
          <div className={s.hint}>
            目录名（小写字母 / 数字 / 下划线 / 连字符）。{draft.existing ? "已存在的技能不能改 id。" : ""}
          </div>
        </div>
      </div>
      <div className={s.frow}>
        <label>显示名</label>
        <div className={s.fld}>
          <input
            type="text"
            value={draft.name}
            placeholder="PDF 工具"
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
          />
          <div className={s.hint}>给模型看的名字；留空则用 id。</div>
        </div>
      </div>
      <div className={s.frow}>
        <label>描述</label>
        <div className={s.fld}>
          <input
            type="text"
            value={draft.description}
            placeholder="提取 PDF 里的文本与表格。读取或转换 PDF 时使用。"
            onChange={(e) => onChange({ ...draft, description: e.target.value })}
          />
          <div className={s.hint}>
            模型靠这句话决定要不要加载这个技能 —— 写清「做什么」+「什么时候用」。
          </div>
        </div>
      </div>
      <div className={s.frow}>
        <label>正文</label>
        <div className={s.fld}>
          <textarea
            value={draft.content}
            placeholder={"# 用法\n\n1. 读 references/formats.md\n2. 运行 scripts/extract.sh"}
            onChange={(e) => onChange({ ...draft, content: e.target.value })}
            style={{ minHeight: 240, fontFamily: "ui-monospace, monospace" }}
          />
          <div className={s.hint}>
            技能的详细说明（SKILL.md 的正文，不含 frontmatter）。可以引用同目录下的脚本与参考文件。
          </div>
        </div>
      </div>
      <div className={s.actions}>
        <button className={s.btn} type="button" onClick={onCancel}>
          取消
        </button>
        <div className={s.sp} />
        <button className={s.primary} type="button" disabled={busy} onClick={onSave}>
          {busy ? "保存中…" : draft.existing ? "保存" : "创建"}
        </button>
      </div>
    </div>
  );
}

export function SkillsPage({ botId }: Props) {
  const { state, toast } = useApp();
  const [skills, setSkills] = useState<Skill[]>([]);
  /** Bot 页额外要一份全局技能 id，用于标出「覆盖全局同名技能」。 */
  const [globalSkills, setGlobalSkills] = useState<Skill[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  /** 「已安装」还是「市场」。 */
  const [tab, setTab] = useState<"installed" | "market">("installed");

  const reload = useCallback(async () => {
    try {
      if (botId) {
        const [mine, all] = await Promise.all([rpc.skillList(botId), rpc.skillList()]);
        setSkills(mine.skills);
        setGlobalSkills(all.skills.filter((x) => x.scope === "global"));
      } else {
        const res = await rpc.skillList();
        setSkills(res.skills);
      }
    } catch (err) {
      toast(`读取技能失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  }, [botId, toast]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** Bot 名字（用于「Bot·X」标注）。 */
  const botName = (id?: string): string =>
    id ? (state.bots.find((b) => b.id === id)?.name ?? id) : "";

  const bot = state.bots.find((b) => b.id === botId);
  /** 从全局继承的（只能启停）与本 Bot 专属的（可增删改）。 */
  const inherited = skills.filter((x) => x.scope === "global");
  const own = skills.filter((x) => x.scope === "bot");
  /** 全局拥有的技能 id —— 专属技能同名时标「覆盖全局同名技能」。 */
  const globalIds = new Set(globalSkills.map((x) => x.id));

  async function toggle(skill: Skill): Promise<void> {
    try {
      await rpc.skillSetEnabled({
        id: skill.id,
        ...(botId ? { botId } : {}),
        enabled: !skill.enabled,
      });
      await reload();
    } catch (err) {
      toast(`操作失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  async function edit(skill: Skill): Promise<void> {
    try {
      const res = await rpc.skillGet({ id: skill.id, ...(botId ? { botId } : {}) });
      setDraft({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        content: res.skill.body ?? "",
        existing: true,
      });
    } catch (err) {
      toast(`读取技能失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  async function save(): Promise<void> {
    if (!draft) return;
    if (!draft.id.trim()) {
      toast("技能 id 不能为空", "error");
      return;
    }
    if (!draft.description.trim()) {
      toast("必须有 description —— 模型靠它决定什么时候加载这个技能", "error");
      return;
    }
    setBusy(true);
    try {
      await rpc.skillSave({
        id: draft.id.trim(),
        ...(botId ? { botId } : {}),
        ...(draft.name.trim() ? { name: draft.name.trim() } : {}),
        description: draft.description.trim(),
        content: draft.content,
      });
      toast(draft.existing ? "技能已保存" : "技能已创建");
      setDraft(null);
      await reload();
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function remove(skill: Skill): Promise<void> {
    const where =
      skill.scope === "bot" ? `Bot·${botName(skill.botId)} 的` : "全局的";
    if (!window.confirm(`删除${where}技能「${skill.id}」？\n技能目录会一并删除，无法撤销。`)) {
      return;
    }
    try {
      await rpc.skillDelete({
        id: skill.id,
        ...(skill.scope === "bot" && skill.botId ? { botId: skill.botId } : {}),
      });
      toast("技能已删除");
      await reload();
    } catch (err) {
      toast(`删除失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  return (
    <>
      <h2>技能</h2>
      <div className={s.sub}>
        技能是 pi 的 Agent Skills：一个含 <code>SKILL.md</code> 的目录。
        模型根据 <code>description</code> 判断什么时候加载它，所以 description 必填。
        {botId
          ? "上面是从全局继承来的（只能开关，开关只对本 Bot 生效）；下面是本 Bot 专属的，可以改、可以删。"
          : "这里管的是全部技能。"}
      </div>

      <div className={s.mtabs}>
        <button
          className={`${s.mtab} ${tab === "installed" ? s.mtabOn : ""}`}
          type="button"
          onClick={() => setTab("installed")}
        >
          已安装
        </button>
        <button
          className={`${s.mtab} ${tab === "market" ? s.mtabOn : ""}`}
          type="button"
          onClick={() => setTab("market")}
        >
          市场
        </button>
      </div>

      {tab === "market" ? (
        <SkillMarketView botId={botId} onChanged={() => void reload()} />
      ) : botId ? (
        <>
          <div className={`${s.card} ${s.cardSec}`}>
            <div className={s.sech}>
              <h3>继承自全局</h3>
              <div className={s.sp} />
              <span className={s.kd}>{inherited.length} 个</span>
            </div>
            <div className={s.pad}>
              {loading ? (
                <div className={s.hint}>读取中…</div>
              ) : inherited.length === 0 ? (
                <div className={s.hint}>
                  全局还没有技能（<code>~/.amicrew/skills/</code> 是空的），所以这里没东西可继承。
                </div>
              ) : (
                inherited.map((skill) => (
                  <SkillRow
                    key={`g:${skill.id}`}
                    skill={skill}
                    toggleTitle={skill.enabled ? "对本 Bot 停用" : "对本 Bot 启用"}
                    onToggle={() => void toggle(skill)}
                  />
                ))
              )}
              <div className={s.hint}>
                开关只影响 Bot <b>{bot?.name ?? botId}</b>（写的是该 Bot 的启停配置），不改全局技能原文。
              </div>
            </div>
          </div>

          <div className={`${s.card} ${s.cardSec}`}>
            <div className={s.sech}>
              <h3>本 Bot 专属</h3>
              <div className={s.sp} />
              <span className={s.kd}>{own.length} 个</span>
              <button
                className={s.btn}
                type="button"
                onClick={() => setDraft({ ...EMPTY_DRAFT })}
                title="新建给本 Bot 的技能"
              >
                <Icon name="plus" size={14} className="ico" /> 新建
              </button>
            </div>
            <div className={s.pad}>
              {loading ? (
                <div className={s.hint}>读取中…</div>
              ) : own.length === 0 ? (
                <div className={s.hint}>
                  还没有专属技能。点「+ 新建」会建在{" "}
                  <code>~/.amicrew/bots/{botId}/skills/</code>，只有这个 Bot 看得到。
                </div>
              ) : (
                own.map((skill) => (
                  <SkillRow
                    key={`b:${skill.id}`}
                    skill={skill}
                    {...(globalIds.has(skill.id) ? { note: "覆盖全局同名技能" } : {})}
                    onToggle={() => void toggle(skill)}
                    onEdit={() => void edit(skill)}
                    onRemove={() => void remove(skill)}
                  />
                ))
              )}
            </div>
          </div>

      {draft ? (
        <SkillEditor
          draft={draft}
          busy={busy}
          onChange={setDraft}
          onCancel={() => setDraft(null)}
          onSave={() => void save()}
        />
      ) : null}
        </>
      ) : (
        <>
          <div className={`${s.card} ${s.cardSec}`}>
            <div className={s.sech}>
              <h3>技能列表</h3>
              <div className={s.sp} />
              <span className={s.kd}>{skills.length} 个</span>
              <button
                className={s.btn}
                type="button"
                onClick={() => setDraft({ ...EMPTY_DRAFT })}
                title="新建技能"
              >
                <Icon name="plus" size={14} className="ico" /> 新建
              </button>
            </div>

            <div className={s.pad}>
              {loading ? (
                <div className={s.hint}>读取中…</div>
              ) : skills.length === 0 ? (
                <div className={s.hint}>
                  还没有技能。新建一个，或把含 <code>SKILL.md</code> 的目录放进{" "}
                  <code>~/.amicrew/skills/</code>。
                </div>
              ) : (
                skills.map((skill) => (
                  <SkillRow
                    key={`${skill.scope}:${skill.botId ?? ""}:${skill.id}`}
                    skill={skill}
                    note={skill.scope === "bot" ? `Bot·${botName(skill.botId)}` : "全局"}
                    onToggle={() => void toggle(skill)}
                    onEdit={() => void edit(skill)}
                    onRemove={() => void remove(skill)}
                  />
                ))
              )}
            </div>
          </div>

          {draft ? (
            <SkillEditor
              draft={draft}
              busy={busy}
              onChange={setDraft}
              onCancel={() => setDraft(null)}
              onSave={() => void save()}
            />
          ) : null}
        </>
      )}
    </>
  );
}
