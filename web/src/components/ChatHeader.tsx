import { useApp } from "../state/store";
import s from "./chat.module.css";

/** 对话头部 —— 迁移自原型 .chead。 */
export function ChatHeader() {
  const { state } = useApp();
  const bot = state.bots.find((b) => b.id === state.currentBotId);
  const status = bot?.status ?? "idle";
  const dotCls =
    status === "running"
      ? s.dotRun
      : status === "failed"
        ? s.dotFail
        : status === "completed"
          ? s.dotDone
          : s.dotIdle;

  return (
    <div className={s.chead}>
      {/* 头部只留「名称 + 状态」：标签（主 bot / 自定义 Bot）与 botId 都不展示。 */}
      <span className={s.t}>{bot?.name ?? "—"}</span>
      <span className={s.pill}>
        <span className={`${s.dot} ${dotCls}`} />
        {status === "running" ? "运行中" : "空闲"}
      </span>
      <div className={s.sp} />
    </div>
  );
}
