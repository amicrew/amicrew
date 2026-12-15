import { useState } from "react";
import { useApp } from "../state/store";
import { rpc } from "../lib/rpc";
import type { PendingItem } from "../lib/rpc";
import s from "./chat.module.css";
import { Icon } from "./Icon";

/**
 * 排队消息面板 —— 消息列表右下角的一小块浮层。
 *
 * 上面一组是「已加入当前任务」（轮内补充，模型在下一次 LLM 调用前会看到），
 * 下面一组是「下一轮排队」（当前任务结束后处理）。
 *
 * 两组的**消失时机由服务端决定**（pi 消费掉 / 出队开跑），服务端推全量快照，
 * 这里只负责渲染 —— 面板自己不去猜「应该消失了」，否则会和服务端打架。
 * 唯一的例外是点 X 撤回：那是用户明确要求它消失，服务端会推新快照回来。
 *
 * 全空时整个面板不渲染（不占位、不挡视线）。
 */
export function PendingQueue() {
  const { state } = useApp();
  const botId = state.currentBotId;
  const bucket = botId ? state.pendingQueues[botId] : undefined;
  const steer = bucket?.steer ?? [];
  const next = bucket?.next ?? [];
  if (!botId) return null;
  if (steer.length === 0 && next.length === 0) return null;

  return (
    <div className={s.pending} aria-live="polite" data-testid="pending-queue">
      {steer.length > 0 ? (
        <section className={`${s.pendingBox} ${s.pendingSteerBox}`} data-role="steer">
          <header className={s.pendingHead}>
            <span className={s.pendingTitle}>
              <span className={s.pendingDot} />
              已加入任务
            </span>
            <span className={s.pendingCount}>{steer.length}</span>
          </header>
          {steer.map((item) => (
            <PendingRow key={item.messageId} item={item} bucket="steer" botId={botId} />
          ))}
        </section>
      ) : null}

      {next.length > 0 ? (
        <section className={s.pendingBox} data-role="next">
          <header className={s.pendingHead}>
            <span className={s.pendingTitle}>下一轮排队</span>
            <span className={s.pendingCount}>{next.length}</span>
          </header>
          {next.map((item, i) => (
            // 队列项恒有 messageId；同一 id 不会重复入队，用 id 做 key
            <PendingRow key={`${item.messageId}-${i}`} item={item} bucket="next" botId={botId} />
          ))}
        </section>
      ) : null}
    </div>
  );
}

function PendingRow({
  item,
  bucket,
  botId,
}: {
  item: PendingItem;
  bucket: "steer" | "next";
  botId: string;
}) {
  const { toast } = useApp();
  const [busy, setBusy] = useState(false);

  async function cancel(): Promise<void> {
    setBusy(true);
    try {
      const res = await rpc.queueCancel({ botId, messageId: item.messageId, bucket });
      // 撤不回来 = 那一瞬正好开跑了 / 被模型吃掉了。面板会跟着服务端快照走，
      // 不需要前端自己删；给一句说明就够了。
      if (!res.cancelled) toast("这条已经开始了，撤不回来", "info");
    } catch (err) {
      toast(`撤回失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className={bucket === "steer" ? `${s.pendingItem} ${s.pendingItemSteer}` : s.pendingItem}
      title={item.text}
    >
      <span className={s.pendingText}>{item.text}</span>
      <time className={s.pendingAt}>{clock(item.createdAt)}</time>
      <button
        type="button"
        className={s.pendingX}
        onClick={() => void cancel()}
        disabled={busy}
        title="撤回这条"
        aria-label="撤回这条"
        data-testid="pending-cancel"
      >
        <Icon name="close" size={12} stroke={3} />
      </button>
    </div>
  );
}

/** HH:MM —— 排队项只需要「大概什么时候说的」。 */
function clock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
