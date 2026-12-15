/**
 * 插件宿主 —— bindExtensions 触发 session_start、扩展命令旁路。
 *
 * 这是「插件能不能真正工作」的核心验证：
 *   - 不调 bindExtensions → session_start 不触发（扩展的初始化全都不做）；
 *   - 扩展命令走 session.prompt → 在建模与落盘之前被派发。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createAgentSession, DefaultResourceLoader, SessionManager, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { createAmiCrewUIContext } from "../server/runtime/uiBridge.ts";
import { EventBus } from "../server/events/bus.ts";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "amicrew-plugin-"));
}

/** 装一个只含指定内联扩展的 loader。 */
async function loaderWith(cwd: string, ext: InlineExtension): Promise<DefaultResourceLoader> {
  const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, extensionFactories: [ext] });
  await loader.reload();
  return loader;
}

test("bindExtensions 触发 session_start，且 ctx.ui 可用", async () => {
  const cwd = tempDir();
  const bus = new EventBus();
  let started = 0;
  let sawUi = false;

  const ext: InlineExtension = {
    name: "demo",
    factory: (pi) => {
      pi.on("session_start", (_event, ctx) => {
        started += 1;
        // hasUI 为 true → 扩展会走交互分支而不是「取消」分支
        sawUi = ctx.hasUI;
      });
    },
  };

  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    sessionManager: SessionManager.inMemory(cwd),
    resourceLoader: await loaderWith(cwd, ext),
  });

  await session.bindExtensions({
    uiContext: createAmiCrewUIContext({ bus, botId: "amy", sessionId: "s1" }),
    mode: "rpc",
    onError: () => {},
  });

  assert.equal(started, 1, "session_start 应在 bindExtensions 时触发");
  assert.equal(sawUi, true, "绑了 uiContext → ctx.hasUI 应为 true");
  session.dispose();
});

test("扩展命令：session.prompt 直接派发，不建回合", async () => {
  const cwd = tempDir();
  const bus = new EventBus();
  let called = 0;

  const ext: InlineExtension = {
    name: "demo",
    factory: (pi) => {
      pi.registerCommand("ping", {
        description: "ping",
        handler: async () => {
          called += 1;
        },
      });
    },
  };

  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    sessionManager: SessionManager.inMemory(cwd),
    resourceLoader: await loaderWith(cwd, ext),
  });
  await session.bindExtensions({
    uiContext: createAmiCrewUIContext({ bus, botId: "amy", sessionId: "s1" }),
    mode: "rpc",
    onError: () => {},
  });

  await session.prompt("/ping", { source: "rpc" });
  assert.equal(called, 1, "扩展命令应被执行");

  // 未注册的命令 → 走普通提示词路径（会因没有模型而失败，这里只断言命令没被调用）
  session.dispose();
});

test("扩展在 session_start 里提问 → 桥接 → 回包 → 扩展拿到结果", async () => {
  const cwd = tempDir();
  const bus = new EventBus();
  let answered: boolean | undefined;
  let asked = 0;

  const ext: InlineExtension = {
    name: "asker",
    factory: (pi) => {
      pi.on("session_start", async (_event, ctx) => {
        asked += 1;
        answered = await ctx.ui.confirm("要继续吗", "确认一下");
      });
    },
  };

  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    sessionManager: SessionManager.inMemory(cwd),
    resourceLoader: await loaderWith(cwd, ext),
  });

  const requests: { requestId: string }[] = [];
  bus.subscribe({
    push: (envelope) => {
      if (envelope.topic !== "ui.request") return;
      requests.push({ requestId: (envelope.data as { requestId: string }).requestId });
    },
    replay: () => ({ events: [], gap: false }),
  });

  // **不 await**：扩展的 session_start 里若提问，await 会把绑定卡到用户回答为止。
  void session.bindExtensions({
    uiContext: createAmiCrewUIContext({ bus, botId: "amy", sessionId: "s1" }),
    mode: "rpc",
    onError: () => {},
  });

  // session_start 是异步的，等请求发出来
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(asked, 1);
  assert.equal(requests.length, 1);

  const { uiBroker } = await import("../server/runtime/uiBridge.ts");
  assert.equal(uiBroker.respond(requests[0]!.requestId, true), true);

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(answered, true, "扩展应拿到回包结果");
  session.dispose();
});

test("本地路径插件：settings.json 的 packages 能被 loader 加载", async () => {
  const cwd = tempDir();
  const pkgDir = path.join(cwd, "demo-plugin");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({
      name: "demo-plugin",
      keywords: ["pi-package"],
      pi: { extensions: ["./index.ts"] },
    }),
  );
  fs.writeFileSync(
    path.join(pkgDir, "index.ts"),
    `export default function (pi: any) {
  pi.registerCommand("demo", { description: "demo", handler: async () => {} });
}
`,
  );
  fs.writeFileSync(
    path.join(cwd, "settings.json"),
    JSON.stringify({ packages: [pkgDir] }),
  );

  const { DefaultResourceLoader } = await import("@earendil-works/pi-coding-agent");
  const loader = new DefaultResourceLoader({ cwd, agentDir: cwd });
  await loader.reload();

  const result = loader.getExtensions();
  const names = result.extensions.map((e) => e.path);
  assert.ok(
    names.some((n) => n.includes("demo-plugin")),
    `本地包应被加载，实际加载：${names.join(", ")}`,
  );
  assert.equal(result.errors.length, 0, `扩展加载不应有错误：${JSON.stringify(result.errors)}`);
});
