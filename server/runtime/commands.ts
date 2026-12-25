/**
 * amicrew 内置斜杠命令 —— 不进模型上下文、不建回合的「旁路」输入。
 *
 * 为什么要有：
 *   模型配额耗尽（429）后，**任何一条消息都会撞同一个 429** —— 用户在飞书里
 *   彻底没有出口（web 侧还有模型下拉框，飞书没有）。切模型本身是一次
 *   配置写入，不需要模型参与，所以必须能绕过回合跑。
 *
 * 同理，远程（飞书）看不到 web 的回合脚注与停止按钮：`/status` 读一遍实时快照，
 * `/stop` 走与停止按钮完全相同的 abort 通道。两者都只碰运行时状态，不烧 token。
 *
 * 与 pi 扩展命令的关系：
 *   pi 的 `session.prompt()` 会先派发扩展命令，命令命中就不建回合。
 *   我们把内置命令拦在**更前面**（调度器里、取运行时之前）：
 *     ① 扩展命令要拿到 session 才判定，而 429 恰恰是「会话还能用、模型不能用」，
 *        多一步依赖没有收益；
 *     ② 内置命令只读配置、写配置，不碰 session —— 拿不到 session 也该能用。
 *   内置命令没命中时原样交给 pi 扩展命令，行为不变。
 *
 * 约定：reply 的**第一行是摘要**（web 的 toast 只显示第一行），
 * 后续行是详情（飞书直接把整段发回去）。
 */

import type { Turn, Usage } from "../protocol/types.ts";

/** 命令需要的模型信息（只要这几个字段，便于测试替身）。 */
export type CommandModel = {
  id: string;
  provider: string;
  name: string;
  enabled: boolean;
};

/** 命令依赖（全部由调用方注入，本模块不直接读盘）。 */
export type CommandDeps = {
  /** 取 Bot 的当前模型引用（没有则 undefined = 继承全局默认）。 */
  getModelRef(botId: string): string | undefined;
  /** 写回 Bot 的模型引用。 */
  setModelRef(botId: string, modelRef: string): void;
  /** 全量模型列表（含未启用的）。 */
  listModels(): CommandModel[] | Promise<CommandModel[]>;
  /** 解析 `provider/modelId`；解析不出来返回 undefined（凭证缺失 / 目录里没有）。 */
  resolveModel(modelRef: string): Promise<unknown>;
  /** 运行状态快照（`/status`）。缺省时命令如实回「取不到」，不假装。 */
  status?(botId: string): CommandStatus | undefined;
  /** 停止当前回合（`/stop`，与 UI 停止按钮同一个通道）。false = 当时没有回合在跑。 */
  stop?(botId: string): Promise<boolean>;
  /** 开一个分身任务（`/avatar <任务描述>`）；返回 avatarId。缺省时命令如实说没接。 */
  spawnAvatar?(botId: string, task: string): Promise<{ avatarId: string }>;
};

export type CommandResult = {
  /** 多行文本；第一行是摘要。 */
  reply: string;
};

/**
 * `/status` 的运行状态快照 —— 由调用方注入，本模块不碰运行时。
 *
 * 「running 时给 active、空闲时给 last」是刻意的：用户敲 `/status` 关心的是
 * **此刻在跑的那一轮**，空闲时才退化成「上一轮长什么样」。
 */
export type CommandStatus = {
  /** 是否有回合正在跑（含排队中的下一轮）。 */
  running: boolean;
  /** 正在跑的回合（实时快照，未落盘）。 */
  active?: Turn;
  /** 最近一轮（空闲时的参考值，从会话文件组装）。 */
  last?: Turn;
  /** 还在排队等着的输入条数。 */
  queued?: number;
};

/** 内置命令名（小写）。命中这些名字才接管，其它 `/xxx` 原样放行。 */
const BUILTIN_NAMES = new Set(["model", "status", "stop", "avatar"]);

/** 列表最多列多少个 —— 飞书一条消息太长会被折叠。 */
const MAX_LIST = 20;

/**
 * 解析内置命令并执行。
 *
 * @returns undefined = 不是内置命令（调用方继续走 pi 扩展命令 / 正常回合）。
 */
export async function runBuiltinCommand(
  text: string,
  botId: string,
  deps: CommandDeps,
): Promise<CommandResult | undefined> {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const match = /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return undefined;
  const name = match[1]!.toLowerCase();
  if (!BUILTIN_NAMES.has(name)) return undefined;
  const arg = (match[2] ?? "").trim();
  switch (name) {
    case "model":
      return { reply: await runModelCommand(botId, arg, deps) };
    case "status":
      return { reply: renderStatus(deps.status?.(botId)) };
    case "stop":
      return { reply: await runStopCommand(botId, deps) };
    case "avatar":
      return { reply: await runAvatarCommand(botId, arg, deps) };
    default:
      return undefined;
  }
}

/**
 * `/status` —— 远程看一眼「现在跑到哪了」。
 *
 * 数值口径**刻意与 web 消息列表里回合脚注（MessageStream 的 `.stats`）一致**：
 * ↑上传 ↓下发 缓存 · 上下文占比 · 工具调用次数 · 请求次数。
 * 两边对不上的话，用户会看到两组互相矛盾的数字，比不显示更糟。
 */
function renderStatus(status: CommandStatus | undefined): string {
  if (!status) return "⚠️ 取不到运行状态（当前环境没接运行器）。";

  const queued = status.queued ? ` · 排队 ${status.queued} 条` : "";
  const head = status.running
    ? `🟢 运行中 · 已跑 ${formatElapsed(Date.now() - (status.active?.startedAt ?? Date.now()))}${queued}`
    : status.last
      ? `⚪ 空闲 · 上一轮${STATUS_TEXT[status.last.status] ?? status.last.status}${queued}`
      : `⚪ 空闲 · 还没有跑过回合${queued}`;

  const turn = status.running ? status.active : status.last;
  if (!turn) return head;

  const parts: string[] = [];
  const usage = turn.usage;
  if (usage) {
    // 一组 token 数字不加分隔符（与 web 脚注一致：↑12.3k ↓4.5k 缓存8.1k（62%））
    const tokens = `↑${formatTokens(usage.inputTokens)} ↓${formatTokens(usage.outputTokens)}`;
    const rate = cacheRate(usage);
    const cache = rate === undefined ? "" : `（${Math.round(rate)}%）`;
    parts.push(
      usage.cacheReadTokens
        ? `${tokens} 缓存${formatTokens(usage.cacheReadTokens)}${cache}`
        : tokens,
    );
  }
  const ctx = contextText(usage);
  if (ctx) parts.push(ctx);
  parts.push(`工具 ${countTools(turn)} 次`);
  if (turn.requests) parts.push(`${turn.requests} 次请求`);

  return parts.length > 0 ? `${head}\n${parts.join(" · ")}` : head;
}

/** `/stop` —— 与停止按钮同一个 abort 通道（只停当前回合，不清队列）。 */
async function runStopCommand(botId: string, deps: CommandDeps): Promise<string> {
  if (!deps.stop) return "⚠️ 当前环境不支持停止（没接运行器）。";
  const aborted = await deps.stop(botId);
  if (!aborted) return "⚪ 当前没有正在跑的回合（没什么可停的）。";
  // 队列里的消息是「下一轮」，abort 不会动它们 —— 不说清用户会以为没停掉
  const queued = deps.status?.(botId)?.queued ?? 0;
  return queued > 0
    ? `⏹ 已停止当前回合。\n队列里还有 ${queued} 条，会接着跑。`
    : "⏹ 已停止当前回合。";
}

/**
 * `/avatar <任务描述>` —— 开一个分身任务（独立上下文并发跑，跑完结果直接贴回主会话）。
 *
 * 首行是摘要（web toast 只显示首行）。失败也在 reply 里说清原因，不抛错 ——
 * 命令路径不该变成 500。
 */
async function runAvatarCommand(
  botId: string,
  arg: string,
  deps: CommandDeps,
): Promise<string> {
  if (!deps.spawnAvatar) return "⚠️ 当前环境不支持分身（没接运行器）。";
  if (!arg) {
    return [
      "用法：/avatar <任务描述>",
      "例：/avatar 调研一下 xxx 的异步任务实现，结论写到 workspace 里",
    ].join("\n");
  }
  try {
    const r = await deps.spawnAvatar(botId, arg);
    return [
      `🟣 已开启分身任务（${r.avatarId}）`,
      "完成后结果会直接贴到主会话，期间你可以继续聊别的。",
    ].join("\n");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `⚠️ 开分身失败：${msg}`;
  }
}

/** 回合终态的短文案（与 web 回合脚注同一套词）。 */
const STATUS_TEXT: Record<string, string> = {
  completed: "已完成",
  failed: "失败",
  aborted: "已中断",
  interrupted: "异常中断",
  running: "运行中",
};

/** 本回合的工具调用次数（与 web 过程区里能数到的工具卡数量一致）。 */
function countTools(turn: Turn): number {
  return (turn.process ?? []).filter((b) => b.kind === "tool").length;
}

/** 上下文占比文案：百分比优先（带明细），没有百分比就退回 token 数。 */
function contextText(usage: Usage | undefined): string | null {
  if (!usage) return null;
  const used = usage.contextTokens;
  const window = usage.contextWindow;
  const detail = used
    ? window
      ? `（${formatTokens(used)}/${formatTokens(window)}）`
      : `（${formatTokens(used)}）`
    : "";
  if (usage.contextPercent !== undefined) {
    const p = usage.contextPercent;
    return `上下文 ${p < 10 ? p.toFixed(1) : p.toFixed(0)}%${detail}`;
  }
  return used ? `上下文 ${formatTokens(used)} token` : null;
}

/**
 * 缓存命中率（%）：命中缓存读的 token / 本次 prompt 总量。
 *
 * `inputTokens` 是**未命中缓存**的那部分（上游依赖的归一化口径：
 * openai-completions 的 input = prompt − cacheRead − cacheWrite，
 * anthropic 的 input_tokens 同样不含 cache），所以分母要把三项加起来。
 * 与 web 回合脚注的 `cacheRate` 同一套算法 —— 两边数字对不上比不显示更糟。
 */
function cacheRate(usage: Usage | undefined): number | undefined {
  if (!usage?.cacheReadTokens) return undefined;
  const total = usage.inputTokens + usage.cacheReadTokens + (usage.cacheWriteTokens ?? 0);
  return total > 0 ? (usage.cacheReadTokens / total) * 100 : undefined;
}

/** token 数格式化：1.2k / 3.4M（与 web 的 formatTokens 同一套规则）。 */
function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/** 耗时：42s / 3m20s / 2h5m。 */
function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

/** `/model` —— 无参列模型，有参切换。 */
async function runModelCommand(
  botId: string,
  arg: string,
  deps: CommandDeps,
): Promise<string> {
  const all = await deps.listModels();
  // 只有启用过的模型才谈得上「切换」—— 未启用的（只在目录里）没有凭证可用，
  // 列出来只会诱导用户选一个切不过去的。
  const enabled = all.filter((m) => m.enabled);
  const current = deps.getModelRef(botId);
  const currentEntry = current ? enabled.find((m) => refOf(m) === current) : undefined;

  if (!arg) return renderList(enabled, current, currentEntry);

  const picked = await pick(arg, enabled, deps);
  if (typeof picked === "string") return picked;

  deps.setModelRef(botId, refOf(picked));
  return [
    `✅ 已切换模型 → ${picked.name}（${refOf(picked)}）`,
    "下一轮起生效（进行中的回合仍用旧模型）。",
  ].join("\n");
}

/**
 * 把参数解析成一个模型。
 *
 * 支持三种写法，按「越精确越先」排序：完整 ref > 序号 > 名字/ID 片段。
 * 解析失败时**返回可直接回复的文案**，不抛异常 —— 失败也是命令的正常结果，
 * 用户要看到「为什么不行、能选什么」。
 */
async function pick(
  arg: string,
  enabled: CommandModel[],
  deps: CommandDeps,
): Promise<CommandModel | string> {
  if (enabled.length === 0) {
    return "⚠️ 这个 Bot 没有已启用的模型；先到 配置 › 模型 里启用一个。";
  }

  // ① 完整 ref（`provider/modelId`）
  if (arg.includes("/")) {
    const hit = enabled.find((m) => refOf(m).toLowerCase() === arg.toLowerCase());
    if (!hit) {
      return `⚠️ 没有这个模型：${arg}\n${renderChoices(enabled)}`;
    }
    return (await ensureUsable(hit, deps)) ?? hit;
  }

  // ② 序号（1 起数，与列表对齐）
  if (/^\d+$/.test(arg)) {
    const index = Number.parseInt(arg, 10);
    if (index < 1 || index > enabled.length) {
      return `⚠️ 序号超出范围：${arg}（可选 1–${enabled.length}）\n${renderChoices(enabled)}`;
    }
    const hit = enabled[index - 1]!;
    return (await ensureUsable(hit, deps)) ?? hit;
  }

  // ③ 名字 / ID 片段
  const needle = arg.toLowerCase();
  const hits = enabled.filter(
    (m) =>
      m.name.toLowerCase().includes(needle) ||
      m.id.toLowerCase().includes(needle) ||
      refOf(m).toLowerCase().includes(needle),
  );
  if (hits.length === 1) {
    const hit = hits[0]!;
    return (await ensureUsable(hit, deps)) ?? hit;
  }
  if (hits.length === 0) {
    return `⚠️ 没有匹配「${arg}」的模型\n${renderChoices(enabled)}`;
  }
  return [
    `⚠️ 「${arg}」匹配到 ${hits.length} 个模型，请用序号或完整 ref：`,
    ...hits.slice(0, MAX_LIST).map((m) => `· ${m.name}（${refOf(m)}）`),
  ].join("\n");
}

/** 配置里写着、但实际解析不出来（凭证缺失）—— 提前挡住，别留到下一轮才炸。 */
async function ensureUsable(
  model: CommandModel,
  deps: CommandDeps,
): Promise<string | undefined> {
  const resolved = await deps.resolveModel(refOf(model));
  if (resolved) return undefined;
  return `⚠️ 模型 ${refOf(model)} 解析失败（该 provider 的凭证可能没配置），换一个试试。`;
}

function refOf(model: CommandModel): string {
  return `${model.provider}/${model.id}`;
}

function renderList(
  enabled: CommandModel[],
  current: string | undefined,
  currentEntry: CommandModel | undefined,
): string {
  if (enabled.length === 0) {
    return "⚠️ 这个 Bot 没有已启用的模型；先到 配置 › 模型 里启用一个。";
  }
  const summary = current
    ? `当前模型：${currentEntry?.name ?? current}（${current}）`
    : "当前模型：继承全局默认";
  const lines = [summary, `可用 ${enabled.length} 个，切换用 /model <序号> 或 /model <ref>：`];
  const shown = enabled.slice(0, MAX_LIST);
  shown.forEach((m, i) => {
    const mark = current && refOf(m) === current ? " ←" : "";
    lines.push(`${i + 1}. ${m.name} · ${refOf(m)}${mark}`);
  });
  if (enabled.length > shown.length) {
    lines.push(`…另有 ${enabled.length - shown.length} 个未列出`);
  }
  return lines.join("\n");
}

function renderChoices(enabled: CommandModel[]): string {
  if (enabled.length === 0) return "";
  return [
    "可选的模型：",
    ...enabled.slice(0, MAX_LIST).map((m, i) => `${i + 1}. ${m.name} · ${refOf(m)}`),
  ].join("\n");
}
