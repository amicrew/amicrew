import { useCallback, useEffect, useRef, useState } from "react";
import { useApp } from "../state/store";
import { rpc, type WorkspaceEntry } from "../lib/rpc";
import { requestInsert } from "../lib/insertBus";
import { onWorkspaceRefresh } from "../lib/workspaceBus";
import s from "./shell.module.css";
import panel from "./panel.module.css";
import { Icon } from "./Icon";

/**
 * 右栏 —— 工作目录树。
 *
 * 数据走 `file.tree`，**每次只拉一层**：点开一个目录才请求那一层并缓存。
 * 不一次拉全的理由很直接 —— `node_modules` 递归一次就够卡死页面，而用户
 * 可能永远不看它。
 *
 * 展开状态按 Bot 分开记：切到别的 Bot 再切回来，树还在原处。
 */

/** path（相对工作目录）→ 该层条目。根用 ""。 */
type LevelCache = Record<string, WorkspaceEntry[]>;

function joinRel(base: string, name: string): string {
  return base ? `${base}/${name}` : name;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function RightPanel({ onClose }: { onClose: () => void }) {
  const { state, toast } = useApp();
  const bot = state.bots.find((b) => b.id === state.currentBotId);
  const botId = bot?.id ?? "";

  // 按 Bot 分桶，切走再切回能保留展开状态。
  const [cache, setCache] = useState<Record<string, LevelCache>>({});
  const [open, setOpen] = useState<Record<string, Set<string>>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});

  const levels = cache[botId] ?? {};
  const expanded = open[botId] ?? new Set<string>();
  /** 拉一层。已缓存则跳过（除非 force）。 */
  const load = useCallback(
    async (path: string, force = false) => {
      if (!botId) return;
      const key = `${botId}\u0000${path}`;
      if (!force && cache[botId]?.[path]) return;
      setBusy((b) => ({ ...b, [key]: true }));
      try {
        const { entries } = await rpc.fileTree({ botId, path });
        setCache((c) => ({ ...c, [botId]: { ...c[botId], [path]: entries } }));
      } catch (err) {
        toast(`读取目录失败：${err instanceof Error ? err.message : String(err)}`, "error");
      } finally {
        setBusy((b) => {
          const next = { ...b };
          delete next[key];
          return next;
        });
      }
    },
    // cache 在依赖里：load 会随之重建，而 useEffect 重跑时首行的缓存检查
    // 会直接 return —— 不会造成重复请求，也不会死循环。
    [botId, toast, cache],
  );

  // 切 Bot → 拉它的根目录（已有缓存就不重拉）
  useEffect(() => {
    void load("");
  }, [load]);

  const toggle = (path: string) => {
    setOpen((o) => {
      const cur = new Set(o[botId] ?? []);
      if (cur.has(path)) cur.delete(path);
      else {
        cur.add(path);
        void load(path);
      }
      return { ...o, [botId]: cur };
    });
  };

  /** 刷新：清掉这个 Bot 的全部缓存，重新拉根（已展开的层随之重新加载）。 */
  const refresh = async () => {
    if (!botId) return;
    const reopen = new Set(expanded);
    setCache((c) => ({ ...c, [botId]: {} }));
    await load("", true);
    for (const p of reopen) await load(p, true);
  };

  // 回合结束 → 工作目录可能多了新文件，刷新一次（保留展开状态）。
  // 与完成提示音同一个信号：store 收到回合终态事件时广播；只认当前 Bot。
  // 走 ref 拿最新的 refresh / botId，订阅只挂一次，不随 cache/expanded 反复重订。
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const botIdRef = useRef(botId);
  botIdRef.current = botId;
  useEffect(() => {
    let timer: number | undefined;
    const off = onWorkspaceRefresh((doneBotId) => {
      if (doneBotId !== botIdRef.current) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void refreshRef.current(), 300);
    });
    return () => {
      off();
      window.clearTimeout(timer);
    };
  }, []);

  /** 递归渲染一层；展开的目录继续往下画。 */
  const renderLevel = (path: string, depth: number) => {
    const entries = levels[path];
    if (!entries) {
      const loading = busy[`${botId}\u0000${path}`];
      return loading ? (
        <div className={panel.treeEmpty} style={{ paddingLeft: 8 + depth * 14 }}>
          加载中…
        </div>
      ) : null;
    }
    if (entries.length === 0) {
      return (
        <div className={panel.treeEmpty} style={{ paddingLeft: 8 + depth * 14 }}>
          （空目录）
        </div>
      );
    }
    return entries.map((e) => {
      const rel = joinRel(path, e.name);
      const isDir = e.kind === "dir";
      const isOpen = expanded.has(rel);
      return (
        <div key={rel}>
          {/* 行容器：行本身仍是一个整行按钮（目录点开 / 文件留给未来的预览），
              引用入口是盖在行尾的另一个按钮 —— 两者是兄弟，不互相嵌套。 */}
          <div className={panel.nodeRow}>
            <button
              type="button"
              className={
                e.broken ? `${panel.node} ${panel.nodeBroken}` : panel.node
              }
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={isDir && !e.broken ? () => toggle(rel) : undefined}
              title={
                e.broken
                  ? `${e.name}（软链已失效）`
                  : isDir
                    ? `${rel}`
                    : `${rel}${e.size !== undefined ? ` · ${formatSize(e.size)}` : ""}`
              }
              // 文件行不可点 —— 但给个 role 让读屏知道它是什么
              aria-expanded={isDir ? isOpen : undefined}
            >
              <span className={panel.caret}>
                {isDir ? (
                  <Icon name={isOpen ? "chevronDown" : "chevronRight"} size={12} stroke={3} />
                ) : null}
              </span>
              <span className={isDir ? `${panel.nodeIcon} ${panel.nodeIconDir}` : panel.nodeIcon}>
                <Icon name={isDir ? "folder" : "file"} size={14} />
              </span>
              <span className={panel.nodeName}>{e.name}</span>
              {!isDir && e.size !== undefined ? (
                <span className={panel.nodeSize}>{formatSize(e.size)}</span>
              ) : null}
            </button>
            {/* 引用到输入框：hover 行时才显形，盖在行尾（大小文字已让位）。
                tabIndex=-1 —— 键盘用户走输入框里的 @ 面板，不往 Tab 序列里塞几十个按钮。
                动作挂在 mousedown 上而不是 click：按下即生效，
                这样无论按钮在按下与松开之间有没有挪位，都不会「点了没反应」
                （之前就是全局 button:active 把按钮顶下去 11.5px，点上半部分必空）。
                preventDefault：不抢输入框的焦点，也不触发选区拖拽。 */}
            {e.broken ? null : (
              <button
                type="button"
                className={panel.nodeRef}
                tabIndex={-1}
                title={`引用到输入框：${rel}`}
                aria-label={`引用到输入框：${rel}`}
                onMouseDown={(ev) => {
                  if (ev.button !== 0) return;
                  ev.preventDefault();
                  requestInsert({ path: rel, kind: isDir ? "dir" : "file" });
                }}
                // 鼠标点击已经在 mousedown 里处理完了；这里只接键盘/辅助技术合成的激活
                // （detail === 0），避免一次点击插两块。
                onClick={(ev) => {
                  if (ev.detail !== 0) return;
                  requestInsert({ path: rel, kind: isDir ? "dir" : "file" });
                }}
              >
                @
              </button>
            )}
          </div>
          {isDir && isOpen && !e.broken ? renderLevel(rel, depth + 1) : null}
        </div>
      );
    });
  };

  const rootLoading = !levels[""] && busy[`${botId}\u0000`];

  /** 点顶部路径 = 在资源管理器里打开工作目录（服务端 spawn，浏览器只能发请求）。 */
  const reveal = useCallback(async () => {
    if (!botId) return;
    try {
      await rpc.fileReveal({ botId });
    } catch (err) {
      toast(`打开目录失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }, [botId, toast]);

  return (
    <aside className={s.right}>
      <div className={panel.rhead}>
        <button
          className={panel.rheadPathBtn}
          type="button"
          onClick={() => void reveal()}
          disabled={!bot}
          title={bot ? `在文件管理器中打开：${bot.workspacePath}` : "工作目录"}
        >
          {bot?.workspacePath ?? "工作目录"}
        </button>
        <div className={panel.sp} />
        <button
          className={panel.iconBtn}
          type="button"
          onClick={() => void refresh()}
          title="刷新"
          aria-label="刷新"
        >
          <RefreshIcon />
        </button>
        <button
          className={panel.iconBtn}
          type="button"
          onClick={onClose}
          title="收起"
          aria-label="收起"
        >
          <CollapseIcon />
        </button>
      </div>
      <div className={panel.tree}>
        {!bot ? (
          <div className={panel.hint}>未选择 Bot</div>
        ) : rootLoading ? (
          <div className={panel.hint}>加载中…</div>
        ) : levels[""] === undefined ? (
          <div className={panel.hint}>无法读取工作目录</div>
        ) : (
          renderLevel("", 0)
        )}
      </div>
    </aside>
  );
}

function RefreshIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <path d="M13.5 2v3.2h-3.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CollapseIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M6 3.5 10.5 8 6 12.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M3 3v10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}
