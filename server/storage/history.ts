/**
 * 历史分页 —— 按「一问一答」成对取，而不是按条数切。
 *
 * 为什么按对：消息列表的语义单位是「用户的一条输入 + bot 的那一轮输出」。
 * 只按条数切会把一对劈成两半（用户的问题在、bot 的回答没了，或反过来），
 * 看起来像丢了消息。回合里的过程块（thinking / 工具调用）本来就挂在 Turn 上，
 * 取回整轮就自然带上了。
 *
 * 配对关系：用户消息的 `turnId` 指向它开启的那一轮（Message.turnId ↔ Turn.id）。
 * 没有 turnId 的消息（没有配对的历史、老数据）不作为锚点，但仍会按时间
 * 落进窗口里 —— 只要它在窗口的时间范围内就一起返回。
 */
import type { Message, Turn } from "../protocol/types.ts";

export type PairPage = {
  /** 本页的用户消息（按时间升序） */
  messages: Message[];
  /** 本页的回合（按时间升序） */
  turns: Turn[];
  /** 还有更早的对吗（false = 已经到头了） */
  hasMore: boolean;
  /** 更早一页的游标：本页最早一条的时间；没有更早的则为 null */
  before: number | null;
};

const NEG_INF = Number.NEGATIVE_INFINITY;
const POS_INF = Number.POSITIVE_INFINITY;

/**
 * 取最近（或 `before` 之前的） N 对历史。
 *
 * @param pairs  取几对（一对 = 一条用户消息 + 它开启的那一轮）
 * @param before 只取比这个时刻更早的（翻页用）；缺省表示取最新
 */
export function selectPairPage(
  messages: Message[],
  turns: Turn[],
  opts: { pairs: number; before?: number },
): PairPage {
  const pairs = Math.max(1, Math.floor(opts.pairs));
  const to = opts.before ?? POS_INF;

  const turnById = new Map(turns.map((t) => [t.id, t]));

  // 锚点 = 带 turnId 且那一轮确实存在的用户消息
  //
  // **轮内补充（steered）不当锚点**：它归属的是「正在跑的那一轮」，
  // 当锚点会把一对劈成两半（原来的提问被挤出窗口，只剩插话）。
  const anchors = messages
    .filter((m) => typeof m.turnId === "string" && turnById.has(m.turnId))
    .filter((m) => m.steered !== true)
    .sort((a, b) => a.createdAt - b.createdAt);

  // 没有配对的历史（只有消息、没有回合）→ 退化成「按消息取最近 N 条」
  if (anchors.length === 0) {
    const pool = [...messages].sort((a, b) => a.createdAt - b.createdAt);
    const eligible = opts.before !== undefined ? pool.filter((m) => m.createdAt < to) : pool;
    const picked = eligible.slice(-pairs);
    const from = picked.length > 0 ? picked[0]!.createdAt : NEG_INF;
    return {
      messages: picked,
      turns: turns.filter((t) => t.createdAt >= from && t.createdAt < to),
      hasMore: pool.some((m) => m.createdAt < from),
      before: picked.length > 0 ? from : null,
    };
  }

  const eligible =
    opts.before !== undefined ? anchors.filter((a) => a.createdAt < to) : anchors;
  const picked = eligible.slice(-pairs);
  if (picked.length === 0) {
    // 没有更早的对 —— 到头了
    return { messages: [], turns: [], hasMore: false, before: null };
  }

  const from = picked[0]!.createdAt;

  const inWindow = (t: number) => t >= from && t < to;
  const pageTurns = turns.filter((t) => inWindow(t.createdAt));
  const included = new Set(pageTurns.map((t) => t.id));

  // 锚点的那一轮必须跟着它的消息一起出现 ——
  // 回合的 createdAt 是「回合开始」，理论上晚于消息，但边界情况下
  // （before 卡在两者之间）可能落在窗口外，这里补回来。
  for (const anchor of picked) {
    const turn = turnById.get(anchor.turnId!);
    if (turn && !included.has(turn.id)) {
      pageTurns.push(turn);
      included.add(turn.id);
    }
  }
  pageTurns.sort((a, b) => a.createdAt - b.createdAt);

  return {
    messages: messages.filter((m) => inWindow(m.createdAt)),
    turns: pageTurns,
    hasMore: anchors.some((a) => a.createdAt < from),
    before: from,
  };
}
