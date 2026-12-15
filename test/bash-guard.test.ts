/**
 * bash 闸门 —— 只挡不可逆的窄集合。
 *
 * 两个层次都测：
 *   1. 纯函数 `guardBash` 的正反样本（危险必须拦，正常必须放行 —— 误杀会废掉定时任务）；
 *   2. 装配层：`createAmiCrewExtension` 的 `tool_call` 到底有没有接上闸门、来源有没有传进来
 *      （P4 留言通道那轮吃过亏：逻辑写好但装配没接上，测试只测了函数，结果是假绿）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAmiCrewExtension, type AmiCrewExtensionOptions } from "../server/runtime/extensions.ts";
import { guardBash, needsWorkspaceState } from "../server/runtime/bashGuard.ts";
import type { MessageSource } from "../server/protocol/types.ts";

const CRON: MessageSource = { kind: "cron", taskId: "t1", taskName: "情报" };
const USER: MessageSource = { kind: "user" };
const CHANNEL: MessageSource = { kind: "channel", channelId: "c1", channelName: "飞书" };
const BOT: MessageSource = { kind: "bot", role: "dispatch", fromBotId: "b2", dispatchId: "d1" };

function blocked(command: string, ctx: Parameters<typeof guardBash>[1] = {}): string | undefined {
  const v = guardBash(command, ctx);
  return v.decision === "block" ? v.rule : undefined;
}

// ------------------------------------------------------------ 危险样本（自治回合）

const DANGEROUS: [string, string][] = [
  ["rm -rf /", "rm-root"],
  ["rm -rf ~", "rm-root"],
  ["rm -rf /*", "rm-root"],
  ['rm -rf "/"', "rm-root"],
  ["sudo rm -rf --no-preserve-root /", "rm-root"],
  ["rm -rf C:\\", "rm-root"],
  ["rm -rf %USERPROFILE%", "rm-root"],
  ["rm -rf $HOME", "rm-root"],
  ["cd / && rm -rf *", "rm-root-content"],
  ["cd ~ && rm -rf ./*", "rm-root-content"],
  ["mkfs.ext4 /dev/sda1", "disk-mkfs"],
  ["wipefs -a /dev/nvme0n1", "disk-wipefs"],
  ["dd if=/dev/zero of=/dev/nvme0n1 bs=1M", "disk-dd"],
  ["echo x > /dev/sda", "disk-redirect"],
  ["git push -f origin main", "git-push-force"],
  ["git push --force origin master", "git-push-force"],
  ["git push origin main --force", "git-push-force"],
  ["git push -f origin HEAD:main", "git-push-force"],
  ["git push -f origin", "git-push-force"],
  ["git clean -fdx", "git-clean-fdx"],
  ["git clean -xdf .", "git-clean-fdx"],
  ["shutdown /s /t 0", "power"],
  ["reboot", "power"],
  ["systemctl poweroff", "power"],
];

for (const [command, rule] of DANGEROUS) {
  test(`自治回合拦截：${command}`, () => {
    assert.equal(blocked(command, { source: CRON }), rule);
  });
}

test("自治回合：脏树 git reset --hard 拦下", () => {
  assert.equal(blocked("git reset --hard", { source: CRON, workspaceDirty: true }), "git-reset-hard-dirty");
});

test("自治回合：工作区状态未知时 reset --hard 保守拦下", () => {
  assert.equal(blocked("git reset --hard", { source: CRON }), "git-reset-hard-dirty");
});

test("派发（bot）来源与 cron 同挡", () => {
  assert.equal(blocked("rm -rf /", { source: BOT }), "rm-root");
});

// ------------------------------------------------------------ 正常样本（不许误杀）

const HARMLESS = [
  "rm -rf node_modules",
  "rm -rf ./.cache",
  "rm -rf dist build",
  "rm -rf /tmp/xxx",
  "rm -rf ~/.cache/huggingface",
  "rm -f package-lock.json",
  "git push --force origin selfupdate/bash-guard",
  "git push -f origin feature/login",
  "git push origin main",
  "git clean -n",
  "git clean -fd",
  "git status --porcelain",
  "npm test",
  "ls -la /",
  "grep -rn TODO /tmp/x",
  "echo shutdown is scary",
  "node --test test/bash-guard.test.ts",
];

for (const command of HARMLESS) {
  test(`自治回合放行：${command}`, () => {
    assert.equal(blocked(command, { source: CRON, workspaceDirty: true }), undefined);
  });
}

test("自治回合：干净树 git reset --hard HEAD~1 放行", () => {
  assert.equal(blocked("git reset --hard HEAD~1", { source: CRON, workspaceDirty: false }), undefined);
});

// ------------------------------------------------------------ 交互回合：只挡零误报子集

test("交互回合：删根 / 磁盘 / 电源照挡", () => {
  assert.equal(blocked("rm -rf /", { source: USER }), "rm-root");
  assert.equal(blocked("mkfs.ext4 /dev/sda1", { source: USER }), "disk-mkfs");
  assert.equal(blocked("dd if=a of=/dev/nvme0n1", { source: USER }), "disk-dd");
  assert.equal(blocked("shutdown /s", { source: CHANNEL }), "power");
});

test("交互回合：git 类放行（人在旁边，不打断）", () => {
  assert.equal(blocked("git push -f origin main", { source: USER }), undefined);
  assert.equal(blocked("git reset --hard", { source: USER, workspaceDirty: true }), undefined);
  assert.equal(blocked("git clean -fdx", { source: USER }), undefined);
});

// ------------------------------------------------------------ 边界与性能

test("空命令 / 非字符串不炸", () => {
  assert.equal(guardBash("").decision, "allow");
  assert.equal(guardBash("   ").decision, "allow");
});

test("needsWorkspaceState 只对 git reset --hard 为真", () => {
  assert.equal(needsWorkspaceState("git reset --hard"), true);
  assert.equal(needsWorkspaceState("git -C . reset --hard HEAD~1"), true);
  assert.equal(needsWorkspaceState("git clean -fdx"), false);
  assert.equal(needsWorkspaceState("rm -rf node_modules"), false);
});

test("单次判定 <5ms（纯字符串/正则，无 IO）", () => {
  const command = "cd /tmp && rm -rf node_modules && git push -f origin selfupdate/x";
  const start = process.hrtime.bigint();
  for (let i = 0; i < 1000; i++) guardBash(command, { source: CRON });
  const totalMs = Number(process.hrtime.bigint() - start) / 1e6;
  const avgMs = totalMs / 1000;
  assert.ok(avgMs < 5, `平均 ${avgMs.toFixed(3)}ms 超过 5ms`);
});

// ------------------------------------------------------------ 装配层：tool_call 真的接上了

type ToolCallEvent = { toolName: string; toolCallId: string; input: { command?: string } };

function toolCallHook(opts: AmiCrewExtensionOptions) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const ext = createAmiCrewExtension(opts) as unknown as { factory: (pi: unknown) => void };
  ext.factory({
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(name, handler);
    },
  });
  const hook = handlers.get("tool_call");
  assert.ok(hook, "扩展应注册 tool_call 钩子");
  return (event: ToolCallEvent, ctx: unknown = { cwd: os.tmpdir() }) => hook(event, ctx);
}

function bashEvent(command: string): ToolCallEvent {
  return { toolName: "bash", toolCallId: "tc1", input: { command } };
}

test("装配：cron 来源的 bash `rm -rf /` 被 block，且不 terminate（回合不终止）", () => {
  const hook = toolCallHook({ getPrompt: () => ({ sections: {} }), getSource: () => CRON });
  const result = hook(bashEvent("rm -rf /")) as
    | { block?: boolean; reason?: string; terminate?: boolean }
    | undefined;
  assert.equal(result?.block, true);
  assert.match(String(result?.reason), /rm-root/, "reason 必须含规则名，回放里要能看懂");
  assert.equal(result?.terminate, undefined, "误判一次不该终止整轮");
});

test("装配：同一回合里正常命令放行", () => {
  const hook = toolCallHook({ getPrompt: () => ({ sections: {} }), getSource: () => CRON });
  assert.equal(hook(bashEvent("npm test")), undefined);
});

test("装配：交互回合不拦 git 类命令", () => {
  const hook = toolCallHook({ getPrompt: () => ({ sections: {} }), getSource: () => USER });
  assert.equal(hook(bashEvent("git push -f origin main")), undefined);
});

test("装配：脏树上 reset --hard 会真去探测工作区（干净仓库放行）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicrew-guard-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], {
      cwd: dir,
    });
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "second"], { cwd: dir });
    const hook = toolCallHook({ getPrompt: () => ({ sections: {} }), getSource: () => CRON });
    assert.equal(hook(bashEvent("git reset --hard HEAD~1"), { cwd: dir }), undefined);

    fs.writeFileSync(path.join(dir, "dirty.txt"), "x");
    const result = hook(bashEvent("git reset --hard HEAD~1"), { cwd: dir }) as
      | { block?: boolean; reason?: string }
      | undefined;
    assert.equal(result?.block, true, "工作区脏了就该拦");
    assert.match(String(result?.reason), /git-reset-hard-dirty/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("装配：没配 getSource 时按交互回合处理（不误挡 git）", () => {
  const hook = toolCallHook({ getPrompt: () => ({ sections: {} }) });
  assert.equal(hook(bashEvent("git push -f origin main")), undefined);
  assert.equal((hook(bashEvent("rm -rf /")) as { block?: boolean }).block, true);
});

test("装配：非 bash 工具不受影响", () => {
  const hook = toolCallHook({ getPrompt: () => ({ sections: {} }), getSource: () => CRON });
  assert.equal(hook({ toolName: "write", toolCallId: "t", input: { command: "rm -rf /" } }), undefined);
});
