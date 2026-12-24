import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useApp } from "../state/store";
import { rpc, uploadFile, type Attachment, type ModelInfo, type WorkspaceEntry } from "../lib/rpc";
import { onInsert } from "../lib/insertBus";
import s from "./chat.module.css";
import { Icon, type IconName } from "./Icon";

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

/** 输入框最多长到这么高（px），再长就内部滚动 —— 不然会把消息区挤没。 */
const MAX_BOX_HEIGHT = 260;

/** 影子层往两侧各多留几 px：整块那一圈 1px 描边画在行首 / 行尾会被自己的 overflow 裁掉。 */
const MIRROR_PAD = 2;

/** 面板里最多列多少个文件（再多就让用户继续打字过滤）。 */
const MAX_FILE_ITEMS = 50;

const PLACEHOLDER = "输入消息…  / 指令，@ 文件  ·  Enter 发送，Shift+Enter 换行";

/** 斜杠命令表 —— 名称 + 一行功能描述。 */
const SLASH_COMMANDS: { name: string; desc: string; icon: IconName }[] = [
  { name: "model", desc: "切换模型", icon: "cube" },
  { name: "status", desc: "查看运行状态", icon: "chart" },
  { name: "stop", desc: "停止运行", icon: "close" },
  { name: "avatar", desc: "开一个分身任务", icon: "sparkle" },
];

/** Bot 状态的中文说法（`/status` 用）。 */
const STATUS_LABELS: Record<string, string> = {
  idle: "空闲",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
};

/**
 * 输入框上方该弹什么 —— 只看**光标之前**的文字：
 *   - `/xxx`（行首、还没空格）→ 指令列表，按 xxx 过滤；
 *   - `/model 关键字`        → 模型列表，按关键字过滤；
 *   - `@路径`（词首）        → 工作目录里那一层的文件，按名字过滤。
 *
 * `key` 用来记「Esc 关掉的是哪一个」—— 用户接着打字不该又把面板弹回来，
 * 换个位置重新敲 `@` 才算新的触发。
 */
type Palette =
  | { kind: "cmd"; query: string; key: string }
  | { kind: "model"; query: string; key: string }
  | { kind: "files"; query: string; dir: string; filter: string; start: number; key: string };

function derivePalette(text: string, caret: number): Palette | null {
  const before = text.slice(0, caret);
  // 捕获组可能匹配空串（`exec` 的类型是 string | undefined），统一给个默认值
  const model = /^\/model\s+([\s\S]*)$/.exec(before);
  if (model) return { kind: "model", query: model[1] ?? "", key: "model" };
  const cmd = /^\/(\S*)$/.exec(before);
  if (cmd) return { kind: "cmd", query: cmd[1] ?? "", key: "cmd" };
  // `@` 必须在行首或空白之后 —— 邮箱、路径里的 @ 不该弹面板。
  const at = /(?:^|\s)@(\S*)$/.exec(before);
  if (at) {
    const query = at[1] ?? "";
    const cut = query.lastIndexOf("/");
    const dir = cut >= 0 ? query.slice(0, cut) : "";
    const filter = (cut >= 0 ? query.slice(cut + 1) : query).toLowerCase();
    const start = caret - query.length - 1;
    return { kind: "files", query, dir, filter, start, key: `at:${start}` };
  }
  return null;
}

/** 面板里的一行。 */
type Item =
  | { kind: "cmd"; cmd: (typeof SLASH_COMMANDS)[number] }
  | { kind: "model"; model: ModelInfo; on: boolean }
  | { kind: "file"; entry: WorkspaceEntry; rel: string };

/** 输入框里的一个 `@文件` 整块：在文中的位置 + 是目录还是文件。
 *
 * `padL` / `padR`（0 或 1）记的是**文本里真实的空格**：整块的边框比文字左右各宽
 * 一个空格，这一个空格得是文本里实打实的字符，不能用 CSS 内边距画。
 *
 * 原因在光标：CSS 内边距是「文字往外多画的那一块」，而光标只能落在字符边界上 ——
 * 用内边距的话，光标停在 `@` 前面时，人眼看到的是「光标夹在文字和边框中间」，
 * 像是块里还能插字。改成真实空格后，字符边界正好就是边框，光标只可能落在块外。
 *
 * 空格不够分时（两块挨得近）就不给内边距 —— 宁可紧一点，底色也绝不互相盖住。
 */
type Chip = { start: number; end: number; path: string; kind: "dir" | "file"; padL: number; padR: number };

/** 从 `from` 往 `dir` 方向数连续的空格（遇到换行 / 别的字符就停）。 */
function spaceRun(text: string, from: number, dir: -1 | 1): number {
  let n = 0;
  for (let i = from; i >= 0 && i < text.length; i += dir) {
    if (text[i] !== " ") break;
    n++;
  }
  return n;
}

/** 整块的**边框**范围：左右各把内边距空格算进来。光标只允许落在这两个端点上。 */
function boxOf(c: Chip): [number, number] {
  return [c.start - c.padL, c.end + c.padR];
}

/**
 * 相邻两个整块之间，文本里至少要隔几个空格。
 *
 * 整块左右各吃一个空格当内边距，两块之间还得留一个**看得见**的空格当缝 —— 3 个。
 */
const CHIP_GAP = 3;

/**
 * 路径里会出现的字符。候选前缀后面紧跟着的若是这些字符，多半说明**文件名还没写完**
 * （`@a.tsx` 后面接着 `.bak` → 那是另一个文件），这个前缀就不算整块。
 *
 * 反过来，后面跟着空格 / 中文 / 标点 / 换行就认它 —— 选完文件直接接着写正文
 * （`@a.tsx 你好`、`@a.tsx，`）时，块不能因为后面多了几个字就突然消失。
 */
const NAME_CHAR = /[A-Za-z0-9._\-/~]/;

/** 候选前缀后面紧跟着的那一段「像文件名」的字符（没有就是空串）。 */
function nameTail(text: string, from: number): string {
  let i = from;
  while (i < text.length && NAME_CHAR.test(text[i] ?? "")) i++;
  return text.slice(from, i);
}

/** 往 `pos` 处插一个整块时，它前面要补几个空格（内边距 + 缝）。 */
function leadFor(text: string, pos: number, chips: Chip[]): string {
  // 光标前已有的空格有几个（遇到换行 / 别的字符就停）
  let ws = 0;
  while (pos - ws > 0 && text[pos - 1 - ws] === " ") ws++;
  // 文本开头 / 换行之后：前面没有东西，不需要缝，只要一个内边距空格
  if (pos - ws <= 0 || text[pos - 1 - ws] === "\n") return " ".repeat(Math.max(0, 1 - ws));
  // 前面紧挨着的是不是另一个整块（它的内边距也得从这段空白里出）
  const prev = chips.some((c) => c.end === pos - ws);
  return " ".repeat(Math.max(0, (prev ? CHIP_GAP : 2) - ws));
}

/** 正在读的那一层目录。 */
type Listing = { dir: string; entries: WorkspaceEntry[]; loading?: boolean; error?: string };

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
 *
 * 输入框本身还有四件事：
 *   - 随内容长高（封顶后内部滚动）；
 *   - `/` 弹指令、`@` 弹工作目录里的文件，都跟着输入过滤，↑↓ / Enter / Tab / Esc 可操作；
 *   - `/status` 弹一张运行状态卡；
 *   - 从面板选进来的 `@文件` 在框里画成**整块**（目录 / 文件两种底色），退格时整块一起删。
 */
export function Composer() {
  const { state, dispatch, send, stop, toast } = useApp();
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<PickedAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  /** 输入框 + 上方面板这一整块（点外面就关面板）。 */
  const areaRef = useRef<HTMLDivElement>(null);
  /** 输入框的影子层（画 @文件 整块底色）与面板列表（滚动跟随高亮行）。 */
  const mirrorRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // ── 指令 / 文件面板 ───────────────────────────────────────
  const [caret, setCaret] = useState(0);
  /** 被 Esc 关掉的那个面板（key）；换触发点了才重新弹。 */
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [sel, setSel] = useState(0);
  const [statusOpen, setStatusOpen] = useState(false);
  const [listing, setListing] = useState<Listing | null>(null);
  /** 面板里选中过的路径 → 类型（dir / file），决定框里整块用哪种底色。 */
  const [tokens, setTokens] = useState<Record<string, "dir" | "file">>({});
  /** 目录内容缓存：`botId\0相对路径` → 条目。面板里来回切目录不该重复请求。 */
  const cacheRef = useRef(new Map<string, WorkspaceEntry[]>());

  // ── 输入框随内容长高 ──────────────────────────────────────
  /** 窗口变宽变窄会改换行，量出来的高度就不对了 —— 变尺寸时重量一次。 */
  const [resizeTick, setResizeTick] = useState(0);
  useEffect(() => {
    const onResize = () => setResizeTick((n) => n + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 先塌回 auto 才量得到「内容真正需要多高」（否则只会越量越高）。
    el.style.height = "auto";
    const full = el.scrollHeight;
    el.style.height = `${Math.min(full, MAX_BOX_HEIGHT)}px`;
    el.style.overflowY = full > MAX_BOX_HEIGHT ? "auto" : "hidden";
    // 影子层：宽度跟 textarea 的**内容区**走（出现滚动条时 clientWidth 会少一截，
    // 不跟的话两边换行位置就不一样了），滚动位置也同步。
    const m = mirrorRef.current;
    if (m) {
      // 影子层宽度跟 textarea 的**内容区**走（出现滚动条时 clientWidth 会少一截，
      // 不跟的话两边换行位置就不一样了），滚动位置也同步。
      m.style.width = `${el.clientWidth + MIRROR_PAD * 2}px`;
      m.scrollTop = el.scrollTop;
    }
  }, [text, resizeTick]);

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
        void onEnter();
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
    setCaret(0);
    setDismissed(null);
    setStatusOpen(false);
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

  /** 选过的路径，按长度倒序 —— 找整块时先试最长的（`src/main.ts` 优先于 `src`）。 */
  const tokenList = useMemo(
    () => Object.entries(tokens).sort((a, b) => b[0].length - a[0].length),
    [tokens],
  );

  /**
   * 框里的 `@文件` 整块 —— 只认从面板 / 文件树里选进来的那些路径（手敲的不上色）。
   *
   * 匹配方式是**最长前缀 + 边界判定**，不是「`@` 到下一个空白为止再全等」：
   * 文件名带空格很常见（`My File.md`），全等会把它判成普通文字；选完文件直接接着
   * 写正文又要求块不能因为后面多了几个字就消失。两者一起才成立。
   */
  const chips = useMemo<Chip[]>(() => {
    if (tokenList.length === 0) return [];
    const out: Chip[] = [];
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== "@") continue;
      // `@` 必须在行首或空白之后 —— 邮箱、路径里的 @ 不算
      if (i > 0 && !/\s/.test(text[i - 1] ?? "")) continue;
      for (const [path, kind] of tokenList) {
        if (!text.startsWith(path, i + 1)) continue;
        const end = i + 1 + path.length;
        // 后面紧跟着「像文件名」的一段 → 这不是完整的那个路径，试更短的候选。
        // 例外：句末那种孤零零的点（`看看 @a.tsx.` / `@a.tsx…`）是标点，不算文件名。
        const tail = nameTail(text, end);
        if (tail.length > 0 && !/^\.+$/.test(tail)) continue;
        out.push({ start: i, end, path, kind, padL: 0, padR: 0 });
        i = end - 1; // for 的 i++ 会把扫描位置推到块尾之后
        break;
      }
    }
    // 分内边距空格：这一侧得留得出「内边距 + 一个看得见的缝」才给
    for (let i = 0; i < out.length; i++) {
      const c = out[i];
      if (!c) continue;
      const prev = out[i - 1];
      const next = out[i + 1];
      const runL = spaceRun(text, c.start - 1, -1);
      const runR = spaceRun(text, c.end, 1);
      // 同一段空格被前后两块共用（中间只有空格）：3 个才够两边各一个内边距 + 一个缝
      const sharedL = !!prev && runL > 0 && prev.end === c.start - runL;
      const sharedR = !!next && runR > 0 && next.start === c.end + runR;
      // 这一侧的空格后面 / 前面是行首 / 行尾（没有东西需要隔开）：一个空格就够当内边距
      const before = c.start - 1 - runL;
      const after = c.end + runR;
      const edgeL = before < 0 || text[before] === "\n";
      const edgeR = after >= text.length || text[after] === "\n";
      c.padL = sharedL ? (runL >= CHIP_GAP ? 1 : 0) : edgeL ? (runL >= 1 ? 1 : 0) : runL >= 2 ? 1 : 0;
      c.padR = sharedR ? (runR >= CHIP_GAP ? 1 : 0) : edgeR ? (runR >= 1 ? 1 : 0) : runR >= 2 ? 1 : 0;
    }
    return out;
  }, [text, tokenList]);

  // ── 面板：指令 / 模型 / 文件 ────────────────────────────────
  const palette = useMemo(() => {
    const p = derivePalette(text, caret);
    // 这一下 `@` 落在某个已有整块的边框里 → 那是已经选好的文件，别再弹面板
    // （否则退格把光标推到块边上时，文件面板会冷不丁冒出来）。
    if (p && p.kind === "files" && chips.some((c) => p.start >= c.start - c.padL && p.start < c.end + c.padR)) {
      return null;
    }
    return p;
  }, [text, caret, chips]);
  const open = palette !== null && dismissed !== palette.key;

  // 触发点没了（删掉了 @ / 换行了）→ Esc 的记账也清掉
  useEffect(() => {
    if (!palette) setDismissed(null);
  }, [palette]);

  // 输入变了（换了一个关键字 / 换了一层目录）→ 高亮回到第一项
  const paletteSig = palette ? `${palette.kind}|${palette.key}|${palette.query}` : "";
  useEffect(() => {
    setSel(0);
  }, [paletteSig]);

  /** 只在文件面板开着时才读目录；逐层读，不递归（node_modules 递归一次就能卡死页面）。 */
  const filesDir = palette && open && palette.kind === "files" ? palette.dir : null;
  useEffect(() => {
    const botId = state.currentBotId;
    if (filesDir === null || !botId) return;
    const key = `${botId}\u0000${filesDir}`;
    const hit = cacheRef.current.get(key);
    if (hit) {
      setListing({ dir: filesDir, entries: hit });
      return;
    }
    let alive = true;
    setListing({ dir: filesDir, entries: [], loading: true });
    rpc
      .fileTree({ botId, path: filesDir })
      .then(({ entries }) => {
        cacheRef.current.set(key, entries);
        if (alive) setListing({ dir: filesDir, entries });
      })
      .catch((err) => {
        if (alive) {
          setListing({
            dir: filesDir,
            entries: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    return () => {
      alive = false;
    };
  }, [filesDir, state.currentBotId]);

  const bot = state.bots.find((b) => b.id === state.currentBotId);

  /** 当前面板里的候选行。 */
  const items = useMemo<Item[]>(() => {
    if (!palette || !open) return [];
    if (palette.kind === "cmd") {
      const q = palette.query.toLowerCase();
      // 前缀命中优先；一个都没前缀命中再退到包含匹配
      const prefix = SLASH_COMMANDS.filter((c) => c.name.startsWith(q));
      const list = prefix.length > 0 ? prefix : SLASH_COMMANDS.filter((c) => c.name.includes(q));
      return list.map((cmd) => ({ kind: "cmd" as const, cmd }));
    }
    if (palette.kind === "model") {
      const q = palette.query.trim().toLowerCase();
      const currentRef = bot?.modelId;
      return state.models
        .filter((m) => m.enabled && (!q || `${m.name}${m.provider}${m.id}`.toLowerCase().includes(q)))
        .map((model) => ({
          kind: "model" as const,
          model,
          on: `${model.provider}/${model.id}` === currentRef,
        }));
    }
    const entries = listing && listing.dir === palette.dir ? listing.entries : [];
    return entries
      .filter((e) => !palette.filter || e.name.toLowerCase().includes(palette.filter))
      .slice(0, MAX_FILE_ITEMS)
      .map((entry) => ({
        kind: "file" as const,
        entry,
        rel: palette.dir ? `${palette.dir}/${entry.name}` : entry.name,
      }));
  }, [palette, open, listing, state.models, bot]);

  /** 被截断没列出来的还有多少项（提示用户继续打字过滤）。 */
  const hiddenFiles = useMemo(() => {
    if (!palette || !open || palette.kind !== "files") return 0;
    const entries = listing && listing.dir === palette.dir ? listing.entries : [];
    const hit = entries.filter(
      (e) => !palette.filter || e.name.toLowerCase().includes(palette.filter),
    ).length;
    return Math.max(0, hit - MAX_FILE_ITEMS);
  }, [palette, open, listing]);

  const active = items.length > 0 ? Math.min(sel, items.length - 1) : 0;

  // 键盘上下移动时把高亮行滚进可视区 —— 否则选到下面那一截看不见。
  useEffect(() => {
    if (!open) return;
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>('[data-active="1"]');
    if (!list || !row) return;
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = Math.max(0, top - 5);
    else if (bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = bottom - list.clientHeight + 5;
    }
  }, [open, active, items.length]);

  /** 影子层要画的片段：整块按类型上色，其余照抄。 */
  const segs = useMemo<{ t: string; chip?: Chip }[]>(() => {
    const out: { t: string; chip?: Chip }[] = [];
    let pos = 0;
    for (const c of chips) {
      // 画的是整块的**边框**范围（连内边距空格一起上色）
      const [l, r] = boxOf(c);
      if (l > pos) out.push({ t: text.slice(pos, l) });
      out.push({ t: text.slice(Math.max(pos, l), r), chip: c });
      pos = Math.max(pos, r);
    }
    if (pos < text.length) out.push({ t: text.slice(pos) });
    return out;
  }, [text, chips]);

  /** 落在整块**边框以内**的位置 → 挪到离它最近的那一头（块里不可落点）。 */
  function snapPos(pos: number): number {
    for (const c of chips) {
      const [l, r] = boxOf(c);
      if (pos > l && pos < r) return pos - l <= r - pos ? l : r;
    }
    return pos;
  }

  /**
   * 把选区两端都挪出整块 —— 结果只可能是「整块全选」或「完全不碰」，
   * 永远选不到块的一半。返回是否真的挪了（没挪就别碰 DOM）。
   */
  function snapSelection(el: HTMLTextAreaElement): boolean {
    const a = snapPos(el.selectionStart);
    const b = snapPos(el.selectionEnd);
    if (a === el.selectionStart && b === el.selectionEnd) return false;
    el.setSelectionRange(a, b, el.selectionDirection);
    setCaret(a);
    return true;
  }

  /** 输入法选词期间不碰光标（上屏位置由输入法说了算）。 */
  const composingRef = useRef(false);

  /**
   * 退格 / Delete 命中整块时该删的范围；没命中返回 null。
   *
   * 删的是整块的**边框**范围（连内边距空格一起）。外面那个当缝的空格也一并带走 ——
   * 选完文件直接按退格，块和它后面那个空格一起消失，干干净净；
   * 留着它只会多一个看不见的空格（发送时也会 trim 掉）。
   */
  function deleteRange(el: HTMLTextAreaElement, key: "Backspace" | "Delete"): [number, number] | null {
    const a0 = el.selectionStart;
    const b0 = el.selectionEnd;
    if (a0 !== b0) {
      // 选区：碰到的整块全带上
      let a = a0;
      let b = b0;
      let any = false;
      for (const c of chips) {
        const [l, r] = boxOf(c);
        if (a0 < r && b0 > l) {
          a = Math.min(a, l);
          b = Math.max(b, r);
          any = true;
        }
      }
      return any ? [a, b] : null;
    }
    // 某个位置上的空格是不是「缝」（不属于任何整块的边框）—— 只有缝才跟着块一起删
    const isGap = (i: number): boolean =>
      text[i] === " " && !chips.some((c) => { const [l, r] = boxOf(c); return i >= l && i < r; });
    if (key === "Backspace") {
      // 倒着找：光标前面紧贴着的那个块（倒序才不会把后一个块也带上）
      for (let i = chips.length - 1; i >= 0; i--) {
        const c = chips[i];
        if (!c) continue;
        const [l, r] = boxOf(c);
        // 光标在块里 / 块尾：整块删掉
        if (a0 > l && a0 <= r) return [l, r];
        // 光标在块**头**：按默认只会删掉前面那一个字符 → 光标随即落进块里、
        // 文件面板也跟着弹出来。这里直接整块删掉。
        if (a0 === l) return [l, r];
        // 光标在块后面那个「缝」的右边：块连缝一起删
        if (a0 === r + 1 && isGap(r)) return [l, r + 1];
      }
      return null;
    }
    // Delete：光标后面紧贴着的那个块（块头 / 块里 / 块尾都算）
    for (const c of chips) {
      const [l, r] = boxOf(c);
      if (a0 >= l && a0 < r) return [l, r];
      if (a0 === r) return [l, r];
      if (a0 === l - 1 && isGap(l - 1)) return [l - 1, r];
    }
    return null;
  }

  // 点面板外面 → 全部关掉
  useEffect(() => {
    if (!open && !statusOpen) return;
    const onDown = (e: MouseEvent) => {
      if (areaRef.current?.contains(e.target as Node)) return;
      setDismissed(palette?.key ?? null);
      setStatusOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open, statusOpen, palette]);

  /** 把 [start, end) 换成 insert，并把光标放到插入内容之后。 */
  function replaceToken(start: number, end: number, insert: string): void {
    const next = text.slice(0, start) + insert + text.slice(end);
    const pos = start + insert.length;
    // flushSync：先把新值写进 DOM 再摆光标。
    // 原来用 requestAnimationFrame 延后一帧 —— 紧接着敲的字会落在**旧**光标位置，
    // 文字顺序直接乱掉（实测：@src 后面接着打的字跑到了它前面）。
    flushSync(() => {
      setText(next);
      setCaret(pos);
      setDismissed(null);
    });
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(pos, pos);
  }

  /** 选中面板里的一行。`descend`（Shift+Enter）：目录进下一层，而不是整块选中。 */
  function activate(item: Item, descend = false): void {
    if (item.kind === "cmd") {
      runCommand(item.cmd.name);
      return;
    }
    if (item.kind === "model") {
      void chooseModel(item.model);
      return;
    }
    if (!palette || palette.kind !== "files") return;
    const end = ref.current?.selectionStart ?? caret;
    const isDir = item.entry.kind === "dir";
    if (isDir && descend) {
      // 进下一层：面板不关，接着列这一层里的东西
      replaceToken(palette.start, end, `@${item.rel}/`);
      return;
    }
    // 目录 / 文件都当整块选中 —— 路径进输入框（后面带内边距 + 一个空格），面板随之关闭
    const lead = leadFor(text, palette.start, chips);
    replaceToken(palette.start, end, `${lead}@${item.rel}  `);
    setTokens((prev) => ({ ...prev, [item.rel]: isDir ? "dir" : "file" }));
  }

  /**
   * 右栏文件树点「引用」→ 把路径作为整块插到光标处。
   *
   * 与面板里选文件走同一套：同样的内边距 / 缝（`leadFor` + 后面两个空格）、
   * 同样的整块底色与整块删除。区别只在**光标位置** —— 面板选中替换的是刚敲的
   * `@关键字`，这里是往光标处插入（失焦后 `selectionStart` 仍然保留，所以点完
   * 按钮读到的就是上次的光标位置）。
   *
   * 已有选区时**不替换**，只插在选区起点：误点一下不该吃掉用户刚选好的文字。
   */
  function insertChip(path: string, kind: "dir" | "file"): void {
    const pos = snapPos(ref.current?.selectionStart ?? caret);
    const lead = leadFor(text, pos, chips);
    replaceToken(pos, pos, `${lead}@${path}  `);
    setTokens((prev) => ({ ...prev, [path]: kind }));
  }

  // 右栏的引用请求走总线过来；用 ref 拿最新的处理函数，免得订阅里闭着旧状态
  const insertRef = useRef(insertChip);
  insertRef.current = insertChip;
  useEffect(() => onInsert((r) => insertRef.current(r.path, r.kind)), []);

  /** 执行一条斜杠命令。 */
  function runCommand(name: string): void {
    if (name === "model") {
      // 不直接切 —— 先把模型列表弹出来让用户选
      replaceToken(0, text.length, "/model ");
      return;
    }
    if (name === "avatar") {
      // 不直接开 —— 补成 `/avatar `，让用户接着写任务描述
      replaceToken(0, text.length, "/avatar ");
      return;
    }
    setText("");
    setCaret(0);
    setDismissed(null);
    if (name === "status") {
      setStatusOpen(true);
      return;
    }
    if (name === "stop") {
      if (!state.running) {
        toast("当前没有运行中的回合");
        return;
      }
      void stop().then(() => toast("已请求停止"));
    }
  }

  /** `/model` 选中的模型 → 写回当前 Bot（与右下角那个选择器同一套）。 */
  async function chooseModel(m: ModelInfo): Promise<void> {
    setText("");
    setCaret(0);
    setDismissed(null);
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

  /** 回车：整句就是一条斜杠命令 → 执行它；否则当消息发出去。 */
  async function onEnter(): Promise<void> {
    const t = text.trim();
    const cmd = SLASH_COMMANDS.find((c) => `/${c.name}` === t);
    if (cmd) {
      runCommand(cmd.name);
      return;
    }
    await submit();
  }

  /** `/status` 卡片的行（只在开着时算）。 */
  const statusRows = useMemo(() => {
    if (!statusOpen) return [];
    const bucket = state.currentBotId ? state.pendingQueues[state.currentBotId] : undefined;
    const steer = bucket?.steer.length ?? 0;
    const next = bucket?.next.length ?? 0;
    const modelRef = bot?.modelId;
    const model = modelRef
      ? state.models.find((m) => `${m.provider}/${m.id}` === modelRef)
      : undefined;
    const explicit = bot?.thinkingLevel;
    const level = explicit && explicit !== "follow" ? explicit : (state.settings.defaultThinkingLevel ?? "follow");
    return [
      ["Bot", bot ? `${bot.name}${bot.isPrimary ? "（主 Bot）" : ""}` : "未选择"],
      [
        "状态",
        state.running
          ? `运行中（回合 ${state.runningTurnId ?? "?"}）`
          : (STATUS_LABELS[bot?.status ?? "idle"] ?? bot?.status ?? "空闲"),
      ],
      ["连接", state.connected ? "已连接" : "未连接"],
      ["模型", model?.name ?? (modelRef ? (modelRef.split("/").pop() ?? modelRef) : "全局默认")],
      ["思考强度", level === "follow" ? "跟随系统" : (THINKING_LABELS[level] ?? level)],
      ["排队", steer + next === 0 ? "无" : `本轮追加 ${steer} · 下一轮 ${next}`],
      ["定时任务", `${bot?.cronTaskIds.length ?? 0} 个`],
      ["上次耗时", bot?.lastDurationMs ? `${(bot.lastDurationMs / 1000).toFixed(1)} 秒` : "—"],
      ["工作目录", bot?.workspacePath ?? "—"],
    ] as [string, string][];
  }, [statusOpen, state, bot]);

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
      <div className={s.cboxarea} ref={areaRef}>
        {open && palette ? (
          <div className={s.cmdpop} role="listbox" aria-label="快捷选择">
            <div className={s.cmdhead}>
              <span>
                {palette.kind === "cmd"
                  ? "指令"
                  : palette.kind === "model"
                    ? "切换模型"
                    : "文件 · "}
                {palette.kind === "files" ? (
                  // 路径区分大小写，不能跟着标题的大写风格走
                  <span className={s.cmdpath}>{palette.dir || "工作目录"}</span>
                ) : null}
              </span>
              <span className={s.cmdsp} />
              <span className={s.cmdhint}>↑↓ 选择 · Enter 确认 · Esc 关闭</span>
            </div>
            <div className={s.cmdlist} ref={listRef}>
              {items.map((it, i) => (
                <div
                  key={
                    it.kind === "cmd"
                      ? `cmd:${it.cmd.name}`
                      : it.kind === "model"
                        ? `model:${it.model.provider}/${it.model.id}`
                        : `file:${it.rel}`
                  }
                  data-active={i === active ? "1" : undefined}
                  className={i === active ? `${s.cmdrow} ${s.cmdOn}` : s.cmdrow}
                  onMouseEnter={() => setSel(i)}
                  // mousedown 阻止默认：不然 textarea 先失焦，光标位置就乱了
                  onMouseDown={(e) => {
                    e.preventDefault();
                    activate(it);
                  }}
                >
                  {it.kind === "cmd" ? (
                    <>
                      <Icon name={it.cmd.icon} size={14} className="ico" />
                      <span className={s.cmdname}>/{it.cmd.name}</span>
                      <span className={s.cmddesc}>{it.cmd.desc}</span>
                    </>
                  ) : it.kind === "model" ? (
                    <>
                      <Icon name="cube" size={14} className="ico" />
                      <span>{it.model.name}</span>
                      <span className={s.cmdsp} />
                      <span className={s.cmddesc}>
                        {it.on ? "当前 · " : ""}
                        {it.model.provider} · {it.model.id}
                      </span>
                    </>
                  ) : (
                    <>
                      <Icon
                        name={it.entry.kind === "dir" ? "folder" : "file"}
                        size={14}
                        className={it.entry.kind === "dir" ? `ico ${s.cmdIconDir}` : "ico"}
                      />
                      <span>{it.entry.name}</span>
                      <span className={s.cmdsp} />
                      {it.entry.kind === "dir" && !it.entry.broken ? (
                        // 点这句 = Shift+Enter（进下一层）；点行本身 = 整块选中
                        <span
                          className={`${s.cmddesc} ${s.cmddescEnter}`}
                          title="进入这一层"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            activate(it, true);
                          }}
                        >
                          目录 · shift+enter 进入
                        </span>
                      ) : (
                        <span className={s.cmddesc}>
                          {it.entry.broken ? "断链" : fileSize(it.entry.size)}
                        </span>
                      )}
                    </>
                  )}
                </div>
              ))}
              {items.length === 0 ? (
                <div className={s.cmdempty}>
                  {palette.kind === "cmd"
                    ? "没有匹配的指令"
                    : palette.kind === "model"
                      ? "没有匹配的模型（先在「配置 › 模型」里启用）"
                      : listing?.loading
                        ? "读取中…"
                        : listing?.error
                          ? `读取失败：${listing.error}`
                          : "没有匹配的文件"}
                </div>
              ) : null}
              {hiddenFiles > 0 ? (
                <div className={s.cmdempty}>还有 {hiddenFiles} 项，继续输入以过滤</div>
              ) : null}
            </div>
          </div>
        ) : null}

        {statusOpen ? (
          <div className={s.cmdpop} role="dialog" aria-label="运行状态">
            <div className={s.cmdhead}>
              <span>运行状态</span>
              <span className={s.cmdsp} />
              <span className={s.cmdhint}>Esc 关闭</span>
            </div>
            <div className={s.statgrid}>
              {statusRows.map(([k, v]) => (
                <div key={k} style={{ display: "contents" }}>
                  <span className={s.statk}>{k}</span>
                  <span className={s.statv}>{v}</span>
                </div>
              ))}
            </div>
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
          <div className={s.cboxfield}>
            {/* 影子层：与 textarea 同样排版，只负责画 @文件 整块的底色 */}
            <div className={s.cboxmirror} ref={mirrorRef} aria-hidden="true">
              {segs.map((g, i) =>
                g.chip ? (
                  <span
                    key={i}
                    className={g.chip.kind === "dir" ? s.chipDir : s.chipFile}
                  >
                    {g.t}
                  </span>
                ) : (
                  <span key={i}>{g.t}</span>
                ),
              )}
            </div>
            <textarea
              ref={ref}
              className={s.cbox}
              value={text}
              placeholder={PLACEHOLDER}
              data-placeholder={PLACEHOLDER}
              onScroll={(e) => {
                if (mirrorRef.current) mirrorRef.current.scrollTop = e.currentTarget.scrollTop;
              }}
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.currentTarget.selectionStart);
              setStatusOpen(false);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            // 鼠标点 / 拖选 / 键盘移动后：选区两端都挪出整块 —— 块里落不了点。
            // （onSelect 在各浏览器里触发时机不一致，click + keyup 再各兜一次。）
            onSelect={(e) => {
              if (composingRef.current) return;
              const el = e.currentTarget;
              if (!snapSelection(el)) setCaret(el.selectionStart);
            }}
            onClick={(e) => {
              if (!composingRef.current) snapSelection(e.currentTarget);
            }}
            onKeyUp={(e) => {
              if (composingRef.current) return;
              if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") {
                snapSelection(e.currentTarget);
              }
            }}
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
              // 面板开着且有候选：键盘先归面板
              if (open && items.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSel((i) => (i + 1) % items.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSel((i) => (i - 1 + items.length) % items.length);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  const pick = items[active];
                  // Shift+Enter 只对目录有意义（进下一层）；对文件不起作用，
                  // 也不换行 —— 面板开着时键盘归面板。
                  if (pick) activate(pick, e.shiftKey);
                  return;
                }
              }
              // 左右方向键：贴着整块时**整块跳过去**（跳到边框的另一头）。
              // 不拦的话：默认走一格落进块里 → 立刻被 snap 弹回原位 → 光标看着像卡住。
              // 按住 Shift 就是整块扩选（选区永远只可能是「整块全选」或「完全不碰」）。
              if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !e.ctrlKey && !e.metaKey && !e.altKey) {
                const el = e.currentTarget;
                const a0 = el.selectionStart;
                const b0 = el.selectionEnd;
                const left = e.key === "ArrowLeft";
                const backward = el.selectionDirection === "backward";
                // 移动的那一端（折叠时就是光标），另一端是锚点
                const moving = a0 === b0 ? a0 : backward ? a0 : b0;
                const anchor = a0 === b0 ? a0 : backward ? b0 : a0;
                const c = chips.find((x) => (left ? x.end + x.padR === moving : x.start - x.padL === moving));
                if (c) {
                  e.preventDefault();
                  const [l, r] = boxOf(c);
                  const to = left ? l : r;
                  if (e.shiftKey) {
                    el.setSelectionRange(
                      Math.min(anchor, to),
                      Math.max(anchor, to),
                      to < anchor ? "backward" : "forward",
                    );
                  } else {
                    el.setSelectionRange(to, to);
                  }
                  setCaret(to);
                  return;
                }
              }
              // @文件 是整块：光标贴着 / 落在块里，或选区碰到块 → 整块一起删（连同块前后的空格）
              if (e.key === "Backspace" || e.key === "Delete") {
                const range = deleteRange(e.currentTarget, e.key);
                if (range) {
                  e.preventDefault();
                  replaceToken(range[0], range[1], "");
                  return;
                }
              }
              if (e.key === "Escape") {
                if (open) {
                  e.preventDefault();
                  setDismissed(palette?.key ?? null);
                  return;
                }
                if (statusOpen) {
                  e.preventDefault();
                  setStatusOpen(false);
                  return;
                }
              }
              // isComposing：中文输入法选词时的回车是「上屏」，不能当发送
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void onEnter();
              }
            }}
            />
          </div>
        </div>
      </div>

      <div className={s.cbar}>
        <div className={s.sp} />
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

/** amicrew 支持的五档思考强度（值 → 文案）。 */
const THINKING_LABELS: Record<string, string> = {
  off: "关闭",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
};

/**
 * 思考强度选择器 —— 同样持久化到当前 Bot。
 *
 * 展示的是**实际生效**的级别：
 *   - Bot 显式配置了（off/low/medium/high/xhigh）→ 显示它；
 *   - Bot 是「跟随系统」→ 显示全局默认（settings.json 的 `defaultThinkingLevel`，缺省「高」）。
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
      { value: "xhigh", label: `思考 · ${THINKING_LABELS.xhigh}` },
    ];
    // 系统默认值可能超出这五档（pi 还支持 minimal / max）——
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
            ? `思考强度：跟随系统（全局默认 = ${sysLevel}）`
            : "思考强度：跟随系统"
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
