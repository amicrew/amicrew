/**
 * amicrew 在 pi 原生 session JSONL 里使用的 customType 常量。
 *
 * 单独成文件，避免 runtime 层与 storage 层互相 import。
 *
 * 约定：
 *   - `amicrew.message`（custom_message）→ 用户输入。content 进 LLM 上下文（带来源标注），
 *     details 存结构化来源（source / messageId / turnId / platformEventId）。
 *   - `amicrew.turn`（custom）→ 回合元数据。**不进** LLM 上下文，只供 UI 与查询使用。
 *   - `amicrew.steer`（custom）→ 轮内补充（steer）的那句话。**不进** LLM 上下文 ——
 *     pi 已经把 steer 原文写进上下文了；这条只是给 UI 看的（不认它 → 用户
 *     在 web 上看不到自己插的那句话，刷新后也没有）。
 */
export const AMICREW_MESSAGE_CUSTOM_TYPE = "amicrew.message";
export const AMICREW_TURN_CUSTOM_TYPE = "amicrew.turn";
export const AMICREW_STEER_CUSTOM_TYPE = "amicrew.steer";
/**
 * 旁路输入的回声（`/avatar <任务>` 这类不建回合的输入）。
 *
 * `type:"custom"` → **不进** LLM 上下文；它只是让消息列表里看得到用户当时敲的
 * 那句话（右侧气泡，带来源与时间），与分身结果（左侧）成对。
 */
export const AMICREW_PROMPT_CUSTOM_TYPE = "amicrew.prompt";
/**
 * 消息塑形的摘要（`custom_message`，由 `runtime/shaping.ts` 写入）。
 *
 * **进** LLM 上下文（`role: "custom"`，`display: false` 所以 TUI 不单独渲染），
 * 是塑形的「起点」：它之前的消息已被它代表，下一个请求从它之后开始累计。
 * amicrew 的读取侧只认 `amicrew.message` 作消息，所以它不进网页的回合列表。
 */
export const AMICREW_SHAPING_CUSTOM_TYPE = "amicrew.shaping";
/**
 * 轮内补充被撤回（用户在排队面板上点了 X）。
 *
 * 单独一个 customType 而不是「再写一条 `amicrew.steer` + cancelled」——
 * 同一 messageId 落两条会让消息列表出现两条；这里只记「哪条被撤了」，
 * 读侧读到就把对应消息标成 cancelled。
 */
export const AMICREW_STEER_CANCELLED_CUSTOM_TYPE = "amicrew.steer.cancelled";

/**
 * 用户输入的 customType —— 扩展据此认出「用户说的话」。
 *
 * amicrew 的用户输入不走 pi 的 `user` 消息，而是 `custom_message` entry
 * （role = "custom"）。扩展看到的会话里一条 `user` 消息都没有：基于「轮」的
 * 上下文塑形（按轮塑形一类）得靠 customType 才能找到轮起点。
 *
 * 通过环境变量announce，扩展自己决定要不要读：
 *   PI_USER_MESSAGE_CUSTOM_TYPES=amicrew.message
 */
export const AMICREW_USER_MESSAGE_CUSTOM_TYPES = AMICREW_MESSAGE_CUSTOM_TYPE;
