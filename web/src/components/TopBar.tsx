import { useApp } from "../state/store";
import logoUrl from "../../../assets/logo.svg";
import s from "./shell.module.css";

/** 顶栏 —— 迁移自原型 .topbar。 */
export function TopBar() {
  const { state } = useApp();
  return (
    <header className={s.topbar}>
      <div className={s.logo}>
        {/* 品牌 Logo —— 单一来源 assets/logo.svg（README / favicon 用的是同一张） */}
        <img className={s.logoMark} src={logoUrl} width={24} height={24} alt="" aria-hidden="true" />
        Ami<span className={s.logoAccent}>Crew</span>
      </div>
      <span className={state.connected ? `${s.chip} ${s.chipLive}` : s.chip}>
        {state.connected ? "已连接" : "连接中…"}
      </span>
      <div className={s.sp} />
    </header>
  );
}
