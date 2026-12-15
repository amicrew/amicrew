import { useApp } from "../state/store";
import s from "./shell.module.css";

/** 顶栏 —— 迁移自原型 .topbar。 */
export function TopBar() {
  const { state } = useApp();
  return (
    <header className={s.topbar}>
      <div className={s.logo}>
        <span className={s.logoMark}>✦</span>
        my<span className={s.logoAccent}>pi</span>
      </div>      <span className={state.connected ? `${s.chip} ${s.chipLive}` : s.chip}>
        {state.connected ? "已连接" : "连接中…"}
      </span>
      <div className={s.sp} />
      <div className={s.avatar}>L</div>
    </header>
  );
}
