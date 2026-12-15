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
      <span className={s.t}>{bot?.name ?? "—"}</span>
      <span className={s.s}>{bot?.tag ?? "自定义 Bot"}</span>
      <span className={s.pill ?? ""}>
        <span className={`${s.dot} ${dotCls}`} />
        {status === "running" ? "运行中" : "空闲"}
      </span>
      <span className={s.wd} title={bot?.id ?? ""}>
        <span>{bot?.id ?? "—"}</span>
      </span>
      <div className={s.sp} />
    </div>
  );
}
