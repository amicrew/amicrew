/**
 * 任务列表面板 —— Bot 配置 › 任务。
 *
 * 与「定时任务」的区别：
 *   定时任务 = 「几点干什么」的闹钟；任务 = 「要干什么」的清单，有审批与生命周期。
 *
 * 顶部状态条回答一个关键问题：**为什么没在跑**（队列空 / Bot 忙 / 静默期）。
 * 没有它的话，用户看到 approved 任务躺着不动只会以为坏了。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  rpc,
  type BotTask,
  type TaskListState,
  type TaskPriority,
  type TaskStatus,
} from "../lib/rpc";
import { useApp } from "../state/store";
import s from "./tasks.module.css";

const STATUS_LABEL: Record<TaskStatus, string> = {
  proposed: "待审批",
  approved: "已入队",
  running: "执行中",
  done: "已完成",
  failed: "失败",
  rejected: "已拒绝",
};

/** 列表里描述的最大字数（超出截断加省略号；完整内容在悬停提示里）。 */
const DESC_PREVIEW = 100;

/** 每页条数（任务行较高，一屏放不下太多）。 */
const PAGE_SIZE = 10;

/** 描述 → 列表单行预览（按字数截断，不按像素 —— 口径确定、好验证）。 */
function preview(description: string): string {
  const oneLine = description.replace(/\s+/g, " ").trim();
  return oneLine.length > DESC_PREVIEW ? `${oneLine.slice(0, DESC_PREVIEW)}…` : oneLine;
}

const PRIORITY_LABEL: Record<TaskPriority, string> = {
  blocker: "急",
  normal: "一般",
  backlog: "以后",
};

/** 优先级权重（与服务端 PRIORITY_WEIGHT 同口径，界面排序用）。 */
const PRIORITY_WEIGHT: Record<TaskPriority, number> = {
  blocker: 2,
  normal: 1,
  backlog: 0,
};

/** 来源徽标（与消息来源口径一致：Bot 的行为不冒充用户）。 */
function sourceLabel(task: BotTask): string {
  switch (task.source.kind) {
    case "user":
      return "用户";
    case "bot":
      return "Bot";
    case "task":
      return "任务";
    default:
      return "系统";
  }
}

function ago(ts: number | undefined): string {
  if (!ts) return "—";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

/** 绝对时刻（详情抽屉用：相对时间看「多久以前」，绝对时间看「哪一刻」）。 */
function when(ts: number | undefined): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(
    d.getMinutes(),
  )}:${p(d.getSeconds())}`;
}

/** Bot 级任务页。 */
export function TasksPage({ botId }: { botId: string }) {
  const { state, toast } = useApp();
  const { taskVersion } = state;
  const [tasks, setTasks] = useState<BotTask[]>([]);
  const [listState, setListState] = useState<TaskListState>({});
  const [available, setAvailable] = useState(0);
  const [running, setRunning] = useState(0);
  const [showRejected, setShowRejected] = useState(false);
  const [dialog, setDialog] = useState(false);
  const [page, setPage] = useState(1);
  /** 详情抽屉里选中的任务 id（null = 关着）。只存 id，内容从列表里取，状态变了抽屉跟着变。 */
  const [selId, setSelId] = useState<string | null>(null);
  /** 静默窗内联编辑：null = 不在编辑，string = 输入框里的分钟数。 */
  const [idleEdit, setIdleEdit] = useState<string | null>(null);

  const toastRef = useRef(toast);
  toastRef.current = toast;
  const failedRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const res = await rpc.taskList({ botId, includeRejected: showRejected });
      setTasks(res.tasks);
      setListState(res.state);
      setAvailable(res.available);
      setRunning(res.running);
      failedRef.current = false;
    } catch (err) {
      if (!failedRef.current) {
        failedRef.current = true;
        toastRef.current(`读取任务失败：${describe(err)}`, "error");
      }
    }
  }, [botId, showRejected]);

  useEffect(() => {
    void load();
  }, [load, taskVersion]);

  async function decide(task: BotTask, approve: boolean): Promise<void> {
    let reason: string | undefined;
    if (!approve) {
      const input = window.prompt(`拒绝「${preview(task.description)}」的原因（可留空）：`, "");
      if (input === null) return;
      reason = input.trim() || undefined;
    }
    try {
      await rpc.taskDecide({ botId, taskId: task.id, approve, ...(reason ? { reason } : {}) });
      toast(approve ? "已同意，加入队列" : "已拒绝");
      await load();
    } catch (err) {
      toast(`操作失败：${describe(err)}`, "error");
    }
  }

  async function remove(task: BotTask): Promise<void> {
    if (!window.confirm(`删除任务「${preview(task.description)}」？`)) return;
    try {
      await rpc.taskDelete({ botId, taskId: task.id });
      toast("已删除");
      await load();
    } catch (err) {
      toast(`删除失败：${describe(err)}`, "error");
    }
  }

  async function retry(task: BotTask): Promise<void> {
    try {
      await rpc.taskRetry({ botId, taskId: task.id });
      toast("已重新入队");
      await load();
    } catch (err) {
      toast(`重试失败：${describe(err)}`, "error");
    }
  }

  /** 保存静默窗（分钟）。空串 = 恢复缺省（10 分钟）。 */
  async function saveIdle(): Promise<void> {
    if (idleEdit === null) return;
    const raw = idleEdit.trim();
    let ms: number | null;
    if (raw === "") {
      ms = null;
    } else {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        toast("静默窗要填 0 或正整数（分钟）", "error");
        return;
      }
      ms = Math.round(n) * 60_000;
    }
    try {
      await rpc.taskRunnerConfig({ botId, idleMs: ms });
      setIdleEdit(null);
      toast(ms === null ? "已恢复缺省静默窗（10 分钟）" : `静默窗已设为 ${Math.round(ms / 60_000)} 分钟`);
      await load();
    } catch (err) {
      toast(`保存失败：${describe(err)}`, "error");
    }
  }

  const pending = tasks.filter((t) => t.status === "proposed").length;
  /** 静默窗分钟数（缺省 10）。 */
  const idleMinutes = Math.round((listState.runnerIdleMs ?? 10 * 60_000) / 60_000);

  /**
   * 列表排序（只影响界面展示，不动服务端 `task.list` 的队列口径）：
   *   1. 状态：待审批 > 已入队 > 其余（执行中 / 已完成 / 失败 / 已拒绝）
   *   2. 待审批 / 已入队内部：优先级 急 > 一般 > 以后（PRIORITY_WEIGHT 降序）
   *   3. 创建时间倒序（「其余」只看时间，不再按优先级）
   *
   * createdAt 与 proposedAt 同刻写入，旧数据缺 createdAt 时回退到 proposedAt，
   * 避免出现 NaN 把顺序打乱。
   */
  const ordered = useMemo(() => {
    const statusRank = (t: BotTask): number =>
      t.status === "proposed" ? 0 : t.status === "approved" ? 1 : 2;
    return [...tasks].sort((a, b) => {
      const sa = statusRank(a);
      const sb = statusRank(b);
      if (sa !== sb) return sa - sb;
      // 「其余」不参与优先级排序，纯按创建时间倒序。
      if (sa < 2) {
        const pa = PRIORITY_WEIGHT[a.priority] ?? 0;
        const pb = PRIORITY_WEIGHT[b.priority] ?? 0;
        if (pa !== pb) return pb - pa;
      }
      return (
        (b.createdAt ?? b.proposedAt) - (a.createdAt ?? a.proposedAt) ||
        a.id.localeCompare(b.id)
      );
    });
  }, [tasks]);

  const totalPages = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE));
  /** 删除 / 切「显示已拒绝」后总页数会变，页码要夹回合法范围。 */
  const safePage = Math.min(page, totalPages);
  const visible = ordered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const closeDetail = useCallback(() => setSelId(null), []);
  /** 选中的任务：任务被删后自然变 null，抽屉随之关闭。 */
  const selected = selId ? (ordered.find((t) => t.id === selId) ?? null) : null;

  // 换 Bot 或切筛选后回到第一页（否则会停在一个空页上）。
  useEffect(() => {
    setPage(1);
  }, [botId, showRejected]);

  return (
    <div className={s.page}>
      <div className={s.head}>
        <div>
          <h2>任务</h2>
          <div className={s.sub}>
            有可执行任务时由任务 runner 按序执行，任务会发送到主会话，遵守忙时退避原则。
          </div>
        </div>
        <div className={s.headActions}>
          <label className={s.check}>
            <input
              type="checkbox"
              checked={showRejected}
              onChange={(e) => setShowRejected(e.target.checked)}
            />
            显示已拒绝
          </label>
          <button
            className={s.primary}
            type="button"
            onClick={() => {
              // 弹窗是模态的，别和抽屉叠两层。
              setSelId(null);
              setDialog(true);
            }}
          >
            ＋ 新建任务
          </button>
        </div>
      </div>

      <div className={s.statusBar}>
        <span className={s.statusStrong}>可用 {available} 条</span>
        <span className={s.sep}>·</span>
        {running > 0 ? (
          <span className={s.statusOn}>执行中 {running} 条</span>
        ) : available > 0 ? (
          <span className={s.statusOn}>runner 已启用</span>
        ) : (
          <span className={s.statusOff}>runner 已停用（队列为空）</span>
        )}
        {pending > 0 ? (
          <>
            <span className={s.sep}>·</span>
            <span className={s.warn}>{pending} 条待审批</span>
          </>
        ) : null}
        {listState.lastBackoffReason ? (
          <>
            <span className={s.sep}>·</span>
            <span className={s.muted}>上次退避：{listState.lastBackoffReason}</span>
          </>
        ) : null}
        <span className={s.sp} />
        {/* 静默窗：点一下就地变输入框，回车 / 失焦保存；空串 = 恢复缺省 10 分钟 */}
        {idleEdit === null ? (
          <button
            className={s.idleChip}
            type="button"
            title="距上次对话结束不足这么久，runner 不自动开工（点一下改）"
            onClick={() => setIdleEdit(String(idleMinutes))}
          >
            静默窗 {idleMinutes} 分钟 ✎
          </button>
        ) : (
          <span className={s.idleEdit}>
            <span>静默窗</span>
            <input
              autoFocus
              type="number"
              min={0}
              max={360}
              value={idleEdit}
              onChange={(e) => setIdleEdit(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveIdle();
                else if (e.key === "Escape") setIdleEdit(null);
              }}
              onBlur={() => void saveIdle()}
            />
            <span>分钟（0 = 只看「Bot 正在跑回合」；留空恢复缺省 10）</span>
          </span>
        )}
      </div>

      {tasks.length === 0 ? (
        <div className={s.empty}>
          还没有任务。点「新建任务」加一条，或在对话里让 Bot 提案（自治回合提的会先进入待审批）。
        </div>
      ) : (
        <div className={s.table}>
          <div className={`${s.row} ${s.rowHead}`}>
            <span>ID</span>
            <span>描述</span>
            <span>原因</span>
            <span>来源</span>
            <span>状态</span>
            <span>提出</span>
            <span>完成</span>
            <span>操作</span>
          </div>
          {visible.map((task) => (
            <div
              key={task.id}
              className={task.id === selId ? `${s.row} ${s.rowSel}` : s.row}
              onClick={(e) => {
                // 行内按钮与可点选的 ID 单元格不触发详情：复制 ID / 点操作不能被抽屉抢走。
                const t = e.target;
                if (!(t instanceof Element)) return;
                if (t.closest("button") || t.closest(`.${s.cellId}`)) return;
                setSelId((cur) => (cur === task.id ? null : task.id));
              }}
            >
              <div className={s.cellId} title={`任务 ID：${task.id}（点击可全选）`}>
                {task.id}
              </div>
              <div className={s.cellTitle}>
                <div className={s.title}>
                  {task.priority !== "normal" ? (
                    <span className={s.prio} data-p={task.priority}>
                      {PRIORITY_LABEL[task.priority]}
                    </span>
                  ) : null}
                  {preview(task.description)}
                </div>
                {task.note ? (
                  <div className={`${s.note} ${s.clamp2}`}>结果：{task.note}</div>
                ) : null}
                {task.lastError ? (
                  <div className={`${s.error} ${s.clamp2}`}>错误：{task.lastError}</div>
                ) : null}
              </div>
              <div className={`${s.cellMuted} ${s.clamp2}`}>{task.reason ?? "—"}</div>
              <div>
                <span className={s.badge}>{sourceLabel(task)}</span>
              </div>
              <div>
                <span className={s.status} data-st={task.status}>
                  {STATUS_LABEL[task.status]}
                </span>
                {task.attempts > 1 ? <span className={s.attempts}>重试 {task.attempts}</span> : null}
                {task.status === "running" && task.heartbeatAt ? (
                  <span className={s.attempts}>心跳 {ago(task.heartbeatAt)}</span>
                ) : null}
              </div>
              <div className={s.cellMuted}>{ago(task.proposedAt)}</div>
              <div className={s.cellMuted}>{ago(task.finishedAt)}</div>
              <div className={s.cellActions}>
                {task.status === "proposed" ? (
                  <>
                    <button className={s.ok} type="button" onClick={() => void decide(task, true)}>
                      同意
                    </button>
                    <button type="button" onClick={() => void decide(task, false)}>
                      拒绝
                    </button>
                  </>
                ) : null}
                {task.status === "failed" ? (
                  <button type="button" onClick={() => void retry(task)}>
                    重试
                  </button>
                ) : null}
                {["proposed", "approved", "rejected", "done", "failed"].includes(task.status) ? (
                  <button className={s.danger} type="button" onClick={() => void remove(task)}>
                    删除
                  </button>
                ) : null}
                {task.status === "running" ? <span className={s.muted}>—</span> : null}
              </div>
            </div>
          ))}
          <div className={s.pager}>
            <span className={s.pagerInfo}>
              共 {ordered.length} 条 · 按创建时间从新到旧 · 点一行看详情
            </span>
            <span className={s.sp} />
            <button
              className={s.pageBtn}
              type="button"
              disabled={safePage <= 1}
              onClick={() => setPage(safePage - 1)}
            >
              上一页
            </button>
            <span className={s.pageInfo}>
              第 {safePage} / {totalPages} 页
            </span>
            <button
              className={s.pageBtn}
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => setPage(safePage + 1)}
            >
              下一页
            </button>
          </div>
        </div>
      )}

      {selected ? (
        <TaskDetail
          task={selected}
          onClose={closeDetail}
          onDecide={decide}
          onRetry={retry}
          onRemove={remove}
        />
      ) : null}

      {dialog ? (
        <NewTaskDialog
          botId={botId}
          onClose={() => setDialog(false)}
          onCreated={async () => {
            setDialog(false);
            await load();
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * 任务详情抽屉：点列表行从右侧滑出。
 *
 * 列表里长文本一律截断（预览 100 字 / 两行），原生 title 悬浮窗又装不下几十行，
 * 所以完整内容统一放到这里：可滚动、可选中复制，操作按钮也跟着过来 ——
 * 抽屉盖住表格右半边时仍然能同意 / 重试 / 删除。
 */
function TaskDetail({
  task,
  onClose,
  onDecide,
  onRetry,
  onRemove,
}: {
  task: BotTask;
  onClose: () => void;
  onDecide: (task: BotTask, approve: boolean) => Promise<void>;
  onRetry: (task: BotTask) => Promise<void>;
  onRemove: (task: BotTask) => Promise<void>;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const created = task.createdAt ?? task.proposedAt;
  const canDelete = ["proposed", "approved", "rejected", "done", "failed"].includes(task.status);

  return (
    <aside className={s.drawer} aria-label="任务详情">
      <div className={s.dHead}>
        <span className={s.dId} title={`任务 ID：${task.id}`}>
          {task.id}
        </span>
        {task.priority !== "normal" ? (
          <span className={s.prio} data-p={task.priority}>
            {PRIORITY_LABEL[task.priority]}
          </span>
        ) : null}
        <span className={s.status} data-st={task.status}>
          {STATUS_LABEL[task.status]}
        </span>
        <button className={s.dClose} type="button" onClick={onClose} aria-label="关闭详情">
          ✕
        </button>
      </div>

      <div className={s.dBody}>
        <dl className={s.dMeta}>
          <dt>来源</dt>
          <dd>
            {sourceLabel(task)}
            {task.source.kind === "task" ? `（父任务 ${task.source.parentId}）` : ""}
          </dd>
          <dt>创建</dt>
          <dd>
            {when(created)}（{ago(created)}）
          </dd>
          <dt>提出</dt>
          <dd>{when(task.proposedAt)}</dd>
          {task.decidedAt ? (
            <>
              <dt>决定</dt>
              <dd>{when(task.decidedAt)}</dd>
            </>
          ) : null}
          {task.startedAt ? (
            <>
              <dt>开始</dt>
              <dd>{when(task.startedAt)}</dd>
            </>
          ) : null}
          {task.finishedAt ? (
            <>
              <dt>完成</dt>
              <dd>{when(task.finishedAt)}</dd>
            </>
          ) : null}
          {task.attempts > 1 ? (
            <>
              <dt>重试</dt>
              <dd>{task.attempts} 次</dd>
            </>
          ) : null}
          {task.heartbeatAt ? (
            <>
              <dt>心跳</dt>
              <dd>{ago(task.heartbeatAt)}</dd>
            </>
          ) : null}
        </dl>

        <section className={s.dSec}>
          <div className={s.dSecHead}>描述（{task.description.length} 字）</div>
          {/* 等宽 + 保留换行：描述里常贴着模型原文 / 列表，比例字体会把对齐糊掉。 */}
          <div className={`${s.dText} ${s.dMono}`}>{task.description}</div>
        </section>

        {task.reason ? (
          <section className={s.dSec}>
            <div className={s.dSecHead}>原因</div>
            <div className={s.dText}>{task.reason}</div>
          </section>
        ) : null}

        {task.rejectReason ? (
          <section className={s.dSec}>
            <div className={s.dSecHead}>拒绝原因</div>
            <div className={s.dText}>{task.rejectReason}</div>
          </section>
        ) : null}

        {task.note ? (
          <section className={s.dSec}>
            <div className={s.dSecHead}>结果</div>
            <div className={`${s.dText} ${s.dNote}`}>{task.note}</div>
          </section>
        ) : null}

        {task.lastError ? (
          <section className={s.dSec}>
            <div className={s.dSecHead}>错误</div>
            <div className={`${s.dText} ${s.dErr}`}>{task.lastError}</div>
          </section>
        ) : null}
      </div>

      {/* 复用列表操作按钮的样式（.cellActions），只补一层页脚外观。 */}
      <div className={`${s.cellActions} ${s.dFoot}`}>
        {task.status === "proposed" ? (
          <>
            <button className={s.ok} type="button" onClick={() => void onDecide(task, true)}>
              同意
            </button>
            <button type="button" onClick={() => void onDecide(task, false)}>
              拒绝
            </button>
          </>
        ) : null}
        {task.status === "failed" ? (
          <button type="button" onClick={() => void onRetry(task)}>
            重试
          </button>
        ) : null}
        {canDelete ? (
          <button className={s.danger} type="button" onClick={() => void onRemove(task)}>
            删除
          </button>
        ) : null}
        {task.status === "running" ? <span className={s.muted}>执行中，暂不可操作</span> : null}
        <span className={s.sp} />
        <button type="button" onClick={onClose}>
          关闭
        </button>
      </div>
    </aside>
  );
}

/** 新建任务弹窗。 */
function NewTaskDialog({
  botId,
  onClose,
  onCreated,
}: {
  botId: string;
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const { toast } = useApp();
  const [text, setText] = useState("");
  const [reason, setReason] = useState("");
  const [priority, setPriority] = useState<TaskPriority>("normal");
  const [busy, setBusy] = useState(false);

  const canSubmit = text.trim().length > 0 && !busy;

  async function submit(): Promise<void> {
    if (!canSubmit) return;
    setBusy(true);
    try {
      await rpc.taskCreate({
        botId,
        description: text.trim(),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        priority,
      });
      toast("已创建任务");
      await onCreated();
    } catch (err) {
      toast(`创建失败：${describe(err)}`, "error");
      setBusy(false);
    }
  }

  return (
    <div className={s.mask} onClick={onClose} role="presentation">
      <div className={s.dialog} onClick={(e) => e.stopPropagation()} role="presentation">
        <h3>新建任务</h3>
        <label className={s.field}>
          <span>任务描述</span>
          <textarea
            autoFocus
            rows={4}
            value={text}
            placeholder="要做什么、范围与验收标准；几句话写清即可"
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <label className={s.field}>
          <span>原因</span>
          <input
            value={reason}
            placeholder="为什么做这条（可留空）"
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
        <label className={s.field}>
          <span>优先级</span>
          <select value={priority} onChange={(e) => setPriority(e.target.value as TaskPriority)}>
            <option value="blocker">急</option>
            <option value="normal">一般</option>
          </select>
        </label>
        <div className={s.dialogActions}>
          <button type="button" onClick={onClose}>
            取消
          </button>
          <button className={s.primary} type="button" disabled={!canSubmit} onClick={() => void submit()}>
            {busy ? "创建中…" : "创建"}
          </button>
        </div>
      </div>
    </div>
  );
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
