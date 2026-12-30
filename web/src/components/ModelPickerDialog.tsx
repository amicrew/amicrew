/**
 * 模型选择弹窗 —— 「已连接」的提供商与「自定义端点」表单共用同一套。
 *
 * 弹窗内是**草稿态**：勾选不立即生效，「取消」/ Esc / 点遮罩都丢弃改动；
 * 点「确认」才把选中结果交回调用方（由调用方决定是直接落盘还是填进表单）。
 *
 * 全选是**单个三态 checkbox**，作用于**当前筛选结果**：搜索 / 仅看已选时
 * 只改匹配项，不影响其余已选项；无筛选时作用于全部。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "./Icon";
import s from "./modelPicker.module.css";

export type PickerModel = {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  /** 收不收图。自定义端点一律 false（pi 不知道中转站背后是什么模型）。 */
  vision: boolean;
};

/** token 数 → 给人看的写法（1000000 → 1M，200000 → 200K）。 */
function humanTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

export function ModelPickerDialog({
  /** 标题下方那一行：提供商 / 凭证来源 / 模型总数。 */
  subtitle,
  models,
  initialSelected,
  loading = false,
  error = "",
  onRetry,
  allowManualAdd = false,
  maxSelect,
  onConfirm,
  onClose,
}: {
  subtitle: string;
  models: PickerModel[];
  initialSelected: string[];
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  /** 允许手动加入列表里没有的模型 id（中转站 `/models` 不全，或内置目录还没收录新模型）。 */
  allowManualAdd?: boolean;
  /** 最多能选几个（自定义端点有上限；不传 = 不限制）。超了禁用确认并提示。 */
  maxSelect?: number;
  onConfirm: (ids: string[]) => void;
  onClose: () => void;
}) {
  // 手动添加的条目（只活在这个弹窗里；确认时随选中结果一起交回去）
  const [extra, setExtra] = useState<PickerModel[]>([]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set(initialSelected));
  const [query, setQuery] = useState("");
  const [onlySelected, setOnlySelected] = useState(false);
  const [manual, setManual] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  // 打开时搜索框自动聚焦
  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  // Esc 只关自己（捕获阶段拦住冒泡，别把外层弹窗一起带走）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const all = useMemo(() => [...models, ...extra], [models, extra]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all.filter((m) => {
      if (onlySelected && !selected.has(m.id)) return false;
      if (!q) return true;
      return m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q);
    });
  }, [all, query, onlySelected, selected]);

  const matchedSelected = filtered.filter((m) => selected.has(m.id)).length;
  const allMatched = filtered.length > 0 && matchedSelected === filtered.length;

  function toggle(id: string): void {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  /** 三态全选：作用于**当前筛选结果**，不影响其余已选项。 */
  function toggleAll(): void {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allMatched) for (const m of filtered) next.delete(m.id);
      else for (const m of filtered) next.add(m.id);
      return next;
    });
  }

  function addManual(): void {
    const id = manual.trim();
    if (!id) return;
    if (!all.some((m) => m.id === id)) {
      // 手动加的 id 没有规格可言 —— 弹窗里不显示规格行（0 / 0 会看着像坏数据）
      setExtra((prev) => [...prev, { id, name: id, contextWindow: 0, maxTokens: 0, vision: false }]);
    }
    setSelected((prev) => new Set(prev).add(id));
    setManual("");
  }

  const total = all.length;

  return (
    <div className={s.mask} onClick={onClose}>
      <div
        className={s.dlg}
        role="dialog"
        aria-modal="true"
        aria-label="选择模型"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={s.head}>
          <h3>选择模型</h3>
          <button className={s.close} type="button" onClick={onClose} title="关闭">
            <Icon name="close" size={14} />
          </button>
        </div>
        <div className={s.sub}>{subtitle}</div>

        <div className={s.tools}>
          <input
            ref={searchRef}
            className={s.search}
            type="text"
            value={query}
            placeholder="搜索模型…"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
          />
          <label className={s.allBox}>
            <input
              type="checkbox"
              checked={allMatched}
              ref={(el) => {
                if (el) el.indeterminate = matchedSelected > 0 && !allMatched;
              }}
              disabled={filtered.length === 0}
              onChange={toggleAll}
            />
            <span>全选</span>
          </label>
          <span className={s.count}>
            已选 {selected.size} / {total}
            {query.trim() || onlySelected ? ` · 筛选 ${filtered.length} / ${total}` : ""}
          </span>
        </div>
        {maxSelect !== undefined && selected.size > maxSelect ? (
          <div className={s.errorBox}>
            <span>
              最多选 {maxSelect} 个模型，当前已选 {selected.size} 个，请取消一部分后再确认。
            </span>
          </div>
        ) : null}
        <label className={s.onlyRow}>
          <input
            type="checkbox"
            checked={onlySelected}
            onChange={(e) => setOnlySelected(e.target.checked)}
          />
          <span>仅看已选</span>
        </label>

        <div className={s.list}>
          {loading ? (
            <div className={s.empty}>正在获取模型列表…</div>
          ) : (
            <>
              {error ? (
                <div className={s.errorBox}>
                  <span>{error}</span>
                  {onRetry ? (
                    <button className={s.retry} type="button" onClick={onRetry}>
                      重试
                    </button>
                  ) : null}
                </div>
              ) : null}
              {filtered.length === 0 ? (
                error ? (
                  <div className={s.empty}>可在下方手动添加模型 id。</div>
                ) : (
                  <div className={s.empty}>
                    {all.length === 0
                      ? "这个端点没有返回模型，可在下方手动添加。"
                      : "未找到匹配模型，可在下方手动添加。"}
                  </div>
                )
              ) : (
                filtered.map((m) => (
                  <label key={m.id} className={s.row}>
                    <input
                      type="checkbox"
                      checked={selected.has(m.id)}
                      onChange={() => toggle(m.id)}
                    />
                    <span className={s.rowMain}>
                      <span className={s.rowName}>{m.name}</span>
                      <span className={s.rowId}>{m.id}</span>
                    </span>
                    <span className={s.spec}>
                      {m.contextWindow > 0
                        ? `${humanTokens(m.contextWindow)} / ${humanTokens(m.maxTokens)}`
                        : ""}
                      {m.vision ? " · 图片" : ""}
                    </span>
                  </label>
                ))
              )}
            </>
          )}
        </div>

        <div className={s.foot}>
          {allowManualAdd ? (
            <div className={s.manualRow}>
              <span className={s.manualLabel}>手动添加</span>
              <input
                className={s.manualInput}
                type="text"
                value={manual}
                placeholder="model-id"
                spellCheck={false}
                onChange={(e) => setManual(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addManual();
                  }
                }}
              />
              <button
                className={s.btn}
                type="button"
                disabled={!manual.trim()}
                onClick={addManual}
              >
                加入
              </button>
            </div>
          ) : null}
          <div className={s.actions}>
            <button className={s.btn} type="button" onClick={onClose}>
              取消
            </button>
            <button
              className={s.primary}
              type="button"
              disabled={loading || selected.size === 0 || (maxSelect !== undefined && selected.size > maxSelect)}
              onClick={() =>
                // 按列表顺序交回（而不是勾选顺序）：写入 models.json 后顺序与弹窗里看到的一致
                onConfirm(all.filter((m) => selected.has(m.id)).map((m) => m.id))
              }
            >
              确认（已选 {selected.size}）
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
