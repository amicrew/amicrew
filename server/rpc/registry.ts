/**
 * RPC 方法注册表 —— 单一来源。
 *
 * 约束：
 *   - 实现里每个方法都必须在此登记；这张表里的每个方法都必须有实现。
 *   - `protocol-registry` 测试做双向校验。
 *   - v2/v3 的方法在协议里已登记但本阶段不实现 —— 标记 `phase` 以区分「未实现」与「登记缺失」。
 */
import { ProtocolError } from "../protocol/errors.ts";

export type MethodPhase = "v1" | "v2" | "v3";

export type RpcMethod = {
  name: string;
  /** 实现版本阶段；v2/v3 的方法在本阶段不注册到 dispatch 表 */
  phase: MethodPhase;
  /** 方法描述（用于自省） */
  description: string;
};

/** 全量方法清单。 */
export const METHOD_REGISTRY: readonly RpcMethod[] = [
  // 6.1 Bot
  { name: "bot.list", phase: "v1", description: "列出所有 Bot" },
  { name: "bot.get", phase: "v1", description: "取单个 Bot" },
  { name: "bot.create", phase: "v1", description: "创建 Bot" },
  { name: "bot.update", phase: "v1", description: "更新 Bot" },
  { name: "bot.delete", phase: "v1", description: "删除 Bot" },
  { name: "bot.status", phase: "v1", description: "取 Bot 运行状态" },
  { name: "bot.dispatch.list", phase: "v1", description: "列 Bot 派发记录" },
  { name: "avatar.list", phase: "v1", description: "列某 Bot 的分身记录（最新在前）" },
  // 6.11 侧栏聚合
  {
    name: "inbox.summary",
    phase: "v1",
    description: "侧栏聚合：每 Bot 最后消息时间 / 终答复时间线 / 任务与提案数 / 已读水位",
  },
  {
    name: "inbox.markRead",
    phase: "v1",
    description: "标记某 Bot 已读到某时间戳（水位存服务端，只增不减）",
  },
  // 6.8 提示词
  { name: "prompt.get", phase: "v1", description: "读提示词文件（全局 / 用户 / Bot 级）" },
  { name: "prompt.set", phase: "v1", description: "写提示词文件（全局 / 用户 / Bot 级）" },
  // 消息塑形（全局一份）
  { name: "shaping.get", phase: "v1", description: "读消息塑形配置（settings.json › shaping）" },
  { name: "shaping.update", phase: "v1", description: "更新消息塑形配置（部分字段）" },
  // 联网搜索（全局一份）
  { name: "websearch.get", phase: "v1", description: "读联网搜索配置（服务商启用 / 是否有 key / 默认）" },
  { name: "websearch.update", phase: "v1", description: "更新联网搜索配置（服务商 / key / baseUrl / 默认）" },
  { name: "websearch.test", phase: "v1", description: "测联网搜索（用当前已保存配置搜一次）" },
  // 6.2 消息与回合
  { name: "message.send", phase: "v1", description: "发送输入" },
  { name: "message.list", phase: "v1", description: "列出会话消息与回合" },
  { name: "queue.list", phase: "v1", description: "列排队中的输入（已加入任务 / 下一轮）" },
  { name: "turn.get", phase: "v1", description: "取回合快照" },
  { name: "turn.tool.result", phase: "v1", description: "取工具结果正文" },
  { name: "turn.stop", phase: "v1", description: "回合边界优雅停止" },
  { name: "turn.abort", phase: "v1", description: "立即打断回合" },
  { name: "turn.steer", phase: "v1", description: "向进行中的回合插入指令" },
  // 6.3 审阅（v3）
  { name: "review.list", phase: "v3", description: "列审阅批次与条目" },
  { name: "review.decide", phase: "v3", description: "处理审阅条目" },
  { name: "review.suppress", phase: "v3", description: "抑制审阅条目" },
  { name: "review.suppressed.list", phase: "v3", description: "列被抑制条目" },
  { name: "review.suppressed.restore", phase: "v3", description: "恢复被抑制条目" },
  // 6.4 记忆（MEMORY.md，P5 落地）
  // 条目级（memory.list / create / update / archive / restore / source）仍是 v3：
  // 那是「一条条记忆 + 审阅流」的模型，与 P5 的单文件两区不是一回事。
  { name: "memory.get", phase: "v1", description: "读 MEMORY.md（正文 + 预算 + 各区字数 + 状态）" },
  { name: "memory.set", phase: "v1", description: "整份保存 MEMORY.md（与工具同一条写入路径）" },
  { name: "memory.setBudget", phase: "v1", description: "设某 Bot 的记忆预算（总上限 / 长期占比）" },
  { name: "memory.history", phase: "v1", description: "列记忆变更历史（memory-backup/）" },
  { name: "memory.backup", phase: "v1", description: "读一份历史版本的全文" },
  { name: "memory.list", phase: "v3", description: "列记忆条目" },
  { name: "memory.create", phase: "v3", description: "创建记忆条目" },
  { name: "memory.update", phase: "v3", description: "更新记忆条目" },
  { name: "memory.archive", phase: "v3", description: "归档记忆条目" },
  { name: "memory.restore", phase: "v3", description: "恢复记忆条目" },
  { name: "memory.source", phase: "v3", description: "看记忆来源" },
  // 6.5 文件
  { name: "file.tree", phase: "v1", description: "取工作目录树" },
  {
    name: "fs.listDirs",
    phase: "v1",
    description: "列任意目录下的一层子目录（工作目录选择器用；不传 path = 用户主目录）",
  },
  { name: "file.stat", phase: "v1", description: "取文件信息" },
  { name: "file.read", phase: "v1", description: "读文件内容" },
  // 6.6 技能 / MCP / 定时任务 / 渠道
  { name: "skill.list", phase: "v1", description: "列技能" },
  { name: "skill.get", phase: "v1", description: "取技能详情（含 SKILL.md 全文）" },
  { name: "skill.save", phase: "v1", description: "新建/修改技能" },
  { name: "skill.delete", phase: "v1", description: "删除技能" },
  { name: "skill.setEnabled", phase: "v1", description: "启用/停用技能" },
  { name: "skill.market.search", phase: "v1", description: "搜索技能市场（ModelScope）" },
  { name: "skill.market.categories", phase: "v1", description: "技能市场分类" },
  { name: "skill.market.detail", phase: "v1", description: "市场技能详情（含文件清单）" },
  { name: "skill.market.install", phase: "v1", description: "从市场安装技能" },
  { name: "skill.market.uninstall", phase: "v1", description: "卸载市场技能" },
  { name: "mcp.list", phase: "v2", description: "列 MCP 服务器" },
  { name: "mcp.get", phase: "v2", description: "取 MCP 服务器详情" },
  { name: "mcp.save", phase: "v2", description: "新建/修改 MCP 服务器" },
  { name: "mcp.remove", phase: "v2", description: "删除 MCP 服务器" },
  { name: "mcp.setEnabled", phase: "v2", description: "启用/停用 MCP" },
  { name: "mcp.setBotServers", phase: "v2", description: "设置某个 Bot 允许使用的 MCP" },
  { name: "mcp.market.search", phase: "v2", description: "搜索 MCP 市场（ModelScope）" },
  { name: "mcp.market.categories", phase: "v2", description: "MCP 市场分类" },
  { name: "mcp.market.variants", phase: "v2", description: "市场 MCP 的可安装启动配置" },
  { name: "mcp.market.install", phase: "v2", description: "从市场安装 MCP 服务" },
  { name: "mcp.market.uninstall", phase: "v2", description: "卸载市场 MCP 服务" },
  { name: "cron.list", phase: "v1", description: "列定时任务" },
  { name: "cron.create", phase: "v1", description: "创建定时任务" },
  { name: "cron.update", phase: "v1", description: "更新定时任务" },
  { name: "cron.toggle", phase: "v1", description: "启停定时任务" },
  { name: "cron.delete", phase: "v1", description: "删除定时任务" },
  { name: "cron.runs", phase: "v1", description: "查定时任务执行记录" },
  { name: "channel.list", phase: "v1", description: "取本 Bot 全部平台的渠道配置" },
  { name: "channel.configure", phase: "v1", description: "配置本 Bot 某个平台的渠道" },
  { name: "channel.setEnabled", phase: "v1", description: "启停本 Bot 某个平台的渠道" },
  { name: "channel.test", phase: "v1", description: "测某个平台渠道的连接 / 凭证" },
  // 6.7 模型与用量
  { name: "model.list", phase: "v1", description: "列模型" },
  { name: "model.default", phase: "v1", description: "设默认模型" },
  {
    name: "model.providers",
    phase: "v1",
    description: "列模型提供商（内置 + 自定义端点）与是否已配置",
  },
  {
    name: "model.provider.add",
    phase: "v1",
    description: "加自定义端点（OpenAI / Anthropic 兼容），可选一并存 key",
  },
  { name: "model.provider.remove", phase: "v1", description: "移除自定义端点（连同凭证）" },
  { name: "model.probe", phase: "v1", description: "探测自定义端点的模型列表（兼连通性测试）" },
  {
    name: "model.enable.set",
    phase: "v1",
    description: "重选某个提供商已启用的模型（内置写 settings.json，自定义改写 models.json）",
  },
  {
    name: "model.limits.set",
    phase: "v1",
    description: "改某个模型的上下文规格（最大输入 / 最大输出），写 models.json 的 modelOverrides",
  },
  { name: "model.import.scan", phase: "v1", description: "只读扫描本机已有 CLI 的模型凭证配置" },
  {
    name: "model.import.apply",
    phase: "v1",
    description: "按勾选来源导入本机模型凭证（复制，不导入订阅 OAuth）",
  },
  { name: "usage.query", phase: "v1", description: "查用量" },
  // 6.8 系统
  { name: "settings.get", phase: "v1", description: "读全局配置（如默认思考强度）" },
  { name: "settings.update", phase: "v1", description: "写全局配置（目前只有默认思考强度）" },
  { name: "state.snapshot", phase: "v1", description: "取全量状态快照" },
  { name: "sync.since", phase: "v1", description: "补发事件" },
  { name: "health", phase: "v1", description: "健康检查" },
  { name: "auth.status", phase: "v1", description: "认证状态" },
  { name: "auth.login", phase: "v1", description: "存模型提供商的 API key（走 pi 登录流程）" },
  { name: "auth.logout", phase: "v1", description: "删除模型提供商的凭证" },
  // 6.9 扩展交互
  { name: "ui.respond", phase: "v1", description: "响应服务端发起的 UI 请求" },
] as const;

export type MethodHandler = (
  params: Record<string, unknown>,
  ctx: RpcContext,
) => Promise<unknown> | unknown;

/** 每次调用的上下文。 */
export type RpcContext = {
  /** 事件总线（写事件用） */
  bus: unknown;
  /** 请求 id（便于日志） */
  requestId: string | number | null;
};

export class RpcRegistry {
  #handlers = new Map<string, MethodHandler>();

  register(name: string, handler: MethodHandler): void {
    this.#handlers.set(name, handler);
  }

  has(name: string): boolean {
    return this.#handlers.has(name);
  }

  /** 已注册的方法名列表。 */
  list(): string[] {
    return [...this.#handlers.keys()].sort();
  }

  async call(
    name: string,
    params: Record<string, unknown>,
    ctx: RpcContext,
  ): Promise<unknown> {
    const handler = this.#handlers.get(name);
    if (!handler) {
      // 区分「协议里登记但本阶段未实现」与「协议里根本没有」
      const known = METHOD_REGISTRY.some((m) => m.name === name);
      throw new ProtocolError(
        known ? "UNSUPPORTED" : "INVALID_ARGUMENT",
        known ? `Method not implemented in this phase: ${name}` : `Unknown method: ${name}`,
        { method: name },
      );
    }
    return await handler(params, ctx);
  }
}

/** 参数取值的辅助函数。 */
export function requireString(params: Record<string, unknown>, key: string): string {
  const v = params[key];
  if (typeof v !== "string" || v.length === 0) {
    throw new ProtocolError("INVALID_ARGUMENT", `Missing or invalid parameter: ${key}`, {
      field: key,
    });
  }
  return v;
}

export function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const v = params[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") {
    throw new ProtocolError("INVALID_ARGUMENT", `Invalid parameter: ${key}`, { field: key });
  }
  return v;
}

export function optionalNumber(params: Record<string, unknown>, key: string): number | undefined {
  const v = params[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new ProtocolError("INVALID_ARGUMENT", `Invalid parameter: ${key}`, { field: key });
  }
  return v;
}

export function optionalBoolean(params: Record<string, unknown>, key: string): boolean | undefined {
  const v = params[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") {
    throw new ProtocolError("INVALID_ARGUMENT", `Invalid parameter: ${key}`, { field: key });
  }
  return v;
}

export function optionalRecord(
  params: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const v = params[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) {
    throw new ProtocolError("INVALID_ARGUMENT", `Invalid parameter: ${key}`, { field: key });
  }
  return v as Record<string, unknown>;
}

export function optionalStringArray(
  params: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const v = params[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new ProtocolError("INVALID_ARGUMENT", `Invalid parameter: ${key}`, { field: key });
  }
  return v as string[];
}

/**
 * 取附件列表 —— 只取**句柄**（ref）。
 *
 * 客户端给的 name / mimeType / size 一律不信（可以随便填）；
 * 服务端按 ref 查自己的索引拿真实元信息。
 */
export function optionalAttachmentRefs(
  params: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const v = params[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) {
    throw new ProtocolError("INVALID_ARGUMENT", `Invalid parameter: ${key}`, { field: key });
  }
  const refs: string[] = [];
  for (const item of v) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ProtocolError("INVALID_ARGUMENT", `Invalid parameter: ${key}`, { field: key });
    }
    const ref = (item as Record<string, unknown>).ref;
    const id = (item as Record<string, unknown>).id;
    const handle = typeof ref === "string" && ref ? ref : typeof id === "string" ? id : "";
    if (!handle) {
      throw new ProtocolError("INVALID_ARGUMENT", `附件缺少 ref：${key}`, { field: key });
    }
    refs.push(handle);
  }
  return refs;
}
