import { useEffect, useState } from "react";
import {
  rpc,
  type Bot,
  type ChannelView,
  type GlobalPromptMode,
  type ModelInfo,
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
import s from "./config.module.css";
import ui from "./chat.module.css";

/** 配置浮层的导航项（原型 CFG_NAV / BOT_NAV）。 */
type NavItem = { id: string; label: string; icon: string; available: boolean; group?: string };

/**
 * 全局配置导航 —— 对齐原型 CFG_NAV（能力 / 系统两组）。
 *
 * Bot 管理、渠道、定时任务、用量**不进全局导航**：
 *   - Bot 管理 → 拆成左栏「新建 Bot 弹窗」+「Bot 配置」
 *   - 渠道 / 定时任务 → Bot 级资源，只在「Bot 配置」里
 *   - 用量 → 独立浮层（左栏「用量」入口）
 */
const GLOBAL_NAV: NavItem[] = [
  { id: "models", label: "模型", icon: "◆", available: true, group: "能力" },
  { id: "skills", label: "技能", icon: "✦", available: true, group: "能力" },
  { id: "mcp", label: "MCP", icon: "◈", available: true, group: "能力" },
  { id: "sys", label: "系统提示词", icon: "≡", available: true, group: "系统" },
  { id: "user", label: "USER 偏好", icon: "◐", available: true, group: "系统" },
  { id: "shaping", label: "消息塑形", icon: "◫", available: true, group: "系统" },
];

const BOT_NAV: NavItem[] = [
  { id: "base", label: "基础", icon: "◈", available: true },
  { id: "prompt", label: "提示词", icon: "≡", available: true },
  { id: "memory", label: "记忆", icon: "◒", available: true },
  { id: "skills", label: "技能", icon: "📦", available: true },
  { id: "mcp", label: "MCP", icon: "🔌", available: true },
  { id: "channels", label: "渠道", icon: "✈", available: true },
  { id: "tasks", label: "任务", icon: "☰", available: true },
  { id: "crons", label: "定时任务", icon: "⏱", available: true },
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
  const hint =
    overlay.kind === "global"
      ? "全局配置 · 对所有 Bot 生效"
      : overlay.kind === "usage"
        ? "按回合累计的 token 用量"
        : overlay.kind === "dispatch"
          ? "主 Bot 派给其它 Bot 的任务与结果"
          : "各页独立保存，修改立即生效；未覆盖的项继承全局配置";

  return (
    <div className={`${s.layer} ${s.layerShow}`}>
      <div className={s.lhead}>
        <button className={s.back} type="button" onClick={() => setOverlay(null)}>
          ← 返回
        </button>
        <span className={s.ltitle}>{title}</span>
        <div className={s.sp} />
        <span className={s.hint}>{hint}</span>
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
                    <span className={s.ic}>{item.icon}</span>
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

/** 模型页 —— model.list / model.default。 */
function ModelsPage() {
  const { state, toast } = useApp();
  const [busy, setBusy] = useState<string | null>(null);

  const byProvider = new Map<string, ModelInfo[]>();
  for (const m of state.models) {
    const key = m.provider || "其它";
    const list = byProvider.get(key) ?? [];
    list.push(m);
    byProvider.set(key, list);
  }

  async function setDefault(m: ModelInfo): Promise<void> {
    setBusy(m.id);
    try {
      await rpc.modelDefault(m.provider, m.id);
      toast(`${m.name} 已设为全局默认模型`);
    } catch (err) {
      toast(`设置失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <h2>模型</h2>
      <div className={s.sub}>
        可用的模型来自模型凭证文件（{`~/.amicrew/models.json`}）。★ 设为默认后，新建回合默认使用它。
      </div>

      {[...byProvider.entries()].map(([provider, models]) => (
        <div key={provider} className={`${s.card} ${s.cardSec}`}>
          <div className={s.sech}>
            <h3>{provider}</h3>
            <div className={s.sp} />
            <span className={s.kd}>{models.length} 个</span>
          </div>
          <div className={`${s.pad} ${s.pgrid}`}>
            {models.map((m) => (
              <button
                key={`${m.provider}/${m.id}`}
                className={m.isDefault ? `${s.pchip} ${s.pchipOn}` : s.pchip}
                type="button"
                onClick={() => void setDefault(m)}
                disabled={busy === m.id}
                title={m.enabled ? "设为默认模型" : "未启用"}
              >
                <div className={s.pn}>
                  <span>{m.isDefault ? "★" : "☆"}</span>
                  <span>{m.name}</span>
                </div>
                <div className={s.pd}>
                  {m.id}
                  {m.enabled ? "" : " · 未启用"}
                </div>
              </button>
            ))}
          </div>
        </div>
      ))}

      {state.models.length === 0 ? (
        <div className={`${s.card} ${s.pad}`}>
          <div className={s.hint}>
            没有可用模型。请先执行 <code>amicrew auth import --from ~/.pi/agent</code> 导入模型凭证。
          </div>
        </div>
      ) : null}
    </>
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
  const [icon, setIcon] = useState(bot.icon ?? "");
  const [workspacePath, setWorkspacePath] = useState(bot.workspacePath);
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
          ...(icon ? { icon } : {}),
          ...(workspacePath ? { workspacePath } : {}),
          ...(modelId ? { modelId } : {}),
          thinkingLevel: thinkingLevel as Bot["thinkingLevel"],
        },
      });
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
      <div className={s.sub}>Bot 的名称、图标与工作目录。这个 Bot 的角色与规则写在自己的提示词里（「提示词」页）。</div>
      <div className={`${s.card} ${s.cardSec}`}>
        <div className={s.pad}>
          <div className={s.frow}>
            <label>名称</label>
            <div className={s.fld}>
              <input type="text" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
          </div>
          <div className={s.frow}>
            <label>图标</label>
            <div className={s.fld}>
              <input
                type="text"
                value={icon}
                placeholder="🦁"
                style={{ width: 120 }}
                onChange={(e) => setIcon(e.target.value)}
              />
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
              <input
                type="text"
                value={workspacePath}
                onChange={(e) => setWorkspacePath(e.target.value)}
              />
              <div className={s.hint}>
                Bot 的工具默认在这个目录里执行；目录未被信任时 pi 会静默忽略项目级资源。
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
    </>
  );
}

/**
 * 渠道页（Bot 级）—— 飞书单聊。
 *
 * 凭证存 `~/.amicrew/bots/{botId}/feishu.json`（0600），**不回显**；
 * 来源标注前缀存在 bot.json，是 Bot 级展示配置。
 */
function ChannelPage({ bot, onSaved }: { bot: Bot; onSaved: () => void }) {
  const { toast } = useApp();
  const [view, setView] = useState<ChannelView | undefined>();
  const [appId, setAppId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [allowed, setAllowed] = useState("");
  const [sourceLabel, setSourceLabel] = useState(bot.channelSourceLabel ?? "飞书");
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | undefined>();

  useEffect(() => {
    let alive = true;
    void rpc
      .channelList(bot.id)
      .then((res) => {
        if (!alive) return;
        setView(res.channel);
        setEnabled(res.channel.enabled);
        setAllowed(res.channel.allowedUsers.join("\n"));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bot.id]);

  async function save(): Promise<void> {
    setBusy(true);
    try {
      const res = await rpc.channelConfigure({
        botId: bot.id,
        ...(appId.trim() ? { appId: appId.trim() } : {}),
        ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
        allowedUsers: allowed
          .split(/[\n,;\s]+/)
          .map((u) => u.trim())
          .filter(Boolean),
        sourceLabel,
        enabled,
      });
      setView(res.channel);
      setAppId("");
      setAppSecret("");
      onSaved();
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function test(): Promise<void> {
    setTesting(true);
    setTestResult(undefined);
    try {
      const res = await rpc.channelTest(bot.id);
      setTestResult(res.detail ? `${res.state} · ${res.detail}` : res.state);
    } catch (err) {
      setTestResult(`失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTesting(false);
    }
  }

  const stateLabel = view?.state ?? "disconnected";
  const stateText =
    stateLabel === "connected" ? "已连接" : stateLabel === "reconnecting" ? "重连中" : "未连接";

  return (
    <>
      <h2>渠道</h2>
      <div className={s.sub}>
        飞书单聊。凭证只保存在本机（<code>~/.amicrew/bots/{bot.id}/feishu.json</code>
        ，权限 0600），不会回显。白名单为空时拒绝所有人。
      </div>
      <div className={`${s.card} ${s.pad}`}>
        <div className={s.frow}>
          <label>状态</label>
          <div className={s.fld}>
            <div className={s.hint}>
              {stateText}
              {view?.detail ? ` · ${view.detail}` : ""}
              {view?.hasCredentials ? "" : " · 未配置凭证"}
            </div>
            <button className={s.btn} type="button" onClick={test} disabled={testing}>
              {testing ? "测试中…" : "测试连接"}
            </button>
            {testResult ? <div className={s.hint}>{testResult}</div> : null}
          </div>
        </div>
        <div className={s.frow}>
          <label>App ID</label>
          <div className={s.fld}>
            <input
              type="text"
              value={appId}
              placeholder={view?.hasCredentials ? "已配置（留空则不修改）" : "cli_xxxxxxxx"}
              onChange={(e) => setAppId(e.target.value)}
            />
          </div>
        </div>
        <div className={s.frow}>
          <label>App Secret</label>
          <div className={s.fld}>
            <input
              type="password"
              value={appSecret}
              placeholder={view?.hasCredentials ? "已配置（留空则不修改）" : "••••••••"}
              onChange={(e) => setAppSecret(e.target.value)}
            />
            <div className={s.hint}>
              在飞书开放平台创建应用后获取；需开启「使用长连接接收事件」并订阅{" "}
              <code>im.message.receive_v1</code>。
            </div>
          </div>
        </div>
        <div className={s.frow}>
          <label>允许用户</label>
          <div className={s.fld}>
            <textarea
              value={allowed}
              placeholder={"每行一个 open_id\nou_xxxxxxxxxxxxxxxx"}
              onChange={(e) => setAllowed(e.target.value)}
            />
            <div className={s.hint}>单聊白名单（open_id）。为空则拒绝所有人。</div>
          </div>
        </div>
        <div className={s.frow}>
          <label>来源标注</label>
          <div className={s.fld}>
            <input
              type="text"
              value={sourceLabel}
              placeholder="飞书"
              onChange={(e) => setSourceLabel(e.target.value)}
            />
            <div className={s.hint}>
              飞书消息进入会话时加前缀，例如{" "}
              <code>[{sourceLabel || "飞书"} · 张三]</code>。留空则关闭来源标注。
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
                onChange={(e) => setEnabled(e.target.checked)}
              />
              <span>启用该 Bot 的飞书渠道</span>
            </label>
          </div>
        </div>
        <div className={s.actions}>
          <button className={s.primary} type="button" onClick={save} disabled={busy}>
            {busy ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </>
  );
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
