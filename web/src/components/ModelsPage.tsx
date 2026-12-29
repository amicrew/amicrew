/**
 * 全局配置 › 模型 —— 接入模型提供商。
 *
 * 这一页要回答三个问题，顺序就是页面从上到下的顺序：
 *   1. 我现在接了什么？（已连接）
 *   2. 我想接的提供商在不在 pi 支持的名单里？（添加提供商）
 *   3. 都不在怎么办？（自定义端点：OpenAI 兼容 / Anthropic 兼容）
 *
 * 两条设计约束：
 *   - **密钥永不回显**。存进去之后前端拿不到、也不显示，只显示「已配置 ·
 *     来源」。输入框在保存成功后清空。
 *   - **提问的是 pi，不是我们**。每个提供商要填什么（key、账号 id、选哪种
 *     认证方式）都由 pi 的登录流程决定，服务端把问题原样交回来（`needs_input`），
 *     这里照着渲染 —— 所以 Bedrock / Vertex 这种多步的也不用写特例。
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rpc, type CustomApi, type ProviderInfo, type ProviderPrompt } from "../lib/rpc";
import { Icon } from "./Icon";
import { useApp } from "../state/store";
import s from "./models.module.css";

/** 协议的展示名（值是 pi 的 api id）。 */
const API_LABEL: Record<CustomApi, string> = {
  "openai-completions": "OpenAI 兼容",
  "anthropic-messages": "Anthropic 兼容",
};

/** 凭证来源的展示名（`AuthStatus.source`）。 */
const SOURCE_LABEL: Record<string, string> = {
  stored: "已保存的凭证",
  runtime: "运行时注入",
  environment: "环境变量",
  fallback: "兜底凭证",
  models_json_key: "models.json 里的 key",
  models_json_command: "models.json 里的命令",
};

function sourceText(p: ProviderInfo): string {
  if (!p.configured) return p.source === "stored" ? "凭证无法解析" : "未配置";
  const base = SOURCE_LABEL[p.source ?? ""] ?? p.source ?? "已配置";
  return p.sourceLabel ? `${base} · ${p.sourceLabel}` : base;
}

/** 头像字母：取名字里第一个字母数字字符。 */
function monogram(name: string): string {
  const hit = /[a-z0-9]/i.exec(name);
  return (hit?.[0] ?? "·").toUpperCase();
}

/** token 数 → 给人看的写法（1000000 → 1M，200000 → 200K）。 */
function humanTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

/**
 * 解析输入框里的 token 数。
 *   - 空 → `null`（删掉这一项，回到缺省）；
 *   - 正整数 → 写入；
 *   - 其余 → `undefined`（非法，调用方报错）。
 */
function parseLimit(raw: string): number | null | undefined {
  const text = raw.trim().replace(/[_,]/g, "");
  if (text === "") return null;
  if (!/^\d+$/.test(text)) return undefined;
  const n = Number(text);
  return n > 0 ? n : undefined;
}

/** 全局思考强度的可选项（值 → 文案）。缺省（没配置过）是「高」，所以没有「未设置」这一项。 */
const THINKING_OPTIONS: { value: string; label: string }[] = [
  { value: "off", label: "关闭" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "极高" },
];

type ProviderModel = NonNullable<ProviderInfo["models"]>[number];

/**
 * 一个模型的规格（最大输入 / 最大输出 / 收不收图）。
 *
 * 输入框里显示的是**当前生效**的值（pi 目录里的官方规格，或我们写过的覆盖）；
 * 留空保存 = 删掉覆盖、回到缺省。写下去的东西落在 `models.json` 的
 * `providers.<id>.modelOverrides.<modelId>` —— pi 把它当最上层叠加。
 *
 * 「图片」勾选框决定这个模型收不收图：内置模型按 pi 目录的缺省打勾，自定义端点
 * 一律不打勾（pi 不知道中转站背后是什么模型）。勾上保存后**下一个回合**就生效。
 */
function ModelLimitRow({
  providerId,
  model,
  onSaved,
}: {
  providerId: string;
  model: ProviderModel;
  onSaved: () => Promise<void>;
}) {
  const { toast } = useApp();
  const [contextWindow, setContextWindow] = useState(String(model.contextWindow));
  const [maxTokens, setMaxTokens] = useState(String(model.maxTokens));
  const [vision, setVision] = useState(model.vision);
  const [busy, setBusy] = useState(false);

  // 保存后父组件会重读提供商列表：值变了就把输入框同步过来。
  useEffect(() => {
    setContextWindow(String(model.contextWindow));
    setMaxTokens(String(model.maxTokens));
    setVision(model.vision);
  }, [model.contextWindow, model.maxTokens, model.vision]);

  const dirty =
    contextWindow !== String(model.contextWindow) ||
    maxTokens !== String(model.maxTokens) ||
    vision !== model.vision;

  async function save(clear: boolean): Promise<void> {
    const cw = clear ? null : parseLimit(contextWindow);
    const mt = clear ? null : parseLimit(maxTokens);
    if (cw === undefined || mt === undefined) {
      toast("上下文必须是正整数（token 数）；留空保存 = 恢复缺省", "error");
      return;
    }
    setBusy(true);
    try {
      await rpc.modelLimitsSet({
        provider: providerId,
        modelId: model.id,
        contextWindow: cw,
        maxTokens: mt,
        // 没动过勾选就不传：否则只改窗口也会顺手写一条 input 覆盖，把目录缺省钉死。
        vision: clear ? null : vision !== model.vision ? vision : undefined,
      });
      toast(clear ? `${model.name} 已恢复缺省` : `已保存 ${model.name} 的规格`);
      await onSaved();
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.mrow}>
      <div className={s.mname}>
        <span className={s.mnameText}>
          <span className={s.mnameLabel}>{model.name}</span>
          {model.overridden ? <span className={s.tag}>已自定义</span> : null}
        </span>
        <span className={s.mid}>{model.id}</span>
      </div>
      <label className={s.limitField}>
        <span>最大输入（{humanTokens(model.contextWindow)}）</span>
        <input
          className={s.numInput}
          type="text"
          inputMode="numeric"
          value={contextWindow}
          spellCheck={false}
          disabled={busy}
          onChange={(e) => setContextWindow(e.target.value)}
        />
      </label>
      <label className={s.limitField}>
        <span>最大输出（{humanTokens(model.maxTokens)}）</span>
        <input
          className={s.numInput}
          type="text"
          inputMode="numeric"
          value={maxTokens}
          spellCheck={false}
          disabled={busy}
          onChange={(e) => setMaxTokens(e.target.value)}
        />
      </label>
      <label className={s.visionField} title="这个模型收不收图片。不确定就勾上，发张图试；模型不支持会直接报错。">
        <input
          type="checkbox"
          checked={vision}
          disabled={busy}
          onChange={(e) => setVision(e.target.checked)}
        />
        <span>图片</span>
      </label>
      <div className={s.mrowActions}>
        <button
          className={s.btn}
          type="button"
          disabled={busy || !dirty}
          onClick={() => void save(false)}
        >
          保存
        </button>
        {model.overridden ? (
          <button className={s.ghost} type="button" disabled={busy} onClick={() => void save(true)}>
            恢复缺省
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** 一个提问的输入控件。 */
function PromptField({
  prompt,
  value,
  onChange,
  disabled,
}: {
  prompt: ProviderPrompt;
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
}) {
  if (prompt.type === "select") {
    return (
      <div className={s.options}>
        {(prompt.options ?? []).map((o) => (
          <label key={o.id} className={s.option}>
            <input
              type="radio"
              name={prompt.message}
              checked={value === o.id}
              disabled={disabled}
              onChange={() => onChange(o.id)}
            />
            <span>
              <span className={s.optionLabel}>{o.label}</span>
              {o.description ? <span className={s.optionDesc}>{o.description}</span> : null}
            </span>
          </label>
        ))}
      </div>
    );
  }
  return (
    <input
      className={s.input}
      type={prompt.type === "secret" ? "password" : "text"}
      value={value}
      placeholder={prompt.placeholder ?? (prompt.type === "secret" ? "••••••••••••" : "")}
      autoComplete="off"
      spellCheck={false}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

export function ModelsPage() {
  const { state, dispatch, toast } = useApp();
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");

  // ── 接入面板（选中某个提供商之后）───────────────────────────
  const [selectedId, setSelectedId] = useState<string>();
  const [answers, setAnswers] = useState<string[]>([]);
  const [prompt, setPrompt] = useState<ProviderPrompt>();
  const [notices, setNotices] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  // ── 自定义端点表单 ──────────────────────────────────────────
  const [api, setApi] = useState<CustomApi>("openai-completions");
  const [customName, setCustomName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [modelIds, setModelIds] = useState("");
  const [probing, setProbing] = useState(false);
  const [adding, setAdding] = useState(false);

  // ── 已连接的提供商：点一下展开它下面的模型 ──────────────────
  const [expandedId, setExpandedId] = useState<string>();

  const reload = useCallback(async () => {
    try {
      const [{ providers: list }, { models }, settings] = await Promise.all([
        rpc.modelProviders(),
        rpc.modelList(),
        rpc.settingsGet().catch(() => ({}) as { defaultModelAuto?: boolean }),
      ]);
      setProviders(list);
      dispatch({ type: "models/loaded", models });
      dispatch({ type: "settings/loaded", settings });
      // 同步给左栏：接上 / 删掉凭证之后，那枚「先配模型」提醒要立刻消失 / 出现
      dispatch({ type: "providers/configured", configured: list.some((p) => p.configured) });
    } catch (err) {
      toast(`读取失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  }, [dispatch, toast]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const configured = useMemo(() => providers.filter((p) => p.configured), [providers]);
  const available = useMemo(() => {
    const q = query.trim().toLowerCase();
    return providers.filter((p) => {
      if (p.configured) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q);
    });
  }, [providers, query]);

  const selected = providers.find((p) => p.id === selectedId);
  const defaultModel = state.models.find((m) => m.isDefault);

  /** 接入面板 —— 渲染在选中卡片所在那一行的下面（占满整行）。 */
  const panel = selected ? (
          <div className={`${s.panel} ${s.panelWide}`} ref={panelRef}>
            <div className={s.panelHead}>
              <span className={s.mono} data-on="1">
                {monogram(selected.name)}
              </span>
              <span className={s.panelTitle}>
                接入 {selected.name}
                {answers.length > 0 ? <span className={s.step}>第 {answers.length + 1} 步</span> : null}
              </span>
              <div className={s.sp} />
              <button className={s.ghost} type="button" onClick={close}>
                取消
              </button>
            </div>

            {selected.keyName ? (
              <form
                className={s.panelBody}
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitPrompt();
                }}
              >
                {notices.map((n) => (
                  <div key={n} className={s.notice}>
                    {n}
                  </div>
                ))}
                <label className={s.fieldLabel}>
                  {prompt?.message ?? selected.keyName}
                  <span className={s.fieldHint}>{selected.keyName}</span>
                </label>
                {prompt ? (
                  <PromptField
                    prompt={prompt}
                    value={draft}
                    onChange={setDraft}
                    disabled={busy}
                  />
                ) : (
                  <div className={s.hint}>正在读取它需要的配置…</div>
                )}
                <div className={s.panelActions}>
                  <span className={s.hint}>
                    示例模型：{selected.sampleModels.slice(0, 2).join("、") || "—"}
                  </span>
                  <div className={s.sp} />
                  <button className={s.primary} type="submit" disabled={busy || !prompt}>
                    {busy ? "保存中…" : "保存"}
                  </button>
                </div>
              </form>
            ) : (
              <div className={s.panelBody}>
                <div className={s.notice}>
                  {selected.name} 只能订阅登录（{selected.subscription ?? "OAuth"}），网页端还没有入口。
                </div>
                <div className={s.hint}>
                  想要的话先在终端里用 pi 登录一次，或者换一个有 API key 的提供商。
                </div>
              </div>
            )}
          </div>
  ) : null;

  /** 打开某个提供商的接入面板 —— 先问 pi 它要什么。 */
  async function open(provider: ProviderInfo): Promise<void> {
    setSelectedId(provider.id);
    setAnswers([]);
    setDraft("");
    setNotices([]);
    setPrompt(undefined);
    if (!provider.keyName) return; // 只能订阅登录的，面板里直接说明
    setBusy(true);
    try {
      const res = await rpc.authLogin(provider.id, []);
      if (res.status === "needs_input") {
        setPrompt(res.prompts[0]);
        setNotices(res.notices);
      }
    } catch (err) {
      toast(`读取失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  // 面板是插在网格里的一整行：选中谁就出现在谁那一行的下面。
  // 选中的卡片可能在视口外，打开后要滚过去，否则用户会以为「点了没反应」。
  useEffect(() => {
    if (!selectedId) return;
    panelRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selectedId]);

  function close(): void {
    setSelectedId(undefined);
    setAnswers([]);
    setPrompt(undefined);
    setDraft("");
    setNotices([]);
  }

  /** 提交当前这个字段；pi 还要别的就接着问。 */
  async function submitPrompt(): Promise<void> {
    if (!selected || !prompt) return;
    if (draft.trim() === "") {
      // pi 问 API key 时用的是 secret 类型；选认证方式（select）之类的另算，别报错报偏。
      toast(prompt.type === "secret" ? "API key不能为空" : "这一项不能为空", "error");
      return;
    }
    const next = [...answers, draft];
    setBusy(true);
    try {
      const res = await rpc.authLogin(selected.id, next);
      if (res.status === "needs_input") {
        setAnswers(next);
        setPrompt(res.prompts[0]);
        setNotices(res.notices);
        setDraft("");
        return;
      }
      toast(`已接入 ${selected.name}`);
      close();
      await reload();
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function remove(p: ProviderInfo): Promise<void> {
    // 内置的只删凭证（它还在名单里、变回未连接），自定义的连端点一起删 —— 动作不同，叫法统一。
    if (!window.confirm(`移除 ${p.name}？\n已经用这个提供商跑过的会话不受影响。`)) return;
    try {
      if (p.builtin) await rpc.authLogout(p.id);
      else await rpc.providerRemove(p.id);
      toast(`已移除 ${p.name}`);
      if (selectedId === p.id) close();
      await reload();
    } catch (err) {
      toast(`操作失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  async function setDefault(ref: string): Promise<void> {
    const slash = ref.indexOf("/");
    if (slash <= 0) return;
    try {
      await rpc.modelDefault(ref.slice(0, slash), ref.slice(slash + 1));
      toast("已设为默认模型");
      await reload();
    } catch (err) {
      toast(`设置失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  /** 写全局默认思考强度（settings.json 的 defaultThinkingLevel）。 */
  async function setThinking(level: string): Promise<void> {
    try {
      const settings = await rpc.settingsUpdate({ defaultThinkingLevel: level });
      dispatch({ type: "settings/loaded", settings });
      toast("已设置全局思考强度");
    } catch (err) {
      toast(`设置失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  /** 探测自定义端点的模型列表（顺带验证 URL + key）。 */
  async function probe(): Promise<void> {
    setProbing(true);
    try {
      const res = await rpc.modelProbe({ baseUrl, api, apiKey });
      if (res.models.length === 0) {
        toast("连上了，但这个端点没返回模型", "error");
        return;
      }
      setModelIds(res.models.join(", "));
      toast(`连上了，找到 ${res.models.length} 个模型`);
    } catch (err) {
      toast(`探测失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setProbing(false);
    }
  }

  async function addCustom(): Promise<void> {
    const models = modelIds
      .split(/[\n,;]+/)
      .map((m) => m.trim())
      .filter(Boolean);
    const id = customName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!id) {
      toast("先填一个名字（会当成它的标识）", "error");
      return;
    }
    setAdding(true);
    try {
      const res = await rpc.providerAdd({
        id,
        name: customName.trim() || id,
        baseUrl,
        api,
        models,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      toast(res.provider.configured ? `已接入 ${res.provider.name}` : `已添加 ${res.provider.name}，还差一个 key`);
      setCustomName("");
      setBaseUrl("");
      setApiKey("");
      setModelIds("");
      await reload();
    } catch (err) {
      toast(`添加失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setAdding(false);
    }
  }

  if (loading) {
    return (
      <>
        <h2>模型</h2>
        <div className={s.sub}>加载中…</div>
      </>
    );
  }

  return (
    <>
      <h2>模型</h2>
      <div className={s.sub}>配置模型提供商，所有Bot都能用。</div>

      {/* ── 已连接 ───────────────────────────────────────────── */}
      {configured.length > 0 ? (
        <section className={s.block}>
          <div className={s.blockHead}>
            <h3>已连接</h3>
            <span className={s.count}>{configured.length}</span>
          </div>
          <div className={s.card}>
            {configured.map((p) => (
              <div key={p.id}>
                <div className={s.row}>
                  <button
                    className={s.rowToggle}
                    type="button"
                    aria-expanded={expandedId === p.id}
                    onClick={() => setExpandedId(expandedId === p.id ? undefined : p.id)}
                  >
                    <span className={s.mono} data-on="1">
                      {monogram(p.name)}
                    </span>
                    <span className={s.rowMain}>
                      <span className={s.rowName}>
                        {p.name}
                        {p.builtin ? null : <span className={s.tag}>自定义</span>}
                        {p.credentialType === "oauth" ? <span className={s.tag}>订阅</span> : null}
                      </span>
                      <span className={s.rowMeta}>
                        <code>{p.id}</code> · {sourceText(p)} · {p.modelCount} 个模型
                      </span>
                    </span>
                    <Icon
                      name={expandedId === p.id ? "chevronDown" : "chevronRight"}
                      size={18}
                      stroke={2.2}
                      className={s.chev}
                    />
                  </button>
                  <button className={s.ghost} type="button" onClick={() => void remove(p)}>
                    移除
                  </button>
                </div>
                {expandedId === p.id ? (
                  <div className={s.models}>
                    <div className={s.modelsHead}>
                      <span>{p.name} 的模型</span>
                      <span className={s.hint}>
                        系统内查不到的按最大输入 1M、最大输出 128K。
                      </span>
                    </div>
                    <div className={s.modelsList}>
                      {(p.models ?? []).map((m) => (
                        <ModelLimitRow key={m.id} providerId={p.id} model={m} onSaved={reload} />
                      ))}
                      {(p.models ?? []).length === 0 ? (
                        <div className={s.hint}>这个提供商下面没有模型。</div>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            ))}
            <div className={s.defaultRow}>
              <label htmlFor="default-model">默认模型</label>
              {state.settings.defaultModelAuto ? (
                <span className={s.autoTag} title="还没手动选过，系统先挑了第一个可用模型">
                  自动选择
                </span>
              ) : null}
              <select
                id="default-model"
                className={s.select}
                value={defaultModel ? `${defaultModel.provider}/${defaultModel.id}` : ""}
                onChange={(e) => void setDefault(e.target.value)}
              >
                <option value="" disabled>
                  选一个模型
                </option>
                {configured.map((p) => (
                  <optgroup key={p.id} label={p.name}>
                    {(p.models ?? []).map((m) => (
                      <option key={m.id} value={`${p.id}/${m.id}`}>
                        {m.name}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <label htmlFor="default-thinking">思考强度</label>
              <select
                id="default-thinking"
                className={`${s.select} ${s.selectNarrow}`}
                value={state.settings.defaultThinkingLevel ?? ""}
                onChange={(e) => void setThinking(e.target.value)}
              >
                {THINKING_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
                {/* settings.json 里手改过的档位（pi 还有 minimal / max）—— 不补这一项会显示成空白。 */}
                {state.settings.defaultThinkingLevel &&
                !THINKING_OPTIONS.some((o) => o.value === state.settings.defaultThinkingLevel) ? (
                  <option value={state.settings.defaultThinkingLevel}>
                    {state.settings.defaultThinkingLevel}
                  </option>
                ) : null}
              </select>
            </div>
          </div>
        </section>
      ) : (
        <div className={s.empty}>
          <div className={s.emptyTitle}>还没有接入任何模型</div>
          <div className={s.emptyText}>
            从下面选一个提供商，填入 API key 就能开始对话。没有你用的那家？拉到最下面填自定义端点。
          </div>
        </div>
      )}

      {/* ── 添加提供商 ─────────────────────────────────────────── */}
      <section className={s.block}>
        <div className={s.blockHead}>
          <h3>添加提供商</h3>
          <span className={s.count}>{available.length}</span>
          <div className={s.sp} />
          <input
            className={s.search}
            type="text"
            value={query}
            placeholder="搜索提供商…"
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {available.length === 0 ? (
          <div className={s.hint}>
            {query.trim() ? `没有匹配「${query}」的提供商 —— 用下面的自定义端点接入。` : "pi 支持的提供商都已经接上了。"}
          </div>
        ) : (
          <div className={s.grid}>
            {available.map((p) => (
              <Fragment key={p.id}>
                <button
                  className={p.id === selectedId ? `${s.tile} ${s.tileOn}` : s.tile}
                  type="button"
                  onClick={() => void open(p)}
                >
                  <span className={s.mono}>{monogram(p.name)}</span>
                  <span className={s.tileName}>{p.name}</span>
                  <span className={s.tileMeta}>
                    {p.modelCount} 个模型
                    {p.keyName ? null : " · 仅订阅登录"}
                  </span>
                </button>
                {selected?.id === p.id ? panel : null}
              </Fragment>
            ))}
          </div>
        )}

      </section>

      {/* ── 自定义端点 ─────────────────────────────────────────── */}
      <section className={s.block}>
        <div className={s.blockHead}>
          <h3>自定义端点</h3>
          <span className={s.headNote}>名单里没有你的提供商时用这个</span>
        </div>
        <div className={s.card}>
          <div className={s.form}>
            <div className={s.frow}>
              <label>协议</label>
              <div className={s.fld}>
                <div className={s.kindRow}>
                  {(Object.keys(API_LABEL) as CustomApi[]).map((key) => (
                    <label key={key} className={s.radio}>
                      <input
                        type="radio"
                        checked={api === key}
                        onChange={() => setApi(key)}
                      />
                      <span>{API_LABEL[key]}</span>
                    </label>
                  ))}
                </div>
                <div className={s.hint}>
                  {api === "openai-completions"
                    ? "大多数自建 / 中转服务都是这个：请求发到 {Base URL}/chat/completions。"
                    : "Anthropic 协议：请求发到 {Base URL}/v1/messages，key 走 x-api-key。"}
                </div>
              </div>
            </div>
            <div className={s.frow}>
              <label>名字</label>
              <div className={s.fld}>
                <input
                  className={s.input}
                  type="text"
                  value={customName}
                  placeholder="My vLLM"
                  onChange={(e) => setCustomName(e.target.value)}
                />
                <div className={s.hint}>同时会当成它的标识（provider id），只能用小写字母、数字、点、连字符。</div>
              </div>
            </div>
            <div className={s.frow}>
              <label>Base URL</label>
              <div className={s.fld}>
                <input
                  className={s.input}
                  type="text"
                  value={baseUrl}
                  placeholder={
                    api === "openai-completions"
                      ? "https://api.example.com/v1"
                      : "https://api.example.com"
                  }
                  spellCheck={false}
                  onChange={(e) => setBaseUrl(e.target.value)}
                />
              </div>
            </div>
            <div className={s.frow}>
              <label>API Key</label>
              <div className={s.fld}>
                <input
                  className={s.input}
                  type="password"
                  value={apiKey}
                  placeholder="••••••••••••"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setApiKey(e.target.value)}
                />
              </div>
            </div>
            <div className={s.frow}>
              <label>模型</label>
              <div className={s.fld}>
                <div className={s.inlineRow}>
                  <input
                    className={s.input}
                    type="text"
                    value={modelIds}
                    placeholder="gpt-4o, gpt-4o-mini"
                    spellCheck={false}
                    onChange={(e) => setModelIds(e.target.value)}
                  />
                  <button
                    className={s.btn}
                    type="button"
                    disabled={probing || !baseUrl.trim() || !apiKey.trim()}
                    onClick={() => void probe()}
                  >
                    {probing ? "探测中…" : "获取列表"}
                  </button>
                </div>
                <div className={s.hint}>
                  多个用逗号隔开。「获取列表」会去问端点要模型清单，顺便验证 URL 和 key 能不能用。
                </div>
              </div>
            </div>
            <div className={s.formActions}>
              <button
                className={s.primary}
                type="button"
                disabled={adding || !baseUrl.trim() || !modelIds.trim()}
                onClick={() => void addCustom()}
              >
                {adding ? "添加中…" : "添加"}
              </button>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
