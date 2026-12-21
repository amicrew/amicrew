/**
 * amicrew 内联扩展。
 *
 * 只用 `extensionFactories`（内联），不走 `additionalExtensionPaths`：
 * pi 的扩展缓存按 cwd 归置，多 Bot 不同 cwd 会互相清除缓存。
 *
 * 职责：
 *   1. `before_agent_start` —— 注入提示词（把自己的几段合进 pi 的 sections）；
 *   1b. `context_with_system` —— 请求前把 pi 的 preamble / docs / cwd 换成 amicrew 的口径；
 *   2. `before_agent_start` —— 把渠道来源标注补进用户消息（UI 输入不加）；
 *   3. `context` —— 消息塑形（见 shaping.ts）：已结束的轮折叠成「消息对」，超预算时整批换摘要；
 *   4. `context` —— 给用户消息加发送时刻（只影响本次请求，不落盘，见 timestamp.ts）；
 *   5. `tool_call` —— bash 闸门（见 bashGuard.ts）：自治回合命中不可逆破坏直接拦。
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  ExtensionContext,
  InlineExtension,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { log } from "../log.ts";
import type { MessageSource } from "../protocol/types.ts";
import { AMICREW_SHAPING_CUSTOM_TYPE } from "../storage/amicrewTypes.ts";
import { guardBash, isWorktreeDirty, needsWorkspaceState } from "./bashGuard.ts";
import { trimPiSystemPrompt, type PromptPlan } from "./prompts.ts";
import {
  clearShapingFailure,
  loadShapingConfig,
  logPlan,
  logSummary,
  logSummaryFailed,
  markShapingFailure,
  planShaping,
  shapingFailureActive,
  summarizeRounds,
  type ShapeMessage,
} from "./shaping.ts";
import { stampUserMessages, type StampMessage } from "./timestamp.ts";

export type AmiCrewExtensionOptions = {
  /**
   * 每次回合开始时返回要注入的提示词。
   * 放在回调里是为了让配置变更（改 GLOBAL.md / AGENT.md / USER.md）
   * 立即生效，而不必重建 AgentSession。
   */
  getPrompt: () => PromptPlan;
  /**
   * 可选：把用户输入改写成带来源标注的正文（渠道输入）。
   * 返回 undefined 表示不改写。
   */
  transformUserMessage?: (text: string) => string | undefined;
  /**
   * 扩展 API 句柄回调。
   *
   * `pi.sendMessage(..., { triggerTurn: true })` 是触发**自定义消息回合**的唯一入口：
   * 它让 `custom_message` 既进 LLM 上下文又触发模型回合。
   * `AgentSession` 没有公开等价方法，所以在这里把句柄交出去。
   */
  onApi?: (pi: ExtensionAPI) => void;
  /**
   * 当前回合的来源（`turnCtx.source`）。
   *
   * bash 闸门靠它区分「有人盯着」和「无人值守」：cron / 派发起 的回合没有任何人
   * 能确认一次删除，命中即拦；用户 / 渠道来的回合只在零误报的子集上拦。
   */
  getSource?: () => MessageSource | undefined;
  /** Bot id —— 只用于塑形的记账日志。 */
  botId?: string;
};

export function createAmiCrewExtension(opts: AmiCrewExtensionOptions): InlineExtension {
  return {
    name: "amicrew",
    hidden: true,
    factory: (pi) => {
      opts.onApi?.(pi);
      pi.on("before_agent_start", (event) => {
        // 1) 渠道来源标注改写（必须在 return systemPrompt 之前做 —— 下面会提前返回）
        if (opts.transformUserMessage && event.messageType === "user") {
          const rewritten = opts.transformUserMessage(event.prompt);
          if (rewritten !== undefined && rewritten !== event.prompt) {
            event.prompt = rewritten;
          }
        }

        const plan = opts.getPrompt();

        // 2) 保留 pi 原有 sections，只覆盖同名 key
        //    （pi 的 preamble / docs / cwd 在发请求前摘掉，见下面的 context_with_system）
        event.systemPromptOptions.sections = {
          ...event.systemPromptOptions.sections,
          ...plan.sections,
        };
      });

      // 请求前把 pi 的 preamble / docs / cwd 换成 amicrew 的口径。
      // 就地改写、不返回 messages —— 头部 system 消息（带 toolsAdded）原样留在原位。
      // pi 进这个事件前已经 structuredClone，所以只影响本次请求，不落盘。
      pi.on("context_with_system", (event) => {
        trimPiSystemPrompt(event.messages as unknown as unknown[]);
      });

      // 消息塑形：每次请求前把已结束的轮折叠成「消息对」，超预算时整批换摘要。
      // **排在时间戳之前**：先丢过程消息，再给留下来的加时间戳。
      // 返回新数组 = 丢消息（pi 会保留首条 system，我们的列表作为请求体）。
      pi.on("context", async (event, ctx) => {
        const botId = opts.botId ?? "bot";
        try {
          const config = loadShapingConfig();
          if (!config.enabled) return undefined;
          const sessionKey = sessionKeyOf(ctx);

          const plan = planShaping(event.messages as unknown as ShapeMessage[], {
            budgetTokens: config.budgetTokens,
            keepRatio: config.keepRatio,
            sessionKey,
          });
          if (!plan.changed) return undefined;

          if (plan.dropped.length === 0) {
            logPlan(botId, plan, "fold", sessionKey);
            return { messages: plan.messages as unknown as AgentMessage[] };
          }

          // 刚摘失败过（还在冷却期）：不重试，也不丢轮。
          // 一个回合有几十次工具调用 —— 每次请求都重试一次就是几十次白烧。
          if (shapingFailureActive(sessionKey)) {
            logPlan(botId, plan, "fold", sessionKey);
            return { messages: plan.messages as unknown as AgentMessage[] };
          }

          // 有一批轮要整批换掉：一次摘要调用（失败就不换，这批轮原样照发，下个请求再试）
          const startedAt = Date.now();
          const summary = await summarizeRounds(
            {
              ...(plan.prevSummary !== undefined ? { prevSummary: plan.prevSummary } : {}),
              rounds: plan.dropped,
            },
            { config, model: ctx.model },
          );
          const ms = Date.now() - startedAt;
          if (!summary) {
            markShapingFailure(sessionKey);
            logSummaryFailed(botId, plan.stats.dropped, ms, "no summary");
            return { messages: plan.messages as unknown as AgentMessage[] };
          }
          clearShapingFailure(sessionKey);

          // 落盘：下一个请求（或重启 / 压缩后的会话投影）就以它为起点
          let entryId: string | undefined;
          try {
            entryId = appendShapingEntry(ctx, summary, plan.stats.level, plan.anchor);
          } catch (err) {
            // 写盘失败不影响本次请求：塑形结果照样发，内存记忆接住下个请求
            log(`[shaping] append entry failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          plan.commit(summary);
          logSummary(botId, plan.stats.dropped, summary, ms, entryId);
          logPlan(botId, plan, "summary", sessionKey);
          return { messages: plan.withSummary(summary) as unknown as AgentMessage[] };
        } catch (err) {
          // 塑形 bug 不能把整轮打挂
          log(`[shaping] failed: ${err instanceof Error ? err.message : String(err)}`);
          return undefined;
        }
      });

      // 每次请求前给用户消息加发送时刻。
      // 就地改写、**不返回 messages**：返回新数组会让 pi 走 restoreSystemMessages
      // 重排请求前缀（见 timestamp.ts 头注释）。改的是 pi 的副本，不落盘。
      pi.on("context", (event) => {
        stampUserMessages(event.messages as StampMessage[]);
      });

      // bash 闸门：只拦不可逆破坏，不做通用收口（见 bashGuard.ts 头注释）。
      // 命中返回 `{ block: true }` —— pi 会把它变成一条 isError 的工具结果，
      // 回合继续（**不给 terminate**：一次误判不该直接终止整轮）。
      pi.on("tool_call", (event, ctx) => {
        if (!isToolCallEventType("bash", event)) return;
        const command = event.input.command;
        if (typeof command !== "string" || command.trim() === "") return;

        const source = opts.getSource?.();
        // 只有 git reset --hard 需要这个外部事实，其余命令不白跑 git status。
        const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
        const workspaceDirty = needsWorkspaceState(command) ? isWorktreeDirty(cwd) : undefined;

        const verdict = guardBash(command, { source, workspaceDirty });
        if (verdict.decision !== "block") return;

        log(
          `[amicrew] bash 闸门拦截 rule=${verdict.rule} source=${source?.kind ?? "user"} cmd=${command
            .replace(/\s+/g, " ")
            .slice(0, 200)}`,
        );
        return { block: true, reason: `[${verdict.rule}] ${verdict.reason}` };
      });
    },
  };
}

/**
 * 会话标识 —— 塑形的内存记忆按它分组。
 *
 * 用 pi 的 sessionId（进程启动即有），不用会话文件路径：文件要等到第一条消息
 * 落盘才存在，中途换 key 会让记忆失效、白白重摘一次。
 */
function sessionKeyOf(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager.getSessionId();
  } catch {
    return undefined;
  }
}

/**
 * 把摘要写成一条 `amicrew.shaping` entry。
 *
 * `ReadonlySessionManager` 类型里没有写方法（扩展默认只读），运行时的对象是
 * `SessionManager` 实例、方法都在 —— 所以这里按结构取，取不到就退化成「只发不落盘」。
 *
 * 注意：直接写会话树**不会**刷新 `agent.state.messages`（见 shaping.ts 头注释），
 * 同一进程内的后续请求靠 `plan.commit()` 的内存记忆接住；落盘服务于重启与 pi 压缩。
 *
 * `anchor` 一起写进 details：marker 只能 append 到会话尾部，而摘要是要「代表保留轮之前那批」，
 * 所以正文起点得靠锚点指回来。不写它 → 下次请求从 marker 之后读，保留轮全没。
 */
function appendShapingEntry(
  ctx: ExtensionContext,
  summary: string,
  level: number,
  anchor: { before?: string; after?: string },
): string | undefined {
  const manager = ctx.sessionManager as unknown as {
    appendCustomMessageEntry?: (
      customType: string,
      content: string,
      display: boolean,
      details?: unknown,
    ) => string;
  };
  if (typeof manager.appendCustomMessageEntry !== "function") return undefined;
  return manager.appendCustomMessageEntry(AMICREW_SHAPING_CUSTOM_TYPE, summary, false, {
    level,
    ...anchor,
  });
}
