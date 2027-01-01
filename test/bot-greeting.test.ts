/**
 * 新 Bot 默认定时寒暄。
 *
 * 覆盖：首次随机时刻范围与格式、真实 CronService 落库参数（main + defer + 技能同名约定）、
 *       amicrew_bot create 默认带 / greetingSchedule:false 关闭 / 无 cron 服务时不影响建 Bot、
 *       RPC bot.create 默认带与显式关闭、寒暄任务创建失败不拖垮 Bot 创建。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { CronStore } from "../server/cron/store.ts";
import { CronService, type CronTurnSubmitter } from "../server/cron/service.ts";
import {
  GREETING_TASK_NAME,
  createGreetingTask,
  initialGreetingSchedule,
} from "../server/bots/greeting.ts";
import { BotDispatchStore } from "../server/bots/dispatch/store.ts";
import { BotDispatchService } from "../server/bots/dispatch/service.ts";
import { createBotTool } from "../server/bots/tool.ts";
import { createRegistry } from "../server/rpc/methods.ts";

function makeCron(bots: BotRegistry, bus: EventBus): CronService {
  const submitter: CronTurnSubmitter = {
    async submit() {
      return { messageId: "m1", turnId: "t1", queued: false };
    },
  };
  return new CronService({ store: new CronStore(), bus, bots, scheduler: submitter });
}

function makeDispatch(bots: BotRegistry, bus: EventBus): BotDispatchService {
  return new BotDispatchService({
    bots,
    bus,
    scheduler: {
      async submit() {
        return { messageId: "m1", turnId: "t1", queued: false };
      },
    },
    store: new BotDispatchStore(),
  });
}

test("initialGreetingSchedule：落在 08:00–13:00 且避开整点，格式为 daily HH:MM", () => {
  const samples = [0, 0.05, 0.1, 0.25, 0.499, 0.5, 0.75, 0.9999];
  for (const r of samples) {
    const s = initialGreetingSchedule(() => r);
    assert.match(s, /^daily \d{2}:\d{2}$/);
    const [hh, mm] = s.slice(6).split(":").map(Number);
    const minutes = hh! * 60 + mm!;
    assert.ok(minutes >= 480 && minutes <= 781, `超出范围：${s}`);
    assert.notEqual(mm, 0, `不应落在整点：${s}`);
  }
});

test("createGreetingTask：真实 CronService 落库（主会话 + 忙时退避 + 任务名可被技能找到）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const bot = bots.create({ name: "摇杆", workspacePath: os.tmpdir() });
    const cron = makeCron(bots, bus);

    const task = createGreetingTask(cron, bot.id);
    assert.ok(task);
    const list = cron.list(bot.id);
    assert.equal(list.length, 1);
    assert.equal(list[0]!.name, GREETING_TASK_NAME);
    assert.ok(list[0]!.prompt.includes("amicrew-greet"));
    assert.ok(list[0]!.prompt.includes(GREETING_TASK_NAME), "prompt 须带同名任务名供技能 list 匹配");
    assert.equal(list[0]!.target, undefined, "target 缺省即 main");
    assert.equal(list[0]!.busy?.mode, "defer");
    assert.equal(list[0]!.enabled, true);

    // 不传 cron 时不抛错
    assert.equal(createGreetingTask(undefined, bot.id), undefined);
  });
});

test("amicrew_bot create：默认附带寒暄；greetingSchedule:false 不带；cron 建失败不影响建 Bot", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const cron = makeCron(bots, bus);
    const service = makeDispatch(bots, bus);

    const makeTool = (withCron = true) =>
      createBotTool({
        botId: "bot_caller",
        service,
        cron: withCron ? cron : undefined,
        allowManage: true,
        getCurrentSource: () => undefined,
      });

    const call = (tool: ReturnType<typeof createBotTool>, params: Record<string, unknown>) =>
      (
        tool.execute as unknown as (
          id: string,
          p: unknown,
          signal: undefined,
          onUpdate: undefined,
          ctx: unknown,
        ) => Promise<{ isError?: boolean; details?: Record<string, unknown> }>
      )("c1", params, undefined, undefined, {});

    const r1 = await call(makeTool(), { action: "create", name: "摇杆" });
    assert.equal(r1.isError, undefined);
    const botId1 = (r1.details!.bot as { id: string }).id;
    assert.equal(cron.list(botId1).length, 1);
    assert.equal((r1.details!.greetingTask as { id: string }).id, cron.list(botId1)[0]!.id);

    const r2 = await call(makeTool(), {
      action: "create",
      name: "后台批处理",
      greetingSchedule: false,
    });
    assert.equal(r2.isError, undefined);
    const botId2 = (r2.details!.bot as { id: string }).id;
    assert.equal(cron.list(botId2).length, 0);

    // 不给 cron 时照常建 Bot（兼容旧测试 / 最小装配）
    const r3 = await call(makeTool(false), { action: "create", name: "无cron" });
    assert.equal(r3.isError, undefined);

    // cron 内部抛错（例如参数校验失败）也不能把已建好的 Bot 变成报错返回
    const badCron = {
      create() {
        throw new Error("boom");
      },
    } as unknown as CronService;
    const toolBad = createBotTool({
      botId: "bot_caller",
      service,
      cron: badCron,
      allowManage: true,
      getCurrentSource: () => undefined,
    });
    const r4 = await call(toolBad, { action: "create", name: "容错测试" });
    assert.equal(r4.isError, undefined);
    assert.ok(bots.list().some((b) => b.name === "容错测试"));
  });
});

test("RPC bot.create：默认附带寒暄任务，greetingSchedule:false 关闭", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const cron = makeCron(bots, bus);
    const registry = createRegistry({
      bots,
      bus,
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
      cron,
    });
    const ctx = { bus, requestId: 1 };

    const a = (await registry.call(
      "bot.create",
      { name: "小喇叭", workspacePath: os.tmpdir() },
      ctx,
    )) as { bot: { id: string } };
    assert.equal(cron.list(a.bot.id).length, 1);

    const b = (await registry.call(
      "bot.create",
      { name: "安静跑批", workspacePath: os.tmpdir(), greetingSchedule: false },
      ctx,
    )) as { bot: { id: string } };
    assert.equal(cron.list(b.bot.id).length, 0);
  });
});
