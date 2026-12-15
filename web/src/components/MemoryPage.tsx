/**
 * Bot 配置 › 记忆。
 *
 * 页面是 **Bot 级**（`overlay.kind === "bot"` 时 bot 已在手边）：
 * 没有 Bot 选择器，进谁的配置就改谁的记忆 —— 否则「在 Amy 的页面调旋钮
 * 却悄悄改掉所有 Bot」的作用域错位。
 *
 * 三件事都是**薄前端**：
 *   - 正文：`<textarea>` 等宽纯文本（记忆是给模型看的，富文本所见即所得反而危险）；
 *   - 保存：走 `memory.set`，服务端 `writeMemory` 与 `amicrew_memory` 工具**同一条路径**
 *     （清窗口 / 校验预算 / 备份 / 原子写都在服务端），超预算拒绝并标红；
 *   - 字数：边打字边显示，所以本地也算一份（规则与 server/memory/store.ts 逐条对齐）。
 */
import { useCallback, useEffect, useState } from "react";
import {
  RpcFailure,
  rpc,
  type MemoryBackupItem,
  type MemoryBudget,
  type MemoryState,
} from "../lib/rpc";
import { usageFromText } from "../lib/memoryUsage";
import { useApp } from "../state/store";
import cfg from "./config.module.css";
import s from "./memory.module.css";

function failureText(err: unknown): string {
  if (err instanceof RpcFailure) {
    const data = err.data as { message?: string } | undefined;
    return data?.message ?? err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

function formatWhen(at?: number): string {
  if (at === undefined) return "";
  const d = new Date(at);
  const pad = (n: number): string => (n < 10 ? `0${n}` : String(n));
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function MemoryPage({ botId }: { botId: string }) {
  const { toast } = useApp();
  const [loading, setLoading] = useState(true);
  const [path, setPath] = useState("");
  const [text, setText] = useState("");
  const [budget, setBudget] = useState<MemoryBudget>({
    totalLimit: 2000,
    longPercent: 70,
    longLimit: 1400,
    recentLimit: 600,
  });
  const [state, setState] = useState<MemoryState>({});
  const [backupCount, setBackupCount] = useState(0);
  const [history, setHistory] = useState<MemoryBackupItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [totalDraft, setTotalDraft] = useState("2000");
  const [percentDraft, setPercentDraft] = useState("70");
  const [savingBudget, setSavingBudget] = useState(false);
  const [viewing, setViewing] = useState<{ name: string; at: string; text: string } | null>(null);

  const reload = useCallback(async () => {
    try {
      const [view, list] = await Promise.all([
        rpc.memoryGet(botId),
        rpc.memoryHistory(botId, 20),
      ]);
      setPath(view.path);
      setText(view.text);
      setBudget(view.budget);
      setTotalDraft(String(view.budget.totalLimit));
      setPercentDraft(String(view.budget.longPercent));
      setState(view.state);
      setBackupCount(view.backupCount);
      setHistory(list.items);
      setError(null);
    } catch (err) {
      toast(`读取记忆失败：${failureText(err)}`, "error");
    } finally {
      setLoading(false);
    }
  }, [botId, toast]);

  useEffect(() => {
    setLoading(true);
    void reload();
  }, [reload]);

  const usage = usageFromText(text);
  const overTotal = usage.total > budget.totalLimit;
  const overLong = usage.long > budget.longLimit;
  const overRecent = usage.recent > budget.recentLimit;
  // 预算草稿的派生值：让「改旋钮」与「各区上限」在同一行对上，不用等保存
  const draftTotal = Number(totalDraft);
  const draftPercent = Number(percentDraft);
  const draftValid = Number.isFinite(draftTotal) && Number.isFinite(draftPercent);
  const draftLong = draftValid ? Math.round((draftTotal * draftPercent) / 100) : 0;
  const draftRecent = draftValid ? draftTotal - draftLong : 0;

  async function save(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      const res = await rpc.memorySet(botId, text);
      // 服务端会把标题补全 / 近期区滚窗后重新渲染 → 用返回值覆盖输入框，
      // 否则用户看到的和文件里的不是同一份
      setText(res.text);
      toast(
        res.expired > 0
          ? `已保存，${res.expired} 条过期的近期条目已滚出窗口`
          : "已保存，下一个回合生效",
      );
      await reload();
    } catch (err) {
      // 超预算的拒绝要留在页面上（标红），不能只闪一条 toast
      setError(failureText(err));
    } finally {
      setSaving(false);
    }
  }

  async function saveBudget(): Promise<void> {
    if (!draftValid) {
      toast("预算要填数字", "error");
      return;
    }
    setSavingBudget(true);
    try {
      const res = await rpc.memorySetBudget({
        botId,
        totalLimit: draftTotal,
        longPercent: draftPercent,
      });
      setBudget(res.budget);
      // 夹取后的真实值回填（500–8000 / 30–90），否则输入框停在用户填的越界数字上
      setTotalDraft(String(res.budget.totalLimit));
      setPercentDraft(String(res.budget.longPercent));
      toast(`预算已保存：长期 ${res.budget.longLimit} / 近期 ${res.budget.recentLimit}，下一回合生效`);
    } catch (err) {
      toast(`保存预算失败：${failureText(err)}`, "error");
    } finally {
      setSavingBudget(false);
    }
  }

  async function openBackup(name: string): Promise<void> {
    try {
      const item = await rpc.memoryBackup(botId, name);
      setViewing({ name: item.name, at: item.at, text: item.text });
    } catch (err) {
      toast(`读取历史版本失败：${failureText(err)}`, "error");
    }
  }

  return (
    <>
      <h2>记忆</h2>
      <div className={s.sub}>
        长期记忆（<code className={s.code}>MEMORY.md</code>），每个回合注入系统提示词。
        保存走与 <code className={s.code}>amicrew_memory</code> 工具相同的写入路径：先备份、校验两区预算、原子落盘。
        长期区只由你主动让 Bot 记下的东西构成；近期区是每天一条的主线摘要（7 天滚出）。
      </div>
      {path ? (
        <div className={s.sub}>
          文件：<code className={s.code}>{path}</code>
        </div>
      ) : null}

      <div className={`${cfg.card} ${cfg.cardSec}`}>
        <div className={cfg.sech}>
          <h3>正文</h3>
          <div className={cfg.sp} />
          <span className={s.usage}>
            已用 <b className={overTotal ? s.over : undefined}>{usage.total}</b> /{" "}
            {budget.totalLimit} 字符
          </span>
        </div>
        <div className={cfg.pad}>
          <textarea
            className={s.editor}
            value={text}
            disabled={loading}
            spellCheck={false}
            placeholder={"## 长期\n- [2026-11-29] 用户偏好：…\n\n## 近期\n- [2026-11-29] 今天把定时任务的 delivery 拿掉了，触发与发送彻底分开"}
            onChange={(e) => setText(e.target.value)}
          />
          <div className={s.usage}>
            长期 <b className={overLong ? s.over : undefined}>{usage.long}</b> /{" "}
            {budget.longLimit} · 近期 <b className={overRecent ? s.over : undefined}>{usage.recent}</b> /{" "}
            {budget.recentLimit}
          </div>
          {error ? <div className={s.err}>{error}</div> : null}
          <div className={cfg.hint}>
            两区标题缺失时，条目按「长期」归档（近期区有 7 天窗口，不替你删看不见的东西）。
            近期区一天一条主线摘要，字数上限 200；条目格式：<code className={s.code}>- [YYYY-MM-DD] 内容</code>。
          </div>
        </div>
        <div className={cfg.sech} style={{ borderTop: "1px solid var(--line)", borderBottom: "none" }}>
          <span className={cfg.hint}>保存后立即写入文件，下一个回合生效。</span>
          <div className={cfg.sp} />
          <button
            className={`${cfg.btn} ${cfg.primary}`}
            type="button"
            disabled={loading || saving}
            onClick={() => void save()}
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>

      <div className={`${cfg.card} ${cfg.cardSec}`}>
        <div className={cfg.sech}>
          <h3>预算</h3>
          <div className={cfg.sp} />
          <span className={cfg.hint}>
            派生：长期 {draftValid ? draftLong : "—"} / 近期 {draftValid ? draftRecent : "—"}
          </span>
        </div>
        <div className={cfg.pad}>
          <div className={cfg.frow}>
            <label>总上限</label>
            <div className={cfg.fld}>
              <input
                className={s.num}
                type="number"
                min={500}
                max={8000}
                value={totalDraft}
                disabled={loading}
                onChange={(e) => setTotalDraft(e.target.value)}
              />{" "}
              字符
            </div>
          </div>
          <div className={cfg.frow}>
            <label>长期占比</label>
            <div className={cfg.fld}>
              <input
                className={s.num}
                type="number"
                min={30}
                max={90}
                value={percentDraft}
                disabled={loading}
                onChange={(e) => setPercentDraft(e.target.value)}
              />{" "}
              %
              <div className={cfg.hint}>
                夹取范围 500–8000 字符 / 30–90%。这段每回合都进提示词，上限给到 8000
                就约 2–3k token —— 再大是纯烧钱。预算是 Bot 级的，只影响这个 Bot。
              </div>
            </div>
          </div>
        </div>
        <div className={cfg.sech} style={{ borderTop: "1px solid var(--line)", borderBottom: "none" }}>
          <span className={cfg.hint}>改完下一回合生效，不需要重启。</span>
          <div className={cfg.sp} />
          <button
            className={`${cfg.btn} ${cfg.primary}`}
            type="button"
            disabled={loading || savingBudget}
            onClick={() => void saveBudget()}
          >
            {savingBudget ? "保存中…" : "保存预算"}
          </button>
        </div>
      </div>

      <div className={cfg.card}>
        <div className={cfg.sech}>
          <h3>状态</h3>
        </div>
        <div className={cfg.pad}>
          <div className={cfg.hint}>
            最后提取到 {state.lastExtractDate ?? "（从没提取过）"}
            {state.lastDreamAt !== undefined
              ? ` · 上次复盘 ${formatWhen(state.lastDreamAt)} ${
                  state.lastDreamStatus === "failed" ? "失败" : "成功"
                }`
              : ""}
            {state.lastDreamStatus === "failed" && state.lastDreamError
              ? `（${state.lastDreamError}）`
              : ""}
          </div>
        </div>
      </div>

      <div className={cfg.card}>
        <div className={cfg.sech}>
          <h3>变更历史</h3>
          <div className={cfg.sp} />
          <span className={cfg.hint}>保留 7 天 · 最多 60 份（当前 {backupCount} 份）</span>
        </div>
        {history.length === 0 ? (
          <div className={cfg.pad}>
            <div className={cfg.hint}>还没有历史版本 —— 每次写入会先把旧 MEMORY.md 存一份快照。</div>
          </div>
        ) : (
          <table className={cfg.tbl}>
            <thead>
              <tr>
                <th>时间</th>
                <th>来源</th>
                <th>大小</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {history.map((item) => (
                <tr key={item.name}>
                  <td>{item.at}</td>
                  <td>{item.source === "ai" ? "AI 写入" : "页面保存"}</td>
                  <td>{formatBytes(item.bytes)}</td>
                  <td>
                    <button
                      className={cfg.btn}
                      type="button"
                      onClick={() => void openBackup(item.name)}
                    >
                      查看
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {viewing ? (
        <div className={s.layer} onClick={() => setViewing(null)} role="presentation">
          <div
            className={s.layerCard}
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-label="历史版本"
          >
            <div className={s.layerHead}>
              <h3>{viewing.name}</h3>
              <div className={cfg.sp} />
              <button className={cfg.btn} type="button" onClick={() => setViewing(null)}>
                关闭
              </button>
            </div>
            <pre className={s.layerBody}>{viewing.text}</pre>
            <div className={cfg.pad}>
              <div className={cfg.hint}>
                只读。要回滚就复制粘贴到正文里再保存 —— 不做 diff、不做一键恢复。
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
