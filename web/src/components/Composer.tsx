import { useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../state/store";
import { rpc, uploadFile, type Attachment, type ModelInfo } from "../lib/rpc";
import s from "./chat.module.css";
import { Icon } from "./Icon";

/** 上传结果 + 本地预览 URL（图片才有）。 */
type PickedAttachment = Attachment & { preview?: string };

function revoke(a: PickedAttachment): void {
  if (a.preview) URL.revokeObjectURL(a.preview);
}

/** 附件大小展示（`size` 缺失时不给数字，避免出现 NaN）。 */
function fileSize(n?: number): string {
  if (!n) return "未知大小";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 发送区 —— 迁移自原型 .composer。
 *
 * 模型与思考强度选择器紧挨发送按钮；选择结果**持久化到当前 Bot**
 * （bot.update → bot.json），后续与该 Bot 的对话默认沿用。
 *
 * 附件：点「＋」选文件 → 立即上传拿到句柄（`ref`），发送时只交句柄。
 * 先传后发的好处是发送瞬间不用等大文件（图片动辄几 MB）。
 *
 * 图片的预览图是**本地** `URL.createObjectURL(file)` —— 服务端只回不透明句柄，
 * 没有可访问的 URL；而文件此刻就在内存里，本地建 URL 比再开一个 blob 下载端点简单。
 * 代价是要手动 revoke，否则整张图一直挂在内存里（移除 / 发送 / 卸载三处都做了）。
 */
export function Composer() {
  const { state, send, stop, toast } = useApp();
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<PickedAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // 卸载时把还挂着的预览 URL 一并释放（切 Bot / 关页面都会走到）
  const liveRef = useRef<PickedAttachment[]>([]);
  liveRef.current = attachments;
  useEffect(
    () => () => {
      for (const a of liveRef.current) revoke(a);
    },
    [],
  );

  // 快捷键：Cmd/Ctrl+Enter 发送
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void submit();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  async function pickFiles(files: FileList | null): Promise<void> {
    if (!files || files.length === 0) return;
    const botId = state.currentBotId;
    if (!botId) return;
    setUploading(true);
    try {
      const uploaded: PickedAttachment[] = [];
      for (const file of Array.from(files)) {
        const att = await uploadFile(botId, file);
        // 只有图片做预览；其余（pdf / zip …）显示成文件卡
        uploaded.push(att.kind === "image" ? { ...att, preview: URL.createObjectURL(file) } : att);
      }
      setAttachments((prev) => [...prev, ...uploaded]);
    } catch (err) {
      toast(`上传失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setUploading(false);
      // 清空 input，否则选同一个文件不会再触发 change
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  function removeAttachment(id: string): void {
    const target = attachments.find((x) => x.id === id);
    if (target) revoke(target);
    setAttachments((prev) => prev.filter((x) => x.id !== id));
  }

  /**
   * 发送。
   *
   * **失败时不清空输入** —— 这是 P18 的全部要点。
   * 之前是「先清空、再发送」：一旦 RPC 失败（网络抖动、Bot 忙、500），
   * 用户写的话凭空消失，列表里也没有，症状就是「消息没出现」，
   * 而用户根本无从判断是自己的话丢了还是服务端没收到。
   *
   * 现在：成功才清；失败保留草稿（连附件一起），并在 toast 里说明。
   */
  async function submit(): Promise<void> {
    const value = text.trim();
    if ((!value && attachments.length === 0) || sending) return;
    const refs = attachments.map((a) => ({ ref: a.ref }));
    // 记住这一版草稿：失败时要放回输入框。
    const draft = { text, attachments };
    setSending(true);
    // **先腾空再发**：消息列表里已经立刻出现「发送中」气泡（乐观回显），
    // 输入框若还留着一份，看起来就像「点了没反应」。
    // 预览 URL 不释放 —— 失败回填还要用它显示图片。
    setText("");
    setAttachments([]);
    let ok = false;
    try {
      // 不显式传 modelId / thinkingLevel：以服务端的 Bot 配置为准。
      // 前端只是配置的一份缓存，多标签页 / 飞书都改过 Bot 时它会过期，
      // 把过期值当"本回合覆盖"传上去就会把刚切的模型悄悄钉回旧的。
      ok = await send(value, refs.length > 0 ? { attachments: refs } : {});
    } finally {
      setSending(false);
    }
    if (ok) {
      for (const a of draft.attachments) revoke(a);
      return;
    }
    // 失败：把草稿放回去 —— 消息列表里那条气泡会标红「未发出」，
    // 输入框这份是真兜底（刷新页面气泡就没了，框里的字才留得住）。
    // 只在框还空着时回填：等待期间用户可能已经敲了新内容，不能覆盖。
    setText((prev) => (prev.trim() ? prev : draft.text));
    setAttachments((prev) => (prev.length > 0 ? prev : draft.attachments));
    ref.current?.focus();
  }

  return (
    <div className={s.composer}>
      {attachments.length > 0 ? (
        <div className={s.atch}>
          {attachments.map((a) =>
            a.kind === "image" && a.preview ? (
              <div key={a.id} className={s.atchImg} title={`${a.name}（${fileSize(a.size)}）`}>
                <img src={a.preview} alt={a.name} />
                <button
                  type="button"
                  className={s.atchImgX}
                  title="移除"
                  aria-label={`移除 ${a.name}`}
                  onClick={() => removeAttachment(a.id)}
                >
                  <Icon name="close" size={12} stroke={3} />
                </button>
              </div>
            ) : (
              <div key={a.id} className={s.atchFile} title={a.name}>
                <Icon name={a.kind === "image" ? "image" : "paperclip"} size={16} className={s.atchIcon} />
                <span className={s.atchMeta}>
                  <span className={s.atchName}>{a.name}</span>
                  <span className={s.atchSize}>{fileSize(a.size)}</span>
                </span>
                <button
                  type="button"
                  className={s.atchX}
                  title="移除"
                  aria-label={`移除 ${a.name}`}
                  onClick={() => removeAttachment(a.id)}
                >
                  <Icon name="close" size={12} stroke={3} />
                </button>
              </div>
            ),
          )}
        </div>
      ) : null}
      <div className={s.cboxwrap}>
        <button
          className={s.plusbtn}
          type="button"
          title={uploading ? "上传中…" : "添加文件 / 图片"}
          disabled={uploading}
          onClick={() => fileRef.current?.click()}
        >
          {uploading ? "···" : <Icon name="plus" size={16} className="ico" />}
        </button>
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={(e) => void pickFiles(e.target.files)}
        />
        <textarea
          ref={ref}
          className={s.cbox}
          value={text}
          placeholder="输入消息…，Enter 发送，Shift+Enter 换行"
          data-placeholder="输入消息…，Enter 发送，Shift+Enter 换行"
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            // 粘贴图片（截图直接 Ctrl+V）—— 这是最常见的附图方式，
            // 不该逼用户先存成文件再点「＋」。
            const files = Array.from(e.clipboardData.files);
            if (files.length > 0) {
              e.preventDefault();
              void pickFiles(e.clipboardData.files);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void submit();
            }
          }}
        />
      </div>

      <div className={s.cbar}>
        <div className={s.sp} />
        <span className={s.hint} title="选择结果会保存到当前 Bot，之后与该 Bot 的对话默认沿用">
          本 Bot 默认
        </span>
        <ModelPicker />
        <ThinkingPicker />
        <button
          className={s.sendbtn}
          type="button"
          disabled={(!text.trim() && attachments.length === 0) || uploading || sending}
          onClick={() => void submit()}
        >
          {sending ? "发送中…" : "发送"}
        </button>
        {state.running ? (
          <button className={`${s.btn} ${s.btnDgr}`} type="button" onClick={() => void stop()}>
            ■ 停止
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 模型选择器 —— 迁移自原型 .pop / .prow / .pgroup。
 *
 * 值来自当前 Bot 的 modelId（`provider/modelId` 形式）；
 * 选择后立刻写回 Bot 配置，后续回合默认用它。
 */
function ModelPicker() {
  const { state, dispatch, toast } = useApp();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const boxRef = useRef<HTMLDivElement>(null);

  const bot = state.bots.find((b) => b.id === state.currentBotId);
  const enabled = state.models.filter((m) => m.enabled);

  const groups = new Map<string, ModelInfo[]>();
  for (const m of enabled) {
    const key = m.provider || "其它";
    const list = groups.get(key) ?? [];
    list.push(m);
    groups.set(key, list);
  }

  const q = query.trim().toLowerCase();
  const filtered = enabled.filter(
    (m) => !q || `${m.name}${m.provider}${m.id}`.toLowerCase().includes(q),
  );

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const currentRef = bot?.modelId;
  const currentModel = currentRef
    ? state.models.find((m) => `${m.provider}/${m.id}` === currentRef)
    : undefined;
  const current = currentModel?.name ?? (currentRef ? currentRef.split("/").pop() ?? currentRef : "默认模型");

  async function choose(m: ModelInfo): Promise<void> {
    setOpen(false);
    if (!bot) return;
    const modelId = `${m.provider}/${m.id}`;
    // 乐观更新 —— 后端的 bot.updated 事件随后会覆盖为同一值
    dispatch({ type: "bots/patched", botId: bot.id, patch: { modelId } });
    try {
      await rpc.botUpdate({ botId: bot.id, patch: { modelId } });
      toast(`本 Bot 默认模型 → ${m.name}`);
    } catch (err) {
      toast(`设置模型失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  return (
    <div ref={boxRef} style={{ position: "relative" }}>
      <button
        className={currentRef ? `${s.tbtn} ${s.tbtnOn}` : s.tbtn}
        type="button"
        onClick={() => setOpen((v) => !v)}
        title="选择本 Bot 默认模型（保存到 Bot 配置）"
      >
        <Icon name="cube" size={14} className={`${s.ic} ico`} />
        <span>{current}</span>
        <Icon name="chevronDown" size={12} stroke={3} className={s.muted} />
      </button>

      {open ? (
        <div className={s.pop}>
          <div className={s.psearch}>
            <input
              value={query}
              placeholder="搜索模型…"
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
          </div>
          <div className={s.plist}>
            {[...groups.entries()].map(([provider, list]) => {
              const items = list.filter(
                (m) => !q || `${m.name}${m.provider}${m.id}`.toLowerCase().includes(q),
              );
              if (items.length === 0) return null;
              return (
                <div key={provider}>
                  <div className={s.pgroup}>{provider}</div>
                  {items.map((m) => {
                    const ref = `${m.provider}/${m.id}`;
                    const on = ref === currentRef;
                    return (
                      <div
                        key={ref}
                        className={on ? `${s.prow} ${s.prowOn}` : s.prow}
                        onClick={() => void choose(m)}
                      >
                        <span>{m.name}</span>
                        <span className={s.sp} />
                        <span className={s.muted} style={{ fontSize: 11.5 }}>
                          {m.id}
                        </span>
                      </div>
                    );
                  })}
                </div>
              );
            })}
            {filtered.length === 0 ? (
              <div className={`${s.prow} ${s.muted}`}>
                没有匹配的模型（先在「配置 › 模型」里启用）
              </div>
            ) : null}
          </div>
          <div className={s.pfoot}>
            <span>
              <Icon name="star" size={12} className="ico" /> 设为当前 Bot 默认模型
            </span>
            <span>范围：当前 Bot</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** amicrew 支持的四档思考强度（值 → 文案）。 */
const THINKING_LABELS: Record<string, string> = {
  off: "关闭",
  low: "低",
  medium: "中",
  high: "高",
};

/**
 * 思考强度选择器 —— 同样持久化到当前 Bot。
 *
 * 展示的是**实际生效**的级别：
 *   - Bot 显式配置了（off/low/medium/high）→ 显示它；
 *   - Bot 是「跟随系统」→ 显示 settings.json 的 `defaultThinkingLevel`；
 *     没配置才显示「跟随系统」。
 */
function ThinkingPicker() {
  const { state, dispatch, toast } = useApp();
  const bot = state.bots.find((b) => b.id === state.currentBotId);
  const sysLevel = state.settings.defaultThinkingLevel;
  const explicit = bot?.thinkingLevel;

  // 生效值：Bot 显式配置 > 系统默认（settings.json）> 跟随系统。
  const effective = explicit && explicit !== "follow" ? explicit : (sysLevel ?? "follow");

  const options = useMemo(() => {
    const list = [
      { value: "follow", label: "思考 · 跟随系统" },
      { value: "off", label: `思考 · ${THINKING_LABELS.off}` },
      { value: "low", label: `思考 · ${THINKING_LABELS.low}` },
      { value: "medium", label: `思考 · ${THINKING_LABELS.medium}` },
      { value: "high", label: `思考 · ${THINKING_LABELS.high}` },
    ];
    // 系统默认值可能超出 amicrew 的四档（pi 还支持 minimal / xhigh / max）——
    // 补一项，否则 select 会显示成空白。
    if (sysLevel && !list.some((o) => o.value === sysLevel)) {
      list.push({ value: sysLevel, label: `思考 · ${sysLevel}（系统默认）` });
    }
    return list;
  }, [sysLevel]);

  async function choose(next: string): Promise<void> {
    if (!bot) return;
    dispatch({
      type: "bots/patched",
      botId: bot.id,
      patch: { thinkingLevel: next as NonNullable<typeof bot.thinkingLevel> },
    });
    try {
      await rpc.botUpdate({
        botId: bot.id,
        patch: { thinkingLevel: next as NonNullable<typeof bot.thinkingLevel> },
      });
      const label = options.find((o) => o.value === next)?.label ?? next;
      toast(`${label}（已保存到本 Bot）`);
    } catch (err) {
      toast(`设置思考强度失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  return (
    <select
      className={s.sel}
      value={effective}
      title={
        explicit && explicit !== "follow"
          ? "思考强度（已保存到当前 Bot）"
          : sysLevel
            ? `思考强度：跟随系统（settings.json = ${sysLevel}）`
            : "思考强度：跟随系统（settings.json 未配置 defaultThinkingLevel）"
      }
      onChange={(e) => void choose(e.target.value)}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}
