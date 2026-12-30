/**
 * 全局配置 › 模型 —— 接入模型提供商。
 *
 * 页面从上到下按「用得频率」排：
 *   1. 默认模型（每次对话都触及）；
 *   2. 已连接（我现在接了什么，每个提供商选了哪几个模型）；
 *   3. 添加提供商（想接的提供商在不在 pi 的支持名单里）；
 *   4. 自定义端点（都不在怎么办）。
 *
 * 两条设计约束：
 *   - **密钥永不回显**。存进去之后前端拿不到、也不显示，只显示「已配置 ·
 *     来源」。输入框在保存成功后清空。
 *   - **提问的是 pi，不是我们**。每个提供商要填什么（key、账号 id、选哪种
 *     认证方式）都由 pi 的登录流程决定，服务端把问题原样交回来（`needs_input`），
 *     这里照着渲染 —— 所以 Bedrock / Vertex 这种多步的也不用写特例。
 *
 * 「选哪些模型可用」全页收敛到一个弹窗（`ModelPickerDialog`）：展开区只列**已选**
 * 的模型（3–5 条），全量清单在弹窗里。
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  rpc,
  type CustomApi,
  type ImportScanSource,
  type ModelInfo,
  type ProbeModel,
  type ProviderInfo,
  type ProviderPrompt,
} from "../lib/rpc";
import {
  buildProviderCards,
  findCardByProvider,
  initialVariant,
  optionTarget,
  selectProviderCards,
  visibleGroups,
  type ProviderCard,
} from "../lib/providerCards";
import { Icon } from "./Icon";
import { ModelPickerDialog, type PickerModel } from "./ModelPickerDialog";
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

/** 导入卡行摘要：单项显示「label · detail」，多项全列名称（未带 key 的直接标出来，完整 detail 见悬停）。 */
function importSummary(s: ImportScanSource): string {
  if (s.items.length === 0) return "";
  if (s.items.length === 1) {
    const it = s.items[0]!;
    return it.detail ? `${it.label} · ${it.detail}` : it.label;
  }
  return s.items
    .map((i) => (i.detail.includes("未带 key") ? `${i.label}（未带 key）` : i.label))
    .join("、");
}

function importDetailTitle(s: ImportScanSource): string {
  return s.items
    .map((i) => (i.detail ? `${i.label}（${i.detail}）` : i.label))
    .join("\n");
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
 * 一个已选模型的规格行：最大输入 / 最大输出 / 收不收图。
 *
 * **修改即保存**（失焦或切换勾选时提交），没有保存按钮；提交失败回滚原值并提示原因。
 *
 * 输入框里显示的是**当前生效**的值（pi 目录里的官方规格，或我们写过的覆盖）；
 * 留空 = 删掉覆盖、回到缺省。写下去的东西落在 `models.json` 的
 * `providers.<id>.modelOverrides.<modelId>` —— pi 把它当最上层叠加。
 */
function ModelLimitRow({
  providerId,
  model,
  onSaved,
  onRemove,
}: {
  providerId: string;
  model: ProviderModel;
  onSaved: () => Promise<void>;
  onRemove: () => void;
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

  const rollback = (): void => {
    setContextWindow(String(model.contextWindow));
    setMaxTokens(String(model.maxTokens));
    setVision(model.vision);
  };

  async function save(patch: {
    contextWindow?: number | null;
    maxTokens?: number | null;
    vision?: boolean;
  }): Promise<void> {
    setBusy(true);
    try {
      await rpc.modelLimitsSet({ provider: providerId, modelId: model.id, ...patch });
      await onSaved();
    } catch (err) {
      rollback();
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  /** 数字框失焦：变了才提交（空 = 回到缺省）。 */
  function commitLimits(): void {
    if (busy) return;
    const cwRaw = contextWindow.trim() === "" ? null : parseLimit(contextWindow);
    const mtRaw = maxTokens.trim() === "" ? null : parseLimit(maxTokens);
    if (cwRaw === undefined || mtRaw === undefined) {
      rollback();
      toast("上下文长度必须为正整数（token 数）；留空表示恢复缺省值。", "error");
      return;
    }
    const cwChanged = cwRaw !== model.contextWindow;
    const mtChanged = mtRaw !== model.maxTokens;
    if (!cwChanged && !mtChanged) return;
    // 只提交变了的那一项：另一项传 undefined = 不动（不写多余的覆盖）。
    void save({
      ...(cwChanged ? { contextWindow: cwRaw } : {}),
      ...(mtChanged ? { maxTokens: mtRaw } : {}),
    });
  }

  function toggleVision(next: boolean): void {
    setVision(next);
    if (busy) return;
    void save({ vision: next });
  }

  return (
    <div className={s.mrow}>
      <div className={s.mname}>
        <span className={s.mnameText}>
          <span className={s.mnameLabel}>{model.name}</span>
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
          onBlur={commitLimits}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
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
          onBlur={commitLimits}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
        />
      </label>
      <label
        className={s.visionField}
        title="该模型是否支持图片输入。内置模型按官方规格自动设置，自定义端点需手动开启；模型不支持时发送图片会返回错误。"
      >
        <input
          type="checkbox"
          checked={vision}
          disabled={busy}
          onChange={(e) => toggleVision(e.target.checked)}
        />
        <span>图片</span>
      </label>
      <button className={s.ghost} type="button" onClick={onRemove}>
        移除
      </button>
    </div>
  );
}

/**
 * 默认模型选择器 —— 带搜索的下拉。
 *
 * 不用原生 `<select>`：接了 OpenRouter 之后模型有 400 多个，一个长 select 根本翻不动。
 */
function DefaultModelPicker({
  providers,
  current,
  onPick,
}: {
  providers: ProviderInfo[];
  current?: ModelInfo;
  onPick: (providerId: string, modelId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const q = query.trim().toLowerCase();
  const groups = providers
    .map((p) => ({
      provider: p,
      models: (p.models ?? [])
        .filter((m) => m.enabled)
        .filter(
          (m) => !q || `${m.name} ${m.id} ${p.id} ${p.name}`.toLowerCase().includes(q),
        ),
    }))
    .filter((g) => g.models.length > 0);

  const total = providers.reduce(
    (n, p) => n + (p.models ?? []).filter((m) => m.enabled).length,
    0,
  );

  return (
    <div className={s.pickerBox} ref={boxRef}>
      <button
        id="default-model"
        type="button"
        className={`${s.select} ${s.selectWide} ${s.pickerBtn}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          setOpen((v) => !v);
          setQuery("");
        }}
      >
        <span className={s.pickerLabel}>{current?.name ?? "选一个模型"}</span>
        <Icon name="chevronDown" size={12} stroke={3} className={s.chev} />
      </button>

      {open ? (
        <div className={s.pickerPop} role="listbox" aria-label="选择默认模型">
          <div className={s.pickerSearch}>
            <input
              type="text"
              value={query}
              placeholder={`搜索 ${total} 个模型…`}
              spellCheck={false}
              autoFocus
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className={s.pickerList}>
            {groups.length === 0 ? (
              <div className={s.hint} style={{ padding: "16px 14px" }}>
                没有匹配的模型。
              </div>
            ) : (
              groups.map(({ provider, models }) => (
                <div key={provider.id}>
                  <div className={s.pickerGroup}>{provider.name}</div>
                  {models.map((m) => {
                    const on = current?.provider === provider.id && current?.id === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        className={on ? `${s.pickerRow} ${s.pickerRowOn}` : s.pickerRow}
                        onClick={() => {
                          setOpen(false);
                          onPick(provider.id, m.id);
                        }}
                      >
                        <span className={s.pickerName}>{m.name}</span>
                        <span className={s.pickerId}>{m.id}</span>
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}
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
  const [chosenModels, setChosenModels] = useState<string[]>([]);
  const [probedModels, setProbedModels] = useState<ProbeModel[]>([]);
  const [manualModel, setManualModel] = useState("");
  const [probeError, setProbeError] = useState("");
  const [probing, setProbing] = useState(false);
  const [adding, setAdding] = useState(false);

  // ── 首次安装：本机已有模型配置检测（已连接非空时不扫也不显示）──
  const [importSources, setImportSources] = useState<ImportScanSource[]>();
  const [importChecked, setImportChecked] = useState<Record<string, boolean>>({});
  // 「稍后再说」只隐藏本次页面会话，不写盘
  const [importDismissed, setImportDismissed] = useState(false);
  const [importing, setImporting] = useState(false);
  const importScanTriedRef = useRef(false);

  // ── 添加提供商：常用 / 更多折叠、合并卡内变体切换 ──────────
  const [moreOpen, setMoreOpen] = useState(false);
  const [variantDims, setVariantDims] = useState<Record<string, string>>({});

  // ── 已连接的提供商：点一下展开它下面的已选模型 ──────────────
  const [expandedId, setExpandedId] = useState<string>();
  // 展开区里已选模型的筛选词（一次选了 400 个模型时靠它定位）
  const [modelFilter, setModelFilter] = useState("");
  const modelsListRef = useRef<HTMLDivElement>(null);
  // 规格保存会 reload() 重渲染 —— 先记下滚动位置，渲染完恢复，否则长列表里一改值就跳走。
  const scrollTopRef = useRef(0);

  // ── 模型选择弹窗（已连接 / 自定义端点共用）──────────────────
  const [picker, setPicker] = useState<
    | { kind: "connected"; providerId: string; loading: boolean; error: string; probed?: ProbeModel[] }
    | { kind: "custom"; models: ProbeModel[] }
    | undefined
  >();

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

  useEffect(() => {
    const el = modelsListRef.current;
    if (el) el.scrollTop = scrollTopRef.current;
  });

  const configured = useMemo(() => providers.filter((p) => p.configured), [providers]);

  // 初次读完 providers 且已连接为空时扫一次本机配置（纯本地文件读取，不联网）。
  useEffect(() => {
    if (loading || importDismissed || importScanTriedRef.current) return;
    if (configured.length > 0) return;
    importScanTriedRef.current = true;
    let alive = true;
    rpc
      .modelImportScan()
      .then(({ sources }) => {
        if (!alive) return;
        setImportSources(sources);
        const init: Record<string, boolean> = {};
        for (const s of sources) init[s.id] = s.importable;
        setImportChecked(init);
      })
      .catch(() => {
        // 扫描失败静默处理：不打断手动配置流程。
        importScanTriedRef.current = false;
      });
    return () => {
      alive = false;
    };
  }, [loading, importDismissed, configured.length]);

  // 只列本地 API key 来源（订阅 OAuth 不返回、不显示）；干净机器或只有订阅的机器不显示卡片。
  const showImportCard =
    !loading &&
    !importDismissed &&
    configured.length === 0 &&
    (importSources?.length ?? 0) > 0;

  const importCheckedCount = useMemo(
    () => (importSources ?? []).filter((s) => s.importable && importChecked[s.id]).length,
    [importSources, importChecked],
  );

  async function runImport(): Promise<void> {
    if (!importSources || importing) return;
    const sourceIds = importSources.filter((s) => s.importable && importChecked[s.id]).map((s) => s.id);
    if (sourceIds.length === 0) return;
    setImporting(true);
    try {
      const { results } = await rpc.modelImportApply(sourceIds);
      const importedLabels = [...new Set(results.flatMap((r) => r.imported))];
      const importedFrom = results.filter((r) => r.imported.length > 0).map((r) => r.name);
      const skipped = results.flatMap((r) => r.skipped);
      const existCount = skipped.filter((x) => x.endsWith("（已存在）")).length;
      const skippedOther = skipped.filter((x) => !x.endsWith("（已存在）"));

      // 口径统一：「N 项」数导入项，括号里列出导入来源；已存在与其它跳过原因分开说清。
      const parts: string[] = [];
      if (importedLabels.length > 0) {
        const names =
          importedLabels.slice(0, 5).join("、") + (importedLabels.length > 5 ? " 等" : "");
        parts.push(`已导入 ${importedLabels.length} 项（${importedFrom.join("、")}）：${names}`);
      } else {
        parts.push("没有导入新的模型凭证");
      }
      if (existCount > 0) parts.push(`跳过 ${existCount} 项（已存在）`);
      if (skippedOther.length > 0) {
        parts.push(`未导入 ${skippedOther.length} 项（${skippedOther.join("；")}）`);
      }

      await reload();
      setImportDismissed(true);
      toast(parts.join("；"), importedLabels.length === 0 && skipped.length > 0 ? "error" : "info");
    } catch (err) {
      toast(`导入失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setImporting(false);
    }
  }
  const allCards = useMemo(() => buildProviderCards(providers), [providers]);
  const { common: commonCards, more: moreCards, searchResults, total: cardCount } = useMemo(
    () => selectProviderCards(allCards, query),
    [allCards, query],
  );

  const selected = providers.find((p) => p.id === selectedId);
  const selectedCard = findCardByProvider(allCards, selectedId);
  const defaultModel = state.models.find((m) => m.isDefault);

  /** 展开区里按筛选词过滤已选模型（没输入就是全部）。 */
  function filteredModels(p: ProviderInfo): ProviderModel[] {
    const enabled = (p.models ?? []).filter((m) => m.enabled);
    const q = modelFilter.trim().toLowerCase();
    if (!q) return enabled;
    return enabled.filter(
      (m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
    );
  }

  /** 接入面板 —— 渲染在选中卡片所在那一行的下面（占满整行）。 */
  const panel = selected ? (
    <div className={`${s.panel} ${s.panelWide}`} ref={panelRef}>
      <div className={s.panelHead}>
        <span className={s.mono} data-on="1">
          {monogram(selectedCard?.title ?? selected.name)}
        </span>
        <span className={s.panelTitle}>
          接入 {selectedCard?.title ?? selected.name}
          {answers.length > 0 ? <span className={s.step}>第 {answers.length + 1} 步</span> : null}
        </span>
        <div className={s.sp} />
        <button className={s.ghost} type="button" onClick={close}>
          取消
        </button>
      </div>

      {selectedCard?.merged ? (
        <div className={s.variantBox}>
          {visibleGroups(selectedCard, variantDims).map((g) => (
            <div key={g.key} className={s.variantRow}>
              <span className={s.variantLabel}>{g.label}</span>
              <div className={s.variantOptions}>
                {g.options.map((o) => {
                  const target = optionTarget(selectedCard, variantDims, g.key, o.value);
                  const isConfigured = target.variant
                    ? !!providers.find((x) => x.id === target.variant!.providerId)?.configured
                    : false;
                  const disabled = busy || !target.variant || isConfigured;
                  return (
                    <label
                      key={o.value}
                      className={disabled && isConfigured ? `${s.radio} ${s.radioDisabled}` : s.radio}
                    >
                      <input
                        type="radio"
                        name={`variant-${g.key}`}
                        checked={variantDims[g.key] === o.value}
                        disabled={disabled}
                        onChange={() => {
                          if (target.variant) switchVariant(target.dims, target.variant.providerId);
                        }}
                      />
                      <span>{isConfigured ? `${o.label}（已连接）` : o.label}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : null}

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
            <PromptField prompt={prompt} value={draft} onChange={setDraft} disabled={busy} />
          ) : (
            <div className={s.hint}>正在读取所需配置…</div>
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
            {selected.name} 仅支持订阅登录（{selected.subscription ?? "OAuth"}），当前网页端未提供入口。
          </div>
          <div className={s.hint}>
            请先在终端中通过 pi 完成登录，或改用支持 API key 的提供商。
          </div>
        </div>
      )}
    </div>
  ) : null;

  /** 点击卡片：合并卡先落到默认未接入变体，再打开接入面板。 */
  function openCard(card: ProviderCard<ProviderInfo>): void {
    if (card.merged) {
      const init = initialVariant(card);
      setVariantDims(init.dims);
      void open(init.provider);
    } else {
      const p = card.availableProviders[0];
      if (!p) return;
      setVariantDims(card.defaultDims);
      void open(p);
    }
  }

  /** 面板内切换变体：重置已答问题，按新变体的 provider id 重新问 pi。 */
  function switchVariant(nextDims: Record<string, string>, providerId: string): void {
    setVariantDims(nextDims);
    if (providerId === selectedId) return;
    const target = providers.find((x) => x.id === providerId);
    if (target) void open(target);
  }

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

  /** 一组卡片网格：面板插在选中卡片所在网格里（跨整行，紧跟选中卡那行之后）。 */
  function renderGrid(cards: ProviderCard<ProviderInfo>[]) {
    const showPanel = !!selected && cards.some((c) => c.key === selectedCard?.key);
    return (
      <div className={s.grid}>
        {cards.map((card) => {
          const isOn = !!selected && selectedCard?.key === card.key;
          const onlySub = card.availableProviders.every((p) => !p.keyName);
          return (
            <Fragment key={card.key}>
              <button
                className={isOn ? `${s.tile} ${s.tileOn}` : s.tile}
                type="button"
                onClick={() => openCard(card)}
              >
                <span className={s.mono}>{monogram(card.title)}</span>
                <span className={s.tileText}>
                  <span className={s.tileName}>{card.title}</span>
                  {card.subtitle ? <span className={s.tileSub}>{card.subtitle}</span> : null}
                  <span className={s.tileMeta}>
                    {card.modelCount} 个模型
                    {onlySub ? " · 仅订阅登录" : ""}
                  </span>
                </span>
              </button>
              {isOn && showPanel ? panel : null}
            </Fragment>
          );
        })}
      </div>
    );
  }

  /** 提交当前这个字段；pi 还要别的就接着问。 */
  async function submitPrompt(): Promise<void> {
    if (!selected || !prompt) return;
    if (draft.trim() === "") {
      // pi 问 API key 时用的是 secret 类型；选认证方式（select）之类的另算，别报错报偏。
      toast(prompt.type === "secret" ? "API key 不能为空" : "该项不能为空", "error");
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
      const res = p.builtin ? await rpc.authLogout(p.id) : await rpc.providerRemove(p.id);
      toast(`已移除 ${p.name}`);
      if (res.defaultChangedTo) toast(`默认模型已切换为 ${res.defaultChangedTo}`);
      if (selectedId === p.id) close();
      if (expandedId === p.id) setExpandedId(undefined);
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

  /** 重选某个提供商已启用的模型（弹窗点「确认」后调用，直接落盘）。 */
  async function applyEnabled(providerId: string, modelIds: string[]): Promise<void> {
    setPicker(undefined);
    try {
      const res = await rpc.modelEnableSet(providerId, modelIds);
      if (res.defaultChangedTo) toast(`默认模型已切换为 ${res.defaultChangedTo}`);
      else toast("已保存所选模型");
      await reload();
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  /** 移除一个已选模型（至少保留 1 个）。 */
  async function removeModel(p: ProviderInfo, modelId: string): Promise<void> {
    const rest = (p.models ?? []).filter((m) => m.enabled && m.id !== modelId).map((m) => m.id);
    if (rest.length === 0) {
      toast("至少保留 1 个模型；如需清空请使用「移除」提供商。", "error");
      return;
    }
    await applyEnabled(p.id, rest);
  }

  /** 探测自定义端点的模型列表（顺带验证 URL + key），成功则打开模型选择弹窗。 */
  async function probe(): Promise<void> {
    setProbing(true);
    setProbeError("");
    try {
      const res = await rpc.modelProbe({ baseUrl, api, apiKey });
      setProbedModels(res.models);
      if (res.models.length === 0) {
        setProbeError("连接成功，但端点未返回模型列表；可在弹窗中手动输入模型 id。");
        setPicker({ kind: "custom", models: [] });
        return;
      }
      setPicker({ kind: "custom", models: res.models });
    } catch (err) {
      // 探测失败不打开弹窗：错误信息直接显示在按钮下方（toast 容易错过）
      const msg = `获取模型列表失败：${err instanceof Error ? err.message : String(err)}`;
      setProbeError(msg);
      toast(msg, "error");
    } finally {
      setProbing(false);
    }
  }

  /** 表单里的「手动输入 model-id」：加进已选清单（不在探测列表里也能加）。 */
  function addManualModel(): void {
    const id = manualModel.trim();
    if (!id) return;
    setChosenModels((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setManualModel("");
  }

  async function addCustom(): Promise<void> {
    const models = chosenModels;
    const id = customName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!id) {
      toast("请先填写名称（将同时作为该端点的标识）", "error");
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
      toast(res.provider.configured ? `已接入 ${res.provider.name}` : `已添加 ${res.provider.name}，尚需填写 API key`);
      setCustomName("");
      setBaseUrl("");
      setApiKey("");
      setChosenModels([]);
      setProbedModels([]);
      setManualModel("");
      setProbeError("");
      await reload();
    } catch (err) {
      toast(`添加失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setAdding(false);
    }
  }

  /**
   * 打开「已连接」提供商的模型选择弹窗。
   *
   * 内置提供商的全量清单 `provider.models` 已带；自定义端点的 `models` 只存已选条目，
   * 全量清单得现探（`model.probe` 只传 provider，走已存凭证）。
   */
  function openPickerForProvider(p: ProviderInfo): void {
    if (p.builtin) {
      setPicker({ kind: "connected", providerId: p.id, loading: false, error: "" });
      return;
    }
    void probeConnected(p.id);
  }

  /** 现探已连接自定义端点的模型清单（失败仍开弹窗，里面给错误 + 重试）。 */
  async function probeConnected(providerId: string): Promise<void> {
    setPicker({ kind: "connected", providerId, loading: true, error: "" });
    try {
      const res = await rpc.modelProbe({ provider: providerId });
      setPicker({ kind: "connected", providerId, loading: false, error: "", probed: res.models });
    } catch (err) {
      setPicker({
        kind: "connected",
        providerId,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 弹窗里要渲染的模型清单与初始选中。 */
  function pickerProps():
    | {
        subtitle: string;
        models: PickerModel[];
        initialSelected: string[];
        allowManualAdd: boolean;
        loading: boolean;
        error: string;
        maxSelect?: number;
        onRetry?: () => void;
      }
    | undefined {
    if (!picker) return undefined;
    if (picker.kind === "custom") {
      // 已选但探测清单里没有的 id（表单里手动输入的）也要补进列表 —— 否则弹窗显示
      // 「已选 N」却一条都不打勾，一确认就被清空。
      const seen = new Set(picker.models.map((m) => m.id));
      const fromProbe: PickerModel[] = picker.models.map((m) => ({
        id: m.id,
        name: m.id,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        vision: false,
      }));
      const kept: PickerModel[] = chosenModels
        .filter((id) => !seen.has(id))
        .map((id) => ({ id, name: id, contextWindow: 0, maxTokens: 0, vision: false }));
      return {
        subtitle: "自定义端点 · 已获取模型列表",
        models: [...fromProbe, ...kept],
        initialSelected: chosenModels.length > 0 ? chosenModels : picker.models.map((m) => m.id),
        allowManualAdd: true,
        // 与后端 `MAX_CUSTOM_MODELS` 对齐：超了在这里就拦，别等确认后关弹窗再报错。
        maxSelect: 200,
        loading: false,
        error: "",
      };
    }
    const p = providers.find((x) => x.id === picker.providerId);
    if (!p) return undefined;
    const selectedIds = (p.models ?? []).filter((m) => m.enabled).map((m) => m.id);
    const base = (p.models ?? []).map((m) => ({
      id: m.id,
      name: m.name,
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
      vision: m.vision,
    }));
    // 已连接的自定义端点：清单来自现探；已选但没探到的模型补回去（否则勾选会丢）。
    let models = base;
    if (picker.probed) {
      const seen = new Set(picker.probed.map((m) => m.id));
      const fromProbe: PickerModel[] = picker.probed.map((m) => {
        const old = base.find((b) => b.id === m.id);
        return {
          id: m.id,
          name: old?.name ?? m.id,
          contextWindow: old?.contextWindow ?? m.contextWindow,
          maxTokens: old?.maxTokens ?? m.maxTokens,
          vision: old?.vision ?? false,
        };
      });
      const kept = base.filter((b) => !seen.has(b.id) && selectedIds.includes(b.id));
      models = [...fromProbe, ...kept];
    }
    return {
      subtitle: `${p.name} · ${p.id} · ${sourceText(p)}`,
      models,
      initialSelected: selectedIds,
      allowManualAdd: !p.builtin,
      loading: picker.loading,
      error: picker.error,
      // 自定义端点（含已连接的）后端有 200 个上限；内置的不限制。
      ...(p.builtin ? {} : { onRetry: () => void probeConnected(p.id), maxSelect: 200 }),
    };
  }

  if (loading) {
    return (
      <>
        <h2>模型</h2>
        <div className={s.sub}>加载中…</div>
      </>
    );
  }

  const pv = pickerProps();

  return (
    <>
      <h2>模型</h2>
      <div className={s.sub}>为全部 Bot 配置模型；单个 Bot 可在「Bot 配置 › 基础」中单独覆盖。</div>

      {/* ── 检测到本机已有模型配置（首次安装引导）───────────────── */}
      {showImportCard && importSources ? (
        <section className={s.block}>
          <div className={`${s.card} ${s.importCardBox}`}>
            <div className={s.importCard}>
              <div className={s.importTitle}>检测到本机已有模型配置</div>
              <div className={s.importSub}>
                可直接导入，导入为复制，不影响原有 CLI 的配置。
              </div>
              <div className={s.importList}>
                {importSources.map((src) => {
                  const checked = src.importable && !!importChecked[src.id];
                  return (
                    <label
                      key={src.id}
                      className={`${s.importRow} ${src.importable ? "" : s.importRowDisabled}`}
                    >
                      <input
                        className={s.importCheck}
                        type="checkbox"
                        checked={checked}
                        disabled={!src.importable || importing}
                        onChange={(e) =>
                          setImportChecked((prev) => ({ ...prev, [src.id]: e.target.checked }))
                        }
                      />
                      <span className={s.importName} title={src.path}>
                        {src.name}
                      </span>
                      <span className={s.importRight}>
                        {src.importable ? (
                          <span title={importDetailTitle(src)}>{importSummary(src)}</span>
                        ) : (
                          <span className={s.importNote}>{src.note ?? "不可导入"}</span>
                        )}
                        {src.importable && src.note ? (
                          <div className={s.importWarn}>{src.note}</div>
                        ) : null}
                      </span>
                    </label>
                  );
                })}
              </div>
              <div className={s.importActions}>
                <button
                  className={s.btn}
                  type="button"
                  disabled={importing}
                  onClick={() => setImportDismissed(true)}
                >
                  稍后再说
                </button>
                <button
                  className={s.primary}
                  type="button"
                  disabled={importing || importCheckedCount === 0}
                  onClick={() => void runImport()}
                >
                  {importing ? "导入中…" : "导入"}
                </button>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {/* ── 默认模型（置顶）──────────────────────────────────── */}
      <section className={s.block}>
        <div className={s.card} style={{ borderColor: "var(--accent-line)" }}>
          {configured.length > 0 ? (
            <div className={s.defaultRowTop}>
              <label htmlFor="default-model" className={s.defaultLabel}>
                默认模型
              </label>
              {state.settings.defaultModelAuto ? (
                <span
                  className={s.autoTag}
                  title="尚未手动选择，当前使用系统自动选定的首个可用模型"
                >
                  自动选择
                </span>
              ) : null}
              <DefaultModelPicker
                providers={configured}
                current={defaultModel}
                onPick={(providerId, modelId) => void setDefault(`${providerId}/${modelId}`)}
              />
              <label htmlFor="default-thinking" className={s.defaultLabel}>
                思考强度
              </label>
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
              <div className={s.hint}>
                全部 Bot 默认使用此模型；单个 Bot 可在「Bot 配置 › 基础」中更换。
              </div>
            </div>
          ) : showImportCard ? (
            <div className={s.defaultEmpty}>
              <span className={s.defaultLabel} style={{ marginRight: 12 }}>
                默认模型
              </span>
              尚未接入，导入后自动选定
            </div>
          ) : (
            <div className={s.defaultEmpty}>
              尚未接入模型。请在下方选择提供商并填写 API key，系统将自动选定默认模型。
            </div>
          )}
        </div>
      </section>

      {/* ── 已连接 ───────────────────────────────────────────── */}
      {configured.length > 0 ? (
        <section className={s.block}>
          <div className={s.blockHead}>
            <h3>已连接</h3>
            <span className={s.count}>{configured.length}</span>
          </div>
          <div className={s.card}>
            {configured.map((p) => {
              const enabledModels = (p.models ?? []).filter((m) => m.enabled);
              return (
                <div key={p.id}>
                  <div className={s.row}>
                    <button
                      className={s.rowToggle}
                      type="button"
                      aria-expanded={expandedId === p.id}
                      onClick={() => {
                        const next = expandedId === p.id ? undefined : p.id;
                        setExpandedId(next);
                        setModelFilter("");
                        scrollTopRef.current = 0;
                      }}
                    >
                      <Icon
                        name={expandedId === p.id ? "chevronDown" : "chevronRight"}
                        size={14}
                        stroke={2.4}
                        className={s.chev}
                      />
                      <span className={s.mono} data-on="1">
                        {monogram(p.name)}
                      </span>
                      <span className={s.rowMain}>
                        <span className={s.rowName}>
                          {p.name}
                          {p.builtin ? null : <span className={s.tag}>自定义</span>}
                          {p.credentialType === "oauth" ? <span className={s.tag}>订阅</span> : null}
                        </span>
                        <span className={s.rowMeta}>已选 {p.enabledCount} 个模型</span>
                      </span>
                    </button>
                    <button className={s.ghost} type="button" onClick={() => void remove(p)}>
                      移除
                    </button>
                  </div>
                  {expandedId === p.id ? (
                    <div className={s.models}>
                      <div className={s.modelsHead}>
                        <span>已选模型</span>
                        {enabledModels.length > 8 ? (
                          <input
                            className={s.filterInput}
                            type="text"
                            value={modelFilter}
                            placeholder="筛选已选模型…"
                            spellCheck={false}
                            onChange={(e) => setModelFilter(e.target.value)}
                          />
                        ) : null}
                        {filteredModels(p).length !== enabledModels.length ? (
                          <span className={s.hint}>
                            {filteredModels(p).length} / {enabledModels.length}
                          </span>
                        ) : null}
                        <div className={s.sp} />
                        <button
                          className={s.btn}
                          type="button"
                          onClick={() => openPickerForProvider(p)}
                        >
                          选择模型…
                        </button>
                      </div>
                      <div
                        className={s.modelsList}
                        ref={modelsListRef}
                        onScroll={(e) => {
                          scrollTopRef.current = e.currentTarget.scrollTop;
                        }}
                      >
                        {filteredModels(p).map((m) => (
                          <ModelLimitRow
                            key={m.id}
                            providerId={p.id}
                            model={m}
                            onSaved={reload}
                            onRemove={() => void removeModel(p, m.id)}
                          />
                        ))}
                        {enabledModels.length === 0 ? (
                          <div className={s.hint}>该提供商下没有已选模型。</div>
                        ) : filteredModels(p).length === 0 ? (
                          <div className={s.hint}>没有匹配「{modelFilter.trim()}」的已选模型。</div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* ── 添加提供商（合并区域 / 套餐变体 + 常用 / 更多两档）────────────── */}
      <section className={s.block}>
        <div className={s.blockHead}>
          <h3>添加提供商</h3>
          <span className={s.count}>{cardCount}</span>
          <div className={s.sp} />
          <input
            className={s.search}
            type="text"
            value={query}
            placeholder="搜索提供商…"
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {cardCount === 0 ? (
          <div className={s.hint}>pi 支持的提供商均已接入。</div>
        ) : query.trim() ? (
          searchResults.length > 0 ? (
            renderGrid(searchResults)
          ) : (
            <div className={s.hint}>
              {`未找到匹配「${query.trim()}」的提供商，可使用页面底部的自定义端点接入。`}
            </div>
          )
        ) : (
          <>
            {commonCards.length > 0 ? (
              <div className={s.subGroup}>
                <div className={s.subGroupHead}>
                  <span>常用</span>
                  <span className={s.count}>{commonCards.length}</span>
                </div>
                {renderGrid(commonCards)}
              </div>
            ) : null}

            {moreCards.length > 0 ? (
              <div className={s.subGroup}>
                <button
                  type="button"
                  className={s.moreHead}
                  aria-expanded={moreOpen}
                  onClick={() => setMoreOpen((v) => !v)}
                >
                  <Icon
                    name={moreOpen ? "chevronDown" : "chevronRight"}
                    size={13}
                    stroke={2.4}
                    className={s.chev}
                  />
                  <span>更多提供商</span>
                  <span className={s.count}>{moreCards.length}</span>
                </button>
                {moreOpen ? renderGrid(moreCards) : null}
              </div>
            ) : null}
          </>
        )}
      </section>

      {/* ── 自定义端点 ─────────────────────────────────────────── */}
      <section className={s.block}>
        <div className={s.blockHead}>
          <h3>自定义端点</h3>
          <span className={s.headNote}>列表中没有所需提供商时使用</span>
        </div>
        <div className={s.card}>
          <div className={s.form}>
            <div className={s.frow}>
              <label>协议</label>
              <div className={s.fld}>
                <div className={s.kindRow}>
                  {(Object.keys(API_LABEL) as CustomApi[]).map((key) => (
                    <label key={key} className={s.radio}>
                      <input type="radio" checked={api === key} onChange={() => setApi(key)} />
                      <span>{API_LABEL[key]}</span>
                    </label>
                  ))}
                </div>
                <div className={s.hint}>
                  {api === "openai-completions"
                    ? "适用于大多数自建或中转服务，请求地址为 Base URL 后接 /chat/completions。"
                    : "Anthropic 协议，请求地址为 Base URL 后接 /v1/messages，凭证通过 x-api-key 传递。"}
                </div>
              </div>
            </div>
            <div className={s.frow}>
              <label>名称</label>
              <div className={s.fld}>
                <input
                  className={s.input}
                  type="text"
                  value={customName}
                  placeholder="My vLLM"
                  onChange={(e) => setCustomName(e.target.value)}
                />
                <div className={s.hint}>同时作为该端点的标识（provider id），仅支持小写字母、数字、点与连字符。</div>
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
                  <button
                    className={s.btn}
                    type="button"
                    disabled={probing || !baseUrl.trim() || !apiKey.trim()}
                    onClick={() => void probe()}
                  >
                    {probing ? "获取中…" : "获取模型列表"}
                  </button>
                  <span className={s.hint}>
                    {chosenModels.length > 0 ? `已选 ${chosenModels.length} 个模型` : "尚未选择模型"}
                  </span>
                  {chosenModels.length > 0 ? (
                    <button
                      className={s.btn}
                      type="button"
                      onClick={() => {
                        if (probedModels.length > 0) setPicker({ kind: "custom", models: probedModels });
                        else void probe();
                      }}
                    >
                      重新选择…
                    </button>
                  ) : null}
                </div>
                <div className={s.inlineRow}>
                  <input
                    className={s.input}
                    type="text"
                    value={manualModel}
                    placeholder="手动输入 model-id"
                    spellCheck={false}
                    onChange={(e) => setManualModel(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter") return;
                      e.preventDefault();
                      addManualModel();
                    }}
                  />
                  <button
                    className={s.btn}
                    type="button"
                    disabled={!manualModel.trim()}
                    onClick={() => addManualModel()}
                  >
                    加入
                  </button>
                </div>
                {probeError ? <div className={s.errorText}>{probeError}</div> : null}
                <div className={s.hint}>
                  「获取模型列表」将向端点请求模型清单，同时验证 Base URL 与 API key 是否可用；部分端点不提供该接口，可直接手动输入模型 id。
                </div>
              </div>
            </div>
            <div className={s.formActions}>
              <button
                className={s.primary}
                type="button"
                disabled={adding || !baseUrl.trim() || chosenModels.length === 0}
                onClick={() => void addCustom()}
              >
                {adding ? "添加中…" : "添加"}
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* ── 模型选择弹窗 ─────────────────────────────────────── */}
      {picker && pv ? (
        <ModelPickerDialog
          key={picker.kind === "custom" ? "custom" : picker.providerId}
          subtitle={pv.subtitle}
          models={pv.models}
          initialSelected={pv.initialSelected}
          allowManualAdd={pv.allowManualAdd}
          loading={pv.loading}
          error={pv.error}
          maxSelect={pv.maxSelect}
          onRetry={pv.onRetry}
          onConfirm={(ids) => {
            if (picker.kind === "custom") {
              setChosenModels(ids);
              setPicker(undefined);
              return;
            }
            void applyEnabled(picker.providerId, ids);
          }}
          onClose={() => setPicker(undefined)}
        />
      ) : null}
    </>
  );
}
