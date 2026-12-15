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
 * 历史遗留：产品名先后是 "mypy" → "mypi"，落盘的 customType 写作 `mypy.*` / `mypi.*`。
 * 改名后不再写入这些值，但读取旧会话文件时仍需识别，否则历史回合/消息会丢。
 *
 * 只在 host 侧（storage/index.ts 的读取路径）使用，**不**进入
 * `PI_USER_MESSAGE_CUSTOM_TYPES` 的 announce —— 见下面注释。
 */
export const LEGACY_MESSAGE_CUSTOM_TYPE = "mypy.message";
export const LEGACY_TURN_CUSTOM_TYPE = "mypy.turn";
/** 上一代产品名（mypi）落盘的 customType —— 只读，用于读旧会话文件。 */
export const LEGACY_MYPI_MESSAGE_CUSTOM_TYPE = "mypi.message";
export const LEGACY_MYPI_TURN_CUSTOM_TYPE = "mypi.turn";
export const LEGACY_MYPI_STEER_CUSTOM_TYPE = "mypi.steer";
export const LEGACY_MYPI_STEER_CANCELLED_CUSTOM_TYPE = "mypi.steer.cancelled";
export const LEGACY_MYPI_SHAPING_CUSTOM_TYPE = "mypi.shaping";

/**
 * 用户输入的 customType —— 扩展据此认出「用户说的话」。
 *
 * amicrew 的用户输入不走 pi 的 `user` 消息，而是 `custom_message` entry
 * （role = "custom"）。扩展看到的会话里一条 `user` 消息都没有：基于「轮」的
 * 上下文塑形（按轮塑形一类）得靠 customType 才能找到轮起点。
 *
 * 通过环境变量announce，扩展自己决定要不要读：
 *   PI_USER_MESSAGE_CUSTOM_TYPES=amicrew.message
 *
 * **不带 legacy**：`mypy.*` 只是读旧会话文件时才需要认，而那是 host 侧的事
 * （`isMessageEntry` 仍然认，见 storage/index.ts）。announce 给的是「当前写盘
 * 用的类型」，把历史类型也塞进去只会让扩展为一个已经不存在的格式留分支。
 */
export const AMICREW_USER_MESSAGE_CUSTOM_TYPES = AMICREW_MESSAGE_CUSTOM_TYPE;
