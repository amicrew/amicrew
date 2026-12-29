/**
 * 系统配置 › 联网搜索。
 *
 * 全局一份（`~/.amicrew/websearch.json`）：给每个 Bot 的 `amicrew_websearch` 工具提供
 * 搜索 / 读网页的服务商与密钥。只支持内置两家：
 *   - deepseek：关键词搜索（支持 site: / -site: / 引号短语）
 *   - exa     ：语义检索（自然语言描述需求）
 *
 * 布局照抄渠道页：左列服务商列表 + 右侧详细配置；顶部一行选默认服务商。
 * 密钥永不回显：后端只下发 `hasKey`；输入框留空保存 = 保留原 key，要清空点「清除」。
 */
import { useEffect, useState } from "react";
import { rpc, type WebsearchConfig, type WebsearchPatch, type WebsearchProviderView } from "../lib/rpc";
import { useApp } from "../state/store";
import s from "./config.module.css";

const BRAND: Record<string, { label: string; color: string; mono: string; blurb: string }> = {
  exa: {
    label: "Exa",
    color: "#1F40ED",
    mono: "Ex",
    blurb: "语义检索：用自然语言描述需求。不填 API Key 也可使用官方免费通道（并发受限）。",
  },
  deepseek: {
    label: "DeepSeek Search",
    color: "#4D6BFE",
    mono: "DS",
    blurb: "关键词搜索，中文友好。",
  },
};

/** 不填 API Key 也能用的服务商（走官方免费通道）。 */
const FREE_CHANNEL_PROVIDERS = new Set(["exa"]);

function isUsable(p: WebsearchProviderView): boolean {
  return p.enabled && (p.hasKey || FREE_CHANNEL_PROVIDERS.has(p.id));
}

type Draft = { apiKey: string; baseUrl: string; maxResults: string };

function emptyDraft(p: WebsearchProviderView): Draft {
  return { apiKey: "", baseUrl: p.baseUrl, maxResults: String(p.maxResults) };
}

function isDirty(p: WebsearchProviderView, d?: Draft): boolean {
  if (!d) return false;
  const base = emptyDraft(p);
  return d.apiKey !== base.apiKey || d.baseUrl !== base.baseUrl || d.maxResults !== base.maxResults;
}

function statusText(p: WebsearchProviderView): string {
  if (!p.enabled) return "未启用";
  if (p.hasKey) return "已配置";
  return FREE_CHANNEL_PROVIDERS.has(p.id) ? "免费通道" : "缺密钥";
}

function dotClass(p: WebsearchProviderView) {
  if (!p.enabled) return s.dotOff;
  return isUsable(p) ? s.dotOn : s.dotWarn;
}

export function WebsearchPage() {
  const { toast } = useApp();
  const [config, setConfig] = useState<WebsearchConfig>();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [selected, setSelected] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | undefined>();
  const [testResults, setTestResults] = useState<Record<string, string>>({});

  useEffect(() => {
    let alive = true;
    void rpc
      .websearchGet()
      .then((res) => {
        if (!alive) return;
        setConfig(res.config);
        const next: Record<string, Draft> = {};
        for (const p of res.config.providers) next[p.id] = emptyDraft(p);
        setDrafts(next);
        setSelected((cur) => cur || res.config.providers[0]?.id || "");
      })
      .catch((err) => {
        toast(`读取失败：${err instanceof Error ? err.message : String(err)}`, "error");
      });
    return () => {
      alive = false;
    };
  }, [toast]);

  function applyConfig(next: WebsearchConfig): void {
    setConfig(next);
    const draftsNext: Record<string, Draft> = {};
    for (const p of next.providers) draftsNext[p.id] = emptyDraft(p);
    setDrafts(draftsNext);
  }

  const patchDraft = (id: string, patch: Partial<Draft>) =>
    setDrafts((prev) => ({
      ...prev,
      [id]: { ...(prev[id] ?? { apiKey: "", baseUrl: "", maxResults: "5" }), ...patch },
    }));

  async function save(patch: WebsearchPatch, okMsg = "已保存，下次调用工具生效"): Promise<boolean> {
    setSaving(true);
    try {
      const res = await rpc.websearchUpdate(patch);
      applyConfig(res.config);
      toast(okMsg);
      return true;
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function persistProviderForm(p: WebsearchProviderView): Promise<boolean> {
    const d = drafts[p.id];
    if (!d) return true;
    const n = Number(d.maxResults);
    if (!Number.isInteger(n) || n < 1 || n > 20) {
      toast("返回条数必须是 1–20 的整数", "error");
      return false;
    }
    const baseUrl = d.baseUrl.trim();
    if (baseUrl !== "" && !/^https?:\/\//i.test(baseUrl)) {
      toast("Base URL 必须以 http:// 或 https:// 开头", "error");
      return false;
    }
    return save({
      providers: {
        [p.id]: {
          maxResults: n,
          baseUrl,
          // 留空 = 保留原 key（后端语义）
          apiKey: d.apiKey.trim(),
        },
      },
    });
  }

  async function test(p: WebsearchProviderView): Promise<void> {
    setTesting(p.id);
    try {
      // 测试读的是**已保存**的配置 —— 表单有未保存改动时先自动保存再测（同渠道页）。
      if (isDirty(p, drafts[p.id])) {
        const ok = await persistProviderForm(p);
        if (!ok) {
          setTestResults((prev) => ({ ...prev, [p.id]: "失败：保存未通过" }));
          return;
        }
      }
      const res = await rpc.websearchTest({ provider: p.id });
      setTestResults((prev) => ({
        ...prev,
        [p.id]: res.ok
          ? `连通 · ${res.resultCount ?? 0} 条${res.sample ? `，首条：${res.sample.title || res.sample.url}` : ""}`
          : `失败：${res.error ?? "未知错误"}`,
      }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [p.id]: `失败：${err instanceof Error ? err.message : String(err)}`,
      }));
    } finally {
      setTesting(undefined);
    }
  }

  if (!config) {
    return (
      <>
        <h2>联网搜索</h2>
        <div className={s.sub}>加载中…</div>
      </>
    );
  }

  const current = config.providers.find((p) => p.id === selected) ?? config.providers[0];
  return (
    <>
      <h2>联网搜索</h2>
      <div className={s.sub}>给所有 Bot 提供搜索与读网页能力。</div>

      <div className={`${s.card} ${s.wsDefault}`}>
        <div className={s.wsDefaultText}>
          <div className={s.wsDefaultTitle}>默认服务商</div>
          <div className={s.hint}>
            模型不指定服务商时用它，默认服务商失败时会自动换另一家重试。
          </div>
        </div>
        <select
          className={s.wsDefaultSel}
          value={config.defaultProvider}
          disabled={saving}
          onChange={(e) =>
            void save({ defaultProvider: e.target.value as WebsearchConfig["defaultProvider"] })
          }
        >
          <option value="">自动（第一个可用的）</option>
          {config.providers.map((p) => (
            <option key={p.id} value={p.id}>
              {BRAND[p.id]?.label ?? p.id}
            </option>
          ))}
        </select>
      </div>

      <div className={s.chWrap}>
        {/* 左：服务商列表 */}
        <nav className={s.chList} aria-label="服务商列表">
          {config.providers.map((p) => {
            const b = BRAND[p.id] ?? { label: p.id, color: "#8a8f98", mono: p.id.slice(0, 2) };
            return (
              <button
                key={p.id}
                type="button"
                className={`${s.chItem} ${p.id === current?.id ? s.chItemOn : ""}`}
                onClick={() => setSelected(p.id)}
              >
                <span
                  className={s.chLogo}
                  style={{ background: `${b.color}22`, color: b.color }}
                  aria-hidden="true"
                >
                  <span className={s.chMono}>{b.mono}</span>
                </span>
                <span className={s.chItemText}>
                  <span className={s.chItemName}>{b.label}</span>
                  <span className={s.chItemState}>
                    <span className={`${s.dot} ${dotClass(p)}`} />
                    {statusText(p)}
                  </span>
                </span>
                {isDirty(p, drafts[p.id]) ? <span className={s.chDirty} title="有未保存的修改" /> : null}
              </button>
            );
          })}
        </nav>

        {/* 右：当前服务商的详细配置 */}
        {current ? (
          <ProviderDetail
            p={current}
            draft={drafts[current.id] ?? emptyDraft(current)}
            saving={saving}
            testing={testing === current.id}
            testResult={testResults[current.id]}
            patchDraft={(patch) => patchDraft(current.id, patch)}
            onToggle={(enabled) => void save({ providers: { [current.id]: { enabled } } })}
            onClearKey={() => void save({ providers: { [current.id]: { apiKey: null } } }, "密钥已清除")}
            onTest={() => void test(current)}
            onSave={() => void persistProviderForm(current)}
          />
        ) : null}
      </div>
    </>
  );
}

/** 右侧详情：表单 + 吸底操作条（与渠道页同一套样式）。 */
function ProviderDetail({
  p,
  draft,
  saving,
  testing,
  testResult,
  patchDraft,
  onToggle,
  onClearKey,
  onTest,
  onSave,
}: {
  p: WebsearchProviderView;
  draft: Draft;
  saving: boolean;
  testing: boolean;
  testResult?: string;
  patchDraft: (patch: Partial<Draft>) => void;
  onToggle: (enabled: boolean) => void;
  onClearKey: () => void;
  onTest: () => void;
  onSave: () => void;
}) {
  const b = BRAND[p.id] ?? { label: p.id, color: "#8a8f98", mono: p.id.slice(0, 2), blurb: "" };

  return (
    <section className={s.chDetail}>
      <div className={`${s.card} ${s.pad}`}>
        <div className={s.platHead}>
          <div>
            <div className={s.platTitle}>{b.label}</div>
            <div className={s.hint}>{b.blurb}</div>
          </div>
        </div>

        <div className={s.frow}>
          <label>API Key</label>
          <div className={s.fld}>
            <input
              type="password"
              value={draft.apiKey}
              placeholder={p.hasKey ? "已配置（留空则不修改）" : "••••••••"}
              onChange={(e) => patchDraft({ apiKey: e.target.value })}
            />
            <div className={s.hint}>
              {p.hasKey
                ? "已保存密钥（不会回显）。"
                : FREE_CHANNEL_PROVIDERS.has(p.id)
                  ? "留空 = 使用官方免费通道（并发受限）。可到 dashboard.exa.ai/mcp-key 申请免费 API Key 填入，额度更高。"
                  : "尚未配置密钥。"}
              {p.hasKey ? (
                <>
                  {" "}
                  <button type="button" className={s.btn} disabled={saving} onClick={onClearKey}>
                    清除密钥
                  </button>
                </>
              ) : null}
            </div>
          </div>
        </div>

        <div className={s.frow}>
          <label>Base URL</label>
          <div className={s.fld}>
            <input
              type="text"
              value={draft.baseUrl}
              placeholder={p.defaultBaseUrl}
              onChange={(e) => patchDraft({ baseUrl: e.target.value })}
            />
            <div className={s.hint}>留空 = 官方地址（{p.defaultBaseUrl}）。</div>
          </div>
        </div>

        <div className={s.frow}>
          <label>返回条数</label>
          <div className={s.fld}>
            <div className={s.numRow}>
              <input
                type="number"
                min={1}
                max={20}
                value={draft.maxResults}
                onChange={(e) => patchDraft({ maxResults: e.target.value })}
              />
              <span className={s.unit}>条</span>
            </div>
            <div className={s.hint}>默认返回多少条结果（1–20）。</div>
          </div>
        </div>

        <div className={s.frow}>
          <label>启用</label>
          <div className={s.fld}>
            <label className={s.check}>
              <input
                type="checkbox"
                checked={p.enabled}
                disabled={saving}
                onChange={(e) => onToggle(e.target.checked)}
              />
              <span>启用 {b.label}</span>
            </label>
          </div>
        </div>
      </div>

      <div className={s.chFoot}>
        <span className={s.chFootInfo}>
          状态：{statusText(p)}
          {testResult ? ` ｜ ${testResult}` : ""}
        </span>
        <button className={s.btn} type="button" onClick={onTest} disabled={testing || saving}>
          {testing ? "测试中…" : "测试"}
        </button>
        <button className={s.primary} type="button" onClick={onSave} disabled={saving}>
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
    </section>
  );
}
