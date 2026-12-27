import { useEffect, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import type { Bot, Message, Turn, Usage } from "../lib/rpc";
import { streamBuffer } from "../state/streamBuffer";
import { renderMarkdown } from "../lib/markdown";
import { formatDuration, formatTime } from "./Sidebar";
import s from "./message.module.css";
import { Icon } from "./Icon";
import { Avatar } from "./avatars";

/**
 * 来源标签：把协议的 MessageSource 映射为原型的徽标样式。
 *
 * `botNames` 由调用方给出（botId → 名称）：Bot 之间的派发/回投要显示
 * 「Bot·{名字}」而不是「用户」—— 名字先在 source 快照里取（与 txt 原料同源），
 * 历史条目没快照才退回注册表现查，改名后立刻生效。
 */
function sourceBadge(
  source: Message["source"],
  botNames: Map<string, string>,
): { cls: string; text: string } {
  switch (source.kind) {
    case "channel": {
      // 没拿到真名就只显示渠道名（不要拿 channelName 顶替 senderName —— 会变成「飞书 · 飞书」）
      const who = source.senderName?.trim();
      return { cls: s.bsCh!, text: who ? `${source.channelName} · ${who}` : source.channelName };
    }
    case "cron":
      // 定时任务触发：显示任务名。内部任务的名字本身就是对用户友好的词
      // （如「任务」），所以不用再按 id 映射。
      return { cls: s.bsCron!, text: source.taskName ?? "定时" };
    case "note": {
      // 留言：后台会话（通常是定时任务的独立会话）甩回主对话的一句话。
      // 有任务身份就显任务名，否则显来源 bot。
      if (source.taskName) return { cls: s.bsCron!, text: `留言 · ${source.taskName}` };
      const name = source.fromBotName ?? botNames.get(source.fromBotId) ?? source.fromBotId;
      return { cls: s.bsBot!, text: `留言 · ${name}` };
    }
    case "restart":
      return { cls: s.bsCron!, text: "重启" };
    case "avatar": {
      // 分身：role=task 是用户敲的那条 `/avatar ...` 触发（记进主会话的 prompt），
      // 标签按用户消息显示；role=result 才是分身交回来的产物。
      if (source.role === "task") return { cls: s.bsUser!, text: "用户" };
      const title = source.title ?? source.avatarId;
      const bad = source.status === "failed" || source.status === "aborted";
      return {
        cls: bad ? s.bsFailed! : s.bsBot!,
        text: `分身 · ${title}`,
      };
    }
    case "bot": {
      // Bot 间派发：显示发起方是谁（名字缺失时退回 id）；结果回投是左侧结果消息
      if (source.role === "result") {
        const bad = source.status === "failed" || source.status === "aborted";
        return { cls: bad ? s.bsFailed! : s.bsBot!, text: "派发结果" };
      }
      const name = source.fromBotName ?? botNames.get(source.fromBotId) ?? source.fromBotId;
      return { cls: s.bsBot!, text: `Bot·${name}` };
    }
    case "user":
      return { cls: s.bsUser!, text: "用户" };
    default: {
      // 穷尽性检查：协议新增来源类型时这里会编译报错，逼着补一条映射，
      // 而不是悄悄落到兜底文案上（用户输入曾被兜成「系统」就是栽在这）。
      const unknown: never = source;
      void unknown;
      return { cls: s.bsUser!, text: "用户" };
    }
  }
}

/**
 * 结果类消息 —— 左侧 Bot 消息（不进回合）。
 *
 * 「结果」= 不是用户在说话，而是某个 Bot 交回来的产物：
 *   - 留言 `note`（后台会话 / 别的 Bot 甩回主对话的一句话）
 *   - 分身结果 `avatar` / role=result
 *   - 派发结果回投 `bot` / role=result
 *
 * 展示为左侧 Bot 消息：头像 + Bot 名称 + 来源徽标 + 耗时 + 时间 + Markdown 正文。
 * 头像与名称用**产出方** Bot（有 fromBotId 用它，否则用本消息所属 Bot）。
 */
export function isResultMessage(message: Message): boolean {
  const src = message.source;
  if (src.kind === "note") return true;
  if (src.kind === "avatar" || src.kind === "bot") return src.role === "result";
  return false;
}

/**
 * Bot 消息行 —— 左侧 40px 头像（同左栏 Bot 列表）+ 右侧头部与正文。
 *
 * 每轮回复都用它：回合（TurnView）与结果类消息（ResultView）。
 */
export function BotRow({
  avatar,
  name,
  head,
  children,
}: {
  avatar?: string;
  name: string;
  /** 头部内容：名称 + 来源徽标 + 耗时 + 时间 */
  head: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={s.brow}>
      <Avatar avatar={avatar} name={name} size={40} />
      <div className={s.bbody}>
        <div className={s.bhead}>{head}</div>
        {children}
      </div>
    </div>
  );
}

export function ResultView({
  message,
  bots,
}: {
  message: Message;
  /** botId → Bot（取头像与名称；查不到退回 source 里的名字快照）。 */
  bots: Map<string, Bot>;
}) {
  const src = message.source;
  const html = useMemo(() => renderMarkdown(message.text), [message.text]);
  const botNames = useMemo(() => new Map([...bots].map(([id, b]) => [id, b.name])), [bots]);
  const badge = sourceBadge(src, botNames);
  const fromBotId =
    src.kind === "note" || src.kind === "bot" ? src.fromBotId : message.botId;
  const bot = bots.get(fromBotId);
  const name =
    bot?.name ??
    (src.kind === "note" || src.kind === "bot" ? src.fromBotName : undefined) ??
    fromBotId;
  const dur =
    (src.kind === "avatar" || src.kind === "bot") && src.durationMs !== undefined
      ? formatDuration(src.durationMs)
      : "";
  const usage = message.usage;
  return (
    <BotRow
      avatar={bot?.avatar}
      name={name}
      head={
        <>
          <span className={s.bn}>{name}</span>
          <span className={`${s.bs} ${badge.cls}`}>{badge.text}</span>
          {dur ? <span className={s.arDur} title="这个结果跑了多久">{dur}</span> : null}
          <span className={s.ts}>{formatTime(message.createdAt)}</span>
        </>
      }
    >
      <div
        className={`${s.msgtext} ${s.md}`}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {usage ? (
        <div className={s.stats}>
          <span title="上传 token">↑{formatTokens(usage.inputTokens)}</span>
          <span title="下发 token">↓{formatTokens(usage.outputTokens)}</span>
          {usage.cacheReadTokens ? (
            <span title={cacheTitle(usage)}>
              缓存{formatTokens(usage.cacheReadTokens)}
              {cacheRate(usage) !== undefined ? `（${Math.round(cacheRate(usage)!)}%）` : ""}
            </span>
          ) : null}
          {usage.costUsd !== undefined ? (
            <span>${usage.costUsd.toFixed(4)}</span>
          ) : null}
        </div>
      ) : null}
    </BotRow>
  );
}

/** 用户输入气泡 —— 迁移自原型 .userrow。 */
export function UserBubble({
  message,
  botNames,
  sending,
  error,
}: {
  message: Message;
  /** botId → Bot 名称（用于 Bot 间消息的来源徽标）。 */
  botNames: Map<string, string>;
  /** true = 已点发送、服务端还没回显（气泡淡化 + 「发送中…」）。 */
  sending?: boolean;
  /**
   * 发送失败原因（有值则气泡标红）。
   *
   * 失败的草稿**同时还留在输入框里**（Composer 只在成功时清空）——
   * 所以这里不提供「重发」按钮：框里有原文，用户直接再点发送即可，
   * 避免「点重发」和「框里那份」变成两次提交。
   */
  error?: string;
}) {
  const badge = sourceBadge(message.source, botNames);
  const failed = !!error;
  return (
    <div className={`${s.userrow} ${sending ? s.uSending : ""} ${failed ? s.uFailed : ""}`}>
      <div className={s.uhead}>
        <span className={`${s.bs} ${badge.cls}`}>{badge.text}</span>
        {message.steered ? (
          <span className={`${s.bs} ${s.bsSteer}`}>{message.cancelled ? "已撤回" : "已插入当前任务"}</span>
        ) : null}
        {sending ? <span className={`${s.bs} ${s.bsSending}`}>发送中…</span> : null}
        {failed ? <span className={`${s.bs} ${s.bsFailed}`}>未发出</span> : null}
        <span className={s.ts}>{formatTime(message.createdAt)}</span>
      </div>
      <div className={s.ububble}>
        <div className={s.ut}>{message.text}</div>
        {message.attachments?.length ? (
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {message.attachments.map((a) => (
              <span key={a.id} className={s.atchip} title={a.mimeType ?? "未知类型"}>
                <Icon name={a.kind === "image" ? "image" : "paperclip"} size={14} className="ico" /> {a.name}
              </span>
            ))}
          </div>
        ) : null}
      </div>
      <div className={s.ua}>
        <button type="button" onClick={() => void navigator.clipboard?.writeText(message.text)}>
          复制
        </button>
      </div>
      {failed ? <div className={s.uErr}>{error}</div> : null}
    </div>
  );
}

/**
 * 最终答复 —— Markdown 渲染。
 *
 * 流式期间正文在过程区里实时打字（见 LiveText）；回合结束后才切到这里，
 * 避免每 40ms 重新解析整段文本（流式重解析是卡顿主因）。
 */
function FinalAnswer({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return (
    <div
      className={`${s.msgtext} ${s.md}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/** 过程区里的一段正文（完成后渲染）—— 走 Markdown。 */
function TextBlock({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return (
    <div
      className={`${s.msgtext} ${s.md} ${s.ptext}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/** 过程折叠组 —— 迁移自原型 .pgroup。 */
function ProcessGroup({ turn }: { turn: Turn }) {
  const detRef = useRef<HTMLDetailsElement>(null);
  const process = turn.process ?? [];
  const answered = !!turn.answer;

  // 展开/折叠交给 DOM 管（不受控）—— React 每次重渲染都会重写 open 属性，
  // 用户手动展开后会被弹回，体验很差。只在挂载时定初值。
  useEffect(() => {
    if (detRef.current) detRef.current.open = !answered;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (process.length === 0) return null;

  const toolCount = process.filter((p) => p.kind === "tool").length;
  const label = [`${process.length} 条过程`, toolCount ? `${toolCount} 次工具调用` : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <details ref={detRef} className={s.pgroup}>
      <summary className={s.pgtoggle}>
        <svg
          className={s.chev}
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="4 2.5 7.5 6 4 9.5" />
        </svg>
        <span className={s.plabel}>查看过程 · {label}</span>
      </summary>
      <div className={s.pgbody}>
        {process.map((block, i) =>
          block.kind === "thinking" ? (
            <ThinkCard key={`think-${block.seq ?? i}`} text={block.text ?? ""} />
          ) : block.kind === "text" ? (
            <TextBlock key={`text-${block.seq ?? i}`} text={block.text ?? ""} />
          ) : (
            <ToolCard key={block.toolCall?.id ?? `tool-${i}`} call={block.toolCall} />
          ),
        )}
      </div>
    </details>
  );
}

/**
 * 实时过程区（回合进行中）。
 *
 * 过程块按**发生顺序**渲染：服务端给的 seq 决定 thinking / 正文 / 工具调用的先后，
 * 客户端不再自己合并。
 *
 * 思考与正文文本走 DOM 直写（每 40ms 一条 delta，不能进 React state），
 * 工具卡片走 reducer 渲染（每个工具仅 3 个事件，频率低）。
 *
 * 折叠时机：**回合结束后**才折叠（见 ProcessGroup）——
 * 过程中一直展开，让「思考 → 正文 → 工具」的顺序看得清楚。
 */
function LiveProcess({ turn }: { turn: Turn }) {
  const detRef = useRef<HTMLDetailsElement>(null);

  const process = turn.process ?? [];
  const toolCount = process.filter((p) => p.kind === "tool").length;

  useEffect(() => {
    const el = detRef.current;
    if (!el) return;
    // 不把 open 交给 React（受控属性每次重渲染都会重写，折叠会被弹回）。
    el.open = true;
  }, [turn.id]);

  const label = toolCount
    ? `${toolCount} 次工具调用 · 实时`
    : "生成中…";

  return (
    <details ref={detRef} className={s.pgroup}>
      <summary className={s.pgtoggle}>
        <svg
          className={s.chev}
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="4 2.5 7.5 6 4 9.5" />
        </svg>
        <span className={s.plabel}>{label}</span>
      </summary>
      <div className={s.pgbody}>
        {process.map((block, i) =>
          block.kind === "thinking" ? (
            block.seq === undefined ? null : (
              <LiveThinking
                key={`think-${block.seq}`}
                turnId={turn.id}
                seq={block.seq}
                fallback={block.text}
              />
            )
          ) : block.kind === "text" ? (
            block.seq === undefined ? null : (
              <LiveText
                key={`text-${block.seq}`}
                turnId={turn.id}
                seq={block.seq}
                fallback={block.text}
              />
            )
          ) : (
            <ToolCard key={block.toolCall?.id ?? `tool-${i}`} call={block.toolCall} />
          ),
        )}
      </div>
    </details>
  );
}

/**
 * 实时思考文本 —— 替换语义，直接写文本节点。
 *
 * 按块（seq）取文本：同一回合里模型会多次思考，每段各占一块。
 */
function LiveThinking({
  turnId,
  seq,
  fallback,
}: {
  turnId: string;
  seq: number;
  fallback?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 刷新页面后缓冲区是空的 → 用快照里的文本起头
    el.textContent = streamBuffer.get(turnId).thinking.get(seq) ?? fallback ?? "";
    return streamBuffer.subscribe(turnId, (live) => {
      const text = live.thinking.get(seq) ?? fallback ?? "";
      if (el.textContent !== text) el.textContent = text;
    });
  }, [turnId, seq, fallback]);

  return <div className={s.thinklive} ref={ref} />;
}

/**
 * 实时正文段 —— 追加语义，直接写文本节点。
 *
 * 与 thinking 一样按块（seq）取：一条 assistant 消息的正文是一段，
 * 不与后面的正文合并，位置也能与 thinking / 工具调用对上。
 */
function LiveText({
  turnId,
  seq,
  fallback,
}: {
  turnId: string;
  seq: number;
  fallback?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.textContent = streamBuffer.get(turnId).segments.get(seq) ?? fallback ?? "";
    return streamBuffer.subscribe(turnId, (live) => {
      const text = live.segments.get(seq) ?? fallback ?? "";
      if (el.textContent !== text) el.textContent = text;
    });
  }, [turnId, seq, fallback]);

  return <div className={s.msgtext} ref={ref} />;
}

/** 思考卡片 —— 迁移自原型 .thinkcard。 */
function ThinkCard({ text }: { text: string }) {
  const preview = text.length > 120 ? `${text.slice(0, 120)}…` : text;
  return (
    <details className={s.thinkcard}>
      <summary className={s.thinkhead}>
        <span className={s.tt}>💭 {preview}</span>
      </summary>
      <div className={s.thinkbody}>{text}</div>
    </details>
  );
}

/** 工具卡片 —— 迁移自原型 .toolcard / .mcpcard / .skillcard。 */
function ToolCard({
  call,
}: {
  call:
    | { id: string; name: string; argsSummary?: string; resultSummary?: string; status?: string; durationMs?: number }
    | undefined;
}) {
  if (!call) return null;
  const isMcp = call.name.startsWith("mcp__") || call.name.startsWith("mcp.");
  const cls = isMcp ? s.mcpcard! : s.toolcard!;
  const duration =
    call.durationMs !== undefined ? `${(call.durationMs / 1000).toFixed(1)}s` : "";

  return (
    <details className={cls}>
      <summary className={s.toolhead}>
        <span className={s.tn}>{call.name}</span>
        <span className={s.tcmd}>{call.argsSummary ?? ""}</span>
        <span className={s.tm}>{duration}</span>
        <svg
          className={s.chev}
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="2 3.5 5 6.5 8 3.5" />
        </svg>
      </summary>
      {call.resultSummary ? <div className={s.toolres}>{call.resultSummary}</div> : null}
    </details>
  );
}

/**
 * 进行中回合的实时用时 —— DOM 直写，每秒一个 tick，不进 React state。
 *
 * 状态栏每 40ms 都会收到正文增量（走 streamBuffer，不触发渲染），
 * 这里若用 setState 计时，会顺带把整棵 TurnView 每秒重渲染一次；
 * 直写只改一个文本节点，代价可以忽略。
 */
function LiveElapsed({ since }: { since: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const tick = () => {
      el.textContent = formatDuration(Date.now() - since);
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [since]);
  return <span className={s.elapsed} ref={ref} title="本回合已用时" />;
}

/** 回合视图 —— 迁移自原型 .turn。每轮回复都带 Bot 头像与名称。 */
export function TurnView({
  turn,
  bots,
}: {
  turn: Turn;
  /** botId → Bot（取头像与名称）。 */
  bots: Map<string, Bot>;
}) {
  const usage = turn.usage;
  const live = turn.status === "running";
  const bot = bots.get(turn.botId);
  const name = bot?.name ?? turn.botId;

  return (
    <BotRow
      avatar={bot?.avatar}
      name={name}
      head={
        <>
          <span className={s.bn}>{name}</span>
          {live ? (
            /* 进行中：最右侧给实时用时（每秒走），不给时间戳 ——
               回合还没结束，「生成时刻」此时没有意义。 */
            <>
              <span className={s.sp} />
              <LiveElapsed since={turn.startedAt ?? turn.createdAt} />
            </>
          ) : (
            <>
              <span className={s.sp} />
              {/* 时间是「最终回复生成」的时刻，不是 prompt 发出的时刻 ——
                  悬浮提示里给出起点，想对照就能对上。 */}
              <span className={s.ts} title={`发起于 ${formatTime(turn.createdAt)}`}>
                {formatTime(turn.endedAt ?? turn.createdAt)}
              </span>
              {turn.durationMs !== undefined ? (
                <span title="本回合用时">{formatDuration(turn.durationMs)}</span>
              ) : null}
            </>
          )}
        </>
      }
    >
      <div className={s.turnBody}>
        {live ? <LiveProcess turn={turn} /> : <ProcessGroup turn={turn} />}

        {live ? null : turn.answer ? <FinalAnswer text={turn.answer} /> : null}

        {turn.status === "interrupted" ? (
          <div className={s.srcnote}>⏸ {turn.error?.message ?? "回合未正常结束"}</div>
        ) : null}
        {turn.status === "failed" && turn.error ? (
          <div className={s.srcnote}>⚠ {turn.error.message}</div>
        ) : null}
        {turn.error?.kind === "quota_exhausted" ? (
          <div className={s.srcnote}>⏰ 额度已耗尽：请稍后手动重试，或发送 /model 切换模型</div>
        ) : null}
        {turn.status === "aborted" ? <div className={s.srcnote}>（已中断）</div> : null}

        <div className={s.stats}>
          {turn.modelId ? (
            <span className={s.mdl}>
              <Icon name="cube" size={12} stroke={3} className="ico" />
              {turn.modelId}
            </span>
          ) : null}
          {usage ? <span title="上传 token">↑{formatTokens(usage.inputTokens)}</span> : null}
          {usage ? <span title="下发 token">↓{formatTokens(usage.outputTokens)}</span> : null}
          {usage?.cacheReadTokens ? (
            <span title={cacheTitle(usage)}>
              缓存{formatTokens(usage.cacheReadTokens)}
              {cacheRate(usage) !== undefined ? `（${Math.round(cacheRate(usage)!)}%）` : ""}
            </span>
          ) : null}
          {contextLabel(usage) ? (
            <span title={contextTitle(usage)}>{contextLabel(usage)}</span>
          ) : null}
          {turn.requests ? (
            <span title="本回合的 LLM 请求次数">{turn.requests} 次请求</span>
          ) : null}
          {usage?.costUsd !== undefined ? (
            <span>${usage.costUsd.toFixed(4)}</span>
          ) : null}
        </div>
      </div>
    </BotRow>
  );
}

/**
 * 缓存命中率（%）：命中缓存读的 token 占本次 prompt 总量的比例。
 *
 * `inputTokens` 是**未命中缓存**的那部分（各 provider 的归一化口径：
 * openai-completions 里 input = prompt - cacheRead - cacheWrite；
 * anthropic 的 input_tokens 同样不含 cache）—— 所以分母要把三项加起来。
 */
function cacheRate(usage: Usage | undefined): number | undefined {
  if (!usage?.cacheReadTokens) return undefined;
  const cacheRead = usage.cacheReadTokens;
  const total = usage.inputTokens + cacheRead + (usage.cacheWriteTokens ?? 0);
  if (total <= 0) return undefined;
  return (cacheRead / total) * 100;
}

/** 缓存那格的悬浮明细。 */
function cacheTitle(usage: Usage | undefined): string {
  const rate = cacheRate(usage);
  if (rate === undefined || !usage) return "命中 prompt cache 的 token";
  const total = usage.inputTokens + usage.cacheReadTokens! + (usage.cacheWriteTokens ?? 0);
  const parts = [`命中 prompt cache：${usage.cacheReadTokens} / ${total} token（${rate.toFixed(1)}%）`];
  if (usage.cacheWriteTokens) parts.push(`写入缓存 ${usage.cacheWriteTokens}`);
  return parts.join("，");
}

/** 上下文占比文案：百分比优先，没有百分比就退回 token 数。 */
function contextLabel(usage: Usage | undefined): string | null {
  if (!usage) return null;
  if (usage.contextPercent !== undefined) {
    const p = usage.contextPercent;
    return `上下文 ${p < 10 ? p.toFixed(1) : p.toFixed(0)}%`;
  }
  if (usage.contextTokens) return `R${formatTokens(usage.contextTokens)}`;
  return null;
}

/** 上下文占比的悬浮提示（明细）。 */
function contextTitle(usage: Usage | undefined): string {
  if (!usage) return "";
  const parts: string[] = [];
  if (usage.contextTokens) parts.push(`${usage.contextTokens} token`);
  if (usage.contextWindow) parts.push(`窗口 ${usage.contextWindow}`);
  return parts.length > 0 ? `上下文占用：${parts.join(" / ")}` : "上下文占用";
}

/** token 数格式化：1.2k / 3.4M。 */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}
