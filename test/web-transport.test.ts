/**
 * web-transport —— HTTP 层行为。
 *
 * 覆盖：RPC 成功/失败、SSE 响应头、Last-Event-ID 补发、跨站 Origin 拒绝、目录穿越。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { createServer } from "../server/http.ts";
import { EventBus } from "../server/events/bus.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { createRegistry } from "../server/rpc/methods.ts";

async function startServer() {
  const bots = new BotRegistry();
  const bus = new EventBus();
  const index = new SessionIndex();
  const registry = createRegistry({
    bots,
    bus,
    index,
    startedAt: Date.now(),
    version: "0.1.0",
  });
  const server = createServer({ bus, registry });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  return { server, base, bus, bots };
}

function rpc(base: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return fetch(`${base}/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: "c-1", method, params }),
  });
}

test("RPC 成功返回 result", async () => {
  await withTempHome(async () => {
    const { server, base, bots } = await startServer();
    try {
      bots.ensurePrimary("/tmp/ws");
      const res = await rpc(base, "bot.list");
      assert.equal(res.status, 200);
      const body = (await res.json()) as { jsonrpc: string; id: string; result: { bots: unknown[] } };
      assert.equal(body.jsonrpc, "2.0");
      assert.equal(body.id, "c-1");
      assert.equal(body.result.bots.length, 1);
    } finally {
      server.close();
    }
  });
});

test("RPC 业务错误返回 error 对象（HTTP 仍 200）", async () => {
  await withTempHome(async () => {
    const { server, base } = await startServer();
    try {
      const res = await rpc(base, "bot.get", { botId: "nope" });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { error: { code: string; message: string } };
      assert.equal(body.error.code, "NOT_FOUND");
    } finally {
      server.close();
    }
  });
});

test("未知方法 → INVALID_ARGUMENT；已登记未实现 → UNSUPPORTED", async () => {
  await withTempHome(async () => {
    const { server, base } = await startServer();
    try {
      const unknown = (await (await rpc(base, "does.not.exist")).json()) as { error: { code: string } };
      assert.equal(unknown.error.code, "INVALID_ARGUMENT");

      const unimplemented = (await (await rpc(base, "mcp.list")).json()) as { error: { code: string } };
      assert.equal(unimplemented.error.code, "UNSUPPORTED");
    } finally {
      server.close();
    }
  });
});

test("SSE 响应头符合协议要求", async () => {
  await withTempHome(async () => {
    const { server, base } = await startServer();
    try {
      const res = await fetch(`${base}/events`, { headers: { Accept: "text/event-stream" } });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
      assert.match(res.headers.get("cache-control") ?? "", /no-transform/);
      assert.equal(res.headers.get("x-accel-buffering"), "no");
      await res.body?.cancel();
    } finally {
      server.close();
    }
  });
});

test("SSE 用 Last-Event-ID 补发连续事件", async () => {
  await withTempHome(async () => {
    const { server, base, bus } = await startServer();
    try {
      const a = bus.emit("notice", { level: "info", title: "a" });
      const b = bus.emit("notice", { level: "info", title: "b" });
      const c = bus.emit("notice", { level: "info", title: "c" });

      // seq 起点取进程启动时刻（重启安全），所以这里不能用 1/2/3 这类字面值
      // 当游标 —— 用实际发出的 seq，测试才不依赖起点。
      const res = await fetch(`${base}/events`, { headers: { "Last-Event-ID": String(a.seq) } });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      // 读够 3 帧（含首帧 : connected）
      while (!buf.includes(`id: ${c.seq}`)) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      await reader.cancel();

      assert.match(buf, new RegExp(`id: ${b.seq}\\b`));
      assert.match(buf, new RegExp(`id: ${c.seq}\\b`));
      assert.doesNotMatch(buf, new RegExp(`id: ${a.seq}\\b`));
    } finally {
      server.close();
    }
  });
});

test("SSE 用 ?since= 补发（前端重连监管器重建 EventSource 时没有 Last-Event-ID）", async () => {
  await withTempHome(async () => {
    const { server, base, bus } = await startServer();
    try {
      const a = bus.emit("notice", { level: "info", title: "a" });
      const b = bus.emit("notice", { level: "info", title: "b" });

      // 浏览器新建 EventSource 时不带 Last-Event-ID（那是同一条连接链才有的），
      // 前端重连监管器因此改用 ?since= 传游标。两条路径必须等价。
      const res = await fetch(`${base}/events?since=${a.seq}`);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const deadline = Date.now() + 5000;
      while (!buf.includes(`id: ${b.seq}`) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      await reader.cancel();

      assert.match(buf, new RegExp(`id: ${b.seq}\\b`));
      assert.doesNotMatch(buf, new RegExp(`id: ${a.seq}\\b`));
    } finally {
      server.close();
    }
  });
});

test("SSE：重启后持上个进程的游标 → 发 sync.required", async () => {
  await withTempHome(async () => {
    const { server, base, bus } = await startServer();
    try {
      bus.emit("notice", { level: "info", title: "a" });

      // 游标 1 只能来自「seq 从 1 起算」的旧进程。
      // 新进程 seq 起点是启动时刻，游标落在区间外 → 必须判 gap，
      // 否则页面会以为事件是连续的、既不重建历史也不会发现漏了事件。
      const res = await fetch(`${base}/events`, { headers: { "Last-Event-ID": "1" } });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const deadline = Date.now() + 5000;
      while (!buf.includes("sync.required") && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      await reader.cancel();

      assert.match(buf, /event: sync\.required/);
      assert.match(buf, /"reason":"gap"/);
    } finally {
      server.close();
    }
  });
});

test("跨站 Origin 的 POST /rpc 被拒", async () => {
  await withTempHome(async () => {
    const { server, base } = await startServer();
    try {
      const res = await rpc(base, "bot.list", {}, { Origin: "http://evil.example" });
      assert.equal(res.status, 403);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, "FORBIDDEN");
    } finally {
      server.close();
    }
  });
});

test("同源 Origin 放行", async () => {
  await withTempHome(async () => {
    const { server, base } = await startServer();
    try {
      const origin = new URL(base).origin;
      const res = await rpc(base, "bot.list", {}, { Origin: origin });
      assert.equal(res.status, 200);
    } finally {
      server.close();
    }
  });
});

test("非法 JSON 返回 INVALID_ARGUMENT", async () => {
  await withTempHome(async () => {
    const { server, base } = await startServer();
    try {
      const res = await fetch(`${base}/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not json",
      });
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, "INVALID_ARGUMENT");
    } finally {
      server.close();
    }
  });
});

test("静态资源路径穿越被拒", async () => {
  await withTempHome(async () => {
    const { server, base } = await startServer();
    try {
      // 注：WHATWG URL 会在 URL 层把 /../ 规范化掉，服务端 pathname 里不会残留 ".."，
      // 所以真正要断言的是**读不到 dist 之外的文件**，而不是某个不可达的 403 分支。
      const outside = await rawGet(base, "/../package.json");
      // SPA fallback 返回的是 dist/index.html（标题含产品名），不能用产品名做泄漏标记，
      // 改用只出现在根 package.json 里的依赖名。
      assert.ok(
        !outside.body.includes("@earendil-works/pi-coding-agent"),
        "不应泄露 dist 之外的文件",
      );
      assert.ok(!outside.body.includes("\"name\""), "不应返回 dist 之外的文件内容");

      // 编码过的斜杠同样不能穿越
      const encoded = await rawGet(base, "/%2e%2e%2fpackage.json");
      assert.ok(!encoded.body.includes("\"name\""), "不应返回 dist 之外的文件内容");

      // dist 内不存在的路径走 SPA fallback（返回 index.html），不是 404
      const spa = await rawGet(base, "/some/client/route");
      assert.equal(spa.status, 200);
      assert.ok(spa.body.includes("<!doctype html>"), "未知路径应回落到 index.html");
    } finally {
      server.close();
    }
  });
});

/** 发一个不规范化路径的 GET，返回状态码与响应体。 */
function rawGet(
  base: string,
  rawPath: string,
): Promise<{ status: number; body: string }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: url.hostname, port: url.port, method: "GET", path: rawPath },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("事件总线：RPC 触发的 bot.created 进入 SSE 流", async () => {
  await withTempHome(async (home) => {
    const { server, base, bots } = await startServer();
    try {
      bots.ensurePrimary(home);
      const res = await fetch(`${base}/events`);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      const readSome = async (): Promise<string> => {
        const { value } = await reader.read();
        return decoder.decode(value, { stream: true });
      };
      await readSome(); // 首帧 : connected

      // 工作目录必须已存在（见 bot.create 的入参校验），所以用临时 home 而不是 "/tmp/ws"。
      const created = await rpc(base, "bot.create", { name: "T", workspacePath: home });
      const body = (await created.json()) as { result?: unknown; error?: { code: string; message: string } };
      // 先断言 RPC 本身成功：否则这里会退化成「读满 5 帧心跳（≈50s）后断言失败」，
      // 报错信息里只有心跳，看不出真正原因。
      assert.equal(body.error, undefined, `bot.create 失败：${body.error?.code} ${body.error?.message}`);

      let buf = "";
      const deadline = Date.now() + 5000;
      while (!buf.includes("bot.created") && Date.now() < deadline) {
        buf += await readSome();
      }
      await reader.cancel();
      assert.match(buf, /event: bot\.created/);
    } finally {
      server.close();
    }
  });
});

test("bot.create：工作目录不存在 → INVALID_ARGUMENT（不悄悄建目录）", async () => {
  await withTempHome(async (home) => {
    const { server, base, bots } = await startServer();
    try {
      bots.ensurePrimary(home);
      const missing = path.join(home, "does-not-exist");
      const res = await rpc(base, "bot.create", { name: "T", workspacePath: missing });
      const body = (await res.json()) as { error?: { code: string; data?: { field?: string } } };
      assert.equal(body.error?.code, "INVALID_ARGUMENT");
      assert.equal(body.error?.data?.field, "workspacePath");
      // 目录不能被顺手建出来
      assert.equal(fs.existsSync(missing), false);
    } finally {
      server.close();
    }
  });
});
