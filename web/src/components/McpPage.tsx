/**
 * MCP 页 —— 配置 › MCP（全局）与 Bot 配置 › MCP（Bot 级）。
 *
 * 两层作用域，**两层都可以装自己的服务器**：
 *   - 全局：`~/.amicrew/mcp.json`，pi 原生读它。装在这里的，所有 Bot 按 `mcpIds`
 *     白名单继承。
 *   - Bot 级：`~/.amicrew/bots/<id>/mcp.json`，装在这里的**只对这个 Bot 生效**
 *     （不受白名单影响）。pi 不知道这个文件存在 —— 由 amicrew 的 loader 在
 *     `session_start` 时合并进「该会话连哪些 server」。
 *
 * Bot 页拆成两段，遵守同一条规则：**Bot 页只能改本 Bot 的东西**
 *   - 「继承自全局」—— 列出全部全局条目，只有开关（写该 Bot 的 `mcpIds`）；
 *     没有编辑/删除：全局配置是多个 Bot 共用的，从 Bot 页改等于跨越作用域写原文。
 *   - 「本 Bot 专属」—— 可改、可删。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { rpc, type McpServer } from "../lib/rpc";
import { useApp } from "../state/store";
import { McpMarketView } from "./McpMarketView";
import s from "./config.module.css";
import { Icon } from "./Icon";

type Props = {
  /** 传了 = Bot 级页面（管这个 Bot 自己会连哪些 MCP）。 */
  botId?: string;
};

/** 编辑器状态。 */
type Draft = {
  name: string;
  transport: "stdio" | "http";
  command: string;
  args: string;
  url: string;
  description: string;
  exposure: McpServer["exposure"];
  timeout: string;
  existing: boolean;
};

const EMPTY_DRAFT: Draft = {
  name: "",
  transport: "stdio",
  command: "",
  args: "",
  url: "",
  description: "",
  exposure: "codemode",
  timeout: "",
  existing: false,
};

/** 工具暴露方式（对应 pi 的 exposure）。 */
const EXPOSURES: { value: McpServer["exposure"]; label: string; hint: string }[] = [
  { value: "codemode", label: "codemode", hint: "只在 codemode 脚本里可调用（默认）" },
  { value: "deferred", label: "deferred", hint: "模型用 tool_search 加载后才声明" },
  { value: "direct", label: "direct", hint: "直接声明给模型" },
  { value: "hidden", label: "hidden", hint: "注册但不可达" },
];

/** 「已配置 / 市场」标签条（全局页与 Bot 页共用）。 */
function Tabs({
  tab,
  onChange,
}: {
  tab: "installed" | "market";
  onChange: (next: "installed" | "market") => void;
}) {
  return (
    <div className={s.mtabs}>
      <button
        type="button"
        className={`${s.mtab} ${tab === "installed" ? s.mtabOn : ""}`}
        onClick={() => onChange("installed")}
      >
        已配置
      </button>
      <button
        type="button"
        className={`${s.mtab} ${tab === "market" ? s.mtabOn : ""}`}
        onClick={() => onChange("market")}
      >
        市场
      </button>
    </div>
  );
}

/** 一行上的开关（全局页与 Bot 页语义不同，所以由调用方给全）。 */
type RowToggle = {
  checked: boolean;
  label: string;
  title: string;
  disabled?: boolean;
  onChange: () => void;
};

/**
 * 一行服务器。全局页与 Bot 页共用，保证「展示效果一致」。
 *
 * 不传 `onEdit` / `onRemove` 就是这行只能开关 —— Bot 页上继承自全局的条目
 * 正是这样：开关只改**本 Bot 的继承范围**，改全局配置得去全局页。
 */
function ServerRow({
  server,
  toggle,
  onEdit,
  onRemove,
}: {
  server: McpServer;
  toggle?: RowToggle;
  onEdit?: () => void;
  onRemove?: () => void;
}) {
  return (
    <div className={s.brow}>
      <div className={s.bico}><Icon name="hub" size={14} /></div>
      <div className={s.binfo}>
        <div className={s.bname}>
          {server.name}
          <span className={s.muted}>
            {" "}
            · {server.transport === "stdio" ? "stdio" : "http"} · {server.exposure}
          </span>
        </div>
        <div className={s.bpath} title={server.target}>
          {server.error ? `⚠ ${server.error}` : server.target}
        </div>
      </div>
      {toggle ? (
        <label className={s.check} title={toggle.title}>
          <input
            type="checkbox"
            checked={toggle.checked}
            disabled={toggle.disabled}
            onChange={toggle.onChange}
          />
          <span>{toggle.label}</span>
        </label>
      ) : null}
      {onEdit ? (
        <button className={s.btn} type="button" onClick={onEdit}>
          编辑
        </button>
      ) : null}
      {onRemove ? (
        <button className={s.btn} type="button" onClick={onRemove}>
          删除
        </button>
      ) : null}
    </div>
  );
}

/** 新增 / 编辑表单（全局页与 Bot 页共用）。 */
function Editor({
  draft,
  busy,
  onChange,
  onCancel,
  onSave,
}: {
  draft: Draft;
  busy: boolean;
  onChange: (next: Draft) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  return (
    <div className={`${s.card} ${s.pad}`} style={{ marginTop: 12 }}>
      <div className={s.frow}>
        <label>名称</label>
        <div className={s.fld}>
          <input
            type="text"
            value={draft.name}
            disabled={draft.existing}
            placeholder="filesystem"
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
          />
          <div className={s.hint}>
            字母 / 数字 / 下划线 / 连字符。工具会以 mcp__{draft.name || "名称"}__工具名 的形式出现。
          </div>
        </div>
      </div>

      <div className={s.frow}>
        <label>接入方式</label>
        <div className={s.fld}>
          <select
            value={draft.transport}
            onChange={(e) => onChange({ ...draft, transport: e.target.value as "stdio" | "http" })}
          >
            <option value="stdio">stdio（本地进程）</option>
            <option value="http">http（streamable HTTP）</option>
          </select>
          <div className={s.hint}>
            {draft.transport === "stdio"
              ? "启动一个本地进程，通过 stdin/stdout 通信。"
              : "连远程 MCP 服务（不支持旧版 sse，通常是 /mcp 端点）。"}
          </div>
        </div>
      </div>

      {draft.transport === "stdio" ? (
        <>
          <div className={s.frow}>
            <label>命令</label>
            <div className={s.fld}>
              <input
                type="text"
                value={draft.command}
                placeholder="npx"
                onChange={(e) => onChange({ ...draft, command: e.target.value })}
              />
              <div className={s.hint}>可执行文件名（不是 shell 字符串）。</div>
            </div>
          </div>
          <div className={s.frow}>
            <label>参数</label>
            <div className={s.fld}>
              <input
                type="text"
                value={draft.args}
                placeholder="-y @modelcontextprotocol/server-filesystem ."
                onChange={(e) => onChange({ ...draft, args: e.target.value })}
              />
              <div className={s.hint}>空格分隔。</div>
            </div>
          </div>
        </>
      ) : (
        <div className={s.frow}>
          <label>URL</label>
          <div className={s.fld}>
            <input
              type="text"
              value={draft.url}
              placeholder="https://example.com/mcp"
              onChange={(e) => onChange({ ...draft, url: e.target.value })}
            />
          </div>
        </div>
      )}

      <div className={s.frow}>
        <label>描述</label>
        <div className={s.fld}>
          <input
            type="text"
            value={draft.description}
            placeholder="读写本地文件"
            onChange={(e) => onChange({ ...draft, description: e.target.value })}
          />
          <div className={s.hint}>
            一句话说明这个服务器提供什么。会出现在系统提示里，模型据此判断要不要用。
          </div>
        </div>
      </div>

      <div className={s.frow}>
        <label>工具暴露</label>
        <div className={s.fld}>
          <select
            value={draft.exposure}
            onChange={(e) => onChange({ ...draft, exposure: e.target.value as McpServer["exposure"] })}
          >
            {EXPOSURES.map((x) => (
              <option key={x.value} value={x.value}>
                {x.label}
              </option>
            ))}
          </select>
          <div className={s.hint}>{EXPOSURES.find((x) => x.value === draft.exposure)?.hint}</div>
        </div>
      </div>

      <div className={s.frow}>
        <label>超时（秒）</label>
        <div className={s.fld}>
          <input
            type="text"
            value={draft.timeout}
            placeholder="60"
            onChange={(e) => onChange({ ...draft, timeout: e.target.value })}
          />
          <div className={s.hint}>单次请求超时；留空用 pi 默认 60 秒。</div>
        </div>
      </div>

      <div className={s.actions}>
        <button className={s.btn} type="button" onClick={onCancel}>
          取消
        </button>
        <div className={s.sp} />
        <button className={s.primary} type="button" disabled={busy} onClick={onSave}>
          {busy ? "保存中…" : draft.existing ? "保存" : "添加"}
        </button>
      </div>
    </div>
  );
}

export function McpPage({ botId }: Props) {
  const { state, toast } = useApp();
    /** 当前作用域的服务器：全局页 = 全局全部；Bot 页 = 该 Bot 实际会连的。 */
  const [servers, setServers] = useState<McpServer[]>([]);
  /** Bot 页额外要一份全局全部，用作「继承自全局」那一段。 */
  const [globalServers, setGlobalServers] = useState<McpServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<"installed" | "market">("installed");

  const bot = useMemo(() => state.bots.find((b) => b.id === botId), [state.bots, botId]);

  const reload = useCallback(async () => {
    try {
      if (botId) {
        const [mine, all] = await Promise.all([
          rpc.mcpList({ botId }),
          rpc.mcpList(),
        ]);
        setServers(mine.servers);
        setGlobalServers(all.servers);
        const err = mine.error ?? all.error;
        if (err) toast(`mcp.json 有问题：${err}`, "error");
      } else {
        const res = await rpc.mcpList();
        setServers(res.servers);
        if (res.error) toast(`mcp.json 有问题：${res.error}`, "error");
      }
    } catch (err) {
      toast(`读取 MCP 失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  }, [toast, botId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // ── Bot 级：从全局继承哪些 ─────────────────────────────────────

  /** 全局服务器的名字（把「继承集合」翻译成白名单用）。 */
  const globalNames = botId ? globalServers.map((x) => x.name) : [];

  /**
   * 该 Bot 目前从全局继承哪些。
   * 口径与 `mcpIds` 一致：`[]` = 全部，`["*"]` = 一个都不继承。
   */
  const allowed = (() => {
    const ids = bot?.mcpIds ?? [];
    if (ids.length === 0) return new Set(globalNames);
    if (ids.includes("*")) return new Set<string>();
    return new Set(globalNames.filter((n) => ids.includes(n)));
  })();

  const scopeLabel = (() => {
    const ids = bot?.mcpIds ?? [];
    if (ids.length === 0) return "继承全部";
    if (ids.includes("*")) return "不继承";
    return `自选 ${allowed.size} 个`;
  })();

  /**
   * 拨一个继承来的服务器：把「继承集合」写回 `mcpIds`。
   *
   * 全选时写回 `[]`（回到默认的「继承全部」）而不是列一长串名字 ——
   * 否则全局新增服务器时，这个 Bot 会默默漏掉它（白名单里没有）。
   */
  async function toggleInherit(server: McpServer): Promise<void> {
    if (!bot) return;
    const next = new Set(allowed);
    if (next.has(server.name)) next.delete(server.name);
    else next.add(server.name);
    const mcpIds =
      next.size === globalNames.length
        ? []
        : next.size === 0
          ? ["*"]
          : globalNames.filter((n) => next.has(n));
    try {
      await rpc.mcpSetBotServers({ botId: bot.id, mcpIds });
      await reload();
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  // ── 增删改（按当前作用域）──────────────────────────────────────────

  async function toggle(server: McpServer): Promise<void> {
    try {
      await rpc.mcpSetEnabled({
        name: server.name,
        enabled: !server.enabled,
        ...(botId ? { botId } : {}),
      });
      await reload();
    } catch (err) {
      toast(`操作失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  function edit(server: McpServer): void {
    setDraft({
      name: server.name,
      transport: server.transport,
      command: server.command ?? "",
      args: (server.args ?? []).join(" "),
      url: server.url ?? "",
      description: server.description ?? "",
      exposure: server.exposure,
      timeout: server.timeout !== undefined ? String(server.timeout) : "",
      existing: true,
    });
  }

  async function save(): Promise<void> {
    if (!draft) return;
    if (!draft.name.trim()) {
      toast("名称不能为空", "error");
      return;
    }
    setBusy(true);
    try {
      await rpc.mcpSave({
        name: draft.name.trim(),
        transport: draft.transport,
        ...(draft.transport === "stdio"
          ? {
              command: draft.command.trim(),
              args: draft.args.trim() ? draft.args.trim().split(/\s+/) : [],
            }
          : { url: draft.url.trim() }),
        ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
        exposure: draft.exposure,
        ...(draft.timeout.trim() ? { timeout: Number(draft.timeout) } : {}),
        ...(botId ? { botId } : {}),
      });
      toast(draft.existing ? "已保存" : "已添加");
      setDraft(null);
      await reload();
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function remove(server: McpServer): Promise<void> {
    const where = botId ? `从本 Bot 的配置里移除（不影响其它 Bot）` : `从全局 mcp.json 移除`;
    if (!window.confirm(`删除 MCP 服务器「${server.name}」？\n该条目会${where}。`)) {
      return;
    }
    try {
      await rpc.mcpRemove({ name: server.name, ...(botId ? { botId } : {}) });
      toast("已删除");
      await reload();
    } catch (err) {
      toast(`删除失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  // ── Bot 级页面 ─────────────────────────────────────────────────────

  if (botId) {
    const own = servers.filter((x) => x.scope === "bot");
    // 继承段列**全部**全局条目（不是 effective 里剩下的那些）——
    // 否则关掉一个就整行消失，再也打不开了。
    // 同名时专属覆盖全局，所以被本 Bot 覆盖的不列。
    const ownNames = new Set(own.map((x) => x.name));
    const inherited = globalServers.filter((x) => !ownNames.has(x.name));
    return (
      <>
        <h2>MCP</h2>
        <div className={s.sub}>
          Bot <b>{bot?.name ?? botId}</b> 会连的 MCP（{servers.length} 个）。
          上面是从全局继承来的（只能开关 —— 开关就是「这个 Bot 要不要用它」）；
          下面是本 Bot 专属的，可以改、可以删（写{" "}
          <code>~/.amicrew/bots/{botId}/mcp.json</code>，不影响其它 Bot）。
        </div>

        <Tabs tab={tab} onChange={setTab} />

        {tab === "market" ? (
          <McpMarketView botId={botId} onChanged={() => void reload()} />
        ) : (
          <>
            <div className={`${s.card} ${s.cardSec}`}>
              <div className={s.sech}>
                <h3>继承自全局</h3>
                <div className={s.sp} />
                <span className={s.kd}>{scopeLabel}</span>
              </div>
              <div className={s.pad}>
                {loading ? (
                  <div className={s.hint}>读取中…</div>
                ) : inherited.length === 0 ? (
                  <div className={s.hint}>
                    全局没有可继承的 MCP 服务器（<code>~/.amicrew/mcp.json</code> 里没有启用的条目）。
                  </div>
                ) : (
                  inherited.map((server) => {
                    const on = allowed.has(server.name);
                    return (
                      <ServerRow
                        key={`g:${server.name}`}
                        server={server}
                        toggle={{
                          checked: server.enabled && on,
                          label: server.enabled ? (on ? "启用" : "停用") : "全局已停用",
                          title: server.enabled
                            ? on
                              ? "本 Bot 不使用它"
                              : "本 Bot 使用它"
                            : "该服务器在全局配置里已停用，要改请去「配置 › MCP」",
                          disabled: !server.enabled,
                          onChange: () => void toggleInherit(server),
                        }}
                      />
                    );
                  })
                )}
                <div className={s.hint}>
                  开关只改本 Bot 的继承范围，不动全局配置。改动在下一个回合开始时生效。
                </div>
              </div>
            </div>

            <div className={`${s.card} ${s.cardSec}`}>
              <div className={s.sech}>
                <h3>本 Bot 专属</h3>
                <div className={s.sp} />
                <span className={s.kd}>{own.length} 个</span>
                <button
                  className={s.btn}
                  type="button"
                  onClick={() => setDraft({ ...EMPTY_DRAFT })}
                >
                  + 新增
                </button>
              </div>
              <div className={s.pad}>
                {loading ? (
                  <div className={s.hint}>读取中…</div>
                ) : own.length === 0 ? (
                  <div className={s.hint}>
                    还没有专属的 MCP。点「+ 新增」或去「市场」装一个 —— 都只属于本 Bot。
                  </div>
                ) : (
                  own.map((server) => (
                    <ServerRow
                      key={`b:${server.name}`}
                      server={server}
                      toggle={{
                        checked: server.enabled,
                        label: server.enabled ? "启用" : "停用",
                        title: server.enabled ? "停用" : "启用",
                        onChange: () => void toggle(server),
                      }}
                      onEdit={() => edit(server)}
                      onRemove={() => void remove(server)}
                    />
                  ))
                )}
              </div>
            </div>

            {draft ? (
              <Editor
                draft={draft}
                busy={busy}
                onChange={setDraft}
                onCancel={() => setDraft(null)}
                onSave={() => void save()}
              />
            ) : null}
          </>
        )}
      </>
    );
  }

  // ── 全局页面 ───────────────────────────────────────────────────────

  return (
    <>
      <h2>MCP</h2>
      <div className={s.sub}>
        全局 MCP 服务器配置在 <code>~/.amicrew/mcp.json</code>（pi 原生读同一个文件），
        所有 Bot 按各自的使用范围继承。改完会在下一个回合开始时重连。
      </div>

      <Tabs tab={tab} onChange={setTab} />

      {tab === "market" ? (
        <McpMarketView onChanged={() => void reload()} />
      ) : (
        <>
          <div className={`${s.card} ${s.cardSec}`}>
            <div className={s.sech}>
              <h3>服务器列表</h3>
              <div className={s.sp} />
              <span className={s.kd}>{servers.length} 个</span>
              <button
                className={s.btn}
                type="button"
                onClick={() => setDraft({ ...EMPTY_DRAFT })}
              >
                + 新增
              </button>
            </div>

            <div className={s.pad}>
              {loading ? (
                <div className={s.hint}>读取中…</div>
              ) : servers.length === 0 ? (
                <div className={s.hint}>
                  还没有 MCP 服务器。点「+ 新增」加一个（stdio 本地进程 / http 远程服务）。
                </div>
              ) : (
                servers.map((server) => (
                  <ServerRow
                    key={server.name}
                    server={server}
                    toggle={{
                      checked: server.enabled,
                      label: server.enabled ? "启用" : "停用",
                      title: server.enabled ? "停用" : "启用",
                      onChange: () => void toggle(server),
                    }}
                    onEdit={() => edit(server)}
                    onRemove={() => void remove(server)}
                  />
                ))
              )}
            </div>
          </div>

          {draft ? (
            <Editor
              draft={draft}
              busy={busy}
              onChange={setDraft}
              onCancel={() => setDraft(null)}
              onSave={() => void save()}
            />
          ) : null}
        </>
      )}
    </>
  );
}
