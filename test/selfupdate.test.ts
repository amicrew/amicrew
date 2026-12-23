/**
 * 自更新（自我改进）闭环 —— 验证闸门 / 分支约束 / 重启请求 / 自愈回滚。
 *
 * 覆盖的是「不该发生的事」：
 *   - 非主 bot 不能重启；
 *   - 直接在发布分支上改 → 拒绝（必须有回滚点）；
 *   - 工作区脏 → 拒绝（重启后跑的不是改的那份代码）；
 *   - 验证不过 → 不重启、不写请求、**不计熔断**；
 *   - 连续启动失败 2 次 → 回滚到上一个可用版本。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import {
  SelfUpdateService,
  RESTART_EXIT_CODE,
  ROLLBACK_THRESHOLD,
} from "../server/selfupdate/service.ts";
import { createSelfUpdateTool } from "../server/selfupdate/tool.ts";
import {
  bumpAttempts,
  readAttempts,
  readGoodCommit,
  readPendingRestart,
  resetAttempts,
  writeGoodCommit,
} from "../server/selfupdate/store.ts";
import type { GateResult } from "../server/selfupdate/types.ts";

/** 闸门结果（默认全绿）。 */
// 测试里默认当成「有 supervisor 托管」—— 否则重启请求会被拒（没有 supervisor 拉起进程）。
process.env.AMICREW_SUPERVISED = "1";

function okGate(): GateResult {
  return {
    ok: true,
    steps: [
      { name: "单元测试", command: "npm test", ok: true, exit_code: 0, duration_ms: 10, output: "" },
    ],
    duration_ms: 10,
  };
}

/** 闸门结果（失败）。 */
function badGate(): GateResult {
  return {
    ok: false,
    steps: [
      {
        name: "单元测试",
        command: "npm test",
        ok: false,
        exit_code: 1,
        duration_ms: 10,
        output: "1 个用例失败",
      },
    ],
    duration_ms: 10,
    failed_step: "单元测试",
  };
}

/** 建一个临时 git 仓库（master 分支，有一次提交）。 */
function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicrew-repo-"));
  const run = (args: string[]) =>
    spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
  run(["init"]);
  run(["symbolic-ref", "HEAD", "refs/heads/master"]);
  run(["config", "user.email", "test@amicrew.local"]);
  run(["config", "user.name", "amicrew test"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "v1\n");
  run(["add", "-A"]);
  run(["commit", "-m", "init"]);
  return dir;
}

test("非主 bot 不能请求重启", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    bots.ensurePrimary(os.homedir());
    const other = bots.create({ name: "其他", workspacePath: os.homedir() });
    const repo = initRepo();
    const service = new SelfUpdateService({
      bots,
      cwd: repo,
      gate: async () => okGate(),
      releaseBranch: "master",
    });

    const res = await service.requestRestart({ botId: other.id, reason: "试试" });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /只有主 bot/);
    // 没写重启请求
    assert.equal(readPendingRestart(), undefined);
  });
});

test("改动必须在独立分支上 —— 直接在发布分支改会被拒绝", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(os.homedir());
    const repo = initRepo();
    const service = new SelfUpdateService({
      bots,
      cwd: repo,
      gate: async () => okGate(),
      releaseBranch: "master",
    });

    const res = await service.requestRestart({ botId: primary.id, reason: "改个 bug" });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /独立分支/);
    assert.equal(readPendingRestart(), undefined);
  });
});

test("工作区有未提交改动 → 拒绝重启", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(os.homedir());
    const repo = initRepo();
    spawnSync("git", ["checkout", "-b", "selfupdate/x"], { cwd: repo, windowsHide: true });
    fs.writeFileSync(path.join(repo, "a.txt"), "v2\n");
    const service = new SelfUpdateService({
      bots,
      cwd: repo,
      gate: async () => okGate(),
      releaseBranch: "master",
    });

    const res = await service.requestRestart({ botId: primary.id, reason: "改个 bug" });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /未提交/);
  });
});

test("验证不过 → 不重启、不写请求、不计熔断", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(os.homedir());
    const repo = initRepo();
    spawnSync("git", ["checkout", "-b", "selfupdate/x"], { cwd: repo, windowsHide: true });
    fs.writeFileSync(path.join(repo, "a.txt"), "v2\n");
    spawnSync("git", ["add", "-A"], { cwd: repo, windowsHide: true });
    spawnSync("git", ["commit", "-m", "change"], { cwd: repo, windowsHide: true });

    let shutdownCode: number | undefined;
    const service = new SelfUpdateService({
      bots,
      cwd: repo,
      gate: async () => badGate(),
      releaseBranch: "master",
      requestShutdown: (code) => {
        shutdownCode = code;
      },
    });

    const res = await service.requestRestart({ botId: primary.id, reason: "改个 bug" });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /验证未通过/);
    assert.equal(res.gate?.ok, false);
    assert.equal(readPendingRestart(), undefined);
    assert.equal(shutdownCode, undefined, "闸门失败不能退出进程");
    assert.equal(readAttempts().count, 0, "闸门失败不计熔断");
  });
});

test("验证通过 → 合并到发布分支 + 写重启请求 + 排期退出", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(os.homedir());
    const repo = initRepo();
    spawnSync("git", ["checkout", "-b", "selfupdate/x"], { cwd: repo, windowsHide: true });
    fs.writeFileSync(path.join(repo, "a.txt"), "v2\n");
    spawnSync("git", ["add", "-A"], { cwd: repo, windowsHide: true });
    spawnSync("git", ["commit", "-m", "change"], { cwd: repo, windowsHide: true });

    const exitCodes: number[] = [];
    const service = new SelfUpdateService({
      bots,
      cwd: repo,
      gate: async () => okGate(),
      releaseBranch: "master",
      waitIdle: async () => {},
      shutdownGraceMs: 0,
      requestShutdown: (code) => {
        exitCodes.push(code);
      },
    });

    const res = await service.requestRestart({
      botId: primary.id,
      reason: "修好飞书重复回复",
      note: "重启后记得告诉用户",
    });
    assert.equal(res.ok, true);
    assert.equal(res.scheduled, true);
    assert.equal(res.branch, "master");

    const pending = readPendingRestart();
    assert.ok(pending);
    assert.equal(pending.kind, "restart");
    assert.equal(pending.bot_id, primary.id);
    assert.equal(pending.reason, "修好飞书重复回复");
    assert.equal(pending.note, "重启后记得告诉用户");
    assert.deepEqual(pending.changed_files, ["a.txt"]);
    assert.equal(pending.gate.ok, true);

    // 合并后 master 上就是新代码
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" });
    assert.equal(head.stdout.trim(), pending.commit);

    // 功能分支已顺手删掉（不留一堆已合并的死分支）
    const gone = spawnSync("git", ["rev-parse", "--verify", "selfupdate/x"], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.notEqual(gone.status, 0, "合并后应删除功能分支 selfupdate/x");

    // 退出是异步排期的（等回合结束）
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(exitCodes, [RESTART_EXIT_CODE]);
  });
});

test("merge=false（只按当前分支重启）→ 不合并、也不删分支", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(os.homedir());
    const repo = initRepo();
    spawnSync("git", ["checkout", "-b", "selfupdate/x"], { cwd: repo, windowsHide: true });
    fs.writeFileSync(path.join(repo, "a.txt"), "v2\n");
    spawnSync("git", ["add", "-A"], { cwd: repo, windowsHide: true });
    spawnSync("git", ["commit", "-m", "change"], { cwd: repo, windowsHide: true });

    const service = new SelfUpdateService({
      bots,
      cwd: repo,
      gate: async () => okGate(),
      releaseBranch: "master",
      waitIdle: async () => {},
      shutdownGraceMs: 0,
      requestShutdown: () => {},
    });

    const res = await service.requestRestart({ botId: primary.id, reason: "先不合并", merge: false });
    assert.equal(res.ok, true);
    assert.equal(res.branch, "selfupdate/x");

    // 分支还在（代码只在这个分支上，删了就丢）
    const alive = spawnSync("git", ["rev-parse", "--verify", "selfupdate/x"], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.equal(alive.status, 0, "merge=false 时不能删分支");
    // master 没被推进
    const master = spawnSync("git", ["rev-parse", "master"], { cwd: repo, encoding: "utf8" });
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" });
    assert.notEqual(master.stdout.trim(), head.stdout.trim());
  });
});

test("启动后读到重启请求 → 投通知进会话", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(os.homedir());
    const repo = initRepo();
    const notices: { botId: string; text: string }[] = [];
    const service = new SelfUpdateService({
      bots,
      cwd: repo,
      gate: async () => okGate(),
      releaseBranch: "master",
      deliverNotice: (botId, text) => {
        notices.push({ botId, text });
      },
    });

    const res = await service.requestRestart({
      botId: primary.id,
      reason: "加个功能",
      branch: currentBranchOf(repo),
      merge: false,
    });
    assert.equal(res.ok, true);
    assert.ok(readPendingRestart());

    const outcome = await service.onBoot();
    assert.equal(outcome.action, "notified");
    // 请求已被消费
    assert.equal(readPendingRestart(), undefined);
  });
});

test("连续启动失败 2 次 → 回滚到上一个可用版本", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    bots.ensurePrimary(os.homedir());
    const repo = initRepo();

    const goodCommit = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
    }).stdout.trim();
    writeGoodCommit({ branch: "master", commit: goodCommit, recorded_at: Date.now() });

    // 坏版本：多一次提交
    fs.writeFileSync(path.join(repo, "a.txt"), "v2\n");
    spawnSync("git", ["add", "-A"], { cwd: repo, windowsHide: true });
    spawnSync("git", ["commit", "-m", "bad"], { cwd: repo, windowsHide: true });
    const badCommit = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
    }).stdout.trim();

    const exitCodes: number[] = [];
    const service = new SelfUpdateService({
      bots,
      cwd: repo,
      gate: async () => okGate(),
      releaseBranch: "master",
      requestShutdown: (code) => {
        exitCodes.push(code);
      },
    });

    bumpAttempts("启动失败");
    bumpAttempts("启动失败");
    assert.equal(readAttempts().count, ROLLBACK_THRESHOLD);

    const outcome = await service.onBoot();
    assert.equal(outcome.action, "rollback");

    // 代码已回滚到可用版本
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.equal(head, goodCommit);
    assert.notEqual(head, badCommit);

    // 回滚通知留给下一个进程
    const pending = readPendingRestart();
    assert.ok(pending);
    assert.equal(pending.kind, "rollback");

    // 计数清零
    assert.equal(readAttempts().count, 0);

    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(exitCodes, [RESTART_EXIT_CODE]);
  });
});

test("没有可用版本可回滚 → 停在坏版本上并报错（不乱改代码）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    bots.ensurePrimary(os.homedir());
    const repo = initRepo();
    const service = new SelfUpdateService({
      bots,
      cwd: repo,
      gate: async () => okGate(),
      releaseBranch: "master",
    });

    bumpAttempts("启动失败");
    bumpAttempts("启动失败");
    assert.equal(readGoodCommit(), undefined);

    const outcome = await service.onBoot();
    assert.equal(outcome.action, "stuck");
  });
});

test("没有 supervisor 托管 → 拒绝重启（否则退出后没人拉起，服务永久下线）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(os.homedir());
    const repo = initRepo();
    spawnSync("git", ["checkout", "-b", "selfupdate/x"], { cwd: repo, windowsHide: true });
    fs.writeFileSync(path.join(repo, "a.txt"), "v2\n");
    spawnSync("git", ["add", "-A"], { cwd: repo, windowsHide: true });
    spawnSync("git", ["commit", "-m", "change"], { cwd: repo, windowsHide: true });

    const prev = process.env.AMICREW_SUPERVISED;
    delete process.env.AMICREW_SUPERVISED;
    try {
      const service = new SelfUpdateService({
        bots,
        cwd: repo,
        gate: async () => okGate(),
        releaseBranch: "master",
      });
      const res = await service.requestRestart({ botId: primary.id, reason: "改个 bug" });
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /supervisor/);
    } finally {
      process.env.AMICREW_SUPERVISED = prev ?? "1";
    }
  });
});

test("工具：定时任务触发的回合里禁止自更新", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(os.homedir());
    const repo = initRepo();
    const service = new SelfUpdateService({
      bots,
      cwd: repo,
      gate: async () => okGate(),
      releaseBranch: "master",
    });
    const tool = createSelfUpdateTool({
      botId: primary.id,
      service,
      getCurrentSource: () => ({ kind: "cron", taskId: "t1", taskName: "巡检" }),
    });

    const res = await tool.execute("call-1", { action: "restart", reason: "改个 bug" }, undefined, undefined, undefined as never);
    assert.equal(res.isError, true);
    assert.match(textOf(res), /定时任务/);
  });
});

test("工具：status 只读，不改任何东西", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(os.homedir());
    const repo = initRepo();
    const service = new SelfUpdateService({
      bots,
      cwd: repo,
      gate: async () => okGate(),
      releaseBranch: "master",
    });
    const tool = createSelfUpdateTool({ botId: primary.id, service });

    const res = await tool.execute("call-1", { action: "status" }, undefined, undefined, undefined as never);
    assert.equal(res.isError, undefined);
    const payload = JSON.parse(textOf(res)) as { repo: string; releaseBranch: string };
    assert.equal(payload.repo, repo);
    assert.equal(payload.releaseBranch, "master");
  });
});

test("发布分支自动识别：仓库默认分支叫 main 时也能正常合并", async () => {
  await withTempHome(async () => {
    // 默认分支改叫 main（新仓库的常态）—— 不能要求用户手设环境变量。
    const repo = initRepo();
    const run = (args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
    run(["branch", "-m", "master", "main"]);
    const bots = new BotRegistry();
    const primaryBot = bots.ensurePrimary(os.homedir());

    const service = new SelfUpdateService({ bots, cwd: repo, gate: async () => okGate() });
    assert.equal(service.releaseBranch, "main", "缺省应识别出 main");

    run(["checkout", "-b", "selfupdate/x"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "v2\n");
    run(["add", "-A"]);
    run(["commit", "-m", "change"]);

    const res = await service.requestRestart({ botId: primaryBot.id, reason: "改个 bug" });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.branch, "main");
  });
});

test("启动宽限期到期后记可用版本：写进构造时的 AMICREW_HOME，不污染真实目录", async () => {
  // 回归：#scheduleGoodCommitRecord 的定时器在 withTempHome 清理之后才触发，
  // 惰性读 paths 会回到真实 ~/.amicrew，把可用版本写进生产状态文件。
  const realHome = process.env.AMICREW_HOME;
  delete process.env.AMICREW_HOME;
  const realFile = path.join(os.homedir(), ".amicrew", "state", "last-good-commit.json");
  const before = fs.existsSync(realFile) ? fs.readFileSync(realFile, "utf8") : null;
  if (realHome !== undefined) process.env.AMICREW_HOME = realHome;
  try {
    const logs: string[] = [];
    await withTempHome(async () => {
      const bots = new BotRegistry();
      bots.ensurePrimary(os.homedir());
      const repo = initRepo();
      const service = new SelfUpdateService({
        bots,
        cwd: repo,
        gate: async () => okGate(),
        releaseBranch: "master",
        bootGraceMs: 120,
        // 临时 home 在 onBoot 返回后立刻被清理 —— 定时器会在那之后才触发
        log: (_level, message) => { logs.push(message); },
      });
      assert.equal((await service.onBoot()).action, "normal");
    });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(logs.some((l) => l.includes("已记录可用版本")), "定时器应已执行");
    const after = fs.existsSync(realFile) ? fs.readFileSync(realFile, "utf8") : null;
    assert.equal(after, before, "生产 last-good-commit.json 不应被测试改动");
  } finally {
    if (realHome !== undefined) process.env.AMICREW_HOME = realHome;
  }
});

/** 当前分支名（测试辅助）。 */function currentBranchOf(cwd: string): string {
  return spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd,
    encoding: "utf8",
  }).stdout.trim();
}

/** 取工具结果里的正文（content[0] 可能是图片）。 */
function textOf(res: { content: unknown[] }): string {
  const first = res.content[0] as { type?: string; text?: string } | undefined;
  return first && typeof first.text === "string" ? first.text : "";
}
