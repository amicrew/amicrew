/**
 * 事件总线：全局单调 seq + 环形缓冲 + 断线补发。
 *
 * 约定：
 *   - `id:` 即全局单调递增 seq；EventSource 断线重连带 `Last-Event-ID` → 服务端据此补发。
 *   - 环形缓冲 4096 条 / 8 MB（先到者为准）。
 *   - 补发时缓冲内可满足 → 连续补发（id 保持原 seq）；缓冲已滚过或有缺口 → 发一条
 *     `sync.required`（data: { fromSeq, reason: "gap" }），客户端调 state.snapshot 重建。
 *   - 心跳每 20s 发 SSE 注释行 `: hb`（不占 seq，不进入 onmessage）。
 */
import type { EventEnvelope } from "../protocol/types.ts";
import { ACTIVE_TOPICS_V1, type Topic } from "../protocol/topics.ts";

export const PROTOCOL_VERSION = 1 as const;

/** 环形缓冲上限：条数与字节数，先到者为准。 */
export const MAX_BUFFER_ENTRIES = 4096;
export const MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export type EmitOptions = {
  botId?: string;
  sessionId?: string;
  turnId?: string;
};

type BufferedEvent = {
  envelope: EventEnvelope;
  bytes: number;
};

export type Subscriber = {
  /** 推送事件（按 seq 递增） */
  push(envelope: EventEnvelope): void;
  /** 请求补发：返回需要补发的事件，或 gap 指示 */
  replay(fromSeq: number): { events: EventEnvelope[]; gap: boolean };
};

export type EventBusOptions = {
  /**
   * 起始 seq。默认取进程启动时刻。
   *
   * **别改成 0**：seq 同时是客户端的断点游标（SSE `Last-Event-ID`）。每个进程都从 1
   * 重数的话，重启后客户端的旧游标会落进新进程的 seq 区间里，`replay()` 只靠
   * `fromSeq > #seq` 无法识别这种情形 —— 新进程只要在浏览器重连前发出过比旧游标
   * 更多的事件，就会被误判成「连续」：漏发重启窗口内的事件、且不发 `sync.required`，
   * 页面要手动刷新才看到新消息。
   *
   * 用启动时刻做起点（`Date.now()` 量级）后，新进程的 seq 必然大于旧进程的任何 seq，
   * 判 gap 变成确定行为，与重连时机无关。
   */
  startSeq?: number;
};

export class EventBus {
  #seq: number;
  #buffer: BufferedEvent[] = [];
  #bufferBytes = 0;
  #subscribers = new Set<Subscriber>();

  constructor(opts: EventBusOptions = {}) {
    this.#seq = opts.startSeq ?? Date.now();
  }

  /** 当前已分配的最大 seq。 */
  get seq(): number {
    return this.#seq;
  }

  /** 缓冲中最老的 seq；缓冲为空时返回 null。 */
  get oldestSeq(): number | null {
    return this.#buffer.length > 0 ? this.#buffer[0]!.envelope.seq : null;
  }

  /** 缓冲条数。 */
  get bufferSize(): number {
    return this.#buffer.length;
  }

  /**
   * 发出事件，返回带 seq 的信封。
   * 未登记的 topic 也能发出（客户端必须容忍未知 topic），但会打警告。
   */
  emit<T>(topic: Topic | string, data: T, opts: EmitOptions = {}): EventEnvelope<T> {
    const envelope: EventEnvelope<T> = {
      v: PROTOCOL_VERSION,
      seq: ++this.#seq,
      ts: Date.now(),
      topic,
      data,
    };
    if (opts.botId !== undefined) envelope.botId = opts.botId;
    if (opts.sessionId !== undefined) envelope.sessionId = opts.sessionId;
    if (opts.turnId !== undefined) envelope.turnId = opts.turnId;

    const bytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
    this.#buffer.push({ envelope: envelope as EventEnvelope, bytes });
    this.#bufferBytes += bytes;
    this.#evict();

    for (const sub of this.#subscribers) {
      try {
        sub.push(envelope as EventEnvelope);
      } catch {
        // 单个订阅者异常不影响其他订阅者
      }
    }
    return envelope;
  }

  #evict(): void {
    while (this.#buffer.length > MAX_BUFFER_ENTRIES || this.#bufferBytes > MAX_BUFFER_BYTES) {
      const dropped = this.#buffer.shift();
      if (!dropped) break;
      this.#bufferBytes -= dropped.bytes;
    }
  }

  /**
   * 补发：请求 seq > fromSeq 的事件。
   * 返回 gap=true 表示缓冲已滚过该区间，调用方应改发 sync.required。
   *
   * 边界：
   *   - fromSeq > 当前 seq → 客户端持有的是**上一个进程**的 seq（服务重启过）→ gap；
   *   - fromSeq + 1 < 缓冲最老 seq → 缓冲已滚过、或 fromSeq 属于**上一个进程** → gap；
   *   - fromSeq === 当前 seq → 已是最新，无需补发；
   *   - fromSeq 在缓冲区间内 → 连续补发。
   *
   * 重启能被稳定识别，是因为 seq 起点取进程启动时刻（见 `EventBusOptions.startSeq`），
   * 新进程的 seq 一定大于旧进程的天花板，不会与旧游标区间重叠。
   */
  replay(fromSeq: number): { events: EventEnvelope[]; gap: boolean } {
    if (fromSeq > this.#seq) {
      // 服务重启过：客户端的 seq 属于旧进程，当前进程无法补发
      return { events: [], gap: true };
    }
    if (this.#buffer.length === 0) {
      return { events: [], gap: false };
    }
    const oldest = this.#buffer[0]!.envelope.seq;
    if (fromSeq + 1 < oldest) {
      // 请求的下一个事件已被滚掉 → 缺口
      return { events: [], gap: true };
    }
    const events = this.#buffer
      .filter((b) => b.envelope.seq > fromSeq)
      .map((b) => b.envelope);
    return { events, gap: false };
  }

  /** 生成 sync.required 事件（gap 指示）。 */
  emitSyncRequired(fromSeq: number, reason = "gap"): EventEnvelope {
    return this.emit("sync.required", { fromSeq, reason });
  }

  /** 注册订阅者；返回取消注册函数。 */
  subscribe(sub: Subscriber): () => void {
    this.#subscribers.add(sub);
    return () => {
      this.#subscribers.delete(sub);
    };
  }

  /** 当前订阅者数量（测试用）。 */
  get subscriberCount(): number {
    return this.#subscribers.size;
  }
}

/** v1 会发出的 topic 集合（测试用）。 */
export { ACTIVE_TOPICS_V1 };
