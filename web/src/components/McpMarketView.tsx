/**
 * MCP 市场视图 —— 装在「MCP」页的「市场」标签里。
 *
 * 数据源：ModelScope「MCP 广场」（modelscope.cn/mcp）。
 *
 * 与技能市场的关键差别：**MCP 没有「本地目录」这回事**。
 * 装 = 写一份配置。pi 原生只读全局 `~/.amicrew/mcp.json`；
 * Bot 专属的 `bots/<id>/mcp.json` 由 amicrew 的 loader 在 `session_start` 时合并进去。
 *
 * 从 **Bot 配置页**进来时（传了 `botId`）：装到该 Bot 的专属文件，**不污染全局** ——
 * 只有这个 Bot 能连。在全局页装的才是所有 Bot（按白名单）共享的。
 *
 * 装之前的两种分支：
 *   - 只有一个变体且不需要环境变量 → 直接装
 *   - 多变体 / 需要 key → 展开一个小面板让用户挑变体、填 key 再装
 *
 * 托管型（Hosted）服务匿名拿不到启动配置（要先在 ModelScope 上部署并登录），
 * 点安装会明确报错，不做假动作。
 */
import { useCallback, useEffect, useState } from "react";
import { rpc, type MarketMcp, type McpVariant } from "../lib/rpc";
import { useApp } from "../state/store";
import s from "./config.module.css";
import { Icon } from "./Icon";

type Props = {
  /** 装完 / 卸完 → 通知外层刷新「已安装」列表。 */
  onChanged?: () => void;
  /** 传了 = 从 Bot 配置页进来：装到该 Bot 的专属配置（不污染全局）。 */
  botId?: string;
};

const PAGE_SIZE = 20;

/**
 * 判断参数里是否带「需要用户改的路径占位符」。
 *
 * 上游配置多是 macOS 写的（`/Users/username/Desktop`、`/path/to/your/x`），
 * 直接在 Windows 上装出来的是一份连不上的配置 —— 遇到就展开面板让用户改。
 */
function hasPathPlaceholder(args: string[] | undefined): boolean {
  if (!args?.length) return false;
  return args.some(
    (a) =>
      a.includes("username") ||
      a.includes("/path/to") ||
      a.startsWith("/Users/") ||
      a.startsWith("/home/") ||
      a.startsWith("/your"),
  );
}

export function McpMarketView({ onChanged, botId }: Props) {
  const { toast } = useApp();
  const [query, setQuery] = useState("");
  const [keyword, setKeyword] = useState("");
  const [category, setCategory] = useState("");
  const [categories, setCategories] = useState<{ id: string; name: string; count: number }[]>([]);
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<MarketMcp[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");

  /** 展开中的安装面板（variant 选择 + 参数 / 环境变量填写）。 */
  const [pending, setPending] = useState<{
    item: MarketMcp;
    variants: McpVariant[];
    variantIndex: number;
    env: Record<string, string>;
    args: string;
  } | null>(null);

  useEffect(() => {
    let alive = true;
    void rpc
      .mcpMarketCategories()
      .then((res) => {
        if (alive) setCategories(res.categories);
      })
      .catch(() => {
        /* 分类拿不到不影响搜索 */
      });
    return () => {
      alive = false;
    };
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const res = await rpc.mcpMarketSearch({
        query: keyword,
        page,
        size: PAGE_SIZE,
        category,
        ...(botId ? { botId } : {}),
      });
      setItems(res.items);
      setTotal(res.total);
    } catch (err) {
      toast(`读取 MCP 市场失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  }, [keyword, page, category, toast, botId]);

  useEffect(() => {
    void reload();
  }, [reload]);
  /** 点「安装」：先取启动配置，能直装就直装，需要用户输入的展开面板。 */
  async function startInstall(item: MarketMcp): Promise<void> {
    const key = `${item.owner}/${item.name}`;
    setBusy(key);
    try {
      const res = await rpc.mcpMarketVariants({ owner: item.owner, name: item.name });
      const variants = res.variants;
      const first = variants[0];
      if (!first) {
        toast("该服务没有可用的启动配置", "error");
        return;
      }
      const needsInput =
        variants.length > 1 ||
        Object.keys(first.env).length > 0 ||
        hasPathPlaceholder(first.args);
      if (!needsInput) {
        await doInstall(item, 0, {});
        return;
      }
      setPending({
        item,
        variants,
        variantIndex: 0,
        env: { ...first.env },
        args: (first.args ?? []).join(" "),
      });
    } catch (err) {
      toast(`无法安装：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy("");
    }
  }

  async function doInstall(
    item: MarketMcp,
    variantIndex: number,
    env: Record<string, string>,
    argsText?: string,
  ): Promise<void> {
    const key = `${item.owner}/${item.name}`;
    setBusy(key);
    try {
      const args = argsText?.trim() ? argsText.trim().split(/\s+/) : undefined;
      const res = await rpc.mcpMarketInstall({
        owner: item.owner,
        name: item.name,
        variantIndex,
        ...(Object.keys(env).length ? { env } : {}),
        ...(args ? { args } : {}),
        ...(botId ? { botId } : {}),
      });
      toast(
        `${res.updated ? "已更新" : "已安装"} MCP「${res.serverName}」` +
          (botId ? "（仅对该 Bot 生效）" : "") +
          (Object.keys(env).length ? "（记得确认环境变量已填对）" : ""),
      );
      setPending(null);
      await reload();
      onChanged?.();
    } catch (err) {
      toast(`安装失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy("");
    }
  }

  async function uninstall(item: MarketMcp): Promise<void> {
    if (!item.installedName) return;
    if (
      !window.confirm(
        `卸载 MCP「${item.installedName}」？\n该配置会从${botId ? "本 Bot 的" : "全局 "}mcp.json 移除。`,
      )
    ) {
      return;
    }
    const key = `${item.owner}/${item.name}`;
    setBusy(key);
    try {
      await rpc.mcpMarketUninstall({
        serverName: item.installedName,
        ...(botId ? { botId } : {}),
      });
      toast("已卸载");
      await reload();
      onChanged?.();
    } catch (err) {
      toast(`卸载失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy("");
    }
  }

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className={s.card}>
      <div className={s.sech}>
        <h3>MCP 市场</h3>
        <div className={s.sp} />
        <span className={s.kd}>{total} 个服务</span>
      </div>

      <div className={`${s.mrow} ${s.pad}`}>
        <input
          className={s.msearch}
          type="text"
          value={query}
          placeholder="搜索 MCP 服务（回车搜索）"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              setPage(1);
              setKeyword(query.trim());
            }
          }}
        />
        <button
          className={s.btn}
          type="button"
          onClick={() => {
            setPage(1);
            setKeyword(query.trim());
          }}
        >
          搜索
        </button>
        <select
          className={s.msel}
          value={category}
          onChange={(e) => {
            setPage(1);
            setCategory(e.target.value);
          }}
        >
          <option value="">全部分类</option>
          {categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}（{c.count}）
            </option>
          ))}
        </select>
      </div>

      <div className={s.pad}>
        {loading ? (
          <div className={s.hint}>读取中…</div>
        ) : items.length === 0 ? (
          <div className={s.hint}>没有匹配的 MCP 服务。</div>
        ) : (
          items.map((item) => {
            const key = `${item.owner}/${item.name}`;
            const open = pending?.item === item;
            return (
              <div key={key}>
                <div className={s.brow}>
                  <div className={s.bico}><Icon name={item.hosted ? "cloud" : "sliders"} size={14} /></div>
                  <div className={s.binfo}>
                    <div className={s.bname}>
                      {item.displayName || item.name}
                      <span className={s.muted}>
                        {" "}
                        · @{item.owner}/{item.name}
                        {item.hosted ? " · 托管" : " · 本地"}
                      </span>
                    </div>
                    <div className={s.bpath} title={item.description}>
                      {item.description || "（没有描述）"}
                    </div>
                    <div className={s.muted}>
                      ↓ {item.callVolume}
                      {item.categories.length ? ` · ${item.categories.join(" / ")}` : ""}
                      {item.license ? ` · ${item.license}` : ""}
                      {item.installedName ? ` · 已装为 ${item.installedName}` : ""}
                    </div>
                  </div>
                  {item.installedName ? (
                    <>
                      <span className={s.muted}>已安装</span>
                      <button
                        className={s.btn}
                        type="button"
                        disabled={busy === key}
                        onClick={() => void startInstall(item)}
                        title="重新安装（覆盖 mcp.json 里那条配置）"
                      >
                        更新
                      </button>
                      <button
                        className={s.btn}
                        type="button"
                        disabled={busy === key}
                        onClick={() => void uninstall(item)}
                      >
                        卸载
                      </button>
                    </>
                  ) : (
                    <button
                      className={s.primary}
                      type="button"
                      disabled={busy === key}
                      onClick={() => void startInstall(item)}
                    >
                      {busy === key ? "读取中…" : "安装"}
                    </button>
                  )}
                </div>

                {open && pending ? (
                  <div className={s.pad}>
                    {pending.variants.length > 1 ? (
                      <div className={s.mrow}>
                        <span className={s.muted}>启动方式</span>
                        <select
                          className={s.msel}
                          value={pending.variantIndex}
                          onChange={(e) => {
                            const i = Number(e.target.value);
                            const v = pending.variants[i];
                            setPending({
                              ...pending,
                              variantIndex: i,
                              env: { ...(v?.env ?? {}) },
                              args: (v?.args ?? []).join(" "),
                            });
                          }}
                        >
                          {pending.variants.map((v, i) => (
                            <option key={`${i}-${v.name}`} value={i}>
                              {v.platform} · {v.command ?? v.url} {(v.args ?? []).join(" ")}
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : null}

                    {pending.variants[pending.variantIndex]?.command ? (
                      <div className={s.mrow}>
                        <span className={s.muted}>参数</span>
                        <input
                          className={s.msearch}
                          type="text"
                          value={pending.args}
                          placeholder="启动参数（空格分隔）"
                          onChange={(e) => setPending({ ...pending, args: e.target.value })}
                        />
                      </div>
                    ) : null}

                    {Object.keys(pending.env).length > 0 ? (
                      <div>
                        {Object.keys(pending.env).map((k) => (
                          <div key={k} className={s.mrow}>
                            <span className={s.muted}>{k}</span>
                            <input
                              className={s.msearch}
                              type="text"
                              value={pending.env[k] ?? ""}
                              placeholder="填环境变量的值"
                              onChange={(e) =>
                                setPending({
                                  ...pending,
                                  env: { ...pending.env, [k]: e.target.value },
                                })
                              }
                            />
                          </div>
                        ))}
                      </div>
                    ) : null}

                    <div className={s.mrow}>
                      <button
                        className={s.primary}
                        type="button"
                        disabled={busy === key}
                        onClick={() =>
                          void doInstall(
                            item,
                            pending.variantIndex,
                            pending.env,
                            pending.args,
                          )
                        }
                      >
                        确认安装
                      </button>
                      <button className={s.btn} type="button" onClick={() => setPending(null)}>
                        取消
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {pages > 1 ? (
        <div className={`${s.mrow} ${s.pad}`}>
          <button
            className={s.btn}
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          >
            上一页
          </button>
          <span className={s.muted}>
            第 {page} / {pages} 页
          </span>
          <button
            className={s.btn}
            type="button"
            disabled={page >= pages}
            onClick={() => setPage((p) => Math.min(pages, p + 1))}
          >
            下一页
          </button>
        </div>
      ) : null}
    </div>
  );
}
