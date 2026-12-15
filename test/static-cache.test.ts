/**
 * static-cache —— 前端静态资源的缓存策略。
 *
 * 背景（真实事故）：vite 构建会清空上一版的 dist 资产目录，而 index.html 引用的是
 * 带 hash 的资产文件名。若浏览器缓存了旧 index.html，发版后刷新页面仍会请求那个
 * 已被删除的旧 hash 资产 → 404 → 页面白屏，只能手动强刷才能恢复。
 *
 * 因此：index.html / SPA fallback 必须 no-cache；带 hash 的资产才 immutable。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "../server/http.ts";
import { EventBus } from "../server/events/bus.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { createRegistry } from "../server/rpc/methods.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIST = path.join(REPO, "web", "dist");

async function startServer() {
  const bus = new EventBus();
  const registry = createRegistry({
    bots: new BotRegistry(),
    bus,
    index: new SessionIndex(),
    startedAt: Date.now(),
    version: "0.1.0",
  });
  const server = createServer({ bus, registry });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return { server, base: `http://127.0.0.1:${addr.port}` };
}

test("静态资源缓存：index.html 与 SPA fallback 不缓存，带 hash 的资产才 immutable", async () => {
  if (!fs.existsSync(WEB_DIST)) {
    // 没构建过前端就跳过 —— 不因为缺 dist 而让整个测试套件变红。
    return;
  }
  const { server, base } = await startServer();
  try {
    // ① 首页
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-type") ?? "", /text\/html/);
    const cc = index.headers.get("cache-control") ?? "";
    assert.match(cc, /no-cache/, "index.html 必须 no-cache，否则发版后刷新会 404 白屏");

    // ② SPA fallback（前端路由）
    const spa = await fetch(`${base}/some/deep/route`);
    assert.equal(spa.status, 200);
    assert.match(spa.headers.get("cache-control") ?? "", /no-cache/, "SPA fallback 同样不能缓存");

    // ③ 带 hash 的资产 → 长缓存
    const assetsDir = path.join(WEB_DIST, "assets");
    const files = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir) : [];
    const hashed = files.find((f) => /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(f));
    if (hashed) {
      const asset = await fetch(`${base}/assets/${hashed}`);
      assert.equal(asset.status, 200);
      assert.match(
        asset.headers.get("cache-control") ?? "",
        /immutable/,
        "带 hash 的资产文件名变了自然失效，可以长缓存",
      );
    }
  } finally {
    server.close();
  }
});
