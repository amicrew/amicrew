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
        setRatioDraft(String(res.config.keepRatio));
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
      setRatioDraft(String(res.config.keepRatio));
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
        每次请求前把「已结束的轮」压成「你说了什么 → 它最后回了什么」，工具调用、思考、中途过程一律不进上下文；
        攒到触发预算就整批换成一段摘要。在飞的那一轮永远原样发。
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
              <div className={s.hint}>
                已结束的轮折叠后超过这个量，就按比例切一段换成摘要。
                {config.budgetTokens > 0 ? ` 当前 ${humanize(config.budgetTokens)}` : " 0 = 不设上限"}
              </div>
            </div>
          </div>

          <div className={s.frow}>
            <label>保留比例</label>
            <div className={s.fld}>
              <input
                type="number"
                min={0.05}
                max={0.95}
                step={0.05}
                value={ratioDraft}
                onChange={(e) => setRatioDraft(e.target.value)}
                onBlur={() => {
                  if (ratioDraft === String(config.keepRatio)) return;
                  void save({ keepRatio: Number(ratioDraft) });
                }}
              />
              <div className={s.hint}>
                切点留在预算的 {Math.round(config.keepRatio * 100)}% 处：多出来的{" "}
                {100 - Math.round(config.keepRatio * 100)}% 被摘要。数值越小、摘得越狠。
              </div>
            </div>
          </div>

          <div className={s.frow}>
            <label>摘要长度</label>
            <div className={s.fld}>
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
              <div className={s.hint}>
                一次摘要的目标长度，{humanize(config.summaryMaxTokens)}。只写进提示词，
                超了不截断（生成上限给 2 倍）。
              </div>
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
              <div className={s.hint}>
                用什么模型写摘要。默认跟随该次请求的模型；配个便宜模型可以省一笔。
              </div>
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
              <div className={s.hint}>
                写摘要时的思考强度，默认「低」。摘要只按提示词写正文，不需要推理；
                档位越高越慢，thinking 还会占掉生成额度。
              </div>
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
          <textarea
            style={{ width: "100%", minHeight: 220, fontFamily: "var(--mono, monospace)", fontSize: 12.5 }}
            value={config.summaryPrompt}
            spellCheck={false}
            onChange={(e) => setConfig({ ...config, summaryPrompt: e.target.value })}
          />
          <div className={s.hint}>改提示词只影响之后的摘要（历史不会重摘）</div>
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
