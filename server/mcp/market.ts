/**
 * MCP 市场 —— ModelScope「MCP 广场」（`modelscope.cn/mcp`）。
 *
 * 与技能市场同一家、同一套匿名可用原则（不需要账号、不需要 token）。
 *
 * 用到的接口（全部实测可用，匿名 200）：
 *
 * | 用途     | 方法 | 路径 |
 * |----------|------|------|
 * | 搜索列表 | PUT  | `/api/v1/dolphin/mcpServers` |
 * | 安装配置 | GET  | `/api/v1/mcpServers/{@owner}/{name}/platform` |
 *
 * 踩过的坑（都是实测出来的）：
 *
 * 1. **列表是 PUT**，请求体字段名首字母大写（`PageSize`/`PageNumber`/`Query`）。
 *    响应在 `Data.McpServer.{McpServers,TotalCount}`；分类在 `Data.FiledAgg.Category`
 *    （`{Value, Count}`，只有英文 slug，中文名要从别处补，见 CATEGORY_NAMES）。
 * 2. **`/platform` 的 owner 必须带 `@`**（`FromSitePath` 里没有 @，拼 URL 时要补），
 *    否则 404。实测 Local 服务约 3/4 能拿到启动配置。
 * 3. **Hosted 服务拿不到配置**（`/platform` 返回 500）——托管接入要先在
 *    ModelScope 上「部署」并登录，匿名做不到。这里如实报错，不假装能装。
 * 4. 配置形如 `{"windows":[...], "linux/mac":[...]}`，元素是
 *    `{mcpServers: {<name>: {command,args,env?}}}`；同一个服务可能有**多个变体**
 *    （不同 API key / 不同启动方式），全部返回让用户挑。
 *
 * 装的结果**直接写 `~/.amicrew/mcp.json`** —— pi 原生读的就是这个文件，
 * 所以「界面上装了」等于「pi 真的会连」。
 */
import { McpService } from "./service.ts";
import type { McpExposure } from "./types.ts";
import {
  findInstalledName,
  forgetMcpSource,
  readMcpMarketState,
  recordMcpSource,
} from "./marketStore.ts";

/** 市场默认站点。 */
const DEFAULT_BASE = "https://modelscope.cn";

/**
 * 分类 slug → 中文名。
 *
 * 列表接口只给英文 slug，中文名只存在于网页前端。为常见分类补一份映射，
 * 缺的照原样显示 slug（不猜）。
 */
const CATEGORY_NAMES: Record<string, string> = {
  "developer-tools": "开发者工具",
  "scientific-tool": "科研工具",
  search: "搜索工具",
  other: "其他",
  "calendar-management": "日程管理",
  "knowledge-and-memory": "知识管理与记忆",
  "research-and-data": "学术研究",
  "browser-automation": "浏览器自动化",
  communication: "交流协作工具",
  finance: "金融",
  databases: "数据库",
  "app-automation": "应用自动化",
  "file-systems": "文件系统",
  "entertainment-and-media": "娱乐与多媒体",
  "cloud-platforms": "云平台",
  "os-automation": "系统自动化",
  "location-services": "位置服务",
  "rag-systems": "RAG 系统",
  "image-and-video-processing": "图像与视频处理",
  "autonomous-agents": "自主智能体",
  "note-taking": "笔记",
  monitoring: "监控",
  "agent-orchestration": "智能体编排",
  "security-and-iam": "安全与权限",
  "code-execution": "代码执行",
  "content-management-systems": "内容管理系统",
  "art-and-culture": "文化与艺术",
  "documentation-access": "文档访问",
  "social-media": "社交媒体",
  "project-management": "项目管理",
  "code-analysis": "代码分析",
  "ecommerce-and-retail": "电商与零售",
  "multimedia-processing": "多媒体处理",
  "customer-data-platforms": "客户数据平台",
  "travel-and-transportation": "旅行与交通",
  marketing: "市场营销",
  "cloud-storage": "云存储",
  "education-and-learning-tools": "教育学习",
  "testing-and-qa-tools": "测试与 QA",
  "home-automation-and-iot": "智能家居与 IoT",
  "shell-access": "Shell 访问",
  "command-line": "命令行",
  "api-testing": "API 测试",
  "vector-databases": "向量数据库",
  "ci-cd": "CI / CD",
  "games-and-gamification": "游戏与游戏化",
  "speech-processing": "语音处理",
  "customer-and-marketing": "客户与市场",
  "health-and-wellness": "健康",
  "text-summarization": "文本摘要",
  observability: "可观测性",
  "data-platforms": "数据平台",
  "customer-support": "客户支持",
  "open-data": "开放数据",
  "government-data": "政务数据",
  blockchain: "区块链",
  "coding-agents": "编码智能体",
  "audio-processing": "音频处理",
  "penetration-testing": "渗透测试",
  "language-translation": "语言翻译",
  transportation: "交通运输",
  "text-to-speech": "文本转语音",
  cryptocurrency: "加密货币",
  "erp-systems": "ERP 系统",
  "fitness-tracking": "健身追踪",
  "legal-and-compliance": "法律与合规",
};

/** 市场里的一个 MCP 服务（列表项）。 */
export type MarketMcp = {
  /** 市场里的 owner（不含 @）。 */
  owner: string;
  /** 市场里的名字。 */
  name: string;
  /** 中文名（可能为空）。 */
  displayName: string;
  description: string;
  categories: string[];
  /** 调用量（市场侧统计）。 */
  callVolume: number;
  /** 托管型：需要在 ModelScope 上部署才能拿到 URL，匿名装不了。 */
  hosted: boolean;
  /** 来源站点（github 等）。 */
  source?: string;
  sourceUrl?: string;
  license?: string;
  updatedAt?: number;
  /** 来源仓库作者。 */
  fromSiteAuthor?: string;
  /** 已装到 mcp.json 时的 server 名。 */
  installedName?: string;
};

export type MarketSearchResult = {
  total: number;
  items: MarketMcp[];
};

/** 一个可安装的启动配置变体（从 `/platform` 解析出来）。 */
export type McpInstallVariant = {
  /** mcp.json 里的 server 名。 */
  name: string;
  /** 来源平台（windows / linux/mac）。 */
  platform: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  /** 需要的环境变量（值可能是空串 / 占位符，需要用户填）。 */
  env: Record<string, string>;
  headers: Record<string, string>;
};

export type McpMarketOptions = {
  /** 站点根地址（测试可指向本地 mock）。 */
  baseUrl?: string;
  /** 注入的 fetch（测试用）。 */
  fetchImpl?: typeof fetch;
  /** 写配置的出口（默认新建一个 McpService）。 */
  mcp?: McpService;
};

/** 列表接口的一条原始记录（字段很杂，只取用得上的）。 */
type RawMcp = {
  Name?: string;
  ChineseName?: string;
  NickName?: string;
  Abstract?: string;
  AbstractCN?: string;
  Category?: string[];
  CallVolume?: number;
  Hosted?: boolean;
  FromSite?: string;
  FromSitePath?: string;
  FromSiteUrl?: string;
  FromSiteAuthor?: string;
  License?: string;
  GmtUpdated?: number;
};

type ApiEnvelope<T> = {
  Code?: number;
  Success?: boolean;
  Message?: string;
  Data?: T;
};

export class McpMarket {
  #base: string;
  #fetch: typeof fetch;
  #mcp: McpService;

  constructor(opts: McpMarketOptions = {}) {
    this.#base = (opts.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
    this.#fetch = opts.fetchImpl ?? fetch;
    this.#mcp = opts.mcp ?? new McpService();
  }

  // ── HTTP ────────────────────────────────────────────────────────────────

  async #json<T>(pathname: string, init?: RequestInit): Promise<T> {
    const res = await this.#fetch(`${this.#base}${pathname}`, init);
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(
        `ModelScope 返回了非 JSON 内容（HTTP ${res.status}）：${text.slice(0, 120)}`,
      );
    }
    const env = body as ApiEnvelope<T>;
    if (!res.ok || env.Success === false) {
      throw new Error(
        `ModelScope 接口失败（HTTP ${res.status}）：${env.Message ?? text.slice(0, 160)}`,
      );
    }
    return (env.Data ?? ({} as T)) as T;
  }

  /** 列表请求体（搜索 / 分类都走这一个）。 */
  #listBody(opts: { query?: string; page?: number; size?: number; category?: string }): string {
    const criterion: unknown[] = [];
    if (opts.category) {
      criterion.push({
        Category: "Category",
        Predicate: "contains",
        StringValues: [opts.category],
      });
    }
    return JSON.stringify({
      PageSize: Math.min(60, Math.max(1, Math.floor(opts.size ?? 24))),
      PageNumber: Math.max(1, Math.floor(opts.page ?? 1)),
      Query: opts.query?.trim() ?? "",
      Criterion: criterion,
    });
  }

  // ── 查询 ────────────────────────────────────────────────────────────────

  /** 搜索 MCP 服务。 */
  async search(
    opts: {
      query?: string;
      page?: number;
      size?: number;
      category?: string;
      /** 传了 = 按该 Bot 的专属作用域标「已安装」。 */
      botId?: string;
    } = {},
  ): Promise<MarketSearchResult> {
    const data = await this.#json<{
      McpServer?: { McpServers?: RawMcp[]; TotalCount?: number };
    }>("/api/v1/dolphin/mcpServers", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: this.#listBody(opts),
    });
    const state = readMcpMarketState();
    const raw = data.McpServer?.McpServers ?? [];
    const items = raw.map((r) => this.#toEntry(r, state, opts.botId));
    return { total: data.McpServer?.TotalCount ?? items.length, items };
  }

  /** 分类目录（含数量，只返回有内容的）。 */
  async categories(): Promise<{ id: string; name: string; count: number }[]> {
    const data = await this.#json<{
      FiledAgg?: { Category?: { Value?: string; Count?: number }[] };
    }>("/api/v1/dolphin/mcpServers", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: this.#listBody({ size: 1 }),
    });
    const out: { id: string; name: string; count: number }[] = [];
    for (const c of data.FiledAgg?.Category ?? []) {
      if (!c.Value || !c.Count) continue;
      out.push({
        id: c.Value,
        name: CATEGORY_NAMES[c.Value] ?? c.Value,
        count: c.Count,
      });
    }
    out.sort((a, b) => b.count - a.count);
    return out;
  }

  /**
   * 取某个服务的可安装配置（全部变体）。
   *
   * Hosted 服务拿不到（`/platform` 500）→ 抛出可读错误。
   */
  async variants(owner: string, name: string): Promise<McpInstallVariant[]> {
    const data = await this.#json<Record<string, unknown>>(
      `/api/v1/mcpServers/${encodeURIComponent(withAt(owner))}/${encodeURIComponent(name)}/platform`,
    );
    const out: McpInstallVariant[] = [];
    // Windows 优先（我们跑在 Windows 上）；没有 windows 条目时用 linux/mac
    // —— npx / uvx 本身跨平台，只是路径占位符可能要改。
    for (const platform of ["windows", "linux/mac"]) {
      const list = data[platform];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const servers = (item as { mcpServers?: Record<string, unknown> }).mcpServers;
        if (!servers || typeof servers !== "object") continue;
        for (const [serverName, raw] of Object.entries(servers)) {
          if (!raw || typeof raw !== "object") continue;
          const cfg = raw as Record<string, unknown>;
          const command = typeof cfg.command === "string" ? cfg.command : undefined;
          const url = typeof cfg.url === "string" ? cfg.url : undefined;
          if (!command && !url) continue;
          out.push({
            name: serverName,
            platform,
            transport: command ? "stdio" : "http",
            ...(command ? { command } : {}),
            ...(Array.isArray(cfg.args)
              ? { args: (cfg.args as unknown[]).filter((a): a is string => typeof a === "string") }
              : {}),
            ...(url ? { url } : {}),
            env: asStringRecord(cfg.env),
            headers: asStringRecord(cfg.headers),
          });
        }
      }
    }
    if (out.length === 0) {
      throw new Error(
        `「${name}」没有可用的本地启动配置（托管型服务需先在 ModelScope 上部署，匿名拿不到地址）`,
      );
    }
    return out;
  }

  // ── 安装 / 卸载 ─────────────────────────────────────────────────────────

  /**
   * 安装一个市场服务。
   *
   * @param botId 传了 = 装到该 Bot 的 `bots/<id>/mcp.json`（只对它生效）；
   *              不传 = 装到全局 `~/.amicrew/mcp.json`。
   * @param variantIndex 变体下标（默认 0）
   * @param env          覆盖 / 补充的环境变量（用户在页面上填的）
   * @param args         覆盖启动参数 —— 上游配置里的路径往往是 macOS 占位符
   *                     （`/Users/username/Desktop`），在 Windows 上必须改
   * @param serverName   覆盖 server 名（默认用变体里的名字）
   */
  async install(
    owner: string,
    name: string,
    opts: {
      variantIndex?: number;
      env?: Record<string, string>;
      args?: string[];
      serverName?: string;
      botId?: string;
    } = {},
  ): Promise<{ serverName: string; variant: McpInstallVariant; updated: boolean }> {
    const variants = await this.variants(owner, name);
    const idx = opts.variantIndex ?? 0;
    const variant = variants[idx];
    if (!variant) {
      throw new Error(`变体下标越界（共 ${variants.length} 个）`);
    }

    const state = readMcpMarketState();
    const existing = findInstalledName(state, owner, name, opts.botId);
    // 已经从这个源装过 → 覆盖同一条（= 更新）；否则挑一个不冲突的名字。
    const serverName =
      opts.serverName?.trim() || existing || this.#freeName(variant.name, state, opts.botId);

    const args = opts.args ?? variant.args;
    this.#mcp.save(
      {
        name: serverName,
        transport: variant.transport,
        ...(variant.command ? { command: variant.command } : {}),
        ...(args?.length ? { args } : {}),
        ...(variant.url ? { url: variant.url } : {}),
        ...(Object.keys(variant.env).length || Object.keys(variant.headers).length
          ? {
              ...(Object.keys(variant.env).length
                ? { env: { ...variant.env, ...(opts.env ?? {}) } }
                : {}),
              ...(Object.keys(variant.headers).length ? { headers: variant.headers } : {}),
            }
          : {}),
        exposure: "codemode" as McpExposure,
      },
      opts.botId,
    );

    recordMcpSource(serverName, {
      owner: normalizeOwner(owner),
      name,
      installedAt: Date.now(),
      ...(opts.botId ? { botId: opts.botId } : {}),
    });
    return { serverName, variant, updated: Boolean(existing) };
  }

  /** 卸载：从对应作用域的文件里删掉 + 清来源记录。 */
  uninstall(serverName: string, botId?: string): { ok: boolean } {
    const ok = this.#mcp.remove(serverName, botId);
    forgetMcpSource(serverName, botId);
    return { ok };
  }

  // ── 内部 ────────────────────────────────────────────────────────────────

  #toEntry(
    raw: RawMcp,
    state: ReturnType<typeof readMcpMarketState>,
    botId?: string,
  ): MarketMcp {
    const owner = normalizeOwner(raw.FromSitePath ?? "");
    const name = raw.Name ?? "";
    const installedName = findInstalledName(state, owner, name, botId);
    const descCn = (raw.AbstractCN ?? "").trim();
    const descEn = (raw.Abstract ?? "").trim();
    return {
      owner,
      name,
      displayName: raw.ChineseName || raw.NickName || "",
      description: descCn || descEn,
      categories: Array.isArray(raw.Category) ? raw.Category.filter((c) => typeof c === "string") : [],
      callVolume: typeof raw.CallVolume === "number" ? raw.CallVolume : 0,
      hosted: Boolean(raw.Hosted),
      ...(raw.FromSite ? { source: raw.FromSite } : {}),
      ...(raw.FromSiteUrl ? { sourceUrl: raw.FromSiteUrl } : {}),
      ...(raw.License ? { license: raw.License } : {}),
      ...(typeof raw.GmtUpdated === "number" ? { updatedAt: raw.GmtUpdated } : {}),
      ...(raw.FromSiteAuthor ? { fromSiteAuthor: raw.FromSiteAuthor } : {}),
      ...(installedName ? { installedName } : {}),
    };
  }

  /** 找一个没被占用的 server 名（`base`、`base-2`、`base-3`…）。 */
  #freeName(base: string, state: ReturnType<typeof readMcpMarketState>, botId?: string): string {
    const taken = new Set(this.#mcp.list(botId).servers.map((s) => s.name));
    const clean = base.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+|-+$/g, "") || "mcp-server";
    if (!taken.has(clean)) return clean;
    // 同一作用域里从市场装过的同名条目可以覆盖（更新），其它来源的不动。
    if (findInstalledName(state, normalizeOwner(base), base, botId)) return clean;
    for (let i = 2; i < 100; i += 1) {
      const candidate = `${clean}-${i}`;
      if (!taken.has(candidate)) return candidate;
    }
    throw new Error(`找不到可用的 server 名（${clean} 已被占用）`);
  }
}

/** `@owner` / `owner` → 统一成不带 @ 的形态（存储用）。 */
function normalizeOwner(owner: string): string {
  return owner.replace(/^@/, "");
}

/** 拼 URL 用：统一带上 @。 */
function withAt(owner: string): string {
  return owner.startsWith("@") ? owner : `@${owner}`;
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}
