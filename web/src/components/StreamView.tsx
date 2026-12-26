import { useCallback, useEffect, useMemo, useRef } from "react";
import { useApp } from "../state/store";
import { isResultMessage, ResultView, TurnView, UserBubble } from "./MessageStream";
import type { Message, Turn } from "../lib/rpc";
import type { PendingSend } from "../state/reducer";
import s from "./chat.module.css";

/**
 * 消息流 —— 迁移自原型 .stream / .sinner。
 *
 * 时间线由「用户输入」和「回合」交替组成：
 *   - Message 是输入（role 恒为 user）
 *   - Turn 是模型输出（含答复与过程）
 */
/** 距底部小于该像素即视为「在底部」 */
const BOTTOM_THRESHOLD = 24;
/** 用户主动滚动的意图有效期（毫秒）：只有近期有用户操作才允许「停止跟随」 */
const USER_INTENT_WINDOW = 1000;
/** 距顶部小于该像素即视为「滚到最上方」，触发加载更早的一页 */
const TOP_THRESHOLD = 48;

export function StreamView() {
  const { state, loadOlder } = useApp();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  /** 是否贴着底部：true=跟随输出滚动，false=用户已手动上滚 */
  const followRef = useRef(true);
  /** 最近一次「用户主动滚动」的时间戳 */
  const userIntentAtRef = useRef(0);
  /** 是否还有更早的历史（走 ref：滚动回调里拿 state 会闭包过期） */
  const hasMoreRef = useRef(false);
  useEffect(() => {
    hasMoreRef.current = state.historyHasMore;
  }, [state.historyHasMore]);
  /** 翻页进行中（防重复触发） */
  const loadingOlderRef = useRef(false);
  /** 正在往上插入历史：此时禁止「贴底跟随」，否则视口会被拽到底部 */
  const prependingRef = useRef(false);
  /** loadOlder 的最新引用（store 里每次渲染都是新函数，走 ref 避免闭包过期） */
  const loadOlderRef = useRef(loadOlder);
  useEffect(() => {
    loadOlderRef.current = loadOlder;
  }, [loadOlder]);

  /**
   * 滚到最上方 → 加载更早的一页。
   *
   * 关键：**保住视口**。新内容插在前面，scrollHeight 变大了，
   * 如果不把 scrollTop 同步加上这段增量，用户看到的画面会「往上跳」，
   * 刚加载出来的内容反而露不出来（甚至看起来什么都没加载）。
   */
  const maybeLoadOlder = useCallback(async () => {
    const el = scrollerRef.current;
    if (!el) return;
    if (loadingOlderRef.current) return; // 已在加载
    if (!hasMoreRef.current) return; // 没有更早的了
    if (el.scrollTop > TOP_THRESHOLD) return; // 还没到顶
    // 「能滚」才意味着用户主动翻到了顶部；「不够一屏」是自动补页（下面那种）
    const wasScrollable = el.scrollHeight > el.clientHeight + TOP_THRESHOLD;
    if (wasScrollable) {
      // 用户在顶部 —— **关掉跟随**。
      // 不关的话，插入内容让高度变高时 ResizeObserver 会把视口拽到底部，
      // 刚加载出来的更早内容反而看不到（竞态：偶发）。
      followRef.current = false;
    }
    loadingOlderRef.current = true;
    prependingRef.current = true;
    const prevTop = el.scrollTop;
    const prevHeight = el.scrollHeight;
    try {
      await loadOlderRef.current();
      // 等 React 把新内容渲染进 DOM（两帧保险：第一帧提交，第二帧已布局）
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      const el2 = scrollerRef.current;
      if (el2 && wasScrollable) {
        // 保住视口：新内容插在前面，scrollTop 同步加上这段增量
        const delta = el2.scrollHeight - prevHeight;
        if (delta > 0) el2.scrollTop = prevTop + delta;
      } else if (el2) {
        // 自动补页（之前不够一屏）：保持跟随，停在最新一条
        el2.scrollTop = el2.scrollHeight;
      }
    } finally {
      loadingOlderRef.current = false;
      prependingRef.current = false;
    }

    // 内容仍然不够一屏（还能继续加载）→ 接着补下一页，直到能滚或没有更早的了
    const el3 = scrollerRef.current;
    if (el3 && hasMoreRef.current && el3.scrollHeight <= el3.clientHeight + TOP_THRESHOLD) {
      void maybeLoadOlder();
    }
  }, []);

  // 滚动事件：到底 → 恢复跟随；用户刚主动上滚 → 停止跟随；到顶 → 加载更早的一页。
  // 注意不能只看「当前离底多远」：我们自己的贴底滚动也会触发 scroll 事件，
  // 而事件到达时内容往往又长了一截，会被误判成「用户滚上去了」。
  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD) {
      followRef.current = true;
      return;
    }
    if (Date.now() - userIntentAtRef.current < USER_INTENT_WINDOW) {
      followRef.current = false;
    }
    if (el.scrollTop <= TOP_THRESHOLD) {
      void maybeLoadOlder();
    }
  }, [maybeLoadOlder]);

  // 识别「用户主动调整滚动条」：滚轮、触摸拖动、拖动滚动条、翻页键
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const markIntent = () => {
      userIntentAtRef.current = Date.now();
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        // 向上滚：立即停跟随（即使已经在顶部、滚不动了）
        followRef.current = false;
        markIntent();
      } else {
        markIntent();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      // 只有点在右侧滚动条条带上才算拖动滚动条（点正文不算）
      const bar = el.offsetWidth - el.clientWidth;
      if (bar > 0 && e.clientX >= el.getBoundingClientRect().right - bar) markIntent();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) {
        markIntent();
      }
    };
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchmove", markIntent, { passive: true });
    el.addEventListener("pointerdown", onPointerDown, { passive: true });
    el.addEventListener("keydown", onKeyDown);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchmove", markIntent);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  // 内容变高（流式正文、工具过程块）时，处于跟随态才滚到底。
  // 用 ResizeObserver 而不是 state 依赖：流式输出每来一个 token 都会改 state，
  // 但内容高度不一定每次都变，按高度变化滚动更省。
  useEffect(() => {
    const inner = innerRef.current;
    const el = scrollerRef.current;
    if (!inner || !el) return;
    const ro = new ResizeObserver(() => {
      // 正在往上插入历史：这时内容变高不是「有新输出」，不能贴底
      if (prependingRef.current) return;
      if (!followRef.current) return;
      el.scrollTop = el.scrollHeight;
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, []);

  // 切换 Bot：重置为跟随态并直接贴底
  useEffect(() => {
    followRef.current = true;
    userIntentAtRef.current = 0;
    loadingOlderRef.current = false;
    prependingRef.current = false;
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.currentBotId]);

  /**
   * 内容不够一屏时根本滚不动 → 永远触发不了「到顶加载」。
   * 这时如果还有更早的历史，就主动把下一页补上，直到能滚。
   */
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    if (!hasMoreRef.current) return;
    if (el.scrollHeight > el.clientHeight + TOP_THRESHOLD) return; // 能滚，不急
    void maybeLoadOlder();
  }, [state.messages.length, state.turns.length, maybeLoadOlder]);

  // botId → 名称：Bot 间派发的消息要显示「Bot·{名字}」
  const botNames = useMemo(
    () => new Map(state.bots.map((b) => [b.id, b.name])),
    [state.bots],
  );
  // botId → Bot：左侧结果消息要带产出方 Bot 的头像与名称
  const botById = useMemo(
    () => new Map(state.bots.map((b) => [b.id, b])),
    [state.bots],
  );

  const items = buildTimeline(state.messages, state.turns, state.pendingSends);
  /**
   * 空态：历史已加载完、且一条消息都没有 → 居中欢迎页。
   *
   * 必须等 `historyLoaded`：切到有历史的 Bot 时请求还在路上，
   * 这时 messages 是空的，直接判空会先闪一下欢迎页再被消息顶掉。
   */
  const empty = state.historyLoaded && items.length === 0;

  return (
    <div
      className={empty ? `${s.stream} ${s.streamEmpty}` : s.stream}
      ref={scrollerRef}
      onScroll={handleScroll}
    >
      {/* sinner 始终渲染：ResizeObserver 在它上面，卸载了就再也接不上 */}
      <div className={empty ? `${s.sinner} ${s.sinnerEmpty}` : s.sinner} ref={innerRef}>
        {empty ? <div className={s.welcome}>Hi，有什么我可以帮你的。</div> : null}
        {items.map((item) =>
          item.kind === "message" ?
            isResultMessage(item.message) ? (
              <ResultView key={`m-${item.message.id}`} message={item.message} bots={botById} />
            ) : (
              <UserBubble
                key={`m-${item.message.id}`}
                message={item.message}
                botNames={botNames}
              />
            )
          : item.kind === "pending" ? (
            <UserBubble
              key={`p-${item.pending.clientToken}`}
              message={{
                id: item.pending.id,
                botId: item.pending.botId,
                sessionId: "",
                role: "user",
                source: { kind: "user" },
                text: item.pending.text,
                createdAt: item.pending.createdAt,
              }}
              botNames={botNames}
              sending={!item.pending.failed}
              error={item.pending.error}
            />
          ) : (
            <TurnView key={`t-${item.turn.id}`} turn={item.turn} bots={botById} />
          ),
        )}
      </div>
    </div>
  );
}

type TimelineItem =
  | { kind: "message"; at: number; message: Message }
  | { kind: "turn"; at: number; turn: Turn }
  /** 已点发送、服务端还没回显的那一条（乐观回显） */
  | { kind: "pending"; at: number; pending: PendingSend };

/** 把消息、待发气泡与回合按时间合成一条时间线。 */
function buildTimeline(
  messages: Message[],
  turns: Turn[],
  pending: PendingSend[],
): TimelineItem[] {
  const items: TimelineItem[] = [];
  for (const m of messages) items.push({ kind: "message", at: m.createdAt, message: m });
  for (const t of turns) items.push({ kind: "turn", at: t.createdAt, turn: t });
  for (const p of pending) items.push({ kind: "pending", at: p.createdAt, pending: p });
  items.sort((a, b) => a.at - b.at);
  return items;
}
