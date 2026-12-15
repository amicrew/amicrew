/**
 * 任务列表：存储 + 服务状态机 + 审批规则 + 排序 + 工具护栏。
 *
 * 覆盖审批落值、可用队列口径、工具权限。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { withTempHome } from "./helpers.ts";
import { ensureDir, paths, writeJsonFile } from "../server/paths.ts";
import { EventBus } from "../server/events/bus.ts";
import { TaskStore } from "../server/tasks/store.ts";
import { TaskService, compareTasks } from "../server/tasks/service.ts";
import { createTaskTool } from "../server/tasks/tool.ts";
import type { BotTask } from "../server/tasks/types.ts";
import type { MessageSource } from "../server/protocol/types.ts";

/** 调用工具（pi 的 execute 有 5 个参数，测试里只用前两个）。 */
async function execTool(
  tool: { execute: unknown },
  params: Record<string, unknown>,
): Promise<{ details: Record<string, unknown> }> {
  const fn = tool.execute as (
    id: string,
    args: unknown,
    s?: unknown,
    u?: unknown,
    o?: unknown,
  ) => Promise<{ details: Record<string, unknown> }>;
  return fn("call", params, undefined, undefined, undefined);
}

function makeService(): { service: TaskService; bus: EventBus } {
  const bus = new EventBus();
  const service = new TaskService({ store: new TaskStore(), bus });
  return { service, bus };
}

test("创建任务：默认 approved、normal、source=user", async () => {
  await withTempHome(() => {
    const { service } = makeService();
    const task = service.create("leo", { description: "写周报" });
    assert.equal(task.status, "approved");
    assert.equal(task.priority, "normal");
    assert.deepEqual(task.source, { kind: "user" });
    assert.equal(task.attempts, 0);
    assert.ok(task.decidedAt, "用户建的任务应带审批时刻");
  });
});

test("描述为空 → 报错", async () => {
  await withTempHome(() => {
    const { service } = makeService();
    assert.throws(() => service.create("leo", { description: "   " }), /描述不能为空/);
  });
});

test("用户回合里 Bot 拆的提案 → 直接 approved", async () => {
  await withTempHome(() => {
    const { service } = makeService();
    const task = service.propose("leo", {
      description: "补单元测试",
      source: { kind: "user", byBot: true },
    });
    assert.equal(task.status, "approved");
    assert.deepEqual(task.source, { kind: "user", byBot: true });
  });
});

test("非用户回合的提案 → proposed（不许自己批活）", async () => {
  await withTempHome(() => {
    const { service } = makeService();
    // bot / task 两类来源（派发、留言、cron、重启、子任务）都走这条
    for (const source of [{ kind: "bot" as const }, { kind: "task" as const, parentId: "t0" }]) {
      const task = service.propose("leo", { description: "重构存储层", source });
      assert.equal(task.status, "proposed");
      assert.equal(task.decidedAt, undefined);
    }
  });
});

test("审批：同意入队、拒绝记原因且离开可用队列", async () => {
  await withTempHome(() => {
    const { service } = makeService();
    const a = service.propose("leo", { description: "A" });
    const b = service.propose("leo", { description: "B" });
    assert.equal(service.available("leo").length, 0, "待审批不算可用");

    const approved = service.decide("leo", a.id, true);
    assert.equal(approved.status, "approved");
    assert.equal(service.available("leo").length, 1);

    const rejected = service.decide("leo", b.id, false, "不着急");
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.rejectReason, "不着急");
    assert.equal(service.available("leo").length, 1);

    // 默认列表不显示已拒绝
    assert.equal(service.list("leo").length, 1);
    assert.equal(service.list("leo", { includeRejected: true }).length, 2);
  });
});

test("重复审批 → 报错", async () => {
  await withTempHome(() => {
    const { service } = makeService();
    const t = service.propose("leo", { description: "A" });
    service.decide("leo", t.id, true);
    assert.throws(() => service.decide("leo", t.id, true), /只有 proposed/);
  });
});

test("排序：priority 降序，同级按提出时间升序", async () => {
  await withTempHome(() => {
    const { service } = makeService();
    const store = new TaskStore();
    const backlog = service.create("leo", { description: "以后再说", priority: "backlog" });
    const normal1 = service.create("leo", { description: "一般 1" });
    const blocker = service.create("leo", { description: "急事", priority: "blocker" });
    const normal2 = service.create("leo", { description: "一般 2" });

    // 手动错开提出时间：normal1 早于 normal2
    store.patch("leo", normal1.id, { proposedAt: 1000 });
    store.patch("leo", normal2.id, { proposedAt: 2000 });

    const order = service.available("leo").map((t) => t.description);
    assert.deepEqual(order, ["急事", "一般 1", "一般 2", "以后再说"]);

    // next() 就是队首
    assert.equal(service.next("leo")?.id, blocker.id);
    assert.ok(backlog);
  });
});

test("compareTasks 直接比较", () => {
  const base = { proposedAt: 10, priority: "normal" } as BotTask;
  const blocker = { proposedAt: 99, priority: "blocker" } as BotTask;
  const earlier = { proposedAt: 5, priority: "normal" } as BotTask;
  assert.ok(compareTasks(blocker, base) < 0, "blocker 排在前面");
  assert.ok(compareTasks(earlier, base) < 0, "同级早提的排前面");
});

test("状态流转：reportStatus 只接受 done / failed", async () => {
  await withTempHome(() => {
    const { service } = makeService();
    const t = service.create("leo", { description: "干活" });
    const done = service.reportStatus("leo", t.id, "done", "做完了");
    assert.equal(done.status, "done");
    assert.equal(done.note, "做完了");
    assert.ok(done.finishedAt);

    const t2 = service.create("leo", { description: "再干活" });
    const failed = service.reportStatus("leo", t2.id, "failed", "缺依赖");
    assert.equal(failed.status, "failed");
    assert.equal(failed.lastError, "缺依赖");

    assert.throws(() => service.reportStatus("leo", done.id, "done"), /不能标记/);
  });
});

test("删除规则：running 不能删，approved / done / proposed 可以", async () => {
  await withTempHome(() => {
    const { service } = makeService();
    // approved 可删（用户建了又后悔 / Bot 迟迟没轮到它，总得有办法撤掉）
    const approved = service.create("leo", { description: "在队列里" });
    service.remove("leo", approved.id);
    assert.equal(service.get("leo", approved.id), undefined);

    const proposed = service.propose("leo", { description: "待审批" });
    service.remove("leo", proposed.id);
    assert.equal(service.get("leo", proposed.id), undefined);

    // running 不能删 —— 否则回合结束兜底与心跳 reconcile 都找不到它
    const running = service.create("leo", { description: "跑着呢" });
    service.markRunning("leo", running.id);
    assert.throws(() => service.remove("leo", running.id), /不能删除/);
  });
});

test("重试失败任务：退回 approved 且 attempts 清零", async () => {
  await withTempHome(() => {
    const { service } = makeService();
    const store = new TaskStore();
    const t = service.create("leo", { description: "会失败的" });
    store.patch("leo", t.id, { status: "failed", attempts: 3, lastError: "超时" });
    const retried = service.retry("leo", t.id);
    assert.equal(retried.status, "approved");
    assert.equal(retried.attempts, 0);
    assert.equal(retried.lastError, undefined);
  });
});

test("emit task.changed 事件", async () => {
  await withTempHome(() => {
    const { service, bus } = makeService();
    const seen: string[] = [];
    bus.subscribe({
      push: (e) => {
        if (e.topic !== "task.changed") return;
        seen.push((e.data as { reason: string }).reason);
      },
      replay: () => ({ events: [], gap: false }),
    });
    const t = service.propose("leo", { description: "A" });
    service.decide("leo", t.id, true);
    service.reportStatus("leo", t.id, "done");
    assert.deepEqual(seen, ["proposed", "approved", "done"]);
  });
});

test("工具：自治回合 propose → proposed；update 能标 done", async () => {
  await withTempHome(async () => {
    const { service } = makeService();
    let source: MessageSource | undefined = { kind: "cron", taskId: "cron_x", taskName: "巡检" };
    const tool = createTaskTool({
      botId: "leo",
      service,
      getCurrentSource: () => source,
    });

    const proposed = await execTool(tool, {
      action: "propose",
      description: "梳理文档",
      reason: "发现文档过期",
    });
    const payload = proposed.details as { ok: boolean; task: { id: string; status: string } };
    assert.equal(payload.ok, true);
    assert.equal(payload.task.status, "proposed");

    // 用户回合里提 → approved
    source = { kind: "user" };
    const direct = await execTool(tool, { action: "propose", description: "立刻能做" });
    const directPayload = direct.details as { task: { id: string; status: string } };
    assert.equal(directPayload.task.status, "approved");

    // 标 done
    const updated = await execTool(tool, {
      action: "update",
      taskId: directPayload.task.id,
      status: "done",
      note: "已完成",
    });
    assert.equal((updated.details as { task: { status: string } }).task.status, "done");
  });
});

test("工具护栏：不能改用户建的任务、不能把 running 改回 approved", async () => {
  await withTempHome(async () => {
    const { service } = makeService();
    const tool = createTaskTool({ botId: "leo", service, getCurrentSource: () => ({ kind: "user" }) });

    const userTask = service.create("leo", { description: "用户建的" });
    const blocked = await execTool(tool, {
      action: "update",
      taskId: userTask.id,
      status: "done",
    });
    assert.equal((blocked.details as { ok: boolean }).ok, false);
    assert.match(
      (blocked.details as { error: string }).error,
      /用户建的|不能改/,
    );

    const botTask = service.propose("leo", { description: "bot 提的" });
    const badStatus = await execTool(tool, {
      action: "update",
      taskId: botTask.id,
      status: "approved",
    });
    assert.equal((badStatus.details as { ok: boolean }).ok, false);
    assert.match((badStatus.details as { error: string }).error, /done \/ failed/);
  });
});

test("工具护栏：用户建的任务在执行中允许回报结果，但仍不能改内容", async () => {
  await withTempHome(async () => {
    const { service } = makeService();
    const tool = createTaskTool({ botId: "leo", service, getCurrentSource: () => ({ kind: "user" }) });

    const task = service.create("leo", { description: "用户建的" });
    service.markRunning("leo", task.id);

    // 改内容依旧被拒（runner 只该回报结果）
    const content = await execTool(tool, {
      action: "update",
      taskId: task.id,
      status: "done",
      description: "偷偷改需求",
    });
    assert.equal((content.details as { ok: boolean }).ok, false);
    assert.equal(service.get("leo", task.id)?.status, "running");

    // 回报结果放行 —— 否则 runner 提示词第 2 条要求永远做不到
    const done = await execTool(tool, {
      action: "update",
      taskId: task.id,
      status: "done",
      note: "结论：已排查",
    });
    assert.equal((done.details as { ok: boolean }).ok, true);
    assert.equal(service.get("leo", task.id)?.status, "done");
    assert.equal(service.get("leo", task.id)?.note, "结论：已排查");
  });
});

test("工具：reject 只能撤回自己提的 proposed", async () => {
  await withTempHome(async () => {
    const { service } = makeService();
    const tool = createTaskTool({ botId: "leo", service, getCurrentSource: () => ({ kind: "user" }) });

    const proposed = service.propose("leo", { description: "提案" });
    const ok = await execTool(tool, { action: "reject", taskId: proposed.id });
    assert.equal((ok.details as { ok: boolean }).ok, true);
    assert.equal(service.get("leo", proposed.id)?.status, "rejected");

    const approved = service.create("leo", { description: "已入队" });
    const bad = await execTool(tool, { action: "reject", taskId: approved.id });
    assert.equal((bad.details as { ok: boolean }).ok, false);
  });
});

test("重启后任务与 state 仍在", async () => {
  await withTempHome(() => {
    const { service } = makeService();
    const t = service.create("leo", { description: "持久化", priority: "blocker" });
    service.patchState("leo", { lastTurnEndAt: 123456, runnerDisabledReason: "queue-empty" });

    const { service: again } = makeService();
    const loaded = again.get("leo", t.id);
    assert.equal(loaded?.description, "持久化");
    assert.equal(loaded?.priority, "blocker");
    assert.equal(again.state("leo").lastTurnEndAt, 123456);
    assert.equal(again.state("leo").runnerDisabledReason, "queue-empty");
  });
});

test("旧数据（title + description 双字段）读成单字段正文", async () => {
  await withTempHome(() => {
    const file = paths.botTasksFile("leo");
    ensureDir(paths.botDir("leo"));
    writeJsonFile(file, {
      version: 1,
      tasks: [
        {
          id: "task_legacy1",
          bot_id: "leo",
          title: "补单元测试",
          description: "覆盖任务 runner 的闸门分支",
          source: { kind: "user" },
          status: "approved",
          priority: "normal",
          proposed_at: 1,
          attempts: 0,
          created_at: 1,
          modified_at: 1,
          is_del: false,
        },
        {
          id: "task_legacy2",
          bot_id: "leo",
          title: "只有标题的旧数据",
          source: { kind: "user" },
          status: "approved",
          priority: "normal",
          proposed_at: 2,
          attempts: 0,
          created_at: 2,
          modified_at: 2,
          is_del: false,
        },
      ],
    });

    const { service } = makeService();
    const merged = service.get("leo", "task_legacy1");
    assert.equal(merged?.description, "补单元测试\n覆盖任务 runner 的闸门分支");
    const titleOnly = service.get("leo", "task_legacy2");
    assert.equal(titleOnly?.description, "只有标题的旧数据");
  });
});

test("工具：用户在对话里让 Bot 拆解 → 来源算「用户」但正文允许 Bot 维护", async () => {
  await withTempHome(async () => {
    const { service } = makeService();
    const tool = createTaskTool({
      botId: "leo",
      service,
      getCurrentSource: () => ({ kind: "user" }),
    });

    const made = await execTool(tool, { action: "propose", description: "拆解出来的子任务" });
    const task = (made.details as { task: { id: string; status: string } }).task;
    assert.equal(task.status, "approved");

    const saved = service.get("leo", task.id)!;
    assert.deepEqual(saved.source, { kind: "user", byBot: true }, "徽标算用户（事是用户要的）");

    // 正文是 Bot 写的 → 允许它继续润色（否则谁也没法改）
    const edited = await execTool(tool, {
      action: "update",
      taskId: task.id,
      description: "润色后的描述",
      priority: "blocker",
    });
    assert.equal((edited.details as { ok: boolean }).ok, true);
    assert.equal(service.get("leo", task.id)?.description, "润色后的描述");

    // 落盘 / 回读不能把它变成「用户亲手建」
    const { service: again } = makeService();
    assert.deepEqual(again.get("leo", task.id)?.source, { kind: "user", byBot: true });
  });
});

test("工具：飞书发来的回合也算用户发起（来源口径与界面一致）", async () => {
  await withTempHome(async () => {
    const { service } = makeService();
    const tool = createTaskTool({
      botId: "leo",
      service,
      getCurrentSource: () => ({
        kind: "channel",
        channelId: "feishu",
        channelName: "飞书",
        senderName: "张三",
      }),
    });
    const made = await execTool(tool, { action: "propose", description: "飞书里让它拆的" });
    const id = (made.details as { task: { id: string } }).task.id;
    assert.deepEqual(service.get("leo", id)?.source, { kind: "user", byBot: true });
  });
});

test("工具：自治回合提的任务来源仍是 Bot 且不能改（护栏不松）", async () => {
  await withTempHome(async () => {
    const { service } = makeService();
    const tool = createTaskTool({
      botId: "leo",
      service,
      getCurrentSource: () => ({ kind: "cron", taskId: "cron_x", taskName: "巡检" }),
    });
    const made = await execTool(tool, { action: "propose", description: "巡检发现的问题" });
    const id = (made.details as { task: { id: string } }).task.id;
    assert.deepEqual(service.get("leo", id)?.source, { kind: "bot" });
  });
});
