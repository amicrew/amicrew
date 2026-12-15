/**
 * 任务列表面板 —— Bot 配置 › 任务。
 *
 * 与「定时任务」的区别：
 *   定时任务 = 「几点干什么」的闹钟；任务 = 「要干什么」的清单，有审批与生命周期。
 *
 * 顶部状态条回答一个关键问题：**为什么没在跑**（队列空 / Bot 忙 / 静默期）。
 * 没有它的话，用户看到 approved 任务躺着不动只会以为坏了。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  rpc,
  type BotTask,
  type TaskListState,
  type TaskPriority,
  type TaskStatus,
} from "../lib/rpc";
import { useApp } from "../state/store";
import s from "./tasks.module.css";
import { Icon } from "./Icon";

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

/** Bot 级任务页。 */
export function TasksPage({ botId }: { botId: string }) {
  const { state, toast } = useApp();
  const { taskVersion } = state;
  const [tasks, setTasks] = useState<BotTask[]>([]);
  const [listState, setListState] = useState<TaskListState>({});
  const [available, setAvailable] = useState(0);
  const [showRejected, setShowRejected] = useState(false);
  const [dialog, setDialog] = useState(false);

  const toastRef = useRef(toast);
  toastRef.current = toast;
  const failedRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const res = await rpc.taskList({ botId, includeRejected: showRejected });
      setTasks(res.tasks);
      setListState(res.state);
      setAvailable(res.available);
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

  const pending = tasks.filter((t) => t.status === "proposed").length;

  return (
    <div className={s.page}>
      <div className={s.head}>
        <div>
          <h2>任务</h2>
          <div className={s.sub}>
            有可执行任务时由任务 runner 按序执行；队列为空则 runner 自动停用（不产生任何消耗）。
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
          <button className={s.primary} type="button" onClick={() => setDialog(true)}>
            <Icon name="plus" size={14} className="ico" /> 新建任务
          </button>
        </div>
      </div>

      <div className={s.statusBar}>
        <span className={s.statusStrong}>可用 {available} 条</span>
        <span className={s.sep}>·</span>
        {available > 0 ? (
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
          {tasks.map((task) => (
            <div key={task.id} className={s.row}>
              <div className={s.cellId} title={`任务 ID：${task.id}（点击可全选）`}>
                {task.id}
              </div>
              <div className={s.cellTitle}>
                <div className={s.title} title={task.description}>
                  {task.priority !== "normal" ? (
                    <span className={s.prio} data-p={task.priority}>
                      {PRIORITY_LABEL[task.priority]}
                    </span>
                  ) : null}
                  {preview(task.description)}
                </div>
                {task.note ? <div className={s.note}>结果：{task.note}</div> : null}
                {task.lastError ? <div className={s.error}>错误：{task.lastError}</div> : null}
              </div>
              <div className={s.cellMuted}>{task.reason ?? "—"}</div>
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
        </div>
      )}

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
            <option value="blocker">急（先干）</option>
            <option value="normal">一般</option>
            <option value="backlog">以后再说</option>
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
