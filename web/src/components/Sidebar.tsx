import { useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../state/store";
import type { Bot } from "../lib/rpc";
import { NewBotDialog } from "./NewBotDialog";
import { Icon } from "./Icon";
import { Avatar } from "./avatars";
import s from "./sidebar.module.css";
import shell from "./shell.module.css";

/** 通知外层打开配置浮层。 */
function openConfig(detail: { section?: string; botId?: string }): void {
  window.dispatchEvent(new CustomEvent("amicrew:open-config", { detail }));
}

/**
 * 已读水位（botId → 最后读到的消息时间戳），存 localStorage。
 *
 * 为什么放客户端而不是 bot.json：这是**这台设备上这个人**看到哪儿了，
 * 不是 Bot 的属性；服务端只需给「每轮终答复的时间线」，减法在这边做。
 */
const READ_KEY = "amicrew:readAt";

function loadReadAt(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(READ_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    }
    return out;
  } catch {
    // 存坏了就当没读过 —— 最多多显示几个未读，不能因此崩掉侧栏
    return {};
  }
}

function saveReadAt(next: Record<string, number>): void {
  try {
    window.localStorage.setItem(READ_KEY, JSON.stringify(next));
  } catch {
    // 隐私模式写不进去：本次会话内仍然生效
  }
}

/** 左栏 —— 迁移自原型 .left。 */
export function Sidebar() {
  const { state, selectBot } = useApp();
  const [newBotOpen, setNewBotOpen] = useState(false);
  const [readAt, setReadAt] = useState<Record<string, number>>(loadReadAt);
  /** 一个模型提供商都没接上 —— 「配置」要跳出来提醒。null = 还不知道，不提醒。 */
  const needsModel = state.providerConfigured === false;

  /**
   * 把「当前正在看的 Bot」标记为已读。
   *
   * 水位取主会话**最后一条消息时间**而不是 Date.now()：后者会把「切走之后
   * 才到的回复」一并算成已读，角标就永远不亮。
   */
  useEffect(() => {
    const botId = state.currentBotId;
    if (!botId) return;
    const at = state.inbox[botId]?.lastMessageAt;
    if (at === undefined) return;
    // 页面在后台时不算已读 —— 用户没看着屏幕
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    setReadAt((prev) => {
      if ((prev[botId] ?? 0) >= at) return prev;
      const next = { ...prev, [botId]: at };
      saveReadAt(next);
      return next;
    });
  }, [state.currentBotId, state.inbox]);

  /** 仿 IM：谁刚有动静谁靠上（没有消息时间的排在后面，保持原有顺序）。 */
  const ordered = useMemo(() => {
    const stampOf = (bot: Bot): number =>
      state.inbox[bot.id]?.lastMessageAt ?? bot.lastInputAt ?? 0;
    return [...state.bots].sort((a, b) => stampOf(b) - stampOf(a));
  }, [state.bots, state.inbox]);

  return (
    <aside className={shell.left}>
      <div style={{ padding: "12px 10px 2px" }}>
        <button
          className={s.fitem}
          type="button"
          onClick={() => setNewBotOpen(true)}
        >
          <Icon name="plus" size={16} className={`${s.ic} ico`} />新建 Bot
        </button>
        <button
          className={needsModel ? `${s.fitem} ${s.fitemWarn}` : s.fitem}
          type="button"
          onClick={() => openConfig({ section: "models" })}
          title={needsModel ? "还没有配置任何模型提供商 —— 先在这里接一个" : undefined}
        >
          <Icon name="sliders" size={16} className={`${s.ic} ico`} />配置
          {needsModel ? <span className={s.badge}>未配置模型</span> : null}
        </button>
        <button
          className={s.fitem}
          type="button"
          onClick={() => openConfig({ section: "dispatch" })}
        >
          <Icon name="send" size={16} className={`${s.ic} ico`} />派发
        </button>
      </div>

      <div className={s.sep} />
      <div className={s.label}>BOTS</div>

      <div className={s.bots}>
        {ordered.map((bot) => {
          const active = bot.id === state.currentBotId;
          const status = bot.status ?? "idle";
          // 异步任务（定时 / 分身）—— 独立会话不写 bot.status，只能靠自己这些标签
          const asyncTasks = state.asyncTasks[bot.id] ?? [];
          const dotCls =
            status === "running"
              ? s.dotRun
              : status === "failed"
                ? s.dotFail
                : status === "completed"
                  ? s.dotDone
                  : s.dotIdle;
          const statusText =
            status === "running"
              ? "运行中"
              : status === "failed"
                ? "失败"
                : status === "completed"
                  ? "完成"
                  : "空闲";

          // 角标 = 未读回复 + 待执行待办 + 待批提案
          const entry = state.inbox[bot.id];
          const unread = entry
            ? entry.replyAts.filter((at) => at > (readAt[bot.id] ?? 0)).length
            : 0;
          const tasks = entry?.tasks ?? 0;
          const proposals = entry?.proposals ?? 0;
          const badge = unread + tasks + proposals;
          const badgeTitle = [
            unread > 0 ? `未读 ${unread}` : "",
            tasks > 0 ? `待办 ${tasks}` : "",
            proposals > 0 ? `提案 ${proposals}` : "",
          ]
            .filter(Boolean)
            .join(" · ");

          return (
            <div
              key={bot.id}
              className={active ? `${s.bot} ${s.botOn}` : s.bot}
              onClick={() => void selectBot(bot.id)}
            >
              <div className={s.avatarBox}>
                {/* 40px 小角色头像；没设头像就退回名称首字（老配置的 emoji icon 一律忽略） */}
                <Avatar avatar={bot.avatar} name={bot.name} size={40} active={active} />
                {/* 角标钉在头像左上角 —— 只在下拉列表里看，不抢名字的位置 */}
                {badge > 0 ? (
                  <span className={s.badge} title={badgeTitle}>
                    {badge > 99 ? "99+" : badge}
                  </span>
                ) : null}
              </div>

              <div className={s.main}>
                <div className={s.r1}>
                  <span className={s.nm}>{bot.name}</span>
                  {bot.isPrimary ? <Icon name="crown" size={13} className={s.crown} /> : null}
                  {/* 主 Bot 只显示王冠 —— 不再额外挂「主 bot」标签 */}
                  {!bot.isPrimary && bot.tag ? <span className={s.tag}>{bot.tag}</span> : null}
                  <span
                    className={s.more}
                    title="Bot 配置"
                    onClick={(e) => {
                      e.stopPropagation();
                      openConfig({ botId: bot.id, section: "base" });
                    }}
                  >
                    <Icon name="more" size={16} className="ico" />
                  </span>
                </div>
                {bot.lastPromptPreview ? (
                  <div className={s.prompt}>{bot.lastPromptPreview}</div>
                ) : null}
                <div className={s.meta}>
                  <span className={s.dot + " " + dotCls} />
                  <span>{statusText}</span>
                  {status === "running" && bot.lastInputAt ? (
                    // 运行中：显示本轮已消耗的时间（每秒走），不再显示上一轮完成时间
                    <>
                      <span>·</span>
                      <AsyncElapsed since={bot.lastInputAt} />
                    </>
                  ) : (
                    <>
                      {bot.lastInputAt ? (
                        <>
                          <span>·</span>
                          <span>{formatListTime(bot.lastInputAt)}</span>
                        </>
                      ) : null}
                      {bot.lastDurationMs !== undefined ? (
                        <>
                          <span>·</span>
                          <span>{formatDuration(bot.lastDurationMs)}</span>
                        </>
                      ) : null}
                    </>
                  )}
                </div>
              </div>

              {/* 正在跑的异步任务（定时 / 分身）：跨两列；标签在头像列（右对齐头像），
                  转圈 + 任务名 + 已运行时长在内容列；整行无底色 */}
              {asyncTasks.length > 0 ? (
                <div className={s.asyncList}>
                  {asyncTasks.map((t) => {
                    const isCron = t.kind === "cron";
                    const kindName = isCron ? "定时任务" : "分身";
                    const label = t.label || kindName;
                    return (
                      <div
                        key={`${t.kind}:${t.id}`}
                        className={isCron ? `${s.arow} ${s.arowCron}` : `${s.arow} ${s.arowAvatar}`}
                        title={`${kindName} · ${label}`}
                      >
                        <span className={s.akind}>{isCron ? "定时" : "分身"}</span>
                        <span className={s.abody}>
                          {t.done ? (
                            // 跑完了、等主会话空闲后投递 —— 转圈换成绿勾
                            <Icon
                              name="check"
                              size={11}
                              stroke={3}
                              className={s.adone}
                              title="已完成，等主会话空闲后投递"
                            />
                          ) : (
                            <span className={s.aspin} />
                          )}
                          <span className={s.alabel}>{label}</span>
                          {t.done ? null : <AsyncElapsed since={t.startedAt} />}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
        {state.bots.length === 0 ? (
          <div style={{ padding: "10px 11px", color: "var(--fg4)", fontSize: 12 }}>
            暂无 Bot
          </div>
        ) : null}
      </div>

      {/* 左下角：问题反馈 —— 直接开 GitHub Issues（新标签页） */}
      <div className={s.foot}>
        <a
          className={s.fitem}
          href="https://github.com/amicrew/amicrew/issues"
          target="_blank"
          rel="noreferrer"
          title="问题反馈 —— 到 GitHub Issues 提一个"
        >
          <Icon name="bug" size={16} className={`${s.ic} ico`} />问题反馈
        </a>
      </div>

      {newBotOpen ? <NewBotDialog onClose={() => setNewBotOpen(false)} /> : null}
    </aside>
  );
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return hm;
  return `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
}

/** 侧栏 Bot 列表的时间：当天只给 HH:mm，跨天只给 MM-dd（不带时刻，保持一行清爽）。 */
function formatListTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 用时格式化：45s / 1m30s（不足 1 秒才给毫秒）。秒数四舍五入到整数，避免出现 1m60s。 */
/**
 * 异步任务已运行时长 —— 与 LiveElapsed 同理，DOM 直写、每秒 tick，
 * 不把整条侧栏拖进每秒重渲染。
 */
function AsyncElapsed({ since }: { since: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const tick = () => {
      el.textContent = formatElapsed(Date.now() - since);
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [since]);
  return <span className={s.atime} ref={ref} />;
}

/** 已运行时长：0:15 / 2:05 / 1:02:05 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total}s`;
  const min = Math.floor(total / 60);
  const sec = total % 60;
  return sec === 0 ? `${min}m` : `${min}m${sec}s`;
}
