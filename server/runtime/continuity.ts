/**
 * 连续对话服务 —— 把「判定器」与「运行时」接到一起。
 *
 * 职责边界：
 *   - `judge`  —— 判定新消息属于「轮内补充」还是「下一轮」；**永不抛错**。
 *   - `steer`  —— 把消息插进当前回合（落盘 + 广播由 BotRuntime 负责）。
 *
 * 调度器（TurnScheduler）只依赖这里的**接口**，不依赖具体实现，
 * 这样单测可以塞一个假判定器，不必真的调用 LLM。
 */
import type { MessageSource } from "../protocol/types.ts";
import type { JudgeThinking } from "../settings.ts";
import type { JudgeVerdict } from "./continuityJudge.ts";
import { judgeContinuity } from "./continuityJudge.ts";
import type { RuntimeProvider } from "./turnScheduler.ts";

/** 连续对话服务（调度器依赖的接口）。 */
export interface ContinuityService {
  /** 总开关：关掉时退回旧行为（UI 忙时抛 BOT_BUSY，渠道忙时纯排队）。 */
  readonly enabled: boolean;
  /**
   * 判定一条新消息的归属。
   *
   * **永不抛错** —— 判定不可用时返回 `next`（保守降级，见 continuityJudge.ts）。
   */
  judge(ctx: { botId: string; text: string; source: MessageSource }): Promise<JudgeVerdict>;
  /**
   * 把消息插进当前回合。
   *
   * 返回 false 表示「当前回合已经结束了」—— 调用方据此退化成新开一轮。
   */
  steer(ctx: {
    botId: string;
    text: string;
    source: MessageSource;
    messageId: string;
    /** 附件句柄（上传 id）。 */
    attachmentRefs?: string[];
  }): Promise<boolean>;
}

/** 判定参数（可由 settings.json 覆盖）。 */
export type ContinuityOptions = {
  enabled: boolean;
  /** 判定用的模型 `provider/modelId`；缺省 = Bot 自己的模型。 */
  judgeModel?: string;
  /** 判定模型的思考等级；`off` = 不传 `reasoning`（模型自己定）。 */
  judgeThinking?: JudgeThinking;
  /** 单次判定超时（毫秒）—— 超时按「下一轮」处理。 */
  judgeTimeoutMs?: number;
  /** 全部尝试的总预算（毫秒）。 */
  judgeTotalTimeoutMs?: number;
  /** 判定输出 token 上限。 */
  judgeMaxTokens?: number;
};

/**
 * 配置里的思考等级 → 传给模型的 `reasoning`。
 *
 * `off` 映射成 undefined：pi 没有「off」这个等级，想表达「不传参」只能是不传。
 * 注意这**不等于**关闭思考 —— 模型自己若默认先思考，仍然会思考，只是不由我们指定力度。
 */
function toJudgeReasoning(
  level: JudgeThinking | undefined,
): "minimal" | "low" | "medium" | "high" | undefined {
  if (!level || level === "off") return undefined;
  return level;
}

/**
 * 基于 RuntimePool 的连续对话服务。
 *
 * 判定用哪个模型：缺省用**被判定 Bot 自己的模型**（在 `settings.json` 里写
 * `continuity.judgeModel` 可以换成专用的快模型）—— 判定是分流的关键路径，
 * 配了专用模型但它不可用时，自动回退到 Bot 自己的模型，
 * 「换了个没配置的模型就静默关掉分流」不可接受。
 */
export class RuntimeContinuity implements ContinuityService {
  #pool: RuntimeProvider;
  #options: ContinuityOptions;

  constructor(pool: RuntimeProvider, options: ContinuityOptions) {
    this.#pool = pool;
    this.#options = options;
  }

  get enabled(): boolean {
    return this.#options.enabled;
  }

  async judge(ctx: {
    botId: string;
    text: string;
    source: MessageSource;
  }): Promise<JudgeVerdict> {
    const runtime = this.#pool.peek(ctx.botId);
    // 没有进行中的回合 → 没有「当前任务」可言 → 走下一轮。
    const taskSummary = runtime?.currentTaskSummary?.();
    if (!taskSummary) return "next";

    const botModel = runtime?.modelRef;
    const reasoning = toJudgeReasoning(this.#options.judgeThinking);
    return judgeContinuity({
      ...(this.#options.judgeModel ? { modelRef: this.#options.judgeModel } : {}),
      ...(botModel ? { fallbackModelRef: botModel } : {}),
      ...(reasoning ? { reasoning } : {}),
      taskSummary,
      newText: ctx.text,
      botId: ctx.botId,
      ...(this.#options.judgeTimeoutMs !== undefined
        ? { timeoutMs: this.#options.judgeTimeoutMs }
        : {}),
      ...(this.#options.judgeTotalTimeoutMs !== undefined
        ? { totalTimeoutMs: this.#options.judgeTotalTimeoutMs }
        : {}),
      ...(this.#options.judgeMaxTokens !== undefined
        ? { maxTokens: this.#options.judgeMaxTokens }
        : {}),
    });
  }

  async steer(ctx: {
    botId: string;
    text: string;
    source: MessageSource;
    messageId: string;
    attachmentRefs?: string[];
  }): Promise<boolean> {
    const runtime = await this.#pool.get(ctx.botId);
    return runtime.steer(ctx.text, {
      source: ctx.source,
      messageId: ctx.messageId,
      ...(ctx.attachmentRefs ? { attachmentRefs: ctx.attachmentRefs } : {}),
    });
  }
}
