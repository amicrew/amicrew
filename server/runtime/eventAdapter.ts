/**
 * pi 事件 → amicrew 事件适配。
 *
 * 映射表：
 *   agent_start          → turn.started
 *   message_update/text  → turn.output.delta
 *   message_update/think → turn.thinking
 *   message_end          → turn.output.snapshot
 *   tool_execution_start → turn.tool.started
 *   tool_execution_update→ turn.tool.updated
 *   tool_execution_end   → turn.tool.ended
 *   agent_end            → （不发终态，终态统一由 agent_settled 出）
 *   auto_retry_start     → notice（提示正在自动重试）
 *   auto_retry_end       → 成功时把 #status 复位为 running、清掉 #modelError / #error
 *   agent_settled        → turn.completed / turn.aborted / turn.failed
 *
 * 事件 data 严格按 protocol/topics.ts 的字段表，**不**自创结构。
 *
 * 适配器是有状态的：需要累积助手文本、thinking 与工具调用，才能在回合结束时
 * 产出完整的 Turn 快照。
 */
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { MessageSource, ProcessBlock, ToolCall, Turn, Usage } from "../protocol/types.ts";
import {
  extractText,
  extractThinking,
  summarizeArgs,
  summarizeResult,
} from "./messageText.ts";
import {
  classifyModelError,
  formatModelErrorMessage,
  modelErrorCode,
  type ModelErrorInfo,
} from "./modelError.ts";
import { extractUsage, accumulateUsage } from "./usage.ts";

export type TurnContext = {
  botId: string;
  sessionId: string;
  turnId: string;
  inputMessageId: string;
  /**
   * 本回合的输入来源（用户 / 飞书 / 定时任务 / 派发 …）。
   *
   * 随终态事件一起发出：前端据此判断「这一轮是不是用户自己发起的」，
   * 决定要不要给出完成提示 —— 自治回合（cron / 派发 / 重启通知）不该出声。
   */
  source?: MessageSource;
};

/**
 * 上下文占用 —— 与 pi 的 `session.getContextUsage()` 同形。
 *
 * 用 pi 的实现而不是自己估：它知道压缩（compaction）后的真实投影，
 * 自己数 token 只能得到一个粗略值。
 */
export type ContextUsageLike = {
  /** 估算的上下文 token 数；未知时为 null */
  tokens: number | null;
  contextWindow: number;
  /** 占窗口的百分比（0-100）；未知时为 null */
  percent: number | null;
};

export type AdaptedEvent = {
  topic: string;
  data: unknown;
};

// 文本 / 摘要提取见 messageText.ts —— 流式与读侧共用同一套规则
export { extractText, extractThinking, summarizeArgs, summarizeResult } from "./messageText.ts";

/**
 * 回合记录器：把 pi 的事件流转成 amicrew 事件，并维护 Turn 快照。
 */
export class TurnRecorder {
  readonly ctx: TurnContext;
  /**
   * 最终答复正文 —— **只取最后一条有正文的 assistant 消息**。
   *
   * 一个回合里模型可能先说「我去查一下」再调工具、最后才给结论；
   * 把这些正文拼在一起当最终答复，读起来像自问自答。过程中的正文仍在
   * `process[]` 里（可折叠查看），答复区只留结论。
   */
  #answer = "";
  /**
   * 过程块（按发生顺序）。
   *
   * 一个回合里模型会多次「思考 → 说两句 → 调工具 → 再思考」，
   * 每条 assistant 消息的思考与正文各自成块（**不合并**），
   * 工具调用块按序插入。
   */
  #process: ProcessBlock[] = [];
  /** 过程块序号 —— 客户端据此排序，增量事件与终态快照用同一套序号。 */
  #nextSeq = 1;
  /** 当前 thinking 块是否仍在续写（正文或工具调用会把它关闭）。 */
  #thinkingOpen = false;
  /** 当前 assistant 消息的 thinking 块序号（message_start 时清空）。 */
  #messageThinkingSeq: number | undefined;
  /** 当前正文块是否仍在续写（工具调用或新消息会把它关闭）。 */
  #textOpen = false;
  /** 当前 assistant 消息的正文块序号（message_start 时清空）。 */
  #messageTextSeq: number | undefined;
  /** 当前 assistant 消息累积到的正文（流式期间用于替换 #answer）。 */
  #messageText = "";
  #toolCalls = new Map<string, ToolCall>();
  #status: Turn["status"] = "running";
  #usage: Usage | undefined;
  /** 本回合已发出的 LLM 请求数（每条 assistant 消息 = 1 次）。 */
  #requests = 0;
  /** 读上下文占用（pi 的 session.getContextUsage）—— 延迟到落盘后再读。 */
  #getContextUsage: (() => ContextUsageLike | undefined) | undefined;
  /** 用量上报回调（由 BotRuntime 接到事件总线上）。 */
  #onUsage: ((payload: { usage: Usage; requests: number }) => void) | undefined;
  #modelId: string | undefined;
  #thinkingLevel: Turn["thinkingLevel"];
  #error: Turn["error"];
  /**
   * 本回合的**输入正文**（用户原话）。
   *
   * 为什么由记录器自己持：`BotRuntime.#currentInputText` 会被同回合的 steer 覆盖，
   * 导出 txt / 判定器都不能直接读它。
   */
  readonly inputText: string | undefined;
  /** 本回合的模型错误（归一后）；没有模型错误时为 undefined。 */
  #modelError: ModelErrorInfo | undefined;
  /** 用户已请求中断（agent_end 不能把这一轮当成功）。 */
  #abortRequested = false;
  #startedAt = Date.now();
  #endedAt: number | undefined;

  constructor(
    ctx: TurnContext,
    opts: {
      modelId?: string;
      thinkingLevel?: Turn["thinkingLevel"];
      /** 读上下文占用（延迟到落盘后调用，避免少算最后一条消息）。 */
      getContextUsage?: () => ContextUsageLike | undefined;
      /** 用量上报（每次 LLM 请求结束后回调一次）。 */
      onUsage?: (payload: { usage: Usage; requests: number }) => void;
      /** 本回合的用户输入正文（导出原料用）。 */
      inputText?: string;
    } = {},
  ) {
    this.ctx = ctx;
    this.inputText = opts.inputText;
    if (opts.modelId) this.#modelId = opts.modelId;
    if (opts.thinkingLevel) this.#thinkingLevel = opts.thinkingLevel;
    if (opts.getContextUsage) this.#getContextUsage = opts.getContextUsage;
    if (opts.onUsage) this.#onUsage = opts.onUsage;
  }

  /** 回合起点时间（与 snapshot().createdAt 同值）。 */
  get createdAt(): number {
    return this.#startedAt;
  }

  /** 最终答复正文（最后一条有正文的 assistant 消息）。 */
  get answer(): string {
    return this.#answer;
  }

  /** 工具调用列表（按发生顺序）。 */
  get toolCalls(): ToolCall[] {
    return this.#process
      .filter((b): b is Extract<ProcessBlock, { kind: "tool" }> => b.kind === "tool")
      .map((b) => b.toolCall)
      .filter((c): c is ToolCall => !!c);
  }

  get status(): Turn["status"] {
    return this.#status;
  }

  /** 处理一个 pi 事件，产出 amicrew 事件列表。 */
  handle(event: AgentSessionEvent): AdaptedEvent[] {
    const { turnId } = this.ctx;

    switch (event.type) {
      case "agent_start":
        return [
          {
            topic: "turn.started",
            data: {
              turnId,
              startedAt: this.#startedAt,
              ...(this.#modelId ? { modelId: this.#modelId } : {}),
              ...(this.#thinkingLevel ? { thinkingLevel: this.#thinkingLevel } : {}),
            },
          },
        ];

      case "message_start": {
        // 每条 assistant 消息 = 一个新的思考段 + 一个新的正文段
        // （思考与正文均**不跨消息合并**），
        // 正文也按消息分段累积：message_end 时用权威全文替换本段增量。
        const role = (event.message as { role?: string } | undefined)?.role;
        if (role !== "assistant") return [];
        this.#thinkingOpen = false;
        this.#messageThinkingSeq = undefined;
        this.#textOpen = false;
        this.#messageTextSeq = undefined;
        this.#messageText = "";
        return [];
      }

      case "message_update": {
        const am = event.assistantMessageEvent as { type?: string; delta?: string };
        if (am?.type === "text_delta" && typeof am.delta === "string") {
          // 答复只保留**当前这条**消息的正文 —— 不与前面消息的正文拼接。
          this.#messageText += am.delta;
          this.#answer = this.#messageText;
          // 正文开始 → 当前思考段结束
          this.#thinkingOpen = false;
          // 正文也进过程区（带块序号）—— 客户端按发生顺序展示
          const block = this.#textBlock();
          block.text = (block.text ?? "") + am.delta;
          // 追加语义；seq 指出这段正文属于哪个块
          return [
            {
              topic: "turn.output.delta",
              data: { turnId, seq: block.seq, text: am.delta },
            },
          ];
        }
        if (am?.type === "thinking_delta" && typeof am.delta === "string") {
          const block = this.#thinkingBlock();
          block.text = (block.text ?? "") + am.delta;
          // thinking 走替换语义：发**当前块**的累积全文（带块序号）
          return [
            { topic: "turn.thinking", data: { turnId, seq: block.seq, text: block.text } },
          ];
        }
        return [];
      }

      case "message_end": {
        // 只处理 assistant 消息：user / custom / system 消息也会发 message_end，
        // 但它们不是「本回合的输出」。
        const role = (event.message as { role?: string } | undefined)?.role;
        if (role !== "assistant") return [];
        // 用完整 message 覆盖**本条消息**累积的增量（权威来源）。
        // 覆盖范围只有本条消息 —— 前面几条 assistant 消息的正文留在过程区，
        // 不进最终答复（答复只展示最后一条正文）。
        const text = extractText(event.message);
        if (text !== "") {
          // 权威全文覆盖本条消息的正文（流式期间可能有遗漏的 delta）。
          this.#messageText = text;
          this.#answer = text;
          // 同样回填本条消息的正文块（过程区里的那一段）
          const textBlock = this.#messageTextBlock();
          textBlock.text = text;
        }
        // 思考：同样以本条消息的权威思考文本回填当前 thinking 块
        const thinking = extractThinking(event.message);
        if (thinking !== "") {
          const block = this.#messageThinkingBlock();
          block.text = thinking;
        }
        // 一条 assistant 消息 = 一次 LLM 请求 → 累加用量并上报
        this.#recordUsage(extractUsage(event.message));

        // 模型错误：pi 把 provider 异常（429 / 401 / 5xx…）包成 assistant message
        // （stopReason="error" + errorMessage 文本）。不读它 → 429 被当成
        // 「回合正常结束但零输出」，UI 与飞书完全看不到失败。
        const modelError = classifyModelError(event.message);
        if (modelError) {
          this.#modelError = modelError;
          this.#status = "failed";
          // 配额耗尽时给一条自救指引：这时候**任何消息都会撞同一个 429**，
          // 不告诉用户怎么脱身，就只能干等到额度重置。
          const detail = formatModelErrorMessage(modelError);
          this.#error = {
            code: modelErrorCode(modelError),
            message:
              modelError.kind === "quota_exhausted"
                ? `${detail}\n发送 /model 可切换到其它模型继续对话（/model 可看可用列表）`
                : detail,
            // kind 让下游能区分「配额耗尽」与「瞬时限流」——
            // 界面 / 渠道据此给出「切模型」的自救指引。
            kind: modelError.kind,
          };
        }

        return [
          {
            topic: "turn.output.snapshot",
            data: { turnId, text: this.#answer },
          },
        ];
      }

      case "auto_retry_start": {
        // pi 会在可重试的错误（429 / 5xx / 连接断开）后自己退避重试，
        // 重试期间回合仍然活着 —— 这里给一条提示，免得界面看起来「卡住了」。
        return [
          {
            topic: "notice",
            data: {
              level: "warning",
              title: `模型调用出错，正在第 ${event.attempt}/${event.maxAttempts} 次自动重试`,
            },
          },
        ];
      }

      case "auto_retry_end": {
        // 重试成功：前面那条 message_end 已经把 #status 置成 failed、
        // #modelError / #error 也填上了 —— 必须清掉并复位成 running，
        // 否则这个回合最终会被判成失败（哪怕模型已经正常答完）。
        //
        // 重试失败（success:false）时保持 failed 不动：终态本来就是失败。
        // 但用户在这时按了停止 → 该记成 aborted（不是 failed）。
        if (!event.success) {
          if (this.#abortRequested) {
            this.#status = "aborted";
            this.#endedAt = Date.now();
          }
          return [];
        }
        this.#status = "running";
        this.#modelError = undefined;
        this.#error = undefined;
        return [];
      }

      case "tool_execution_start": {
        const call: ToolCall = {
          id: event.toolCallId,
          name: event.toolName,
          status: "running",
          startedAt: Date.now(),
        };
        const summary = summarizeArgs(event.args);
        if (summary) call.argsSummary = summary;
        this.#toolCalls.set(event.toolCallId, call);
        // 工具块按发生顺序插入过程列表（thinking 块之前/之后都可能出现）
        const block: Extract<ProcessBlock, { kind: "tool" }> = {
          kind: "tool",
          seq: this.#nextSeq++,
          toolCall: call,
        };
        this.#process.push(block);
        this.#thinkingOpen = false;
        this.#textOpen = false;
        return [
          {
            topic: "turn.tool.started",
            data: { turnId, seq: block.seq, toolCall: { ...call } },
          },
        ];
      }

      case "tool_execution_update": {
        const call = this.#toolCalls.get(event.toolCallId);
        if (call) {
          const partial = summarizeResult(event.partialResult);
          if (partial) call.resultSummary = partial;
        }
        return [
          {
            topic: "turn.tool.updated",
            data: {
              turnId,
              seq: this.#toolSeq(event.toolCallId),
              toolCallId: event.toolCallId,
              name: event.toolName,
              status: call?.status ?? "running",
              ...(call?.resultSummary ? { resultSummary: call.resultSummary } : {}),
            },
          },
        ];
      }

      case "tool_execution_end": {
        const call = this.#toolCalls.get(event.toolCallId);
        const status: ToolCall["status"] = event.isError ? "failed" : "completed";
        if (call) {
          call.status = status;
          call.endedAt = Date.now();
          if (call.startedAt) call.durationMs = call.endedAt - call.startedAt;
          const summary = summarizeResult(event.result);
          if (summary) call.resultSummary = summary;
        }
        return [
          {
            topic: "turn.tool.ended",
            data: {
              turnId,
              seq: this.#toolSeq(event.toolCallId),
              toolCall: call
                ? { ...call }
                : {
                    id: event.toolCallId,
                    name: event.toolName,
                    status,
                    durationMs: event.durationMs,
                  },
            },
          },
        ];
      }

      case "agent_end": {
        // 只累积内容，不在此发终态事件 —— 终态统一由 agent_settled 发出，
        // 否则 abort 场景会先发 completed 再发 aborted。
        //
        // 只在仍是 running 时置 completed：message_end 可能已经判了 failed
        // （模型错误），不能被 agent_end 覆盖成成功；
        // 已请求中断的也不能置 completed（否则「停止」后界面显示「已完成」）。
        if (this.#status === "running" && !this.#abortRequested) {
          this.#status = "completed";
          this.#endedAt = Date.now();
        }
        return [];
      }

      case "agent_settled": {
        if (this.#status === "running") {
          // 没有走到 agent_end（例如异常中断）
          this.#status = event.aborted || this.#abortRequested ? "aborted" : "failed";
          this.#endedAt = Date.now();
        }
        const topic =
          this.#status === "aborted"
            ? "turn.aborted"
            : this.#status === "failed"
              ? "turn.failed"
              : "turn.completed";
        const events: AdaptedEvent[] = [];

        // 配额耗尽是独立信号：它要等额度重置，不是「等几秒就好」，
        // 单发一个 topic，让 UI / 渠道按类别给不同的自救指引。
        if (this.#modelError?.kind === "quota_exhausted") {
          events.push({
            topic: "model.quota_exhausted",
            data: {
              turnId,
              botId: this.ctx.botId,
              sessionId: this.ctx.sessionId,
              ...(this.#modelError.status !== undefined ? { status: this.#modelError.status } : {}),
              message: this.#modelError.raw,
            },
          });
        }

        events.push({
          topic,
          data: {
            turn: this.snapshot(),
            ...(this.ctx.source ? { source: this.ctx.source } : {}),
          },
        });
        return events;
      }

      case "compaction_start":
        return [
          {
            topic: "notice",
            data: { level: "info", title: "上下文压缩中" },
          },
        ];

      case "compaction_end":
        return [
          {
            topic: "notice",
            data: {
              level: event.aborted ? "warning" : "info",
              title: event.aborted ? "上下文压缩已取消" : "上下文压缩完成",
            },
          },
        ];

      default:
        return [];
    }
  }

  /** 标记失败（异常路径）。 */
  fail(code: string, message: string): void {
    this.#status = "failed";
    this.#error = { code, message };
    this.#endedAt = Date.now();
  }

  /**
   * 标记「用户已请求中断」。
   *
   * pi 的 `agent_end` 先于 `agent_settled` 发出，不带中断信息 ——
   * 不打这个标记的话，中断的回合会先被置成 completed，界面显示「✓ 已完成」。
   */
  requestAbort(): void {
    this.#abortRequested = true;
  }

  /** 当前 Turn 快照。 */
  snapshot(): Turn {
    // 终态快照：这时候消息已经落盘，可以同步读上下文占用。
    // （流式期间靠 #recordUsage 的微任务读，见那里的注释。）
    if (this.#status !== "running") this.#refreshContextUsage();
    return {
      id: this.ctx.turnId,
      botId: this.ctx.botId,
      sessionId: this.ctx.sessionId,
      inputMessageId: this.ctx.inputMessageId,
      status: this.#status,
      answer: this.#answer || undefined,
      process: this.#process.length > 0 ? this.#process : undefined,
      usage: this.#usage,
      requests: this.#requests || undefined,
      modelId: this.#modelId,
      thinkingLevel: this.#thinkingLevel,
      createdAt: this.#startedAt,
      startedAt: this.#startedAt,
      endedAt: this.#endedAt,
      durationMs: this.#endedAt ? this.#endedAt - this.#startedAt : undefined,
      error: this.#error,
    };
  }

  /**
   * 记录一次 LLM 请求的用量并上报。
   *
   * token 累计；上下文占用取**最新一次**的值。
   *
   * 上下文读数**延迟一个微任务**再取：pi 在 message_end 的监听器返回之后
   * 才把这条 assistant 消息写进 session 文件，同步读会少算最后一条消息
   * （工具结果尤其大），占比会明显偏低。
   */
  #recordUsage(raw: Usage | undefined): void {
    this.#requests += 1;
    if (raw) this.#usage = accumulateUsage(this.#usage, raw);
    const report = (): void => {
      this.#refreshContextUsage();
      if (this.#usage) this.#onUsage?.({ usage: this.#usage, requests: this.#requests });
    };
    queueMicrotask(report);
  }

  /** 读一次上下文占用，写进当前用量。 */
  #refreshContextUsage(): void {
    const ctx = this.#getContextUsage?.();
    if (!ctx) return;
    this.#usage = this.#usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    if (typeof ctx.tokens === "number") this.#usage.contextTokens = ctx.tokens;
    if (ctx.contextWindow > 0) this.#usage.contextWindow = ctx.contextWindow;
    if (typeof ctx.percent === "number") this.#usage.contextPercent = ctx.percent;
  }

  /**
   * 取当前 thinking 块（必要时新建）。
   *
   * 关闭条件：正文开始 / 工具调用 / 新消息开始 —— 之后再来思考就是**新的一块**，
   * 不与之前的合并。
   */
  #thinkingBlock(): Extract<ProcessBlock, { kind: "thinking" }> {
    const last = this.#process[this.#process.length - 1];
    if (this.#thinkingOpen && last && last.kind === "thinking") return last;
    const block: Extract<ProcessBlock, { kind: "thinking" }> = {
      kind: "thinking",
      seq: this.#nextSeq++,
      text: "",
    };
    this.#process.push(block);
    this.#thinkingOpen = true;
    this.#textOpen = false;
    this.#messageThinkingSeq = block.seq;
    return block;
  }

  /** 取本条消息的 thinking 块（没有就新建一个）。 */
  #messageThinkingBlock(): Extract<ProcessBlock, { kind: "thinking" }> {
    if (this.#messageThinkingSeq !== undefined) {
      const found = this.#process.find(
        (b): b is Extract<ProcessBlock, { kind: "thinking" }> =>
          b.kind === "thinking" && b.seq === this.#messageThinkingSeq,
      );
      if (found) return found;
    }
    return this.#thinkingBlock();
  }

  /**
   * 取当前正文块（必要时新建）。
   *
   * 与 thinking 块同理：**一条 assistant 消息 = 一段正文**，
   * 新消息 / 工具调用之后再来正文就是新的一块。
   */
  #textBlock(): Extract<ProcessBlock, { kind: "text" }> {
    const last = this.#process[this.#process.length - 1];
    if (this.#textOpen && last && last.kind === "text") {
      this.#messageTextSeq = last.seq;
      return last;
    }
    const block: Extract<ProcessBlock, { kind: "text" }> = {
      kind: "text",
      seq: this.#nextSeq++,
      text: "",
    };
    this.#process.push(block);
    this.#textOpen = true;
    this.#messageTextSeq = block.seq;
    return block;
  }

  /** 取本条消息的正文块（没有就新建一个）。 */
  #messageTextBlock(): Extract<ProcessBlock, { kind: "text" }> {
    if (this.#messageTextSeq !== undefined) {
      const found = this.#process.find(
        (b): b is Extract<ProcessBlock, { kind: "text" }> =>
          b.kind === "text" && b.seq === this.#messageTextSeq,
      );
      if (found) return found;
    }
    return this.#textBlock();
  }

  /** 工具块的序号（找不到时返回 -1）。 */
  #toolSeq(toolCallId: string): number {
    const block = this.#process.find(
      (b): b is Extract<ProcessBlock, { kind: "tool" }> =>
        b.kind === "tool" && b.toolCall?.id === toolCallId,
    );
    return block?.seq ?? -1;
  }

  /** 记录用量（外部直接设置）。 */
  setUsage(usage: Usage): void {
    this.#usage = usage;
  }

  /** 记录模型。 */
  setModel(modelId: string): void {
    this.#modelId = modelId;
  }
}
