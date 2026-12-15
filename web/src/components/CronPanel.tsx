/**
 * 定时任务面板。
 *
 * 只在「Bot 配置 › 定时任务」里用（左栏任务卡 + 右侧详情与执行记录）。
 * 定时任务是 Bot 级资源，没有全局总览页。
 *
 * 「下次触发」不自己算 —— 后端用 croner 算好后随任务一起返回 `nextRunAt`，
 * 前端只负责按本地时区格式化（避免在前端再实现一套 cron 解析）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rpc, type CronRun, type CronTask } from "../lib/rpc";
import { useApp } from "../state/store";
import s from "./cron.module.css";
import { Icon } from "./Icon";

/** 执行记录每页条数（每页 5 条）。 */
const PAGE_SIZE = 5;

/** 摘要列只露 3 行；超过这个长度就给「查看全文」（约等于 3 行汉字）。 */
const SUMMARY_LONG = 60;

/** 常用调度（写进输入框的值，用户可继续改）。 */
const PRESETS: { label: string; value: string }[] = [
  { label: "每天 09:00", value: "0 9 * * *" },
  { label: "每 30 分钟", value: "*/30 * * * *" },
  { label: "每小时整点", value: "0 * * * *" },
  { label: "工作日 09:00", value: "0 9 * * 1-5" },
  { label: "每周一 09:00", value: "0 9 * * 1" },
  { label: "每月 1 日 09:00", value: "0 9 1 * *" },
];

/** Bot 级定时任务页。 */
export function CronPage({ botId }: { botId: string }) {
  const { state, toast } = useApp();
  const { cronVersion } = state;
  const [tasks, setTasks] = useState<CronTask[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ mode: "create" | "edit"; task?: CronTask } | null>(null);

  // toast 走 ref —— load 不依赖它，失败也不会引发「请求 → 报错 → toast → 重渲染 → 重试」的循环
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const failedRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const res = await rpc.cronList(botId);
      setTasks(res.tasks);
      failedRef.current = false;
      setSelectedId((cur) =>
        cur && res.tasks.some((t) => t.id === cur) ? cur : (res.tasks[0]?.id ?? null),
      );
    } catch (err) {
      // 同一个错误只提示一次（服务挂了也不该弹个不完）
      if (!failedRef.current) {
        failedRef.current = true;
        toastRef.current(`读取定时任务失败：${describe(err)}`, "error");
      }
    }
  }, [botId]);

  // cron 事件到达时重新拉（任务可能被模型改过）
  useEffect(() => {
    void load();
  }, [load, cronVersion]);

  const selected = tasks.find((t) => t.id === selectedId) ?? null;

  async function toggle(task: CronTask): Promise<void> {
    try {
      await rpc.cronToggle({ botId: task.botId, taskId: task.id, enabled: !task.enabled });
      toast(task.enabled ? `已停用「${task.name}」` : `已启用「${task.name}」`);
      await load();
    } catch (err) {
      toast(`操作失败：${describe(err)}`, "error");
    }
  }

  async function remove(task: CronTask): Promise<void> {
    if (!window.confirm(`删除定时任务「${task.name}」？\n删除后不可恢复。`)) return;
    try {
      await rpc.cronDelete({ botId: task.botId, taskId: task.id });
      toast(`已删除「${task.name}」`);
      await load();
    } catch (err) {
      toast(`删除失败：${describe(err)}`, "error");
    }
  }

  return (
    <div className={s.page}>
      <div className={s.head}>
        <div>
          <h2>定时任务</h2>
          <div className={s.sub}>
            到点后由 Bot 自动执行，结果回到该 Bot 的会话。任务依赖服务常驻。
          </div>
        </div>
      </div>

      <div className={s.wrap}>
        <aside className={s.side}>
          <button
            className={s.newTile}
            type="button"
            onClick={() => setDialog({ mode: "create" })}
          >
            <Icon name="plus" size={14} className={s.newIcon} />
            <span>新建定时任务</span>
          </button>

          <div className={s.cards}>
            {tasks.map((task) => (
              <TaskCard
                key={task.id}
                task={task}
                active={task.id === selectedId}
                menuOpen={menuFor === task.id}
                onSelect={() => {
                  setSelectedId(task.id);
                  setMenuFor(null);
                }}
                onToggleMenu={() => setMenuFor(menuFor === task.id ? null : task.id)}
                onEdit={() => {
                  setMenuFor(null);
                  setDialog({ mode: "edit", task });
                }}
                onDelete={() => {
                  setMenuFor(null);
                  void remove(task);
                }}
                onToggle={() => void toggle(task)}
              />
            ))}
            {tasks.length === 0 ? (
              <div className={s.emptySide}>还没有定时任务。点上方磁贴新建，或在对话里直接说「每天 9 点帮我巡检」。</div>
            ) : null}
          </div>
        </aside>

        <section className={s.detail}>
          {selected ? (
            <TaskDetail
              key={selected.id}
              task={selected}
              onToggle={() => void toggle(selected)}
              onEdit={() => setDialog({ mode: "edit", task: selected })}
            />
          ) : (
            <div className={s.emptyMain}>
              <div className={s.emptyIcon}><Icon name="clock" size={24} /></div>
              <div>左侧选择一个定时任务查看详情与执行记录。</div>
            </div>
          )}
        </section>
      </div>

      {dialog ? (
        <CronDialog
          mode={dialog.mode}
          task={dialog.task}
          defaultBotId={botId}
          onClose={() => setDialog(null)}
          onSaved={async (taskId) => {
            setDialog(null);
            setSelectedId(taskId);
            await load();
          }}
        />
      ) : null}
    </div>
  );
}

/** 任务卡 —— 名称 · 调度 · 启用状态 · 上次执行 · 下次触发。 */
function TaskCard(props: {
  task: CronTask;
  active: boolean;
  menuOpen: boolean;
  onSelect: () => void;
  onToggleMenu: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onToggle: () => void;
}) {
  const { task } = props;
  return (
    <div
      className={props.active ? `${s.card} ${s.cardOn}` : s.card}
      onClick={props.onSelect}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") props.onSelect();
      }}
    >
      <div className={s.cardTop}>
        <span className={s.cardName}>{task.name}</span>
        {task.target === "session" ? (
          <span className={s.sessionTag}>{task.fresh && task.schedule.kind === "cron" ? "独立·每日" : "独立"}</span>
        ) : null}
        {task.busy?.mode === "defer" ? <span className={s.deferTag}>退避</span> : null}
        {waitingIdle(task) ? <span className={s.warnTag}>等空闲</span> : null}
        {task.running ? <span className={s.spin} title="运行中" /> : null}
        <button
          className={s.dots}
          type="button"
          title="更多"
          onClick={(e) => {
            e.stopPropagation();
            props.onToggleMenu();
          }}
        >
          <Icon name="more" size={16} className="ico" />
        </button>
        {props.menuOpen ? (
          <div className={s.menu} onClick={(e) => e.stopPropagation()}>
            <button type="button" onClick={props.onEdit}>
              编辑
            </button>
            <button type="button" onClick={props.onToggle}>
              {task.enabled ? "停用" : "启用"}
            </button>
            <button type="button" className={s.danger} onClick={props.onDelete}>
              删除
            </button>
          </div>
        ) : null}
      </div>

      <div className={s.cardMeta}>
        <span className={s.mono}>{scheduleText(task)}</span>
      </div>

      <div className={s.cardMeta}>
        {task.enabled ? (
          <span className={s.on}>启用</span>
        ) : (
          <span className={s.off}>停用</span>
        )}
        <span className={s.sep} />
        <span className={s.muted}>下次</span>
        <span>{task.enabled ? (task.nextRunAt ? fmtNext(task.nextRunAt) : "—") : "已停用"}</span>
      </div>

      <div className={s.cardMeta}>
        <span className={s.muted}>上次</span>
        <span>{task.lastRun ? runText(task.lastRun) : "从未执行"}</span>
      </div>
    </div>
  );
}

/** 右侧详情 —— 上方任务名 + 提示词，下方执行记录表。 */
function TaskDetail({
  task,
  onToggle,
  onEdit,
}: {
  task: CronTask;
  onToggle: () => void;
  onEdit: () => void;
}) {
  const { state, toast } = useApp();
  const botName = state.bots.find((b) => b.id === task.botId)?.name ?? task.botId;
  // 独立会话的 id 由任务 id 派生（服务端 `cronSessionId`）：`fresh` 任务多一天日期后缀
  const sessionId = task.fresh === true ? `c_${task.id}_${dayStamp()}` : `c_${task.id}`;

  // 停止 —— 与主会话同一个 abort 通道，服务端按 turnId 定位运行时
  async function stop(): Promise<void> {
    const turnId = task.running?.turnId;
    if (!turnId) return;
    try {
      const res = await rpc.turnAbort(turnId);
      toast(res.aborted ? "已请求停止" : "回合已经结束了");
    } catch (err) {
      toast(`停止失败：${describe(err)}`, "error");
    }
  }

  async function copySessionId(): Promise<void> {
    try {
      await navigator.clipboard.writeText(sessionId);
      toast(`已复制 ${sessionId}`);
    } catch {
      toast("复制失败，请手动选中", "error");
    }
  }

  return (
    <>
      <div className={s.detailHead}>
        <div className={s.detailTitle}>
          <h3>
            {task.name}
            {task.running ? <span className={s.spin} title="运行中" /> : null}
          </h3>
          <div className={s.detailBadges}>
            <span className={s.mono}>{scheduleText(task)}</span>
            {task.schedule.kind === "cron" ? (
              <span className={s.muted}>{task.schedule.tz}</span>
            ) : null}
            <span className={s.muted}>{botName}</span>
            {task.target === "session" ? (
              <span className={s.sessionTag}>
                {task.fresh && task.schedule.kind === "cron" ? "独立会话 · 每日" : "独立会话"}
              </span>
            ) : null}
          </div>
        </div>
        <div className={s.detailActions}>
          {task.running ? (
            <button className={s.btn} type="button" onClick={() => void stop()}>
              停止
            </button>
          ) : null}
          <button className={s.btn} type="button" onClick={onToggle}>
            {task.enabled ? "停用" : "启用"}
          </button>
          <button className={s.btn} type="button" onClick={onEdit}>
            编辑
          </button>
        </div>
      </div>

      <div className={s.promptBox}>
        <div className={s.promptLabel}>提示词</div>
        <div className={s.promptText}>{task.prompt}</div>
        <div className={s.promptFoot}>
          {task.target === "session"
            ? "独立会话执行：不干预主会话状态（不写 bot.status / 不推回合事件），摘要进执行记录"
            : "跑在这个 Bot 的会话里，结果留在会话中"}
          {" · 不自动发渠道，要通知用户由 Bot 调 amicrew_message"}
          {task.createdBy?.kind === "channel" ? " · 由渠道创建" : ""}
          {task.updatedBy
            ? ` · 最近修改：${operatorText(task.updatedBy)} ${fmtPast(task.modifiedAt)}`
            : ""}
        </div>
        {task.target === "session" ? (
          <div className={s.sessionRow}>
            {/* 独立会话不进索引 —— 想直接看这条线的完整过程，只能靠这个 id */}
            <code className={s.sessionId}>{sessionId}</code>
            <button className={s.linkBtn} type="button" onClick={() => void copySessionId()}>
              复制
            </button>
            <span className={s.muted}>
              bots/{task.botId}/cron/{sessionId}.jsonl
              {task.fresh ? "（按触发日期）" : ""}
            </span>
          </div>
        ) : null}
      </div>

      <RunTable task={task} onError={(msg) => toast(msg, "error")} />
    </>
  );
}

/** 执行记录表 —— 每页 5 条。 */
function RunTable({ task, onError }: { task: CronTask; onError: (msg: string) => void }) {
  const [runs, setRuns] = useState<CronRun[]>([]);
  const [cursors, setCursors] = useState<number[]>([]);
  const [loading, setLoading] = useState(false);
  /** 摘要全文弹窗（列宽只够露 3 行） */
  const [detail, setDetail] = useState<CronRun | null>(null);

  // onError 走 ref —— 父组件每次渲染都会传新的箭头函数，
  // 直接进依赖会导致 load 变化 → effect 重跑 → 重复请求
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const cursor = cursors.length ? cursors[cursors.length - 1] : undefined;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await rpc.cronRuns({
        botId: task.botId,
        taskId: task.id,
        limit: PAGE_SIZE,
        ...(cursor !== undefined ? { before: cursor } : {}),
      });
      setRuns(res.runs);
    } catch (err) {
      onErrorRef.current(`读取执行记录失败：${describe(err)}`);
    } finally {
      setLoading(false);
    }
  }, [task.botId, task.id, cursor]);

  useEffect(() => {
    void load();
  }, [load]);

  const oldest = runs.length ? runs[runs.length - 1]!.startedAt : undefined;
  const hasNext = runs.length === PAGE_SIZE;

  return (
    <>
      <div className={s.runs}>
        <div className={s.runsHead}>
          <h4>执行记录</h4>
          <div className={s.sp} />
          <button className={s.pageBtn} type="button" disabled={cursors.length === 0} onClick={() => setCursors((c) => c.slice(0, -1))}>
            上一页
          </button>
          <span className={s.pageInfo}>第 {cursors.length + 1} 页</span>
          <button
            className={s.pageBtn}
            type="button"
            disabled={!hasNext || oldest === undefined}
            onClick={() => setCursors((c) => [...c, oldest!])}
          >
            下一页
          </button>
        </div>

        <table className={s.tbl}>
          <thead>
            <tr>
              <th>执行时间</th>
              <th>结果</th>
              <th>耗时</th>
              <th>输出摘要</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <tr key={run.id}>
                <td>{fmtPast(run.startedAt)}</td>
                <td>
                  <span className={runClass(run.status)}>{statusText(run.status)}</span>
                </td>
                <td>{run.durationMs !== undefined ? fmtDuration(run.durationMs) : "—"}</td>
                <td className={s.summary}>
                  <div className={s.summaryClamp}>{runBody(run)}</div>
                  {runBody(run).length > SUMMARY_LONG ? (
                    <button
                      className={`${s.linkBtn} ${s.summaryMore}`}
                      type="button"
                      onClick={() => setDetail(run)}
                    >
                      查看全文
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
            {runs.length === 0 && !loading ? (
              <tr>
                <td colSpan={4} className={s.muted}>
                  还没有执行记录
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {detail ? (
        <div className={s.mask} onClick={() => setDetail(null)}>
          <div className={s.dlg} onClick={(e) => e.stopPropagation()}>
            <div className={s.dlgHead}>
              <h3>执行详情</h3>
              <button className={s.close} type="button" onClick={() => setDetail(null)}>
                <Icon name="close" size={14} className="ico" />
              </button>
            </div>
            <div className={s.dlgBody}>
              <div className={s.runMeta}>
                <span>{fmtPast(detail.startedAt)}</span>
                <span className={runClass(detail.status)}>{statusText(detail.status)}</span>
                {detail.durationMs !== undefined ? <span>{fmtDuration(detail.durationMs)}</span> : null}
                {detail.target === "session" ? <span className={s.sessionTag}>独立会话</span> : null}
              </div>
              {detail.summary ? (
                <>
                  <div className={s.runBlockLabel}>输出摘要</div>
                  <div className={s.runBlock}>{detail.summary}</div>
                </>
              ) : null}
              {detail.error ? (
                <>
                  <div className={s.runBlockLabel}>错误</div>
                  <div className={s.runBlock}>{detail.error}</div>
                </>
              ) : null}
              {!detail.summary && !detail.error ? (
                <div className={s.muted}>这次执行没有输出摘要</div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

/** 新建 / 编辑弹窗。 */
function CronDialog({
  mode,
  task,
  defaultBotId,
  onClose,
  onSaved,
}: {
  mode: "create" | "edit";
  task?: CronTask;
  defaultBotId: string;
  onClose: () => void;
  onSaved: (taskId: string) => void | Promise<void>;
}) {
  const { state, toast } = useApp();
  const isOnce = task?.schedule.kind === "once";

  const [name, setName] = useState(task?.name ?? "");
  const [botId, setBotId] = useState(task?.botId ?? defaultBotId);
  const [kind, setKind] = useState<"cron" | "once">(isOnce ? "once" : "cron");
  const [expr, setExpr] = useState(task?.schedule.kind === "cron" ? task.schedule.expr : "0 9 * * *");
  const [onceAt, setOnceAt] = useState(
    task?.schedule.kind === "once" ? toLocalInput(task.schedule.at) : "",
  );
  const [prompt, setPrompt] = useState(task?.prompt ?? "");
  const [enabled, setEnabled] = useState(task?.enabled ?? true);
  const [target, setTarget] = useState<"main" | "session">(task?.target ?? "main");
  // 「每天一份」只对独立会话有意义；主会话下勾选无效（服务端也会静默丢弃）
  const [fresh, setFresh] = useState(task?.fresh === true);
  const [busy, setBusy] = useState(false);
  const [defer, setDefer] = useState(task?.busy?.mode === "defer");
  const [idleMin, setIdleMin] = useState(
    String(task?.busy?.idleMs ? Math.round(task.busy.idleMs / 60_000) : 20),
  );
  const [retryMin, setRetryMin] = useState(
    String(task?.busy?.retryMs ? Math.round(task.busy.retryMs / 60_000) : 10),
  );

  const bots = useMemo(() => state.bots, [state.bots]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function save(): Promise<void> {
    if (!name.trim()) {
      toast("请填写任务名称", "error");
      return;
    }
    if (!prompt.trim()) {
      toast("请填写提示词（到点后交给模型执行的指令）", "error");
      return;
    }

    let schedule: string;
    if (kind === "once") {
      if (!onceAt) {
        toast("请选择执行时刻", "error");
        return;
      }
      const ts = new Date(onceAt).getTime();
      if (!Number.isFinite(ts)) {
        toast("执行时刻无效", "error");
        return;
      }
      schedule = `at ${new Date(ts).toISOString()}`;
    } else {
      if (!expr.trim()) {
        toast("请填写 cron 表达式", "error");
        return;
      }
      schedule = expr.trim();
    }

    // 退避参数：关掉时明确传 null，让服务端摘掉字段（否则「关掉」会被静默忽略）
    const busyPatch = defer
      ? {
          mode: "defer" as const,
          idleMs: Math.round(Number(idleMin) || 20) * 60_000,
          retryMs: Math.round(Number(retryMin) || 10) * 60_000,
        }
      : null;

    setBusy(true);
    try {
      let savedId = task?.id ?? "";
      if (mode === "create") {
        const res = await rpc.cronCreate({
          botId,
          name: name.trim(),
          schedule,
          prompt: prompt.trim(),
          enabled,
          target,
          ...(target === "session" && kind === "cron" && fresh ? { fresh: true } : {}),
          ...(busyPatch ? { busy: busyPatch } : {}),
          clientToken: crypto.randomUUID(),
        });
        savedId = res.task.id;
        toast(`已创建「${name.trim()}」`);
      } else if (task) {
        await rpc.cronUpdate({
          botId: task.botId,
          taskId: task.id,
          patch: {
            name: name.trim(),
            prompt: prompt.trim(),
            schedule,
            ...(enabled !== task.enabled ? { enabled } : {}),
            ...(target !== (task.target ?? "main") ? { target } : {}),
            // 只在语义有效时发 patch；切回主会话 / 改成一次性时服务端会自己摘掉 fresh
            ...(target === "session" && kind === "cron" && fresh !== (task.fresh === true)
              ? { fresh }
              : {}),
            ...(busyChanged(task, busyPatch) ? { busy: busyPatch } : {}),
          },
        });
        toast(`已保存「${name.trim()}」`);
      }
      await onSaved(savedId);
    } catch (err) {
      toast(`保存失败：${describe(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.mask} onClick={onClose}>
      <div className={s.dlg} onClick={(e) => e.stopPropagation()}>
        <div className={s.dlgHead}>
          <h3>{mode === "create" ? "新建定时任务" : "编辑定时任务"}</h3>
          <button className={s.close} type="button" onClick={onClose}>
            <Icon name="close" size={14} className="ico" />
          </button>
        </div>

        <div className={s.dlgBody}>
          <div className={s.frow}>
            <label>名称</label>
            <input
              type="text"
              value={name}
              placeholder="每日构建巡检"
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className={s.frow}>
            <label>归属 Bot</label>
            <select value={botId} disabled={mode === "edit"} onChange={(e) => setBotId(e.target.value)}>
              {bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>

          <div className={s.frow}>
            <label>调度</label>
            <div className={s.schedBox}>
              <div className={s.kindRow}>
                <label className={s.radio}>
                  <input
                    type="radio"
                    checked={kind === "cron"}
                    onChange={() => setKind("cron")}
                  />
                  <span>周期</span>
                </label>
                <label className={s.radio}>
                  <input
                    type="radio"
                    checked={kind === "once"}
                    onChange={() => setKind("once")}
                  />
                  <span>一次性</span>
                </label>
              </div>

              {kind === "cron" ? (
                <>
                  <input
                    type="text"
                    className={s.monoInput}
                    value={expr}
                    onChange={(e) => setExpr(e.target.value)}
                  />
                  <div className={s.presetRow}>
                    {PRESETS.map((p) => (
                      <button
                        key={p.value}
                        className={s.preset}
                        type="button"
                        onClick={() => setExpr(p.value)}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                  <div className={s.hint}>
                    5 段 cron：分 时 日 月 周。也接受简写，如 <code>daily 09:00</code>、
                    <code>every 30m</code>、<code>weekly Mon 09:00</code>。
                  </div>
                </>
              ) : (
                <>
                  <input
                    type="datetime-local"
                    value={onceAt}
                    onChange={(e) => setOnceAt(e.target.value)}
                  />
                  <div className={s.hint}>到点执行一次后自动停用。</div>
                </>
              )}
            </div>
          </div>

          <div className={s.frow}>
            <label>提示词</label>
            <div className={s.fldWrap}>
              <textarea
                value={prompt}
                placeholder="到点后交给模型执行的指令，例如：检查构建状态，失败时给出原因摘要"
                onChange={(e) => setPrompt(e.target.value)}
              />
              <div className={s.hint}>
                {target === "session"
                  ? "结果是后台单独一条线，不干预主会话状态（不写 bot.status、不推回合事件），摘要进执行记录。"
                  : "跑在该 Bot 的现有会话里，结果留在会话中。"}
                {"定时任务只管触发，不自动发渠道 —— 要让用户收到消息，在提示词里让 Bot 调 amicrew_message。"}
              </div>
            </div>
          </div>

          <div className={s.frow}>
            <label>执行位置</label>
            <div className={s.fldWrap}>
              <div className={s.kindRow}>
                <label className={s.radio}>
                  <input
                    type="radio"
                    checked={target === "main"}
                    onChange={() => setTarget("main")}
                  />
                  <span>主会话（沿用当前对话）</span>
                </label>
                <label className={s.radio}>
                  <input
                    type="radio"
                    checked={target === "session"}
                    onChange={() => setTarget("session")}
                  />
                  <span>独立会话（后台执行，不影响主对话）</span>
                </label>
              </div>
              <div className={s.hint}>
                {target !== "session"
                  ? "任务跑在该 Bot 的主会话里，与你日常聊天共用一条上下文。"
                  : kind === "once"
                    ? "一次性任务只跑一次，落在任务专属的独立会话（不影响主对话）。"
                    : fresh
                      ? "每次触发按日期新建会话：同一天多次触发仍同一条，跨天自动换新（不累积旧上下文）。"
                      : "独立会话一直是同一个文件（上下文累积），不受主对话影响，也不影响它。"}
              </div>
              {target === "session" && kind === "cron" ? (
                <label className={s.check}>
                  <input
                    type="checkbox"
                    checked={fresh}
                    onChange={(e) => setFresh(e.target.checked)}
                  />
                  <span>每次触发用全新会话（跨天不累积上下文）</span>
                </label>
              ) : null}
            </div>
          </div>

          <div className={s.frow}>
            <label>忙时退避</label>
            <div className={s.fldWrap}>
              <label className={s.check}>
                <input
                  type="checkbox"
                  checked={defer}
                  onChange={(e) => setDefer(e.target.checked)}
                />
                <span>到点时该 Bot 正忙（在跑回合 / 刚聊完）就推迟重试，不插队也不丢这一次</span>
              </label>
              {defer ? (
                <div className={s.kindRow}>
                  <label className={s.minField}>
                    <span>静默窗</span>
                    <input
                      type="number"
                      min={1}
                      max={360}
                      value={idleMin}
                      onChange={(e) => setIdleMin(e.target.value)}
                    />
                    <span>分钟</span>
                  </label>
                  <label className={s.minField}>
                    <span>重试间隔</span>
                    <input
                      type="number"
                      min={1}
                      max={360}
                      value={retryMin}
                      onChange={(e) => setRetryMin(e.target.value)}
                    />
                    <span>分钟</span>
                  </label>
                </div>
              ) : null}
              <div className={s.hint}>
                静默窗 = 距最近一次对话结束不足这么久也算忙（缺省 20）；重试间隔缺省 10。
                重试到「下一次正式触发」还没等到空闲就放弃这一次（记一条跳过）。
              </div>
            </div>
          </div>

          <div className={s.frow}>
            <label>启用</label>
            <label className={s.check}>
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              <span>{mode === "create" ? "创建后立即启用" : "启用该任务"}</span>
            </label>
          </div>
        </div>

        <div className={s.dlgFoot}>
          <button className={s.btn} type="button" onClick={onClose}>
            取消
          </button>
          <button className={s.primary} type="button" disabled={busy} onClick={() => void save()}>
            {busy ? "保存中…" : mode === "create" ? "创建" : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── 展示辅助 ──────────────────────────────────────────────────────────────

/** 调度的人读描述。 */
function scheduleText(task: CronTask): string {
  if (task.schedule.kind === "once") return `一次性 ${fmtPast(task.schedule.at)}`;
  return task.schedule.expr;
}

/** 下次触发：今天 HH:MM / 明天 HH:MM / MM-DD HH:MM 周X（本地时区）。 */
function fmtNext(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const dayDiff = dayNumber(d) - dayNumber(now);
  if (dayDiff === 0) return `今天 ${time}`;
  if (dayDiff === 1) return `明天 ${time}`;
  const wd = ["日", "一", "二", "三", "四", "五", "六"][d.getDay()];
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time} 周${wd}`;
}

/** 过去时间：今天 HH:MM / 昨天 HH:MM / MM-DD HH:MM。 */
function fmtPast(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const dayDiff = dayNumber(now) - dayNumber(d);
  if (dayDiff === 0) return `今天 ${time}`;
  if (dayDiff === 1) return `昨天 ${time}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

function dayNumber(d: Date): number {
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000;
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * 今日日期缀 `YYYYMMDD`（本地时区）—— 与服务端 `dateKey` 同口径。
 *
 * 只用于展示「这条任务今天会落在哪个文件」；跨零点刷新前会差一天，
 * 但独立会话的文件名本来就是按触发时刻算的，展示态不刷新无伤。
 */
function dayStamp(d = new Date()): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

/** 审计字段的人读形态。 */
function operatorText(op: { kind: "user" | "channel" | "bot"; name?: string }): string {
  if (op.kind === "user") return "用户";
  if (op.kind === "bot") return "Bot";
  return op.name ? `渠道用户（${op.name}）` : "渠道用户";
}

function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

function statusText(status: CronRun["status"]): string {
  switch (status) {
    case "completed":
      return "成功";
    case "failed":
      return "失败";
    case "skipped":
      return "跳过";
    default:
      return "执行中";
  }
}

function runClass(status: CronRun["status"]): string {
  switch (status) {
    case "completed":
      return s.ok ?? "";
    case "failed":
      return s.bad ?? "";
    case "skipped":
      return s.warn ?? "";
    default:
      return s.muted ?? "";
  }
}

/** 这次跳过是不是「在等空闲」（退避的重试噪声不单独标记，只标最终那条）。 */
function waitingIdle(task: CronTask): boolean {
  return (
    task.lastRun?.status === "skipped" && (task.lastRun.error ?? "").includes("等空闲")
  );
}

/** 退避参数是否变了（没变就不写 patch，避免无意义的重算）。 */
function busyChanged(
  task: CronTask,
  next: { mode: "defer"; idleMs: number; retryMs: number } | null,
): boolean {
  const cur = task.busy?.mode === "defer" ? task.busy : null;
  if (cur === null || next === null) return cur !== next;
  return (
    (cur.idleMs ?? 20 * 60_000) !== next.idleMs || (cur.retryMs ?? 10 * 60_000) !== next.retryMs
  );
}

/** 执行记录一行的正文 —— 摘要优先，失败时退到错误。 */
function runBody(run: CronRun): string {
  return run.summary ?? run.error ?? "—";
}

/** 任务卡上的「上次执行」一行。 */
function runText(run: CronRun): string {
  const dur = run.durationMs !== undefined ? ` · ${fmtDuration(run.durationMs)}` : "";
  return `${fmtPast(run.startedAt)} ${statusText(run.status)}${dur}`;
}

/** epoch ms → datetime-local 输入框的值（本地时区）。 */
function toLocalInput(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
