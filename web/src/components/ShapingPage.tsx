/**
 * 系统配置 › 消息塑形。
 *
 * 全局一份（`~/.amicrew/settings.json` 的 `shaping` 段）：塑形是整个进程的请求改写，
 * 按 Bot 分叉只会让 `bot.json` 变复杂。
 *
 * 两个 token 数都是**估算**（引擎自己量，拿不到 provider 的 usage），
 * 所以页面上的字数换算也只用 `× 4/3` 这个近似 —— 预算是软约束，
 * 不需要和引擎算到同一 bit。
 */
import { useEffect, useState } from "react";
import { rpc, type ShapingConfig } from "../lib/rpc";
import { useApp } from "../state/store";
import s from "./config.module.css";
import ui from "./chat.module.css";

/** 「约多少字」——给预算一个直觉锚点，不是精确换算。 */
function humanize(tokens: number, perToken = 4 / 3): string {
  const chars = Math.round(tokens * perToken);
  if (chars >= 10000) return `≈ ${(chars / 10000).toFixed(1)} 万字`;
  return `≈ ${chars.toLocaleString()} 字`;
}

/** 存储是 0–1 的比例，页面上按百分比读写。 */
function toPercent(ratio: number): string {
  return String(Math.round(ratio * 100));
}

export function ShapingPage() {
  const { state, toast } = useApp();
  const [config, setConfig] = useState<ShapingConfig>();
  const [defaults, setDefaults] = useState<ShapingConfig>();
  const [saving, setSaving] = useState(false);
  // 数字用字符串存：输入中途的 "2" / "0." 不该被立刻改写成别的值
  const [budgetDraft, setBudgetDraft] = useState("");
  const [ratioDraft, setRatioDraft] = useState("");
  const [maxDraft, setMaxDraft] = useState("");

  useEffect(() => {
    let alive = true;
    void rpc
      .shapingGet()
      .then((res) => {
        if (!alive) return;
        setConfig(res.config);
        setDefaults(res.defaults);
        setBudgetDraft(String(res.config.budgetTokens));
        setRatioDraft(toPercent(res.config.keepRatio));
        setMaxDraft(String(res.config.summaryMaxTokens));
      })
      .catch((err) => {
        toast(`读取失败：${err instanceof Error ? err.message : String(err)}`, "error");
      });
    return () => {
      alive = false;
    };
  }, [toast]);

  const usableModels = state.models.filter((m) => m.enabled);

  async function save(patch: Partial<ShapingConfig>): Promise<void> {
    setSaving(true);
    try {
      const res = await rpc.shapingUpdate(patch);
      setConfig(res.config);
      setBudgetDraft(String(res.config.budgetTokens));
      setRatioDraft(toPercent(res.config.keepRatio));
      setMaxDraft(String(res.config.summaryMaxTokens));
      toast("已保存，下次请求生效");
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setSaving(false);
    }
  }

  if (!config) {
    return (
      <>
        <h2>消息塑形</h2>
        <div className={s.sub}>加载中…</div>
      </>
    );
  }

  return (
    <>
      <h2>消息塑形</h2>
      <div className={s.sub}>
        每次请求前把「已结束的会话轮」塑形成「你说了什么 → Bot最后回了什么」，工具调用、思考、中途过程一律不进上下文，超出塑形预算的对话压缩成一段摘要。
      </div>

      <div className={s.card}>
        <div className={s.sech}>
          <h3>开关</h3>
          <div className={s.sp} />
          <label className={s.check}>
            <input
              type="checkbox"
              checked={config.enabled}
              disabled={saving}
              onChange={(e) => void save({ enabled: e.target.checked })}
            />
            {config.enabled ? "启用中" : "已关闭"}
          </label>
        </div>
        <div className={s.pad}>
          <div className={s.frow}>
            <label>触发预算</label>
            <div className={s.fld}>
              <div className={s.numRow}>
                <input
                  type="number"
                  min={0}
                  step={1000}
                  value={budgetDraft}
                  onChange={(e) => setBudgetDraft(e.target.value)}
                  onBlur={() => {
                    if (budgetDraft === String(config.budgetTokens)) return;
                    void save({ budgetTokens: Number(budgetDraft) });
                  }}
                />
                <span className={s.unit}>token</span>
              </div>
              <div className={s.hint}>
                已结束的轮折叠后超过这个量，就按比例切一段换成摘要。
                {config.budgetTokens > 0 ? ` 当前 ${humanize(config.budgetTokens)}` : " 0 = 不设上限"}
              </div>
            </div>
          </div>

          <div className={s.frow}>
            <label>保留比例</label>
            <div className={s.fld}>
              <div className={s.numRow}>
                <input
                  type="number"
                  min={5}
                  max={95}
                  step={5}
                  value={ratioDraft}
                  onChange={(e) => setRatioDraft(e.target.value)}
                  onBlur={() => {
                    if (ratioDraft === toPercent(config.keepRatio)) return;
                    const n = Number(ratioDraft);
                    // 服务端只认 (0,1) 的比例，报错文案是按比例写的；这里先拦一道，提示才说的是人话
                    if (!Number.isFinite(n) || n <= 0 || n >= 100) {
                      toast("保留比例需大于 0%、小于 100%", "error");
                      setRatioDraft(toPercent(config.keepRatio));
                      return;
                    }
                    void save({ keepRatio: n / 100 });
                  }}
                />
                <span className={s.unit}>%</span>
              </div>
              <div className={s.hint}>触发预算后保留的比例，超出的部分被摘要</div>
            </div>
          </div>

          <div className={s.frow}>
            <label>摘要长度</label>
            <div className={s.fld}>
              <div className={s.numRow}>
                <input
                  type="number"
                  min={200}
                  step={200}
                  value={maxDraft}
                  onChange={(e) => setMaxDraft(e.target.value)}
                  onBlur={() => {
                    if (maxDraft === String(config.summaryMaxTokens)) return;
                    void save({ summaryMaxTokens: Number(maxDraft) });
                  }}
                />
                <span className={s.unit}>token</span>
              </div>
              <div className={s.hint}>一次摘要的目标长度，{humanize(config.summaryMaxTokens)}。</div>
            </div>
          </div>

          <div className={s.frow}>
            <label>摘要模型</label>
            <div className={s.fld}>
              <select
                value={config.summaryModel}
                disabled={saving}
                onChange={(e) => void save({ summaryModel: e.target.value })}
              >
                <option value="">跟随 Bot 模型</option>
                {usableModels.map((m) => (
                  <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                    {m.name}（{m.provider}）
                  </option>
                ))}
              </select>
              <div className={s.hint}>用什么模型写摘要。默认跟随该次请求的模型。</div>
            </div>
          </div>

          <div className={s.frow}>
            <label>思考强度</label>
            <div className={s.fld}>
              <select
                value={config.summaryThinking}
                disabled={saving}
                onChange={(e) =>
                  void save({ summaryThinking: e.target.value as ShapingConfig["summaryThinking"] })
                }
              >
                <option value="low">低</option>
                <option value="medium">中</option>
                <option value="high">高</option>
              </select>
              <div className={s.hint}>写摘要时的思考强度，默认「低」。</div>
            </div>
          </div>
        </div>
      </div>

      <div className={`${s.card} ${s.cardSec}`}>
        <div className={s.sech}>
          <h3>摘要提示词</h3>
          <div className={s.sp} />
          <button
            className={ui.btn}
            type="button"
            disabled={saving || !defaults}
            onClick={() => {
              if (!defaults) return;
              setConfig({ ...config, summaryPrompt: defaults.summaryPrompt });
              void save({ summaryPrompt: defaults.summaryPrompt });
            }}
          >
            恢复默认
          </button>
        </div>
        <div className={s.pad}>
          <div className={s.fld}>
            <textarea
              value={config.summaryPrompt}
              spellCheck={false}
              style={{ minHeight: 220, fontFamily: "var(--mono, monospace)", fontSize: 12.5 }}
              onChange={(e) => setConfig({ ...config, summaryPrompt: e.target.value })}
            />
          </div>
          <div className={s.sech} style={{ borderTop: "1px solid var(--line)", borderBottom: "none", background: "none" }}>
            <div className={s.sp} />
            <button
              className={`${ui.btn} ${ui.btnPri}`}
              type="button"
              disabled={saving}
              onClick={() => void save({ summaryPrompt: config.summaryPrompt })}
            >
              {saving ? "保存中…" : "保存提示词"}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
