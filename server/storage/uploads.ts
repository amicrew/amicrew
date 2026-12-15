/**
 * 附件上传 —— 上传的文件**落到 Bot 的工作目录**（`bot.workspacePath`），
 * 并**保持原文件名**；索引 `_index.json` 仍放在 `~/.amicrew/bots/<botId>/blobs/`，
 * 记录每个附件的元信息（名字、类型、大小、落盘绝对路径）。
 *
 * ## 为什么落在工作目录而不是 blobs/
 *
 * 模型本来就以工作目录为家（`read` / `grep` / `edit` 都在那）。
 * 附件落在工作目录里，用户上传的 `spec.md` 就是工作目录里的 `spec.md` ——
 * 模型不需要先知道一个随机路径再 `read`，人也能直接在自己的编辑器里看到它。
 * 早期落在 `blobs/att_xxxx.bin` 的后果是：模型拿到一串乱码名字，
 * 用户在工作目录里根本找不到自己刚传的文件。
 *
 * ## 协议里客户端只拿到一个不透明句柄
 *
 * `Attachment.ref` = 附件 id（如 `att_ab12cd34`），**不是文件路径**。
 * 服务端按 id 查索引拿真实路径。
 *
 * 为什么不把路径交给客户端：客户端能自报路径，就等于让它指定
 * 服务端要读哪个文件 —— 那是任意文件读取（把 `~/.amicrew/auth.json`
 * 当附件传上去，模型就看到了凭证）。句柄不可枚举、不可伪造，
 * 查不到就是查不到。
 *
 * ## 索引为什么放磁盘（且不放进工作目录）
 *
 * 进程重启后，已经上传但还没发送的附件仍要能用（用户可能上传后刷新页面）。
 * 索引跟着文件走，重启不丢。
 * 不放工作目录是因为工作目录是**模型的**地盘：`_index.json` 混进去，
 * 模型扫目录时会把它当内容读，用户也会看到一个不属于自己的文件。
 */
import fs from "node:fs";
import path from "node:path";
import { ProtocolError } from "../protocol/errors.ts";
import { shortId } from "../protocol/ids.ts";
import type { Attachment } from "../protocol/types.ts";
import { ensureDir, paths, readJsonFile, writeFileAtomic } from "../paths.ts";

/** 单个附件的上限（20MB）—— 够放截图与常见文档，再大就该走外链了。 */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** 索引文件名（放在 blobs 目录里，与附件索引同址，不进工作目录）。 */
const INDEX_FILE = "_index.json";

/** 文件名长度上限（字节）—— 大多数文件系统卡 255，留出重名后缀的余量。 */
const MAX_NAME_BYTES = 180;

type IndexEntry = {
  /** 落盘文件名（工作目录里的真实名字，可能带重名后缀）。 */
  name: string;
  mimeType: string;
  size: number;
  kind: "image" | "file";
  /** 落盘绝对路径 —— 存绝对路径而不是「工作目录 + 文件名」，工作目录被改过也不丢。 */
  path?: string;
  /** 旧格式：`blobs/` 里的 `<id>.bin`（仅历史附件有）。 */
  file?: string;
};

type Index = Record<string, IndexEntry>;

/** 图片类型 —— 这类附件会作为图片块直接进模型上下文。 */
function isImageMime(mimeType: string): boolean {
  return mimeType.toLowerCase().startsWith("image/");
}

/** 猜 MIME（浏览器没给 Content-Type 时用）。 */
function guessMime(name: string): string {
  const ext = path.extname(name).toLowerCase();
  const table: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".json": "application/json",
    ".csv": "text/csv",
    ".log": "text/plain",
    ".ts": "text/plain",
    ".js": "text/plain",
    ".py": "text/plain",
  };
  return table[ext] ?? "application/octet-stream";
}

/** Windows 保留设备名 —— 叫 `con.txt` 的文件在 Windows 上根本建不出来。 */
const RESERVED_WIN_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

/**
 * 把客户端给的文件名洗成一个「安全但尽量保持原样」的落盘名。
 *
 * 要保住的：中文、空格、括号、多个点、大小写 —— 用户看到的仍是自己那个文件名。
 * 必须洗掉的：
 *   - 目录成分（`../../evil.txt`）—— 唯一的目的地是工作目录，不能由名字指定路径；
 *   - `/ \ : * ? " < > |` 与控制字符 —— Windows 建不出来，Linux 建出来也没法跨平台；
 *   - 首尾空白、尾部点 —— Windows 会静默吃掉尾部的点，`a.` 和 `a` 会打架；
 *   - 开头的点 —— 别在用户工作目录里造隐藏文件；
 *   - Windows 保留名 —— 加下划线前缀。
 */
export function safeFileName(raw: string): string {
  // 先统一分隔符再取最后一段：`a\b/c.txt` 和 `../../c.txt` 都只剩 `c.txt`。
  const last = raw.replace(/[\\/]+/g, "/").split("/").pop() ?? "";
  let name = last
    // 非法字符与不可见控制字符统统换掉，不做删除 —— 删除可能把 `a/b.txt` 拼成 `ab.txt`，
    // 一个名字撞上另一个名字比多一个下划线更难解释。
    .replace(/[<>:"|?*\u0000-\u001f\u007f]/g, "_")
    .trim()
    .replace(/[. ]+$/g, "")
    .replace(/^\.+/, "");
  if (!name) name = "upload";
  if (RESERVED_WIN_NAME.test(name)) name = `_${name}`;
  return clampName(name);
}

/** 超长名字截断（保留扩展名），保证能落盘。 */
function clampName(name: string): string {
  if (Buffer.byteLength(name) <= MAX_NAME_BYTES) return name;
  const ext = path.extname(name).slice(0, 32);
  let base = name.slice(0, name.length - ext.length);
  while (base.length > 0 && Buffer.byteLength(base + ext) > MAX_NAME_BYTES) {
    base = base.slice(0, -1);
  }
  return `${base || "upload"}${ext}`;
}

/**
 * 在工作目录里给这个名字找一个空位。
 *
 * 重名**不覆盖** —— 工作目录是用户的代码目录，同名文件很可能是他正在用的那份，
 * 上传一个 `main.ts` 就把它顶掉是不可接受的损失。改成 `main (2).ts`，
 * 文件名仍然一眼可读，且绝不静默吃掉已有文件。
 */
function uniquePathIn(dir: string, name: string): string {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length) || "upload";
  for (let i = 1; i <= 999; i++) {
    const candidate = i === 1 ? name : `${base} (${i})${ext}`;
    const full = path.join(dir, candidate);
    if (!exists(full)) return full;
  }
  return path.join(dir, `${base} (${Date.now()})${ext}`);
}

function exists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Bot 的工作目录（取自 `bot.json` 的 `workspace_path`）。
 *
 * 直接读文件而不走 BotRegistry：storage 层不该依赖 Bot 业务层，
 * 而且这里只需要一个字段。
 */
export function botWorkspaceDir(botId: string): string {
  const file = readJsonFile<{ workspace_path?: string }>(paths.botConfigFile(botId));
  const ws = file?.workspace_path?.trim();
  return ws || path.join(paths.botDir(botId), "workspace");
}

/**
 * 附件服务。
 *
 * - 内容落 `destDir(botId)`（Bot 工作目录，保持原文件名）；
 * - 索引落 `indexDir(botId)`（`blobs/`，只存元信息）。
 *
 * 目录按 bot 隔离 —— 附件属于某个 bot 的会话，别的 bot 不该读到。
 */
export class UploadService {
  #indexDir: (botId: string) => string;
  #destDir: (botId: string) => string;
  #maxBytes: number;

  constructor(opts: {
    /** 附件内容落盘目录（Bot 工作目录）。 */
    destDir: (botId: string) => string;
    /** 索引目录，默认与内容同址。 */
    indexDir?: (botId: string) => string;
    maxBytes?: number;
  }) {
    this.#destDir = opts.destDir;
    this.#indexDir = opts.indexDir ?? opts.destDir;
    this.#maxBytes = opts.maxBytes ?? MAX_UPLOAD_BYTES;
  }

  /**
   * 存一个附件，返回协议层的描述（`ref` 是句柄，不是路径）。
   *
   * `opts.subdir`：内容落到工作目录下的子目录（渠道入站附件用
   * `channels/<渠道id>/`，免得把用户的工作目录根塞满截图）。
   * 只允许相对路径，且落点必须在工作目录之内 —— 越界直接报错。
   */
  save(
    botId: string,
    file: { name: string; mimeType?: string; bytes: Buffer },
    opts: { subdir?: string } = {},
  ): Attachment {
    const rawName = file.name?.trim();
    if (!rawName) {
      throw new ProtocolError("INVALID_ARGUMENT", "缺少文件名", { botId });
    }
    if (file.bytes.length === 0) {
      throw new ProtocolError("INVALID_ARGUMENT", `文件为空：${rawName}`, { botId });
    }
    if (file.bytes.length > this.#maxBytes) {
      throw new ProtocolError(
        "PAYLOAD_TOO_LARGE",
        `文件超过上限（${Math.floor(this.#maxBytes / 1024 / 1024)}MB）：${rawName}`,
        { botId, size: file.bytes.length, limit: this.#maxBytes },
      );
    }

    const id = shortId("att");
    const mimeType = normalizeMime(file.mimeType, rawName);
    const base = path.resolve(this.#destDir(botId));
    const dir = opts.subdir ? path.resolve(base, opts.subdir) : base;
    // 子目录只能是工作目录之内 —— 渠道 id 若被改成 `../../etc` 也不能写到外面去。
    if (dir !== base && !dir.startsWith(base + path.sep)) {
      throw new ProtocolError("INVALID_ARGUMENT", `附件目录越界：${opts.subdir}`, { botId });
    }
    ensureDir(dir);

    const target = uniquePathIn(dir, safeFileName(rawName));
    // 兜底断言：名字里已无分隔符，落点必须就在 destDir 下一层。
    // 真走到这里说明上面的清洗被改坏了 —— 宁可报错也不写到别处。
    if (path.dirname(target) !== dir) {
      throw new ProtocolError("INTERNAL", `附件落点越界：${target}`, { botId, dir });
    }

    try {
      fs.writeFileSync(target, file.bytes);
    } catch (err) {
      throw new ProtocolError(
        "INTERNAL",
        `写入工作目录失败：${path.dirname(target)}（${err instanceof Error ? err.message : String(err)}）`,
        { botId, dir },
      );
    }

    const entry: IndexEntry = {
      name: path.basename(target),
      mimeType,
      size: file.bytes.length,
      kind: isImageMime(mimeType) ? "image" : "file",
      path: target,
    };
    const index = this.#readIndex(botId);
    index[id] = entry;
    this.#writeIndex(botId, index);

    return {
      id,
      kind: entry.kind,
      name: entry.name,
      mimeType,
      size: entry.size,
      ref: id,
    };
  }

  /** 查一个附件的元信息（句柄不存在 → undefined）。 */
  get(botId: string, ref: string): Attachment | undefined {
    const entry = this.#readIndex(botId)[ref];
    if (!entry) return undefined;
    return {
      id: ref,
      kind: entry.kind,
      name: entry.name,
      mimeType: entry.mimeType,
      size: entry.size,
      ref,
    };
  }

  /** 读附件内容（图片要转 base64 喂给模型）。句柄不存在 → undefined。 */
  read(botId: string, ref: string): Buffer | undefined {
    const file = this.#fileOf(botId, ref);
    if (!file) return undefined;
    try {
      return fs.readFileSync(file);
    } catch {
      return undefined;
    }
  }

  /** 附件的真实路径（只给服务端内部用 —— 给模型的是路径文本，让它自己去读）。 */
  pathOf(botId: string, ref: string): string | undefined {
    return this.#fileOf(botId, ref);
  }

  /** 索引项 → 绝对路径（兼容历史格式：旧条目只有 `blobs/<id>.bin` 的相对名）。 */
  #fileOf(botId: string, ref: string): string | undefined {
    const entry = this.#readIndex(botId)[ref];
    if (!entry) return undefined;
    if (entry.path) return entry.path;
    if (entry.file) return path.join(this.#indexDir(botId), entry.file);
    return undefined;
  }

  #readIndex(botId: string): Index {
    const file = path.join(this.#indexDir(botId), INDEX_FILE);
    const value = readJsonFile<Index>(file);
    return value && typeof value === "object" ? value : {};
  }

  #writeIndex(botId: string, index: Index): void {
    const file = path.join(this.#indexDir(botId), INDEX_FILE);
    writeFileAtomic(file, JSON.stringify(index, null, 2));
  }
}

/**
 * 默认实例 —— 内容落 `bot.workspacePath`（保持原名），索引落 `bots/<botId>/blobs/`。
 */
export const uploads = new UploadService({
  destDir: (botId) => botWorkspaceDir(botId),
  indexDir: (botId) => paths.blobsDir(botId),
});

/**
 * 定 MIME：浏览器给的 `application/octet-stream` 等于「我不知道」，
 * 此时按扩展名猜 —— 否则所有文件都会被当成二进制，图片也享受不到图片块。
 */
function normalizeMime(mimeType: string | undefined, name: string): string {
  const t = mimeType?.trim().toLowerCase();
  if (!t || t === "application/octet-stream" || t === "binary/octet-stream") {
    return guessMime(name);
  }
  return mimeType!.trim();
}

/**
 * 把句柄列表解析成附件元信息。
 *
 * 句柄查不到就**报错**，不静默丢弃 —— 用户上传了却悄悄没传上去，
 * 比明确失败更难排查（同「静默回退比失败更糟」的判断）。
 */
export function resolveAttachments(
  svc: UploadService,
  botId: string,
  refs: string[] | undefined,
): Attachment[] {
  if (!refs || refs.length === 0) return [];
  const out: Attachment[] = [];
  for (const ref of refs) {
    const att = svc.get(botId, ref);
    if (!att) {
      throw new ProtocolError("INVALID_ARGUMENT", `附件不存在或已过期：${ref}`, {
        botId,
        ref,
      });
    }
    out.push(att);
  }
  return out;
}
