import { useEffect, useState } from "react";
import { useApp } from "../state/store";
import { rpc, type TaskListState } from "../lib/rpc";
import { Icon, type IconName } from "./Icon";
import s from "./chat.module.css";

/** 通知外层打开配置浮层。 */
function openConfig(detail: { section?: string; botId?: string }): void {
  window.dispatchEvent(new CustomEvent("amicrew:open-config", { detail }));
}

/** 渠道平台 id → 显示名（与后端 `server/channels/platforms.ts` 的 label 一致）。 */
const PLATFORM_LABELS: Record<string, string> = {
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  slack: "Slack",
  mattermost: "Mattermost",
  dingtalk: "钉钉",
};

/**
 * 生效配置条 —— 迁移自原型 .cfgbar。
 *
 * 显示当前 Bot 实际生效的配置项，点击可就地改。
 */
export function ConfigBar() {
  const { state, toast } = useApp();
  const bot = state.bots.find((b) => b.id === state.currentBotId);
  const botId = bot?.id;

  // 技能数：真实取自技能服务（bot.skillIds 是早期预留字段，从没被写过）。
  const [skillCount, setSkillCount] = useState<number | null>(null);
  useEffect(() => {
    if (!botId) return;
    let alive = true;
    void rpc
      .skillList(botId)
      .then((res) => {
        if (alive) setSkillCount(res.skills.filter((s) => s.enabled).length);
      })
      .catch(() => {
        if (alive) setSkillCount(null);
      });
    return () => {
      alive = false;
    };
  }, [botId]);

  // MCP 数：这个 Bot **实际能连**几个。
  // 必须带 botId —— 不带就只拿到全局那一份，Bot 专属的（bots/<id>/mcp.json）
  // 根本不在里面，白名单语义（空 = 全部 / "none" = 一个都不要）也得服务端算。
  const [mcpCount, setMcpCount] = useState<number | null>(null);
  useEffect(() => {
    if (!botId) return;
    let alive = true;
    void rpc
      .mcpList({ botId })
      .then((res) => {
        if (alive) setMcpCount(res.servers.filter((x) => x.enabled).length);
      })
      .catch(() => {
        if (alive) setMcpCount(null);
      });
    return () => {
      alive = false;
    };
  }, [botId]);

  // 任务数：**可执行**的（approved）条数 —— 和任务页顶部「可用 N 条」同口径。
  // 执行中：runner 已领走、回合还没结束的条数（tab 显示成「执行中」）。
  // 提案数：**待审批**的（proposed）条数 —— 用户还有活没批。
  // 依赖 taskVersion：任务增删/提案/审批/跑完都会推 task.changed，这里跟着重拉。
  const taskVersion = state.taskVersion;
  const [taskCount, setTaskCount] = useState<number | null>(null);
  const [runningCount, setRunningCount] = useState(0);
  const [proposalCount, setProposalCount] = useState<number | null>(null);
  const [taskState, setTaskState] = useState<TaskListState>({});
  const [runnerEnabled, setRunnerEnabled] = useState(false);
  const [runnerNextRunAt, setRunnerNextRunAt] = useState<number | undefined>(undefined);
  const [runningNow, setRunningNow] = useState(false);
  const [nowTs, setNowTs] = useState(() => Date.now());
  /** 倒计时归零后催一次重拉（下一次检查时刻是本地算不出来的）。 */
  const [refetch, setRefetch] = useState(0);

  useEffect(() => {
    if (!botId) return;
    let alive = true;
    void rpc
      .taskList({ botId })
      .then((res) => {
        if (!alive) return;
        setTaskCount(res.available);
        setRunningCount(res.running);
        setProposalCount(res.proposed);
        setTaskState(res.state);
        setRunnerEnabled(res.runnerEnabled);
        setRunnerNextRunAt(res.runnerNextRunAt);
        setNowTs(Date.now());
      })
      .catch(() => {
        if (!alive) return;
        setTaskCount(null);
        setProposalCount(null);
      });
    return () => {
      alive = false;
    };
  }, [botId, taskVersion, refetch]);

  // 显示口径（三种状态，互斥）：
  //   执行中  → 转圈（此时倒计时没意义）
  //   退避中  → 橙色圆环 + 具体原因
  //   排队等下一次检查 → 灰色圆环（runner 已启用且队列有活）
  //   队列空 / runner 停用 → 什么都不显示（保持原样）
  const running = runningCount > 0;
  const backoff = !!taskState.lastBackoffReason;
  const waiting = runnerEnabled && !!taskCount && taskCount > 0;
  const countdownOn = waiting && !running;

  // 倒计时：只在圆环亮着的时候每秒重算一次，不空转。
  useEffect(() => {
    if (!countdownOn) return;
    const timer = window.setInterval(() => setNowTs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [countdownOn]);

  const remainingMs = runnerNextRunAt ? Math.max(0, runnerNextRunAt - nowTs) : 0;
  const ringPct = runnerNextRunAt
    ? Math.max(0, Math.min(1, remainingMs / (2 * 60_000)))
    : 0;
  // 圆环的悬停说明只有退避原因；排队等待时不报秒数（倒计时看环就够了）。
  const ringTitle = backoff ? taskState.lastBackoffReason : undefined;

  // 倒计时归零 → 重新拉一次（下一次检查时刻 / 退避原因都是服务端算的）。
  useEffect(() => {
    if (!countdownOn || remainingMs > 0) return;
    const timer = window.setTimeout(() => setRefetch((n) => n + 1), 3000);
    return () => window.clearTimeout(timer);
  }, [countdownOn, remainingMs]);

  async function runNow(): Promise<void> {
    if (!botId || runningNow) return;
    setRunningNow(true);
    try {
      await rpc.taskRunNow({ botId });
      // 成功不 toast：主对话里立刻会出现来源「任务」的回合，那就是反馈。
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Bot 正在跑回合 → 明确告诉用户「忙」，不是静默失败。
      if (/执行中/.test(msg)) toast("Bot 正忙，等这一轮结束再试");
      else toast(`立即执行失败：${msg}`, "error");
    } finally {
      setRunningNow(false);
    }
  }

  if (!bot) return null;

  const enabledChannels = (bot.channels ?? []).filter((c) => c.enabled);
  const cronCount = bot.cronTaskIds?.length ?? 0;

  return (
    <div className={s.cfgbar}>
      {/* 「本 Bot 生效」标签已去掉 —— 顶部只留 Bot 名称 + 状态。 */}
      {/* 模型与思考强度不在这里展示 —— 发送按钮旁已经显示，避免同一信息出现两处。 */}
      {/* 高亮口径：只有「有活要干」的任务 / 提案才亮，其余一律白底 ——
          满屏彩色的 tag 等于没有重点。 */}
      <Cap
        icon="sparkle"
        label="技能"
        value={skillCount === null ? "—" : `${skillCount} 个`}
        onClick={() => openConfig({ section: "skills", botId: bot.id })}
      />
      <Cap
        icon="hub"
        label="MCP"
        value={mcpCount === null ? "—" : `${mcpCount} 个`}
        onClick={() => openConfig({ section: "mcp", botId: bot.id })}
      />
      <Cap
        icon="chat"
        label="渠道"
        value={
          enabledChannels.length === 0
            ? "未接入"
            : enabledChannels.length === 1
              ? (PLATFORM_LABELS[enabledChannels[0]!.platform] ?? enabledChannels[0]!.platform)
              : `${enabledChannels.length} 个已接入`
        }
        onClick={() => openConfig({ section: "channels", botId: bot.id })}
      />
      <Cap
        icon="list"
        label="任务"
        value={
          taskCount === null
            ? "—"
            : running
              ? `${taskCount + runningCount} 条 · 执行中`
              : `${taskCount} 条`
        }
        on={running || (!!taskCount && taskCount > 0)}
        onClick={() => openConfig({ section: "tasks", botId: bot.id })}
        ring={countdownOn ? ringPct : undefined}
        ringTitle={countdownOn ? ringTitle : undefined}
        ringWarn={countdownOn && backoff}
        spinning={running}
        onRunNow={countdownOn ? () => void runNow() : undefined}
        runningNow={runningNow}
      />
      <Cap
        icon="bulb"
        label="提案"
        value={proposalCount === null ? "—" : `${proposalCount} 条`}
        on={!!proposalCount && proposalCount > 0}
        onClick={() => openConfig({ section: "tasks", botId: bot.id })}
      />
      <Cap
        icon="clock"
        label="定时"
        value={`${cronCount} 个`}
        onClick={() => openConfig({ section: "crons", botId: bot.id })}
      />
    </div>
  );
}

function Cap({
  icon,
  label,
  value,
  on,
  onClick,
  ring,
  ringTitle,
  ringWarn,
  spinning,
  onRunNow,
  runningNow,
}: {
  icon: IconName;
  label: string;
  value: string;
  /** 高亮：有活要干（任务 / 提案 > 0）。 */
  on?: boolean;
  onClick?: () => void;
  /** 0~1 的进度（剩余比例）；runner 启用且队列有活时才传。 */
  ring?: number;
  /** 圆环的悬停说明（退避原因）。 */
  ringTitle?: string;
  /** 退避中：圆环换成橙色。 */
  ringWarn?: boolean;
  /** 执行中：图标换成转圈。 */
  spinning?: boolean;
  /** 立即执行（hover 时滑出的 ▶）。 */
  onRunNow?: () => void;
  runningNow?: boolean;
}) {
  const cls = [s.cap, on && s.capOn, ringWarn && s.capBackoff].filter(Boolean).join(" ");
  return (
    <span className={s.capWrap}>
      <button
        className={cls}
        type="button"
        onClick={onClick}
        title={
          ring !== undefined && ringTitle
            ? ringTitle
            : spinning
              ? "任务执行中"
              : onClick
                ? `打开${label}配置`
                : undefined
        }
      >
        {spinning ? (
          <span className={s.capSpinDark} aria-hidden />
        ) : ring !== undefined ? (
          <span className={s.capClock} aria-hidden>
            <Ring pct={ring} warn={ringWarn} />
          </span>
        ) : (
          <Icon name={icon} size={14} className="ico" />
        )}
        <span>{label}</span>
        <span className={s.v}>{value}</span>
      </button>
      {onRunNow ? (
        <button
          className={s.capRun}
          type="button"
          title="立即开始"
          aria-label="立即开始"
          disabled={runningNow}
          onClick={(e) => {
            e.stopPropagation();
            onRunNow();
          }}
        >
          {runningNow ? (
            <span className={s.capSpin} />
          ) : (
            <svg viewBox="0 0 16 16" width={10} height={10} aria-hidden>
              {/* 三角形包围盒 x 4~12 / y 3~13，在 viewBox 里几何居中。 */}
              <path d="M4 3 12 8l-8 5z" fill="currentColor" />
            </svg>
          )}
        </button>
      ) : null}
    </span>
  );
}

/**
 * 倒计时圆环 + 中间时钟图标（SVG 的 stroke-dasharray 画，不用 CSS conic-gradient
 * 以免主题差异）。
 *
 * 环是「距下一次检查还剩多少」（满圈 = 2 分钟 tick 刚重置），中间的小表盘说明
 * 这个环表示的是「等一等」而不是「进度」。
 */
function Ring({ pct, warn }: { pct: number; warn?: boolean }) {
  const r = 6;
  const c = 2 * Math.PI * r;
  return (
    <svg
      className={warn ? `${s.capRing} ${s.capRingWarn}` : s.capRing}
      viewBox="0 0 16 16"
      width={18}
      height={18}
      aria-hidden
    >
      <circle cx="8" cy="8" r={r} fill="none" stroke="var(--line2)" strokeWidth={1.5} />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - pct)}
        transform="rotate(-90 8 8)"
      />
      {/* 时钟指针：12 点方向 + 3 点方向 */}
      <path
        d="M8 5.2V8l2 1.2"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
