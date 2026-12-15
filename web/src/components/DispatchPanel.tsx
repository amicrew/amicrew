/**
 * 派发记录页 —— 谁把任务派给了谁、结果如何。
 *
 * 派发由 `amicrew_bot` 工具发起（主 bot 与普通 bot 都能派活），界面只负责看：
 *   - 发起方 → 目标 bot
 *   - 状态（运行中 / 排队 / 完成 / 失败 / 已中止）
 *   - 指令摘要与结论摘要
 *
 * 事件到达（bot.dispatch.*）时自动刷新 —— 派发是异步的，
 * 页面打开着就能看到子 bot 跑完。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { rpc, type BotDispatch, type BotDispatchStatus } from "../lib/rpc";
import { useApp } from "../state/store";
import s from "./dispatch.module.css";
import { Icon } from "./Icon";

/** 状态 → 中文与配色。 */
const STATUS_TEXT: Record<BotDispatchStatus, string> = {
  running: "运行中",
  queued: "排队中",
  completed: "完成",
  failed: "失败",
  aborted: "已中止",
  timeout: "超时",
};

const STATUS_CLS: Record<BotDispatchStatus, string> = {
  running: s.run ?? "",
  queued: s.queued ?? "",
  completed: s.ok ?? "",
  failed: s.bad ?? "",
  aborted: s.warn ?? "",
  timeout: s.warn ?? "",
};

export function DispatchPage() {
  const { state, toast } = useApp();
  const { dispatchVersion, bots } = state;
  const [dispatches, setDispatches] = useState<BotDispatch[]>([]);
  const [filterBotId, setFilterBotId] = useState<string>("");
  const [loading, setLoading] = useState(false);

  const toastRef = useRef(toast);
  toastRef.current = toast;
  const failedRef = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await rpc.botDispatchList({ limit: 100 });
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
  const rows = filterBotId
    ? dispatches.filter(
        (d) => d.requesterBotId === filterBotId || d.targetBotId === filterBotId,
      )
    : dispatches;

  return (
    <div className={s.page}>
      <div className={s.head}>
        <div>
          <h2>派发记录</h2>
          <div className={s.sub}>
            主 Bot 把任务派给其它 Bot 执行，结果会自动回到主 Bot 的会话。
            这里只读，不改。
          </div>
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
          <div className={s.emptyIcon}><Icon name="send" size={24} /></div>
          <div>
            还没有派发记录。
            <br />
            在对话里说「建一个叫小明的 bot 负责构建巡检，然后让他查一下」就会出现在这里。
          </div>
        </div>
      ) : (
        <div className={s.tableWrap}>
          <table className={s.tbl}>
            <thead>
              <tr>
                <th>时间</th>
                <th>发起 → 目标</th>
                <th>状态</th>
                <th>耗时</th>
                <th>指令 / 结论</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((d) => (
                <tr key={d.id}>
                  <td className={s.time}>{formatTime(d.startedAt)}</td>
                  <td className={s.route}>
                    <span className={s.strong}>{botName(d.requesterBotId)}</span>
                    <span className={s.arrow}> → </span>
                    <span className={s.strong}>{d.targetName ?? botName(d.targetBotId)}</span>
                  </td>
                  <td>
                    <span className={STATUS_CLS[d.status]}>{STATUS_TEXT[d.status]}</span>
                  </td>
                  <td className={s.time}>{formatDuration(d.durationMs)}</td>
                  <td>
                    <div className={s.prompt}>{d.prompt}</div>
                    {d.summary || d.error ? (
                      <div className={s.result}>{d.summary ?? d.error}</div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {loading ? <div className={s.loading}>加载中…</div> : null}
        </div>
      )}
    </div>
  );
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return hm;
  return `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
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
