/**
 * 技能市场视图 —— 装在「技能」页的「市场」标签里。
 *
 * 数据源：ModelScope 技能市场（modelscope.cn/skills）。
 * 装完的技能落在 `~/.amicrew/skills/<id>/`（全局）或
 * `~/.amicrew/bots/<botId>/skills/<id>/`（Bot 专属），
 * 目录里必须有 `SKILL.md` —— pi 只认这个。
 */
import { useCallback, useEffect, useState } from "react";
import { rpc, type MarketSkill } from "../lib/rpc";
import { useApp } from "../state/store";
import s from "./config.module.css";
import { Icon } from "./Icon";

type Props = {
  /** 传了 = 装到该 Bot 的专属目录。 */
  botId?: string;
  /** 装完 / 卸完 → 通知外层刷新「已安装」列表。 */
  onChanged?: () => void;
};

const PAGE_SIZE = 20;

export function SkillMarketView({ botId, onChanged }: Props) {
  const { toast } = useApp();
  const [query, setQuery] = useState("");
  const [keyword, setKeyword] = useState("");
  const [category, setCategory] = useState("");
  const [categories, setCategories] = useState<{ id: string; name: string }[]>([]);
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<MarketSkill[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");

  useEffect(() => {
    let alive = true;
    void rpc
      .skillMarketCategories()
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
      const res = await rpc.skillMarketSearch({
        query: keyword,
        page,
        size: PAGE_SIZE,
        category,
      });
      setItems(res.items);
      setTotal(res.total);
    } catch (err) {
      toast(`读取技能市场失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  }, [keyword, page, category, toast]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function install(item: MarketSkill): Promise<void> {
    const key = `${item.owner}/${item.name}`;
    setBusy(key);
    try {
      const res = await rpc.skillMarketInstall({
        owner: item.owner,
        name: item.name,
        ...(botId ? { botId } : {}),
      });
      toast(`已安装「${item.displayName || item.name}」（${res.files.length} 个文件）`);
      await reload();
      onChanged?.();
    } catch (err) {
      toast(`安装失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy("");
    }
  }

  async function uninstall(item: MarketSkill): Promise<void> {
    if (!item.installedId) return;
    if (!window.confirm(`卸载「${item.displayName || item.name}」？\n本地技能目录会一并删除。`)) {
      return;
    }
    const key = `${item.owner}/${item.name}`;
    setBusy(key);
    try {
      await rpc.skillMarketUninstall({
        id: item.installedId,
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
        <h3>技能市场</h3>
        <div className={s.sp} />
        <span className={s.kd}>{total} 个</span>
      </div>

      <div className={`${s.mrow} ${s.pad}`}>
        <input
          className={s.msearch}
          type="text"
          value={query}
          placeholder="搜索技能（回车搜索）"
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
              {c.name}
            </option>
          ))}
        </select>
      </div>

      <div className={s.pad}>
        {loading ? (
          <div className={s.hint}>读取中…</div>
        ) : items.length === 0 ? (
          <div className={s.hint}>没有匹配的技能。</div>
        ) : (
          items.map((item) => {
            const key = `${item.owner}/${item.name}`;
            return (
              <div key={key} className={s.brow}>
                <div className={s.bico}><Icon name="sparkle" size={14} /></div>
                <div className={s.binfo}>
                  <div className={s.bname}>
                    {item.displayName || item.name}
                    <span className={s.muted}>
                      {" "}
                      · {item.owner}/{item.name}
                      {item.categoryName ? ` · ${item.categoryName}` : ""}
                    </span>
                  </div>
                  <div className={s.bpath} title={item.description}>
                    {item.description || "（没有描述）"}
                  </div>
                  <div className={s.muted}>
                    ↓ {item.downloads} · ♥ {item.likes}
                    {item.source ? ` · ${item.source}` : ""}
                  </div>
                </div>
                {item.installedId ? (
                  <>
                    <span className={s.muted}>已安装</span>
                    <button
                      className={s.btn}
                      type="button"
                      disabled={busy === key}
                      onClick={() => void install(item)}
                      title="重新安装（覆盖本地副本）"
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
                    onClick={() => void install(item)}
                  >
                    {busy === key ? "安装中…" : "安装"}
                  </button>
                )}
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
