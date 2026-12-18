import { useEffect, useState } from "react";
import {
  rpc,
  type Bot,
  type ChannelState,
  type ChannelView,
  type GlobalPromptMode,
  type PlatformId,
  type PromptScope,
} from "../lib/rpc";
import { useApp } from "../state/store";
import { CronPage } from "./CronPanel";
import { DispatchPage } from "./DispatchPanel";
import { SkillsPage } from "./SkillsPage";
import { McpPage } from "./McpPage";
import { MemoryPage } from "./MemoryPage";
import { TasksPage } from "./TasksPage";
import { ShapingPage } from "./ShapingPage";
import { ModelsPage } from "./ModelsPage";
import { Icon, type IconName } from "./Icon";
import { AvatarPicker } from "./avatars";
import { ChannelLogo, sortChannels } from "./channelLogos";
import { DirPickerDialog } from "./DirPickerDialog";
import s from "./config.module.css";
import ui from "./chat.module.css";

/** 配置浮层的导航项（原型 CFG_NAV / BOT_NAV）。 */
type NavItem = { id: string; label: string; icon: IconName; available: boolean; group?: string };

/**
 * 全局配置导航 —— 对齐原型 CFG_NAV（能力 / 系统两组）。
 *
 * Bot 管理、渠道、定时任务、用量**不进全局导航**：
 *   - Bot 管理 → 拆成左栏「新建 Bot 弹窗」+「Bot 配置」
 *   - 渠道 / 定时任务 → Bot 级资源，只在「Bot 配置」里
 *   - 用量 → 独立浮层（左栏「用量」入口）
 */
const GLOBAL_NAV: NavItem[] = [
  { id: "models", label: "模型", icon: "cube", available: true, group: "能力" },
  { id: "skills", label: "技能", icon: "sparkle", available: true, group: "能力" },
  { id: "mcp", label: "MCP", icon: "hub", available: true, group: "能力" },
  { id: "sys", label: "系统提示词", icon: "text", available: true, group: "系统" },
  { id: "user", label: "USER 偏好", icon: "user", available: true, group: "系统" },
  { id: "shaping", label: "消息塑形", icon: "funnel", available: true, group: "系统" },
];

const BOT_NAV: NavItem[] = [
  { id: "base", label: "基础", icon: "bot", available: true },
  { id: "prompt", label: "提示词", icon: "text", available: true },
  { id: "memory", label: "记忆", icon: "book", available: true },
  { id: "skills", label: "技能", icon: "sparkle", available: true },
  { id: "mcp", label: "MCP", icon: "hub", available: true },
  { id: "channels", label: "渠道", icon: "chat", available: true },
  { id: "tasks", label: "任务", icon: "list", available: true },
  { id: "crons", label: "定时任务", icon: "clock", available: true },
];

type Overlay =
  | { kind: "global"; section: string }
  | { kind: "bot"; botId: string; section: string }
  /** 用量是独立浮层（原型 openUsage → #L-usage），不进全局导航。 */
  | { kind: "usage" }
  /** 派发记录也是独立浮层（左栏「派发」入口）。 */
  | { kind: "dispatch" }
  | null;

/**
 * 配置浮层 —— 迁移自原型 .layer。
 *
 * v1 只提供后端已有真接口的页面：
 *   - 全局 › 模型（model.list / model.default）
 *   - 用量（usage.query，左栏「用量」入口）
 *   - Bot › 基础（bot.update）
 * 其余页（技能 / MCP）后端 v1 尚未实现，标为「v2」。
 */
export function ConfigOverlay() {
  const { state, dispatch, toast } = useApp();
  const [overlay, setOverlay] = useState<Overlay>(null);

  // 左栏「配置 / 用量」入口
  useEffect(() => {
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent<{ section?: string; botId?: string }>).detail ?? {};
      if (detail.section === "usage" && !detail.botId) {
        setOverlay({ kind: "usage" });
        return;
      }
      if (detail.section === "dispatch" && !detail.botId) {
        setOverlay({ kind: "dispatch" });
        return;
      }
      if (detail.botId) {
        setOverlay({ kind: "bot", botId: detail.botId, section: detail.section ?? "base" });
      } else {
        setOverlay({ kind: "global", section: detail.section ?? "models" });
      }
    };
    window.addEventListener("amicrew:open-config", handler);
    return () => window.removeEventListener("amicrew:open-config", handler);
  }, []);

  if (!overlay) return null;

  const nav = overlay.kind === "global" ? GLOBAL_NAV : BOT_NAV;
  const bot =
    overlay.kind === "bot"
      ? state.bots.find((b) => b.id === overlay.botId)
      : undefined;

  const title =
    overlay.kind === "global"
      ? "配置"
      : overlay.kind === "usage"
        ? "用量"
        : overlay.kind === "dispatch"
          ? "派发记录"
          : `Bot 配置 · ${bot?.name ?? ""}`;
  // Bot 配置页右上角那句说明去掉了（用户嫌多余）；其它浮层保留各自的副标题。
  const hint =
    overlay.kind === "global"
      ? "全局配置 · 对所有 Bot 生效"
      : overlay.kind === "usage"
        ? "按回合累计的 token 用量"
        : overlay.kind === "dispatch"
          ? "主 Bot 派给其它 Bot 的任务与结果"
          : "";

  return (
    <div className={`${s.layer} ${s.layerShow}`}>
      <div className={s.lhead}>
        <button className={s.back} type="button" onClick={() => setOverlay(null)}>
          ← 返回
        </button>
        <span className={s.ltitle}>{title}</span>
        <div className={s.sp} />
        {hint ? <span className={s.hint}>{hint}</span> : null}
      </div>

      {overlay.kind === "usage" ? (
        <div className={s.cfgmainSolo}>
          <UsagePage />
        </div>
      ) : overlay.kind === "dispatch" ? (
        <div className={s.cfgmainSolo}>
          <DispatchPage />
        </div>
      ) : (
        <div className={s.cfgwrap}>
          <nav className={s.cfgnav}>
            {nav.some((n) => n.group) ? null : (
              <div className={s.g}>{overlay.kind === "global" ? "全局" : "本 Bot"}</div>
            )}
            {nav.map((item, idx) => {
              const prev = nav[idx - 1];
              // 组标题只在组的第一个项上出现（原型 CFG_NAV 的分组头）
              const showGroup = item.group !== undefined && item.group !== prev?.group;
              return (
                <div key={item.id}>
                  {showGroup ? <div className={s.g}>{item.group}</div> : null}
                  <button
                    className={
                      overlay.section === item.id ? `${s.nitem} ${s.nitemOn}` : s.nitem
                    }
                    type="button"
                    disabled={!item.available}
                    onClick={() =>
                      setOverlay(
                        overlay.kind === "global"
                          ? { kind: "global", section: item.id }
                          : { kind: "bot", botId: overlay.botId, section: item.id },
                      )
                    }
                  >
                    <Icon name={item.icon} size={16} className={`${s.ic} ico`} />
                    <span>{item.label}</span>
                    {!item.available ? <span className={s.muted}>v2</span> : null}
                  </button>
                </div>
              );
            })}
          </nav>

          <div className={s.cfgmain}>
            {overlay.section === "models" ? <ModelsPage /> : null}
            {overlay.kind === "bot" && overlay.section === "base" && bot ? (
              <BotBasePage
                bot={bot}
                onSaved={() => {
                  toast("已保存");
                  dispatch({ type: "bot/selected", botId: bot.id });
                }}
                onDeleted={() => setOverlay(null)}
              />
            ) : null}
            {overlay.kind === "bot" && overlay.section === "channels" && bot ? (
              <ChannelPage bot={bot} onSaved={() => toast("渠道配置已保存")} />
            ) : null}
            {overlay.kind === "bot" && overlay.section === "crons" && bot ? (
              <CronPage botId={bot.id} />
            ) : null}
            {overlay.kind === "global" && overlay.section === "skills" ? (
              <SkillsPage />
            ) : null}
            {overlay.kind === "bot" && overlay.section === "skills" && bot ? (
              <SkillsPage botId={bot.id} />
            ) : null}
            {overlay.kind === "global" && overlay.section === "mcp" ? <McpPage /> : null}
            {overlay.kind === "bot" && overlay.section === "mcp" && bot ? (
              <McpPage botId={bot.id} />
            ) : null}
            {overlay.kind === "global" && overlay.section === "sys" ? (
              <GlobalPromptPage />
            ) : null}
            {overlay.kind === "global" && overlay.section === "user" ? (
              <PromptPage
                scope="user"
                title="USER 偏好"
                sub="用户性格与沟通偏好，对所有 Bot 生效。"
                hint="进入 user_profile 段；与 Bot 身份、记忆条目分开。"
              />
            ) : null}
            {overlay.kind === "global" && overlay.section === "shaping" ? (
              <ShapingPage />
            ) : null}
            {overlay.kind === "bot" && overlay.section === "prompt" && bot ? (
              <PromptPage
                scope="bot"
                botId={bot.id}
                title="Bot 提示词"
                sub="该 Bot 专属的规则与职责，只有它自己的会话生效。"
                hint="进入 bot_prompt 段；留空则不注入。"
              />
            ) : null}
            {overlay.kind === "bot" && overlay.section === "memory" && bot ? (
              <MemoryPage botId={bot.id} />
            ) : null}
            {overlay.kind === "bot" && overlay.section === "tasks" && bot ? (
              <TasksPage botId={bot.id} />
            ) : null}
            {!["models", "sys", "user", "shaping", "prompt", "memory", "skills", "mcp"].includes(
              overlay.section,
            ) &&
            !(overlay.kind === "bot" && ["base", "channels", "crons", "tasks"].includes(overlay.section)) ? (
              <Placeholder title={nav.find((n) => n.id === overlay.section)?.label ?? ""} />
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

/** 用量页 —— usage.query。 */
function UsagePage() {
  const { state } = useApp();
  const [rows, setRows] = useState<
    { botId: string; date: string; modelId?: string; inputTokens: number; outputTokens: number; costUsd: number }[]
  >([]);

  useEffect(() => {
    void (async () => {
      try {
        const res = await rpc.usageQuery();
        setRows(res.rows);
      } catch {
        setRows([]);
      }
    })();
  }, []);

  const totalIn = rows.reduce((a, r) => a + r.inputTokens, 0);
  const totalOut = rows.reduce((a, r) => a + r.outputTokens, 0);

  return (
    <>
      <h2>用量</h2>
      <div className={s.sub}>按回合累计的 token 用量（{`${state.bots.length}`} 个 Bot）。</div>
      <div className={`${s.card} ${s.cardSec}`}>
        <table className={s.tbl}>
          <thead>
            <tr>
              <th>Bot</th>
              <th>模型</th>
              <th>输入 token</th>
              <th>输出 token</th>
              <th>费用</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={`${r.botId}-${r.date}-${i}`}>
                <td>{state.bots.find((b) => b.id === r.botId)?.name ?? r.botId}</td>
                <td>{r.modelId ?? "—"}</td>
                <td>{r.inputTokens.toLocaleString()}</td>
                <td>{r.outputTokens.toLocaleString()}</td>
                <td>${r.costUsd.toFixed(4)}</td>
              </tr>
            ))}
            {rows.length === 0 ? (
              <tr>
                <td colSpan={5} className={s.muted}>
                  暂无用量记录
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      {rows.length > 0 ? (
        <div className={s.hint}>
          合计：输入 {totalIn.toLocaleString()} · 输出 {totalOut.toLocaleString()}
        </div>
      ) : null}
    </>
  );
}

/** Bot 基础页 —— bot.update。 */
function BotBasePage({
  bot,
  onSaved,
  onDeleted,
}: {
  bot: Bot;
  onSaved: () => void;
  onDeleted: () => void;
}) {
  const { state, toast, refreshBots, selectBot } = useApp();
  const [name, setName] = useState(bot.name);
  const [avatar, setAvatar] = useState(bot.avatar ?? "");
  const [workspacePath, setWorkspacePath] = useState(bot.workspacePath);
  const [picking, setPicking] = useState(false);
  const [modelId, setModelId] = useState(bot.modelId ?? "");
  const [thinkingLevel, setThinkingLevel] = useState<string>(bot.thinkingLevel ?? "follow");
  const [saving, setSaving] = useState(false);

  const usableModels = state.models.filter((m) => m.enabled);

  async function save(): Promise<void> {
    setSaving(true);
    try {
      await rpc.botUpdate({
        botId: bot.id,
        patch: {
          name: name.trim() || bot.name,
          // 空串 = 清掉头像（服务端删字段，界面回到名称首字）
          avatar,
          // 空串 = 恢复默认工作目录（服务端按 botId 算），所以这里总是下发
          workspacePath: workspacePath.trim(),
          ...(modelId ? { modelId } : {}),
          thinkingLevel: thinkingLevel as Bot["thinkingLevel"],
        },
      });
      // 回读一次列表，以服务端为准 —— 事件可能丢，字段也可能被服务端规范化 / 丢弃
      await refreshBots();
      onSaved();
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setSaving(false);
    }
  }

  /** 删除 Bot（原本在「Bot 管理」页，现在放到 Bot 自己的配置里）。 */
  async function remove(): Promise<void> {
    if (
      !window.confirm(
        `删除 Bot「${bot.name}」？\n会话与用量记录会保留，但不再出现在列表中。`,
      )
    ) {
      return;
    }
    try {
      await rpc.botDelete({ botId: bot.id });
      toast(`已删除 ${bot.name}`);
      await refreshBots();
      const next = state.bots.find((b) => b.id !== bot.id);
      if (next) await selectBot(next.id);
      onDeleted();
    } catch (err) {
      toast(`删除失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  return (
    <>
      <h2>基础</h2>
      <div className={s.sub}>Bot 的名称、头像与工作目录。这个 Bot 的角色与规则写在自己的提示词里（「提示词」页）。</div>
      <div className={`${s.card} ${s.cardSec}`}>
        <div className={s.pad}>
          <div className={s.frow}>
            <label>名称</label>
            <div className={s.fld}>
              <input type="text" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
          </div>
          <div className={s.frow}>
            <label>头像</label>
            <div className={s.fld}>
              <AvatarPicker value={avatar} name={name || bot.name} onChange={setAvatar} />
              <div className={s.hint}>预设小角色；选「首字」则用 Bot 名称的第一个字。</div>
            </div>
          </div>
          <div className={s.frow}>
            <label>模型</label>
            <div className={s.fld}>
              <select value={modelId} onChange={(e) => setModelId(e.target.value)}>
                <option value="">跟随全局默认</option>
                {usableModels.map((m) => (
                  <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                    {m.name}（{m.provider}）
                  </option>
                ))}
              </select>
              <div className={s.hint}>该 Bot 固定使用的模型；每个 Bot 可以用不同的模型。</div>
            </div>
          </div>
          <div className={s.frow}>
            <label>思考级别</label>
            <div className={s.fld}>
              <select
                value={thinkingLevel}
                onChange={(e) => setThinkingLevel(e.target.value)}
              >
                <option value="follow">跟随系统</option>
                <option value="off">关闭</option>
                <option value="low">低</option>
                <option value="medium">中</option>
                <option value="high">高</option>
              </select>
              {thinkingLevel === "follow" ? (
                <div className={s.hint}>
                  跟随系统 = settings.json 的 defaultThinkingLevel
                  {state.settings.defaultThinkingLevel
                    ? `（当前：${state.settings.defaultThinkingLevel}）`
                    : "（未配置）"}
                  。
                </div>
              ) : null}
            </div>
          </div>
          <div className={s.frow}>
            <label>工作目录</label>
            <div className={s.fld}>
              <div className={s.pathRow}>
                <input
                  type="text"
                  value={workspacePath}
                  placeholder="留空则用默认目录"
                  onChange={(e) => setWorkspacePath(e.target.value)}
                />
                <button className={ui.btn} type="button" onClick={() => setPicking(true)}>
                  浏览…
                </button>
              </div>
              <div className={s.hint}>
                Bot 的工具默认在这个目录里执行；目录未被信任时 pi 会静默忽略项目级资源。
                清空并保存 = 回到默认目录（~/.amicrew/bots/{bot.id}/workspace）。
              </div>
            </div>
          </div>
        </div>
        <div className={s.sech} style={{ borderTop: "1px solid var(--line)", borderBottom: "none" }}>
          <button
            className={`${ui.btn} ${ui.btnDgr}`}
            type="button"
            disabled={bot.isPrimary}
            title={bot.isPrimary ? "主 Bot 不可删除" : "删除该 Bot"}
            onClick={() => void remove()}
          >
            删除 Bot
          </button>
          <div className={s.sp} />
          <button
            className={`${ui.btn} ${ui.btnPri}`}
            type="button"
            disabled={saving}
            onClick={() => void save()}
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>

      {picking ? (
        <DirPickerDialog
          initialPath={workspacePath}
          onPick={(p) => {
            setWorkspacePath(p);
            setPicking(false);
          }}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </>
  );
}

/** 单个平台的未保存修改：只有用户动过的项才有值。 */
type PlatformDraft = {
  fields: Record<string, string>;
  allowed?: string;
  enabled?: boolean;
};

/**
 * 渠道页（Bot 级）—— 多平台单聊。
 *
 * 表单结构由后端下发（`channel.list` 里每个平台带 `fields` / `setup`），
 * 这里只负责渲染 —— 加平台不用改这个文件。
 *
 * 凭证存 `~/.amicrew/bots/{botId}/<platform>.json`（0600），**密钥不回显**；
 * 来源标注前缀存在 bot.json，是 Bot 级展示配置（所有平台共用）。
 */
function ChannelPage({ bot, onSaved }: { bot: Bot; onSaved: () => void }) {
  const { toast } = useApp();
  const [channels, setChannels] = useState<ChannelView[]>([]);
  const [selected, setSelected] = useState<PlatformId>("telegram");
  /** 每个平台一份草稿：切走不清空，切回来输入还在。 */
  const [drafts, setDrafts] = useState<Record<string, PlatformDraft>>({});
  const [sourceLabel, setSourceLabel] = useState(bot.channelSourceLabel ?? "");
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | undefined>();

  const ordered = sortChannels(channels);
  const current = channels.find((c) => c.platform === selected);
  const draft = drafts[selected];
  // 表单值 = 草稿优先，没动过就回落到后端下发的值。
  const allowed = draft?.allowed ?? (current ? current.allowedUsers.join("\n") : "");
  const enabled = draft?.enabled ?? current?.enabled ?? true;

  /** 拉全量列表（保存后也走它，保证各平台状态一致）。 */
  async function reload(): Promise<void> {
    const res = await rpc.channelList(bot.id);
    setChannels(res.channels);
    return;
  }

  function patchDraft(patch: Partial<PlatformDraft>): void {
    setDrafts((prev) => ({
      ...prev,
      [selected]: { fields: {}, ...prev[selected], ...patch },
    }));
  }

  /** 该平台有未保存的修改（列表项右侧的小圆点）。 */
  function isDirty(platform: string): boolean {
    const d = drafts[platform];
    if (!d) return false;
    return Object.keys(d.fields).length > 0 || d.allowed !== undefined || d.enabled !== undefined;
  }

  useEffect(() => {
    let alive = true;
    // 换 Bot = 另一套凭证，草稿不能带过去。
    setDrafts({});
    void rpc
      .channelList(bot.id)
      .then((res) => {
        if (!alive) return;
        setChannels(res.channels);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bot.id]);

  // 切平台只清测试结果；表单值由草稿 + 后端值派生，所以切走不会丢输入。
  useEffect(() => {
    setTestResult(undefined);
  }, [selected]);

  async function save(): Promise<void> {
    if (!current) return;
    const platform = current.platform;
    setBusy(true);
    try {
      const credentials: Record<string, string | null> = {};
      for (const f of current.fields) {
        if (f.secret) {
          // 密钥留空 = 不修改（后端保留原值）。
          const v = (draft?.fields[f.key] ?? "").trim();
          if (v) credentials[f.key] = v;
        } else {
          // 非密钥字段原样回传；清空 = 显式清除（必填项缺失时后端会报错，不会静默保留旧值）。
          const v = (draft?.fields[f.key] ?? f.value ?? "").trim();
          credentials[f.key] = v === "" ? null : v;
        }
      }
      await rpc.channelConfigure({
        botId: bot.id,
        platform,
        credentials,
        allowedUsers: allowed
          .split(/[\n,;\s]+/)
          .map((u) => u.trim())
          .filter(Boolean),
        sourceLabel,
        enabled,
      });
      await reload();
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[platform];
        return next;
      });
      onSaved();
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function test(): Promise<void> {
    if (!current) return;
    setTesting(true);
    setTestResult(undefined);
    try {
      const res = await rpc.channelTest(bot.id, current.platform);
      setTestResult(res.detail ? `${stateText(res.state)} · ${res.detail}` : stateText(res.state));
      await reload();
    } catch (err) {
      setTestResult(`失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTesting(false);
    }
  }

  return (
    <>
      <h2>渠道</h2>
      <div className={s.sub}>
        每个平台一条单聊渠道，可以同时配多个。凭证只保存在本机（<code>~/.amicrew/bots/{bot.id}/</code>
        下的 <code>&lt;平台&gt;.json</code>，权限 0600），密钥不会回显。白名单为空时拒绝所有人。
      </div>

      <div className={s.chWrap}>
        {/* 左：渠道列表 */}
        <nav className={s.chList} aria-label="渠道列表">
          {ordered.map((c) => (
            <button
              key={c.platform}
              type="button"
              className={`${s.chItem} ${c.platform === selected ? s.chItemOn : ""}`}
              onClick={() => setSelected(c.platform)}
            >
              <ChannelLogo platform={c.platform} label={c.label} />
              <span className={s.chItemText}>
                <span className={s.chItemName}>{c.label}</span>
                <span className={s.chItemState}>
                  <span className={`${s.dot} ${dotClass(c)}`} />
                  {stateText(c.state, c)}
                </span>
              </span>
              {isDirty(c.platform) ? <span className={s.chDirty} title="有未保存的修改" /> : null}
            </button>
          ))}
        </nav>

        {/* 右：当前渠道的详细配置 */}
        {current ? (
          <section className={s.chDetail}>
            <div className={`${s.card} ${s.pad}`}>
              <div className={s.platHead}>
                <div>
                  <div className={s.platTitle}>{current.label}</div>
                  <div className={s.hint}>{current.blurb}</div>
                </div>
              </div>

              <details className={s.setup}>
                <summary>怎么接</summary>
                <ol>
                  {current.setup.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              </details>

              {current.fields.map((f) => (
                <div className={s.frow} key={f.key}>
                  <label>{f.label}</label>
                  <div className={s.fld}>
                    <input
                      type={f.secret ? "password" : "text"}
                      value={draft?.fields[f.key] ?? (f.secret ? "" : (f.value ?? ""))}
                      placeholder={
                        f.secret
                          ? f.set
                            ? "已配置（留空则不修改）"
                            : "••••••••"
                          : (f.placeholder ?? "")
                      }
                      onChange={(e) =>
                        patchDraft({ fields: { ...(draft?.fields ?? {}), [f.key]: e.target.value } })
                      }
                    />
                    {f.help ? <div className={s.hint}>{f.help}</div> : null}
                  </div>
                </div>
              ))}

              <div className={s.frow}>
                <label>{current.allowlistLabel}</label>
                <div className={s.fld}>
                  <textarea
                    value={allowed}
                    placeholder={current.allowlistPlaceholder}
                    onChange={(e) => patchDraft({ allowed: e.target.value })}
                  />
                  <div className={s.hint}>{current.allowlistHint}</div>
                </div>
              </div>

              <div className={s.frow}>
                <label>来源标注</label>
                <div className={s.fld}>
                  <input
                    type="text"
                    value={sourceLabel}
                    placeholder={current.label}
                    onChange={(e) => setSourceLabel(e.target.value)}
                  />
                  <div className={s.hint}>
                    渠道消息进入会话时加前缀，例如{" "}
                    <code>
                      [{sourceLabel || current.label} · 张三]
                    </code>
                    。留空则关闭来源标注（所有平台共用这一个前缀）。
                  </div>
                </div>
              </div>

              <div className={s.frow}>
                <label>启用</label>
                <div className={s.fld}>
                  <label className={s.check}>
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => patchDraft({ enabled: e.target.checked })}
                    />
                    <span>启用该 Bot 的{current.label}渠道</span>
                  </label>
                </div>
              </div>
            </div>

            {/* 底栏：状态在左、操作在右下；sticky 贴底，表单再长也不用滚到底。 */}
            <div className={s.chFoot}>
              <span className={s.chFootInfo}>
                状态：{stateText(current.state, current)}
                {current.detail ? ` · ${current.detail}` : ""}
                {current.configured ? "" : " · 凭证未配齐"}
                {testResult ? ` ｜ ${testResult}` : ""}
              </span>
              <button className={s.btn} type="button" onClick={test} disabled={testing}>
                {testing ? "测试中…" : "测试连接"}
              </button>
              <button className={s.primary} type="button" onClick={save} disabled={busy}>
                {busy ? "保存中…" : "保存"}
              </button>
            </div>
          </section>
        ) : (
          <div className={s.hint}>正在读取渠道配置…</div>
        )}
      </div>
    </>
  );
}

/** 状态文案。 */
function stateText(state: ChannelState, view?: ChannelView): string {
  if (state === "connected") return "已连接";
  if (state === "reconnecting") return "重连中";
  if (!view) return "未连接";
  if (!view.configured) return "未配置";
  return view.enabled ? "未连接" : "已停用";
}

/** 状态点颜色。 */
function dotClass(view: ChannelView) {
  if (view.state === "connected") return s.dotOn;
  if (view.state === "reconnecting") return s.dotWarn;
  return view.configured && view.enabled ? s.dotWarn : s.dotOff;
}

function PromptPage({
  scope,
  botId,
  title,
  sub,
  hint,
  extra,
  globalMode,
}: {
  scope: PromptScope;
  botId?: string;
  title: string;
  sub: string;
  hint: string;
  /** 卡片下面追加的内容。 */
  extra?: React.ReactNode;
  /** 仅在全局作用域：额外提供「追加 / 替换」开关（替换 = 顶掉 pi 的提示词）。 */
  globalMode?: boolean;
}) {
  const { toast } = useApp();
  const [text, setText] = useState("");
  const [filePath, setFilePath] = useState("");
  const [mode, setMode] = useState<GlobalPromptMode>("append");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    rpc.promptGet(scope === "bot" ? { scope, botId } : { scope })
      .then((file) => {
        if (!alive) return;
        setText(file.text);
        setFilePath(file.path);
        if (file.mode) setMode(file.mode);
        setFailed(false);
      })
      .catch((err) => {
        if (!alive) return;
        setFailed(true);
        setFilePath("");
        toast(`读取失败：${err instanceof Error ? err.message : String(err)}`, "error");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [scope, botId, toast]);

  async function save(): Promise<void> {
    setSaving(true);
    try {
      const file = await rpc.promptSet({
        ...(scope === "bot" ? { scope, botId, text } : { scope, text }),
        ...(globalMode ? { mode } : {}),
      });
      setText(file.text);
      setFilePath(file.path);
      toast("已保存，下一个回合生效");
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <h2>{title}</h2>
      <div className={s.sub}>{sub}</div>
      <div className={`${s.card} ${s.cardSec}`}>
        <div className={s.pad}>
          {globalMode ? (
            <div className={s.frow}>
              <label>注入方式</label>
              <div className={s.fld}>
                <div className={s.kindRow}>
                  <label className={s.radio}>
                    <input
                      type="radio"
                      checked={mode === "append"}
                      onChange={() => setMode("append")}
                    />
                    <span>追加（保留 pi 的提示词）</span>
                  </label>
                  <label className={s.radio}>
                    <input
                      type="radio"
                      checked={mode === "replace"}
                      onChange={() => setMode("replace")}
                    />
                    <span>替换（完全顶掉 pi 的提示词）</span>
                  </label>
                </div>
                <div className={s.hint}>
                  {mode === "replace"
                    ? "pi 自带的 preamble / 工具清单 / 规则 / 文档索引都不再注入，只剩这里的内容 + 各 Bot 自己的提示词。保存时一并生效。"
                    : "pi 自己的提示词保留，这段作为 global_prompt 段追加在后面。保存时一并生效。"}
                </div>
              </div>
            </div>
          ) : null}
          <div className={s.frow}>
            <label>内容</label>
            <div className={s.fld}>
              <textarea
                value={text}
                disabled={loading || failed}
                onChange={(e) => setText(e.target.value)}
                style={{ minHeight: 320, fontFamily: "ui-monospace, monospace" }}
              />
              <div className={s.hint}>{hint}</div>
              {filePath ? (
                <div className={s.hint}>
                  文件：<code className={s.code}>{filePath}</code>
                </div>
              ) : null}
            </div>
          </div>
        </div>
        <div className={s.sech} style={{ borderTop: "1px solid var(--line)", borderBottom: "none" }}>
          <span className={s.hint}>保存后立即写入文件，下一个回合生效。</span>
          <div className={s.sp} />
          <button
            className={`${ui.btn} ${ui.btnPri}`}
            type="button"
            disabled={loading || saving || failed}
            onClick={() => void save()}
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
      {extra}
    </>
  );
}

/**
 * 全局系统提示词页 —— 全局提示词正文 + 注入方式（追加 / 替换）。
 *
 * 正文落 `~/.amicrew/GLOBAL.md`，模式落 `settings.json` 的 `globalPromptMode`；
 * 两者一次保存，避免「文案存了、开关没存」的中间态。
 */
function GlobalPromptPage() {
  return (
    <PromptPage
      scope="global"
      globalMode
      title="全局系统提示词"
      sub="所有 Bot 共用的执行规则，以及 amicrew 自己的文档索引（默认内容就是这么来的）。改完对所有 Bot 生效，首轮缓存会失效一次。"
      hint="文件：~/.amicrew/GLOBAL.md；内容为空时追加模式不注入任何内容。"
    />
  );
}

/** 占位页（后端尚未实现的配置域）。 */
function Placeholder({ title }: { title: string }) {
  return (
    <>
      <h2>{title}</h2>
      <div className={s.sub}>该配置域尚未在 v1 落地。</div>
      <div className={`${s.card} ${s.pad}`}>
        <div className={s.hint}>
          技能 / MCP / 渠道 / 定时任务需要后端先提供对应 RPC 与配置存储。
          当前版本（v1）只落地「对话闭环 + 飞书单聊」，其余功能分批实施。
        </div>
      </div>
    </>
  );
}
