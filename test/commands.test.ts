/**
 * 内置斜杠命令 —— `/model`。
 *
 * 背景：模型配额耗尽（429）后**任何消息都会撞同一个 429**，
 * 没有旁路的话用户在飞书里彻底没有出口（web 还有模型下拉框）。
 * 所以这个命令必须：不取运行时、不建回合、不碰模型。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  runBuiltinCommand,
  type CommandDeps,
  type CommandModel,
  type CommandStatus,
} from "../server/runtime/commands.ts";
import {
  TurnScheduler,
  type BotRuntimeLike,
  type RuntimeProvider,
} from "../server/runtime/turnScheduler.ts";
import type { MessageSource, Turn } from "../server/protocol/types.ts";

const MODELS: CommandModel[] = [
  { id: "MiniMax-M3.1-Flash", provider: "minimax-cn", name: "MiniMax M3.1 Flash", enabled: true },
  { id: "deepseek-chat", provider: "deepseek", name: "DeepSeek Chat", enabled: true },
  { id: "gpt-5", provider: "openai", name: "GPT-5", enabled: false },
];

type Calls = { set: string[]; resolve: string[] };

function deps(opts: { current?: string; unreachable?: string[] } = {}): {
  deps: CommandDeps;
  calls: Calls;
} {
  const calls: Calls = { set: [], resolve: [] };
  const unreachable = new Set(opts.unreachable ?? []);
  return {
    calls,
    deps: {
      getModelRef: () => opts.current,
      setModelRef: (_botId, ref) => calls.set.push(ref),
      listModels: () => MODELS,
      resolveModel: async (ref) => {
        calls.resolve.push(ref);
        return unreachable.has(ref) ? undefined : { model: {} };
      },
    },
  };
}

test("/model 无参：列出已启用模型并标出当前", async () => {
  const { deps: d } = deps({ current: "deepseek/deepseek-chat" });
  const result = await runBuiltinCommand("/model", "b1", d);
  assert.ok(result);
  const lines = result.reply.split("\n");
  assert.equal(lines[0], "当前模型：DeepSeek Chat（deepseek/deepseek-chat）");
  // 未启用的模型不该出现在「可用」列表里 —— 选了也切不过去
  assert.ok(!result.reply.includes("GPT-5"));
  assert.match(result.reply, /1\. MiniMax M3\.1 Flash · minimax-cn\/MiniMax-M3\.1-Flash/);
  assert.match(result.reply, /2\. DeepSeek Chat · deepseek\/deepseek-chat ←/);
});

test("/model 无参：没有当前模型时说「继承全局默认」", async () => {
  const { deps: d } = deps();
  const result = await runBuiltinCommand("/model", "b1", d);
  assert.equal(result?.reply.split("\n")[0], "当前模型：继承全局默认");
});

test("/model 序号：按列表序号切换", async () => {
  const { deps: d, calls } = deps({ current: "minimax-cn/MiniMax-M3.1-Flash" });
  const result = await runBuiltinCommand("/model 2", "b1", d);
  assert.deepEqual(calls.set, ["deepseek/deepseek-chat"]);
  assert.match(result!.reply.split("\n")[0]!, /^✅ 已切换模型 → DeepSeek Chat/);
});

test("/model 序号越界：报错且不写配置", async () => {
  const { deps: d, calls } = deps();
  const result = await runBuiltinCommand("/model 9", "b1", d);
  assert.match(result!.reply, /序号超出范围：9/);
  assert.match(result!.reply, /可选 1–2/);
  assert.deepEqual(calls.set, []);
});

test("/model <ref>：完整 ref 直接切", async () => {
  const { deps: d, calls } = deps();
  await runBuiltinCommand("/model deepseek/deepseek-chat", "b1", d);
  assert.deepEqual(calls.set, ["deepseek/deepseek-chat"]);
});

test("/model <ref> 大小写不敏感", async () => {
  const { deps: d, calls } = deps();
  await runBuiltinCommand("/model DeepSeek/DeepSeek-Chat", "b1", d);
  assert.deepEqual(calls.set, ["deepseek/deepseek-chat"]);
});

test("/model <名字片段>：唯一命中才切", async () => {
  const { deps: d, calls } = deps();
  const result = await runBuiltinCommand("/model 深度", "b1", d);
  // 名字里没有中文 → 未命中
  assert.match(result!.reply, /没有匹配「深度」/);
  assert.deepEqual(calls.set, []);

  await runBuiltinCommand("/model deepseek", "b1", d);
  assert.deepEqual(calls.set, ["deepseek/deepseek-chat"]);
});

test("/model 未启用的模型：拒绝并说明", async () => {
  const { deps: d, calls } = deps();
  const result = await runBuiltinCommand("/model openai/gpt-5", "b1", d);
  assert.match(result!.reply, /没有这个模型：openai\/gpt-5/);
  assert.deepEqual(calls.set, []);
});

test("/model 凭证缺失的模型：提前挡住，不写配置", async () => {
  const { deps: d, calls } = deps({ unreachable: ["deepseek/deepseek-chat"] });
  const result = await runBuiltinCommand("/model 2", "b1", d);
  assert.match(result!.reply, /解析失败/);
  assert.deepEqual(calls.set, []);
});

test("/model 没有已启用模型：给出下一步", async () => {
  const d: CommandDeps = {
    getModelRef: () => undefined,
    setModelRef: () => assert.fail("不该写配置"),
    listModels: () => MODELS.map((m) => ({ ...m, enabled: false })),
    resolveModel: async () => ({ model: {} }),
  };
  const result = await runBuiltinCommand("/model", "b1", d);
  assert.match(result!.reply, /没有已启用的模型/);
});

test("非内置命令原样放行（交给 pi 扩展命令 / 正常回合）", async () => {
  const { deps: d, calls } = deps();
  assert.equal(await runBuiltinCommand("/help", "b1", d), undefined);
  assert.equal(await runBuiltinCommand("/modelx", "b1", d), undefined);
  assert.equal(await runBuiltinCommand("model", "b1", d), undefined);
  assert.equal(await runBuiltinCommand("我想 /model 一下", "b1", d), undefined);
  assert.deepEqual(calls.set, []);
});

test("/model 参数前多余空格不影响解析", async () => {
  const { deps: d, calls } = deps();
  await runBuiltinCommand("  /model   2  ", "b1", d);
  assert.deepEqual(calls.set, ["deepseek/deepseek-chat"]);
});

// ── 调度器层：命令不建回合 ───────────────────────────────────────────────

class FakeRuntime implements BotRuntimeLike {
  isBusy = false;
  sent: string[] = [];
  async send(input: { text: string; source: MessageSource }) {
    this.sent.push(input.text);
    return { messageId: "m1", turnId: "t1" };
  }
  async steer(): Promise<boolean> {
    return false;
  }
  async abort(): Promise<boolean> {
    return false;
  }
  async waitIdle(): Promise<void> {}
}

function pool(runtime: FakeRuntime): RuntimeProvider {
  return {
    get: async () => runtime,
    peek: () => runtime,
    isBusy: () => runtime.isBusy,
  };
}

const SRC: MessageSource = { kind: "user" };

test("调度器：/model 命中内置命令 → 不建回合、带回 reply", async () => {
  const runtime = new FakeRuntime();
  const { deps: d, calls } = deps();
  const scheduler = new TurnScheduler(pool(runtime), {
    builtins: (text, botId) => runBuiltinCommand(text, botId, d),
  });

  const result = await scheduler.submit("ui", { botId: "b1", text: "/model 2", source: SRC });
  assert.equal(result.command, true);
  assert.match(result.reply ?? "", /已切换模型/);
  // 关键：没有回合 = 不会去打模型
  assert.deepEqual(runtime.sent, []);
  assert.deepEqual(calls.set, ["deepseek/deepseek-chat"]);
});

test("调度器：Bot 正忙时命令照常执行（429 期间就是要能自救）", async () => {
  const runtime = new FakeRuntime();
  runtime.isBusy = true;
  const { deps: d, calls } = deps();
  const scheduler = new TurnScheduler(pool(runtime), {
    builtins: (text, botId) => runBuiltinCommand(text, botId, d),
  });

  const result = await scheduler.submit("ui", { botId: "b1", text: "/model 1", source: SRC });
  assert.equal(result.command, true);
  assert.deepEqual(calls.set, ["minimax-cn/MiniMax-M3.1-Flash"]);
  assert.deepEqual(runtime.sent, []);
});

test("调度器：cron / bot 来源不走命令旁路（机器提示词可能以 / 开头）", async () => {
  const runtime = new FakeRuntime();
  const { deps: d, calls } = deps();
  const scheduler = new TurnScheduler(pool(runtime), {
    builtins: (text, botId) => runBuiltinCommand(text, botId, d),
  });

  await scheduler.submit("cron", { botId: "b1", text: "/model 2", source: SRC });
  assert.deepEqual(calls.set, []);
  assert.equal(runtime.sent.length, 1);
});

test("调度器：没命中内置命令 → 交回 pi 扩展命令路径", async () => {
  const runtime = new FakeRuntime();
  const { deps: d } = deps();
  const seen: string[] = [];
  (runtime as unknown as { tryRunCommand: (t: string) => Promise<boolean> }).tryRunCommand =
    async (text: string) => {
      seen.push(text);
      return true;
    };
  const scheduler = new TurnScheduler(pool(runtime), {
    builtins: (text, botId) => runBuiltinCommand(text, botId, d),
  });

  const result = await scheduler.submit("ui", { botId: "b1", text: "/custom", source: SRC });
  assert.equal(result.command, true);
  assert.equal(result.reply, undefined);
  assert.deepEqual(seen, ["/custom"]);
  assert.deepEqual(runtime.sent, []);
});

// ── `/status` `/stop`：远程查看与停止 ─────────────────────────────────────

/** 一个「跑了一半」的回合快照：用量 / 工具次数 / 上下文占比都给齐。 */
function runningTurn(over: Partial<Turn> = {}): Turn {
  return {
    id: "turn_1",
    botId: "b1",
    sessionId: "s1",
    inputMessageId: "m1",
    status: "running",
    createdAt: Date.now(),
    startedAt: Date.now() - 42_000,
    usage: {
      inputTokens: 12_300,
      outputTokens: 4500,
      totalTokens: 16_800,
      cacheReadTokens: 8100,
      contextTokens: 11_800,
      contextWindow: 51_200,
      contextPercent: 23,
    },
    requests: 3,
    process: [
      { kind: "tool", seq: 1, toolCall: { id: "c1", name: "bash", status: "completed" } },
      { kind: "tool", seq: 2, toolCall: { id: "c2", name: "read", status: "running" } },
    ],
    ...over,
  };
}

/** 在 `/model` 的依赖上补 status / stop。 */
function statusDeps(opts: {
  status?: CommandStatus;
  aborted?: boolean;
}): { deps: CommandDeps; stopped: string[] } {
  const stopped: string[] = [];
  const d = deps().deps;
  if (opts.status) d.status = () => opts.status;
  d.stop = async (botId) => {
    stopped.push(botId);
    return opts.aborted ?? false;
  };
  return { deps: d, stopped };
}

test("/status 运行中：口径与 web 回合脚注一致（↑ ↓ 缓存 · 上下文 · 工具 · 请求）", async () => {
  const { deps: d } = statusDeps({ status: { running: true, active: runningTurn() } });
  const result = await runBuiltinCommand("/status", "b1", d);
  const lines = result!.reply.split("\n");
  assert.match(lines[0]!, /^🟢 运行中 · 已跑 \d+s$/, "首行是摘要（web toast 只显示首行）");
  assert.equal(
    lines[1],
    "↑12.3k ↓4.5k 缓存8.1k（40%） · 上下文 23%（11.8k/51.2k） · 工具 2 次 · 3 次请求",
  );
});

test("/status 空闲：报告上一轮终态，并带上排队条数", async () => {
  const { deps: d } = statusDeps({
    status: { running: false, last: runningTurn({ status: "completed" }), queued: 2 },
  });
  const result = await runBuiltinCommand("/status", "b1", d);
  const lines = result!.reply.split("\n");
  assert.equal(lines[0], "⚪ 空闲 · 上一轮已完成 · 排队 2 条");
  assert.match(lines[1]!, /↑12\.3k/);
});

test("/status 还没跑过回合：只说空闲，不编造数字", async () => {
  const { deps: d } = statusDeps({ status: { running: false } });
  const result = await runBuiltinCommand("/status", "b1", d);
  assert.equal(result!.reply, "⚪ 空闲 · 还没有跑过回合");
});

test("/status 运行中但模型还没回第一包：只报工具数，不显示 0 token", async () => {
  const { deps: d } = statusDeps({
    status: { running: true, active: runningTurn({ usage: undefined, requests: undefined }) },
  });
  const result = await runBuiltinCommand("/status", "b1", d);
  assert.equal(result!.reply.split("\n")[1], "工具 2 次");
});

test("/status 没接运行器：如实报取不到（不假装空闲）", async () => {
  const result = await runBuiltinCommand("/status", "b1", deps().deps);
  assert.match(result!.reply, /取不到运行状态/);
});

test("/stop 有回合在跑：停止并回执", async () => {
  const { deps: d, stopped } = statusDeps({ aborted: true });
  const result = await runBuiltinCommand("/stop", "b1", d);
  assert.deepEqual(stopped, ["b1"]);
  assert.match(result!.reply, /已停止当前回合/);
});

test("/stop 没回合在跑：明说没什么可停的", async () => {
  const { deps: d } = statusDeps({ aborted: false });
  const result = await runBuiltinCommand("/stop", "b1", d);
  assert.match(result!.reply, /没有正在跑的回合/);
});

test("/stop 只停当前回合：排队中的消息如实告知", async () => {
  const { deps: d } = statusDeps({ aborted: true, status: { running: true, queued: 2 } });
  const result = await runBuiltinCommand("/stop", "b1", d);
  assert.match(result!.reply, /队列里还有 2 条/);
});

test("调度器：/status 与 /stop 同样不建回合（Bot 忙时也能执行）", async () => {
  const runtime = new FakeRuntime();
  runtime.isBusy = true;
  const { deps: d, stopped } = statusDeps({
    status: { running: true, active: runningTurn() },
    aborted: true,
  });
  const scheduler = new TurnScheduler(pool(runtime), {
    builtins: (text, botId) => runBuiltinCommand(text, botId, d),
  });

  const status = await scheduler.submit("ui", { botId: "b1", text: "/status", source: SRC });
  assert.equal(status.command, true);
  assert.match(status.reply ?? "", /运行中/);

  const stop = await scheduler.submit("ui", { botId: "b1", text: "/stop", source: SRC });
  assert.equal(stop.command, true);
  assert.match(stop.reply ?? "", /已停止当前回合/);

  assert.deepEqual(stopped, ["b1"], "stop 要真的走到 abort 通道");
  assert.deepEqual(runtime.sent, [], "命令不发模型请求");
});
