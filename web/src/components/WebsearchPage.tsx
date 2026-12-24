/**
 * 系统配置 › 联网搜索。
 *
 * 全局一份（`~/.amicrew/websearch.json`）：给每个 Bot 的 `amicrew_websearch` 工具提供
 * 搜索 / 读网页的服务商与密钥。只支持内置两家：
 *   - deepseek：关键词搜索（支持 site: / -site: / 引号短语）
 *   - exa     ：语义检索（自然语言描述需求）
 *
 * 密钥永不回显：后端只下发 `hasKey`；输入框留空保存 = 保留原 key，要清空点「清除」。
 */
import { useEffect, useState } from "react";
import { rpc, type WebsearchConfig, type WebsearchPatch, type WebsearchProviderView } from "../lib/rpc";
import { useApp } from "../state/store";
import s from "./config.module.css";
import ui from "./chat.module.css";

const LABEL: Record<string, string> = {
  deepseek: "DeepSeek Search",
  exa: "Exa",
};

const BLURB: Record<string, string> = {
  deepseek: "关键词搜索，支持 site: / -site: / 引号精确短语；中文好、便宜（$0.75/1000 次）。",
  exa: "语义检索：用自然语言描述需求，找「意思相近」的页面；也能读网页正文。",
};

type Draft = { apiKey: string; baseUrl: string; maxResults: string };

function emptyDraft(p: WebsearchProviderView): Draft {
  return { apiKey: "", baseUrl: p.baseUrl, maxResults: String(p.maxResults) };
}

export function WebsearchPage() {
  const { toast } = useApp();
  const [config, setConfig] = useState<WebsearchConfig>();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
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
      })
      .catch((err) => {
        toast(`读取失败：${err instanceof Error ? err.message : String(err)}`, "error");
      });
    return () => {
      alive = false;
    };
  }, [toast]);

  const patchDraft = (id: string, patch: Partial<Draft>) =>
    setDrafts((prev) => ({ ...prev, [id]: { ...(prev[id] ?? { apiKey: "", baseUrl: "", maxResults: "5" }), ...patch } }));

  async function save(patch: WebsearchPatch): Promise<void> {
    setSaving(true);
    try {
      const res = await rpc.websearchUpdate(patch);
      setConfig(res.config);
      const next: Record<string, Draft> = {};
      for (const p of res.config.providers) next[p.id] = emptyDraft(p);
      setDrafts(next);
      toast("已保存，下次调用工具生效");
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setSaving(false);
    }
  }

  function saveProviderForm(p: WebsearchProviderView): void {
    const d = drafts[p.id];
    if (!d) return;
    const n = Number(d.maxResults);
    if (!Number.isInteger(n) || n < 1 || n > 20) {
      toast("返回条数必须是 1–20 的整数", "error");
      return;
    }
    const baseUrl = d.baseUrl.trim();
    if (baseUrl !== "" && !/^https?:\/\//i.test(baseUrl)) {
      toast("Base URL 必须以 http:// 或 https:// 开头", "error");
      return;
    }
    void save({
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

  const anyUsable = config.providers.some((p) => p.enabled && p.hasKey);

  return (
    <>
      <h2>联网搜索</h2>
      <div className={s.sub}>
        给所有 Bot 的 <code>amicrew_websearch</code> 工具提供搜索与读网页能力（两家的 key 都在各自官网申请）。
        当前{anyUsable ? "已可用" : "未配置 —— 工具会提示去配置"}。
      </div>

      <div className={`${s.card} ${s.cardSec} ${s.pad}`}>
        <div className={s.frow}>
          <label>默认服务商</label>
          <div className={s.fld}>
            <select
              value={config.defaultProvider}
              disabled={saving}
              onChange={(e) =>
                void save({ defaultProvider: e.target.value as WebsearchConfig["defaultProvider"] })
              }
            >
              <option value="">自动（第一个可用的）</option>
              {config.providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {LABEL[p.id] ?? p.id}
                </option>
              ))}
            </select>
            <div className={s.hint}>
              模型不指定服务商时用它；默认这家失败时会自动换另一家可用的再试一次。
            </div>
          </div>
        </div>
      </div>

      {config.providers.map((p) => {
        const d = drafts[p.id] ?? emptyDraft(p);
        const result = testResults[p.id];
        return (
          <div className={`${s.card} ${s.cardSec}`} key={p.id}>
            <div className={s.sech}>
              <h3>{LABEL[p.id] ?? p.id}</h3>
              <div className={s.sp} />
              <label className={s.check}>
                <input
                  type="checkbox"
                  checked={p.enabled}
                  disabled={saving}
                  onChange={(e) => void save({ providers: { [p.id]: { enabled: e.target.checked } } })}
                />
                {p.enabled ? "已启用" : "未启用"}
              </label>
            </div>
            <div className={s.pad}>
              <div className={s.frow}>
                <label>说明</label>
                <div className={s.fld}>
                  <div className={s.hint}>{BLURB[p.id]}</div>
                </div>
              </div>

              <div className={s.frow}>
                <label>API Key</label>
                <div className={s.fld}>
                  <input
                    type="password"
                    value={d.apiKey}
                    placeholder={p.hasKey ? "已配置（留空则不修改）" : "••••••••"}
                    onChange={(e) => patchDraft(p.id, { apiKey: e.target.value })}
                  />
                  <div className={s.hint}>
                    {p.hasKey ? "已保存密钥（不会回显）。" : "尚未配置密钥。"}
                    {p.hasKey ? (
                      <>
                        {" "}
                        <button
                          type="button"
                          className={s.btn}
                          disabled={saving}
                          onClick={() => void save({ providers: { [p.id]: { apiKey: null } } })}
                        >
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
                    value={d.baseUrl}
                    placeholder={p.defaultBaseUrl}
                    onChange={(e) => patchDraft(p.id, { baseUrl: e.target.value })}
                  />
                  <div className={s.hint}>留空 = 官方地址（{p.defaultBaseUrl}）；填了走代理 / 中转。</div>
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
                      value={d.maxResults}
                      onChange={(e) => patchDraft(p.id, { maxResults: e.target.value })}
                    />
                    <span className={s.unit}>条</span>
                  </div>
                  <div className={s.hint}>默认返回多少条结果（1–20）。</div>
                </div>
              </div>

              <div className={s.actions}>
                <button
                  className={ui.btn}
                  type="button"
                  disabled={testing === p.id || saving}
                  onClick={() => void test(p)}
                >
                  {testing === p.id ? "测试中…" : "测试"}
                </button>
                <button
                  className={`${ui.btn} ${ui.btnPri}`}
                  type="button"
                  disabled={saving}
                  onClick={() => saveProviderForm(p)}
                >
                  保存
                </button>
                {result ? <span className={s.hint}>{result}</span> : null}
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
}
