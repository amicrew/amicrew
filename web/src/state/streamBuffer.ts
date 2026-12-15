/**
 * 流式缓冲区 —— **在 React 之外**。
 *
 * 为什么要这样：`turn.output.delta` 每 40ms 一条，若走 React state，
 * 每次 delta 都会触发整条消息流的 re-render —— 一轮对话几百次重渲染，
 * 长会话直接卡死。
 *
 * 做法：delta 只写这里（纯 JS 对象 + Map），组件用 ref 直接改文本节点，
 * **不调用 setState**。回合结束时（低频事件）才进 reducer。
 */

/** 单个回合的实时缓冲。 */
export type LiveTurn = {
  /** 答复正文（追加语义） */
  text: string;
  /**
   * 实时思考文本：过程块序号 → 文本。
   *
   * 按块分开存，而不是「整回合一段」—— 服务端每条 assistant 消息的思考
   * 是独立的一块，合并就没法按顺序展示 thinking 与工具调用了。
   */
  thinking: Map<number, string>;
  /**
   * 实时正文：过程块序号 → 文本。
   *
   * 与 thinking 同理：每条 assistant 消息的正文是独立的一段，
   * 按块存才能与 thinking / 工具调用交错展示。
   */
  segments: Map<number, string>;
};

type Listener = (live: LiveTurn) => void;

class StreamBuffer {
  #turns = new Map<string, LiveTurn>();
  #listeners = new Map<string, Set<Listener>>();

  /** 读取某回合的当前缓冲（不存在时返回空）。 */
  get(turnId: string): LiveTurn {
    return this.#turns.get(turnId) ?? { text: "", thinking: new Map(), segments: new Map() };
  }

  /** 追加答复增量。 */
  appendText(turnId: string, delta: string): void {
    const live = this.#ensure(turnId);
    live.text += delta;
    this.#notify(turnId);
  }

  /** 整体替换答复（snapshot 语义）。 */
  setText(turnId: string, text: string): void {
    const live = this.#ensure(turnId);
    live.text = text;
    this.#notify(turnId);
  }

  /**
   * 写入某个 thinking 块的实时文本（替换语义）。
   *
   * @returns 该块是否**首次出现** —— 首次出现时调用方需要往 reducer 里
   *          补一个过程块（结构性变化，低频）。
   */
  setThinking(turnId: string, seq: number, text: string): boolean {
    const live = this.#ensure(turnId);
    const isNew = !live.thinking.has(seq);
    live.thinking.set(seq, text);
    this.#notify(turnId);
    return isNew;
  }

  /**
   * 追加某段正文的增量（追加语义 —— 服务端 delta 是增量）。
   *
   * @returns 该段是否**首次出现** —— 首次出现时调用方需要往 reducer 里
   *          补一个过程块（结构性变化，低频）。
   */
  appendSegment(turnId: string, seq: number, delta: string): boolean {
    const live = this.#ensure(turnId);
    const isNew = !live.segments.has(seq);
    live.segments.set(seq, (live.segments.get(seq) ?? "") + delta);
    this.#notify(turnId);
    return isNew;
  }

  /** 写入某段正文的全文（替换语义 —— 页面刷新后用快照回填）。 */
  setSegment(turnId: string, seq: number, text: string): void {
    const live = this.#ensure(turnId);
    live.segments.set(seq, text);
    this.#notify(turnId);
  }

  /** 回合结束 —— 清理缓冲（文本已进入 reducer 里的 Turn 快照）。 */
  clear(turnId: string): void {
    this.#turns.delete(turnId);
    this.#listeners.delete(turnId);
  }

  /**
   * 订阅某回合的缓冲变化。
   * 返回取消订阅函数。
   */
  subscribe(turnId: string, listener: Listener): () => void {
    let set = this.#listeners.get(turnId);
    if (!set) {
      set = new Set();
      this.#listeners.set(turnId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#listeners.delete(turnId);
    };
  }

  #ensure(turnId: string): LiveTurn {
    let live = this.#turns.get(turnId);
    if (!live) {
      live = { text: "", thinking: new Map(), segments: new Map() };
      this.#turns.set(turnId, live);
    }
    return live;
  }

  #notify(turnId: string): void {
    const set = this.#listeners.get(turnId);
    if (!set) return;
    const live = this.get(turnId);
    for (const listener of set) listener(live);
  }
}

/** 全局单例。 */
export const streamBuffer = new StreamBuffer();
