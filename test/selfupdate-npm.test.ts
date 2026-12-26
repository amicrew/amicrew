/**
 * npm 安装形态（`npx amicrew` 装到 `~/.amicrew/app/node_modules/amicrew`）的自更新通道。
 *
 * 覆盖：
 *   - 识别：有 .git 或不在 node_modules 里 → 还是 git 模式；
 *   - npm 模式不碰 git，直接装 `amicrew@latest` → 写重启请求 → 退出码 75；
 *   - 版本没变 → 不写重启请求、不退出；
 *   - 连续启动失败 → 回滚到上一个可用版本号（装 `amicrew@<那一版>`）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { SelfUpdateService, RESTART_EXIT_CODE } from "../server/selfupdate/service.ts";
import { appDirOf, isNpmInstall, packageVersion } from "../server/selfupdate/npm.ts";
import { bumpAttempts, readGoodCommit, readPendingRestart, writeGoodCommit } from "../server/selfupdate/store.ts";
import type { InstallResult } from "../server/selfupdate/npm.ts";

// 测试里默认当成「有 supervisor 托管」—— 否则重启请求会被拒。
process.env.AMICREW_SUPERVISED = "1";

/** 造一个 npm 布局：<home>/app/node_modules/amicrew（带 package.json + dist/index.js，没有 .git）。 */
function makeNpmInstall(home: string, version = "1.2.3"): string {
  const root = path.join(home, "app", "node_modules", "amicrew");
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "amicrew", version }));
  fs.writeFileSync(path.join(root, "dist", "index.js"), "// stub\n");
  return root;
}

test("识别：node_modules 里没有 .git 且有 dist/index.js → npm 形态", async () => {
  await withTempHome(async (home) => {
    const root = makeNpmInstall(home);
    assert.equal(isNpmInstall(root), true);
    assert.equal(appDirOf(root), path.join(home, "app"));
    assert.equal(packageVersion(root), "1.2.3");
  });
});

test("识别：有 .git（源码部署）或不在 node_modules 里 → 不是 npm 形态", async () => {
  await withTempHome(async (home) => {
    const withGit = makeNpmInstall(home);
    fs.mkdirSync(path.join(withGit, ".git"));
    assert.equal(isNpmInstall(withGit), false, "有 .git 就是 git 仓库");

    // 不在 node_modules 里（用户解压的源码）
    const plain = path.join(home, "plain", "dist");
    fs.mkdirSync(plain, { recursive: true });
    fs.writeFileSync(path.join(plain, "index.js"), "//\n");
    assert.equal(isNpmInstall(path.join(home, "plain")), false);
  });
});

test("npm 形态：requestRestart 装 amicrew@latest → 写重启请求 → 退出码 75", async () => {
  await withTempHome(async (home) => {
    const root = makeNpmInstall(home, "1.2.3");
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(os.homedir());

    const installs: { appDir: string; spec: string }[] = [];
    const exitCodes: number[] = [];
    const service = new SelfUpdateService({
      bots,
      cwd: root,
      gate: async () => {
        throw new Error("npm 形态不该跑 git 验证闸门");
      },
      waitIdle: async () => {},
      shutdownGraceMs: 0,
      requestShutdown: (code) => {
        exitCodes.push(code);
      },
      npmInstaller: async (appDir, spec): Promise<InstallResult> => {
        installs.push({ appDir, spec });
        return { ok: true, version: "1.3.0", output: "" };
      },
    });
    assert.equal(service.npmMode, true);

    const res = await service.requestRestart({ botId: primary.id, reason: "升个版本", note: "重启后说一声" });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.scheduled, true);
    assert.equal(res.commit, "1.3.0");
    assert.deepEqual(installs, [{ appDir: path.join(home, "app"), spec: "amicrew@latest" }]);

    const pending = readPendingRestart();
    assert.ok(pending);
    assert.equal(pending.release_branch, "npm");
    assert.equal(pending.commit, "1.3.0");
    assert.equal(pending.note, "重启后说一声");

    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(exitCodes, [RESTART_EXIT_CODE]);
  });
});

test("npm 形态：版本没变（已是最新）→ 不写重启请求、不退出", async () => {
  await withTempHome(async (home) => {
    const root = makeNpmInstall(home, "1.3.0");
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(os.homedir());
    const exitCodes: number[] = [];
    const service = new SelfUpdateService({
      bots,
      cwd: root,
      waitIdle: async () => {},
      shutdownGraceMs: 0,
      requestShutdown: (code) => {
        exitCodes.push(code);
      },
      npmInstaller: async (): Promise<InstallResult> => ({ ok: true, version: "1.3.0", output: "" }),
    });

    const res = await service.requestRestart({ botId: primary.id, reason: "看看有没有新版" });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.scheduled, false);
    assert.equal(readPendingRestart(), undefined, "版本没变不该重启");

    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(exitCodes, []);
  });
});

test("npm 形态：装包失败 → 报错、不写重启请求", async () => {
  await withTempHome(async (home) => {
    const root = makeNpmInstall(home);
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(os.homedir());
    const service = new SelfUpdateService({
      bots,
      cwd: root,
      npmInstaller: async (): Promise<InstallResult> => ({ ok: false, output: "npm ERR! network" }),
    });

    const res = await service.requestRestart({ botId: primary.id, reason: "升级" });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /npm 安装失败/);
    assert.equal(readPendingRestart(), undefined);
  });
});

test("npm 形态：连续启动失败 → 回滚到上一个可用版本号（装 amicrew@<那一版>）", async () => {
  await withTempHome(async (home) => {
    const root = makeNpmInstall(home, "1.4.0");
    const bots = new BotRegistry();
    bots.ensurePrimary(os.homedir());
    writeGoodCommit({ branch: "npm", commit: "1.3.0", recorded_at: Date.now() });

    const installs: string[] = [];
    const exitCodes: number[] = [];
    const service = new SelfUpdateService({
      bots,
      cwd: root,
      requestShutdown: (code) => {
        exitCodes.push(code);
      },
      npmInstaller: async (_appDir, spec): Promise<InstallResult> => {
        installs.push(spec);
        return { ok: true, version: spec.replace("amicrew@", ""), output: "" };
      },
    });

    bumpAttempts("启动失败");
    bumpAttempts("启动失败");

    const outcome = await service.onBoot();
    assert.equal(outcome.action, "rollback");
    assert.deepEqual(installs, ["amicrew@1.3.0"], "回滚要装回上一个可用版本");
    assert.ok(readPendingRestart(), "回滚通知留给下一个进程");
    assert.equal(readPendingRestart()?.kind, "rollback");
    assert.equal(readGoodCommit()?.commit, "1.3.0");

    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(exitCodes, [RESTART_EXIT_CODE]);
  });
});

test("npm 形态：status 不调 git（没有 .git 也不能崩）", async () => {
  await withTempHome(async (home) => {
    const root = makeNpmInstall(home, "1.2.3");
    const bots = new BotRegistry();
    bots.ensurePrimary(os.homedir());
    const service = new SelfUpdateService({ bots, cwd: root });

    const st = service.status();
    assert.equal(st.repo, root);
    assert.equal(st.branch, "npm");
    assert.equal(st.releaseBranch, "npm");
    assert.equal(st.commit, "1.2.3");
    assert.equal(st.dirty, false);
  });
});

test("npm 形态：重启通知里显示的是版本号（不是 commit 短 sha）", async () => {
  await withTempHome(async (home) => {
    const root = makeNpmInstall(home, "1.2.3");
    const bots = new BotRegistry();
    bots.ensurePrimary(os.homedir());
    const service = new SelfUpdateService({ bots, cwd: root });

    const text = service.buildNotice({
      kind: "restart",
      requested_at: Date.now(),
      bot_id: "bot_chief",
      reason: "升级",
      branch: "npm",
      release_branch: "npm",
      commit: "1.3.0",
      changed_files: [],
      gate: { ok: true, steps: [], duration_ms: 0 },
    });
    assert.match(text, /当前版本：amicrew 1\.3\.0/);
    assert.doesNotMatch(text, /@ 1\.3\.0/);
  });
});
