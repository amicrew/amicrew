/**
 * HTTP 层：node:http，零 Web 框架。
 *
 * 端点：
 *   POST /rpc      JSON-RPC 2.0（单次单对象，不批量）
 *   GET  /events   SSE 事件流
 *   GET  /*        前端静态文件（web/dist），SPA fallback
 *   POST /upload   附件上传（P1 实现）
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventBus, PROTOCOL_VERSION } from "./events/bus.ts";
import { RpcRegistry } from "./rpc/registry.ts";
import { ProtocolError, isProtocolError, httpStatusFor, type ErrorCode } from "./protocol/errors.ts";
import type { JsonRpcRequest, JsonRpcResponse } from "./protocol/types.ts";
import {
  uploads as defaultUploads,
  MAX_UPLOAD_BYTES,
  type UploadService,
} from "./storage/uploads.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 前端静态目录（web/dist）。 */
export const WEB_DIST = path.resolve(__dirname, "..", "web", "dist");

/**
 * 心跳间隔。
 *
 * 心跳发的是**可被 JS 观测的事件**（topic `heartbeat`），不是 SSE 注释行 `: hb`：
 * 注释行不会触发 EventSource 的任何回调，前端因此无法判断连接是否还活着。
 *
 * 后端重启时 vite 代理对已经流出响应头的 SSE 连接**既不 end 也不销毁**
 * （它只处理 `!res.headersSent` 的情形），浏览器侧连接于是半开挂死、
 * 连 `onerror` 都不触发。没有可观测心跳，前端永远发现不了，只能手动刷新。
 *
 * 心跳帧**不带 `id:`**：这样 `Last-Event-ID` 始终停在最后一个真实事件的 seq，
 * 重连时的游标不会被心跳污染。
 */
export const HEARTBEAT_MS = 10_000;

export type HttpServerOptions = {
  bus: EventBus;
  registry: RpcRegistry;
  /** 允许的 Origin 主机（默认同源）；为空表示不校验 */
  allowedOrigins?: string[];
  /** 是否要求会话口令 */
  authRequired?: boolean;
  /** 附件上传服务；不传则用默认实例（按 bot 隔离到 ~/.amicrew/bots/<id>/blobs/）。 */
  uploads?: UploadService;
};

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req: http.IncomingMessage, limitBytes = 8 * 1024 * 1024): Promise<string> {
  return readBinary(req, limitBytes).then((buf) => buf.toString("utf8"));
}

/** 读二进制请求体（附件上传用 —— 附件是二进制，不能按 utf8 解）。 */
function readBinary(req: http.IncomingMessage, limitBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(
          new ProtocolError("PAYLOAD_TOO_LARGE", "Request body too large", { limitBytes }),
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function createServer(opts: HttpServerOptions): http.Server {
  const { bus, registry } = opts;
  const uploads = opts.uploads ?? defaultUploads;

  return http.createServer((req, res) => {
    void handle(req, res).catch((err) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const code: ErrorCode = isProtocolError(err) ? err.code : "INTERNAL";
      sendJson(res, httpStatusFor(code), {
        error: isProtocolError(err)
          ? err.toJSON()
          : { code: "INTERNAL", message: "Internal error" },
      });
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname;

    // 跨站 Origin 拒绝（web-transport.test 覆盖）
    if (!checkOrigin(req)) {
      sendJson(res, 403, {
        error: { code: "FORBIDDEN", message: "Cross-origin request rejected" },
      });
      return;
    }

    if (pathname === "/rpc") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: { code: "INVALID_ARGUMENT", message: "Use POST" } });
        return;
      }
      await handleRpc(req, res);
      return;
    }

    if (pathname === "/events") {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: { code: "INVALID_ARGUMENT", message: "Use GET" } });
        return;
      }
      handleEvents(req, res, url);
      return;
    }

    if (pathname === "/upload") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: { code: "INVALID_ARGUMENT", message: "Use POST" } });
        return;
      }
      await handleUpload(req, res, url);
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      serveStatic(pathname, res);
      return;
    }

    sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
  }

  function checkOrigin(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true; // 同源 / 非浏览器客户端
    const allowed = opts.allowedOrigins;
    if (!allowed || allowed.length === 0) {
      // 默认只允许与 Host 同源
      try {
        const originHost = new URL(origin).host;
        return originHost === req.headers.host;
      } catch {
        return false;
      }
    }
    return allowed.includes(origin);
  }

  async function handleRpc(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let parsed: unknown;
    try {
      const raw = await readBody(req);
      parsed = JSON.parse(raw);
    } catch (err) {
      const code = isProtocolError(err) ? err.code : "INVALID_ARGUMENT";
      sendJson(res, httpStatusFor(code), {
        jsonrpc: "2.0",
        id: null,
        error: {
          code,
          message: isProtocolError(err) ? err.message : "Invalid JSON body",
        },
      });
      return;
    }

    const reqObj = parsed as Partial<JsonRpcRequest>;
    const id = reqObj.id ?? null;

    if (typeof reqObj.method !== "string") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        error: { code: "INVALID_ARGUMENT", message: "Missing method" },
      } satisfies JsonRpcResponse);
      return;
    }

    try {
      const result = await registry.call(reqObj.method, reqObj.params ?? {}, {
        bus,
        requestId: id,
      });
      sendJson(res, 200, { jsonrpc: "2.0", id, result } satisfies JsonRpcResponse);
    } catch (err) {
      const code: ErrorCode = isProtocolError(err) ? err.code : "INTERNAL";
      const body: JsonRpcResponse = {
        jsonrpc: "2.0",
        id,
        error: isProtocolError(err)
          ? err.toJSON()
          : { code: "INTERNAL", message: "Internal error" },
      };
      sendJson(res, 200, body);
    }
  }

  /**
   * 附件上传。
   *
   * 请求体是**原始二进制**（不是 multipart —— 少一层解析，少一处出错点）：
   *   - `?botId=<id>`   —— 附件归属哪个 bot（决定落哪个目录）
   *   - `X-File-Name`   —— 原始文件名（URI 编码）
   *   - `Content-Type`  —— MIME（可省，服务端会按扩展名猜）
   *
   * 返回协议层的 Attachment（`ref` 是不透明句柄，不是路径）。
   */
  async function handleUpload(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> {
    const botId = url.searchParams.get("botId")?.trim();
    if (!botId) {
      sendJson(res, 400, {
        error: { code: "INVALID_ARGUMENT", message: "缺少 botId" },
      });
      return;
    }
    const rawName = req.headers["x-file-name"];
    const name = typeof rawName === "string" ? decodeURIComponent(rawName) : "";
    if (!name) {
      sendJson(res, 400, {
        error: { code: "INVALID_ARGUMENT", message: "缺少 X-File-Name" },
      });
      return;
    }
    const contentType = req.headers["content-type"];
    const mimeType =
      typeof contentType === "string" ? contentType.split(";")[0]!.trim() : undefined;

    const bytes = await readBinary(req, MAX_UPLOAD_BYTES);
    const attachment = uploads.save(botId, { name, mimeType, bytes });
    sendJson(res, 200, attachment);
  }

  function handleEvents(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): void {
    res.writeHead(200, SSE_HEADERS);
    // 立即 flush 一次，保证客户端拿到响应头
    res.write(": connected\n\n");

    // 断点游标两个来源：
    //   - `Last-Event-ID`：浏览器 EventSource 自己重连时带（同一条连接链内）；
    //   - `?since=`：我们前端重连监管器**新建** EventSource 时必须显式带
    //     —— 新实例没有历史 id，浏览器不会补 `Last-Event-ID`（见 web/src/lib/events.ts）。
    const lastEventId = req.headers["last-event-id"];
    const cursor =
      typeof lastEventId === "string" ? lastEventId : url.searchParams.get("since");
    const fromSeq = cursor ? Number.parseInt(cursor, 10) : 0;

    if (Number.isFinite(fromSeq) && fromSeq > 0) {
      const { events, gap } = bus.replay(fromSeq);
      if (gap) {
        const sync = bus.emitSyncRequired(fromSeq);
        writeEvent(res, sync);
      } else {
        for (const env of events) writeEvent(res, env);
      }
    }

    const unsubscribe = bus.subscribe({
      push: (envelope) => writeEvent(res, envelope),
      replay: (seq) => bus.replay(seq),
    });

    const heartbeat = setInterval(() => {
      // seq 取当前最大值：不推进全局游标、也不进环形缓冲，
      // 否则高频心跳会把真实事件挤出 4096 条的窗口。
      const beat = {
        v: PROTOCOL_VERSION,
        seq: bus.seq,
        ts: Date.now(),
        topic: "heartbeat",
        data: {},
      };
      res.write(`event: heartbeat\ndata: ${JSON.stringify(beat)}\n\n`);
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  }

  function serveStatic(pathname: string, res: http.ServerResponse): void {
    if (!fs.existsSync(WEB_DIST)) {
      sendJson(res, 404, {
        error: {
          code: "NOT_FOUND",
          message: `Frontend not built. Run: npm run web:build (expected ${WEB_DIST})`,
        },
      });
      return;
    }
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const distRoot = path.resolve(WEB_DIST);
    const target = path.resolve(distRoot, rel);
    // 防目录穿越。
    // 不能用 startsWith(distRoot) —— 兄弟目录 dist-evil 也会以 distRoot 开头。
    const relative = path.relative(distRoot, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      sendJson(res, 403, { error: { code: "FORBIDDEN", message: "Path traversal rejected" } });
      return;
    }
    let file = target;
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(WEB_DIST, "index.html"); // SPA fallback
      if (!fs.existsSync(file)) {
        sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
        return;
      }
    }
    const ext = path.extname(file).toLowerCase();
    const content = fs.readFileSync(file);
    // 缓存策略：
    //   - index.html / SPA fallback —— 必须 no-cache。它引用的是带 hash 的资产文件名，
    //     而 vite 构建会清空上一版的资产目录。若 index.html 被缓存，刷新时浏览器仍会
    //     请求那个已被删除的旧 hash 资产 → 404 → 页面白屏（必须整页刷新才能恢复）。
    //   - 带 hash 的资产 —— immutable 长缓存，文件名变了自然失效。
    const isHashedAsset = /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(path.basename(file));
    res.writeHead(200, {
      "Content-Type": MIME[ext] ?? "application/octet-stream",
      "Content-Length": content.length,
      "Cache-Control": isHashedAsset
        ? "public, max-age=31536000, immutable"
        : "no-cache, no-store, must-revalidate",
    });
    res.end(content);
  }
}

function writeEvent(res: http.ServerResponse, envelope: { seq: number; topic: string }): void {
  res.write(`id: ${envelope.seq}\nevent: ${envelope.topic}\ndata: ${JSON.stringify(envelope)}\n\n`);
}
