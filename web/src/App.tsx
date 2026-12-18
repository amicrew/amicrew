import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { AppProvider, useApp } from "./state/store";
import { TopBar } from "./components/TopBar";
import { Sidebar } from "./components/Sidebar";
import { ChatHeader } from "./components/ChatHeader";
import { ConfigBar } from "./components/ConfigBar";
import { StreamView } from "./components/StreamView";
import { PendingQueue } from "./components/PendingQueue";
import { Composer } from "./components/Composer";
import { RightPanel } from "./components/RightPanel";
import { ConfigOverlay } from "./components/ConfigOverlay";
import { ExtensionDialog } from "./components/ExtensionDialog";
import shell from "./components/shell.module.css";
import panel from "./components/panel.module.css";
import chat from "./components/chat.module.css";

export function App() {
  return (
    <AppProvider>
      <Shell />
    </AppProvider>
  );
}

function Shell() {
  const { state } = useApp();
  /**
   * 右栏默认收起，开了 / 关了都记住（localStorage）。
   *
   * 默认不写 key = 收起 —— 新用户进来先看对话，文件树是「需要才展开」的东西。
   * 存的是 "1" / "0"，不是布尔：localStorage 里只有字符串。
   */
  const [rightOpen, setRightOpen] = useState(
    () => window.localStorage.getItem("amicrew.rightOpen") === "1",
  );
  useEffect(() => {
    try {
      window.localStorage.setItem("amicrew.rightOpen", rightOpen ? "1" : "0");
    } catch {
      // 隐私模式写不进去：本次会话内仍然生效
    }
  }, [rightOpen]);

  // 右栏宽度：拖拽改，记在 localStorage。
  const MIN_RIGHT = 240;
  const MIN_CENTER = 320;
  const DEFAULT_RIGHT = 306;
  const LEFT_W = 252;
  const SPLIT_W = 6;

  const shellRef = useRef<HTMLDivElement>(null);
  const [rightW, setRightW] = useState(() => {
    const saved = Number(localStorage.getItem("amicrew.rightW"));
    return Number.isFinite(saved) && saved >= MIN_RIGHT ? saved : DEFAULT_RIGHT;
  });
  const [dragging, setDragging] = useState(false);

  /**
   * 宽度上下限实时算：上限跟窗口走，保证消息区不被挤碎。
   * 窗口比「左栏 + 消息区 + 右栏下限」还窄时，下限优先 —— 宁可挤窗口，
   * 也不让右栏窄到连文件名都看不见。
   */
  const clampWidth = (w: number): number => {
    const total = shellRef.current?.getBoundingClientRect().width ?? window.innerWidth;
    const max = Math.max(MIN_RIGHT, total - LEFT_W - SPLIT_W - MIN_CENTER);
    return Math.max(MIN_RIGHT, Math.min(w, max));
  };

  const onSplitterDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  };

  const onSplitterMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    const rect = shellRef.current?.getBoundingClientRect();
    if (!rect) return;
    setRightW(clampWidth(rect.right - e.clientX));
  };

  const onSplitterUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    e.currentTarget.releasePointerCapture(e.pointerId);
    setDragging(false);
    localStorage.setItem("amicrew.rightW", String(Math.round(rightW)));
  };

  return (
    <>
      <TopBar />
      <div
        ref={shellRef}
        className={`${rightOpen ? shell.shell : `${shell.shell} ${shell.shellNoRight}`}${
          dragging ? ` ${shell.shellDragging}` : ""
        }`}
        style={{ "--rw": `${rightW}px` } as CSSProperties}
      >
        <Sidebar />

        <main className={shell.center}>
          <ChatHeader />
          <ConfigBar />
          <div className={chat.streamWrap}>
            <StreamView />
            <PendingQueue />
          </div>
          <Composer />
        </main>

        {/* 收起态换成一条可见的窄条按钮 —— 6px 分隔条在视觉上等于不存在。 */}
        {rightOpen ? (
          <div
            className={`${shell.splitter}${dragging ? ` ${shell.splitterOn}` : ""}`}
            onPointerDown={onSplitterDown}
            onPointerMove={onSplitterMove}
            onPointerUp={onSplitterUp}
            onPointerCancel={onSplitterUp}
            onDoubleClick={() => {
              setRightW(DEFAULT_RIGHT);
              localStorage.setItem("amicrew.rightW", String(DEFAULT_RIGHT));
            }}
            title="拖动改变宽度（双击复位）"
          />
        ) : (
          <button
            className={shell.expandBtn}
            type="button"
            onClick={() => setRightOpen(true)}
            title="展开工作目录"
            aria-label="展开工作目录"
          >
            <ExpandIcon />
          </button>
        )}

        {rightOpen ? <RightPanel onClose={() => setRightOpen(false)} /> : null}
      </div>

      {state.toast ? (
        <div
          className={
            state.toast.kind === "error"
              ? `${panel.toast} ${panel.toastShow} ${panel.toastError}`
              : `${panel.toast} ${panel.toastShow}`
          }
        >
          {state.toast.text}
        </div>
      ) : null}

      <ConfigOverlay />
      <ExtensionDialog />
    </>
  );
}

function ExpandIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M10 3.5 5.5 8 10 12.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M13 3v10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}
