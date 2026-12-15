/**
 * 每日主线摘要的模型调用。
 *
 * 原来是「做梦」技能里的一步：定时任务把模型叫起来，模型自己调 `amicrew_memory.summary`。
 * 现在会话按天划分时由程序自动跑（见 `rollover.ts`）—— 模型不再决定「什么时候总结、
 * 总结哪一天」，只负责把一天的 txt 压成一两句话。
 *
 * 四条约定：
 *   - 提示词固定在这里（「这段在解决什么问题，最后走向哪里」），产物只有一两句主线；
 *   - **结论以模型返回为准，不做任何裁剪** —— 事后切一刀只能切在句子中间，
 *     而摘要里最要紧的往往就是最后那句；
 *   - 输入只给当天 txt，超 12 万字符才截（一天写不出更多，真超了是噪声）；
 *   - 永不抛错：失败返回 undefined，调用方不推进游标，下次开新一天时重试。
 */
import { log } from "../log.ts";
import { paths, readJsonFile } from "../paths.ts";
import { getModelRuntime, resolveModel } from "../runtime/modelRuntime.ts";

/** 摘要提示词（代码固定，不进配置）。 */
export const DAY_SUMMARY_PROMPT = [
  "你在为一天对话写一行记忆主线，读者是几天后的同一个助手。",
  "要求：",
  "1. 提炼，不要复述：这一天在解决什么问题、最后走向哪里。",
  "2. 一两句话，不用小标题、不用分点，不罗列文件路径与命令。",
  "3. 控制在 200 字以内。",
].join("\n");

/** 单次喂进去的 txt 上限（字符）。 */
export const DAY_SUMMARY_MAX_INPUT = 120_000;
export const DAY_SUMMARY_TIMEOUT_MS = 60_000;

/**
 * 生成上限给宽：thinking 也算进 maxTokens，而有的端点强制开 thinking
 * （MiniMax anthropic 兼容端点关不掉），额度给窄了会只剩 thinking、正文为空。
 */
const OUTPUT_CAP = 16_000;

export type DaySummaryRequest = {
  /** `YYYY-MM-DD` */
  date: string;
  txt: string;
  /** 跟随该 Bot 的模型；空的或解析不出来时退回 settings.json 的默认模型 */
  modelId?: string;
};

/** 提炼一天的 txt。失败一律 undefined（不抛）。 */
export async function summarizeDay(req: DaySummaryRequest): Promise<string | undefined> {
  const txt = req.txt.trim();
  if (txt === "") return undefined;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DAY_SUMMARY_TIMEOUT_MS);
  try {
    const runtime = await getModelRuntime();
    const resolved = await resolveModel(pickModelRef(req.modelId));
    if (!resolved) {
      log(`[memory] day summary ${req.date}: 没有可用模型（${pickModelRef(req.modelId) || "未配置默认模型"}）`);
      return undefined;
    }

    const at = Date.parse(`${req.date}T00:00:00Z`);
    const message = await runtime.completeSimple(
      resolved.model as never,
      {
        systemPrompt: DAY_SUMMARY_PROMPT,
        messages: [
          {
            role: "user",
            content: clip(txt),
            // 不读时钟：同一天的同一份输入，每次都是同一份请求
            timestamp: Number.isNaN(at) ? 0 : at,
          },
        ],
      },
      {
        reasoning: "low",
        maxTokens: OUTPUT_CAP,
        maxRetries: 0,
        temperature: 0,
        signal: controller.signal,
      },
    );
    if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;

    let text = "";
    for (const block of message.content) {
      if (block.type === "text") text += block.text;
    }
    text = text.trim();
    if (text === "") {
      log(`[memory] day summary ${req.date}: 模型没返回正文（stopReason=${message.stopReason}）`);
      return undefined;
    }
    return text;
  } catch (err) {
    log(`[memory] day summary ${req.date} failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** 模型引用：Bot 自己的优先，没配就用 settings.json 的默认模型。 */
function pickModelRef(modelId: string | undefined): string {
  if (modelId && modelId.includes("/")) return modelId;
  const settings = readJsonFile<Record<string, unknown>>(paths.settingsFile) ?? {};
  const provider = typeof settings["defaultProvider"] === "string" ? settings["defaultProvider"] : "";
  const model = typeof settings["defaultModel"] === "string" ? settings["defaultModel"] : "";
  return provider && model ? `${provider}/${model}` : "";
}

function clip(txt: string): string {
  if (txt.length <= DAY_SUMMARY_MAX_INPUT) return txt;
  return `${txt.slice(0, DAY_SUMMARY_MAX_INPUT)}\n…（当天内容过长，只喂了前 ${DAY_SUMMARY_MAX_INPUT} 字符）`;
}
