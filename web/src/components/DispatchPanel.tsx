/**
 * 派发记录页 —— 谁把任务派给了谁、结果如何。
 *
 * 派发由 `amicrew_bot` 工具发起（主 bot 与普通 bot 都能派活），界面只负责看：
 *   - 发起方 → 目标 bot
 *   - 状态（运行中 / 排队 / 完成 / 失败 / 已中止 / 超时）
 *   - 指令摘要与结论摘要
 *
 * 版式对齐「任务」页：列表按时间倒序 + 分页，点一行从右侧滑出详情抽屉
 * （长文本完整可读、可复制）。事件到达（bot.dispatch.*）时自动刷新 ——
 * 派发是异步的，页面打开着就能看到子 bot 跑完。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rpc, type BotDispatch, type BotDispatchStatus } from "../lib/rpc";
import { useApp } from "../state/store";
import s from "./dispatch.module.css";
import { Icon } from "./Icon";

/** 状态 → 中文。 */
const STATUS_TEXT: Record<BotDispatchStatus, string> = {
  running: "运行中",
  queued: "排队中",
  completed: "完成",
  failed: "失败",
  aborted: "已中止",
  timeout: "超时",
};

/** 列表里指令 / 结论的最大字数（超出截断；完整内容在详情抽屉里）。 */
const PREVIEW = 100;

/** 每页条数（与任务页同口径）。 */
const PAGE_SIZE = 10;

/** 文本 → 列表单行预览。 */
function preview(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > PREVIEW ? `${oneLine.slice(0, PREVIEW)}…` : oneLine;
}

/** 列表里的时间：当天只显示时分，跨天补月-日。 */
function formatTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return hm;
  return `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
}

/** 绝对时刻（详情抽屉用）。 */
function when(ts: number | undefined): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(
    d.getMinutes(),
  )}:${p(d.getSeconds())}`;
}

function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return "—";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const min = Math.floor(ms / 60_000);
  const sec = Math.round((ms % 60_000) / 1000);
  return `${min}m${sec}s`;
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function DispatchPage() {
  const { state, toast } = useApp();
  const { dispatchVersion, bots } = state;
  const [dispatches, setDispatches] = useState<BotDispatch[]>([]);
  const [filterBotId, setFilterBotId] = useState<string>("");
  const [loading, setLoading] = useState(false);
  /** 详情抽屉里选中的派发 id（null = 关着）。 */
  const [selId, setSelId] = useState<string | null>(null);
  const [page, setPage] = useState(1);

  const toastRef = useRef(toast);
  toastRef.current = toast;
  const failedRef = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await rpc.botDispatchList({ limit: 200 });
      setDispatches(res.dispatches);
      failedRef.current = false;
    } catch (err) {
      if (!failedRef.current) {
        failedRef.current = true;
        toastRef.current(`读取派发记录失败：${describe(err)}`, "error");
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, dispatchVersion]);

  const botName = (id: string): string => bots.find((b) => b.id === id)?.name ?? id;

  /** 按时间倒序（服务端已倒序，这里再兜一层，保证分页口径稳定）。 */
  const ordered = useMemo(
    () => [...dispatches].sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id)),
    [dispatches],
  );

  const rows = filterBotId
    ? ordered.filter((d) => d.requesterBotId === filterBotId || d.targetBotId === filterBotId)
    : ordered;

  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const visible = rows.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
  const selected = selId ? (ordered.find((d) => d.id === selId) ?? null) : null;

  // 换筛选后回到第一页（否则会停在一个空页上）。
  useEffect(() => {
    setPage(1);
  }, [filterBotId]);

  const closeDetail = useCallback(() => setSelId(null), []);

  return (
    <div className={s.page}>
      <div className={s.head}>
        <div>
          <h2>派发记录</h2>
          <div className={s.sub}>Bot 把任务派给其它 Bot 执行。</div>
        </div>
        <div className={s.sp} />
        <select
          className={s.filter}
          value={filterBotId}
          onChange={(e) => setFilterBotId(e.target.value)}
        >
          <option value="">全部 Bot</option>
          {bots.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
        <button className={s.reload} type="button" onClick={() => void load()}>
          <Icon name="refresh" size={14} className="ico" /> 刷新
        </button>
      </div>

      {rows.length === 0 ? (
        <div className={s.empty}>
          <div className={s.emptyIcon}>
            <Icon name="send" size={24} />
          </div>
          <div>
            还没有派发记录。
            <br />
            在对话里说「建一个叫小明的 bot 负责构建巡检，然后让他查一下」就会出现在这里。
          </div>
        </div>
      ) : (
        <div className={s.table}>
          <div className={`${s.row} ${s.rowHead}`}>
            <span>时间</span>
            <span>发起 → 目标</span>
            <span>状态</span>
            <span>耗时</span>
            <span>指令 / 结论</span>
          </div>
          {visible.map((d) => (
            <div
              key={d.id}
              className={d.id === selId ? `${s.row} ${s.rowSel}` : s.row}
              onClick={() => setSelId((cur) => (cur === d.id ? null : d.id))}
            >
              <div className={s.time}>{formatTime(d.startedAt)}</div>
              <div className={s.route}>
                <span className={s.strong}>{botName(d.requesterBotId)}</span>
                <span className={s.arrow}> → </span>
                <span className={s.strong}>{d.targetName ?? botName(d.targetBotId)}</span>
              </div>
              <div>
                <span className={s.status} data-st={d.status}>
                  {STATUS_TEXT[d.status]}
                </span>
              </div>
              <div className={s.time}>{formatDuration(d.durationMs)}</div>
              <div className={s.cellTitle}>
                <div className={s.promptPrev}>{preview(d.prompt)}</div>
                {d.summary || d.error ? (
                  <div className={`${s.resultPrev} ${s.clamp2}`}>{d.summary ?? d.error}</div>
                ) : null}
              </div>
            </div>
          ))}
          <div className={s.pager}>
            <span className={s.pagerInfo}>
              共 {rows.length} 条 · 按时间从新到旧 · 点一行看详情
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
          {loading ? <div className={s.loading}>加载中…</div> : null}
        </div>
      )}

      {selected ? (
        <DispatchDetail
          dispatch={selected}
          requesterName={botName(selected.requesterBotId)}
          targetName={selected.targetName ?? botName(selected.targetBotId)}
          onClose={closeDetail}
        />
      ) : null}
    </div>
  );
}

/**
 * 派发详情抽屉：点列表行从右侧滑出。
 *
 * 列表里指令 / 结论都截断到 100 字，完整内容放这里：可滚动、可选中复制。
 */
function DispatchDetail({
  dispatch,
  requesterName,
  targetName,
  onClose,
}: {
  dispatch: BotDispatch;
  requesterName: string;
  targetName: string;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const d = dispatch;
  return (
    <aside className={s.drawer} aria-label="派发详情">
      <div className={s.dHead}>
        <span className={s.dId} title={`派发 ID：${d.id}`}>
          {d.id}
        </span>
        <span className={s.status} data-st={d.status}>
          {STATUS_TEXT[d.status]}
        </span>
        <button className={s.dClose} type="button" onClick={onClose} aria-label="关闭详情">
          ✕
        </button>
      </div>

      <div className={s.dBody}>
        <dl className={s.dMeta}>
          <dt>发起</dt>
          <dd>{requesterName}</dd>
          <dt>目标</dt>
          <dd>{targetName}</dd>
          <dt>开始</dt>
          <dd>{when(d.startedAt)}</dd>
          {d.endedAt ? (
            <>
              <dt>结束</dt>
              <dd>{when(d.endedAt)}</dd>
            </>
          ) : null}
          <dt>耗时</dt>
          <dd>{formatDuration(d.durationMs)}</dd>
          {d.turnId ? (
            <>
              <dt>回合</dt>
              <dd className={s.dMono}>{d.turnId}</dd>
            </>
          ) : null}
          {d.sessionId ? (
            <>
              <dt>会话</dt>
              <dd className={s.dMono}>{d.sessionId}</dd>
            </>
          ) : null}
        </dl>

        <section className={s.dSec}>
          <div className={s.dSecHead}>指令（{d.prompt.length} 字）</div>
          <div className={`${s.dText} ${s.dMono}`}>{d.prompt}</div>
        </section>

        {d.answer ?? d.summary ? (
          <section className={s.dSec}>
            <div className={s.dSecHead}>结论</div>
            <div className={`${s.dText} ${s.dNote}`}>{d.answer ?? d.summary}</div>
          </section>
        ) : null}

        {d.error ? (
          <section className={s.dSec}>
            <div className={s.dSecHead}>错误</div>
            <div className={`${s.dText} ${s.dErr}`}>{d.error}</div>
          </section>
        ) : null}
      </div>

      <div className={s.dFoot}>
        <span className={s.sp} />
        <button type="button" onClick={onClose}>
          关闭
        </button>
      </div>
    </aside>
  );
}
