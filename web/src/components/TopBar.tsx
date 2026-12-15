import { useApp } from "../state/store";
import s from "./shell.module.css";

/** 顶栏 —— 迁移自原型 .topbar。 */
export function TopBar() {
  const { state } = useApp();
  return (
    <header className={s.topbar}>
      <div className={s.logo}>
        <span className={s.logoMark} aria-hidden="true">
          <svg viewBox="0 0 32 32" width="14" height="14">
            <path
              d="M9.5 22.5 16 9.5l6.5 13M12 18h8"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
        Ami<span className={s.logoAccent}>Crew</span>
      </div>
      <span className={state.connected ? `${s.chip} ${s.chipLive}` : s.chip}>
        {state.connected ? "已连接" : "连接中…"}
      </span>
      <div className={s.sp} />
    </header>
  );
}
