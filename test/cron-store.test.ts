/**
 * 定时任务存储：CRUD / 真删除 / 执行记录。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { withTempHome } from "./helpers.ts";
import { CronStore } from "../server/cron/store.ts";
import { paths } from "../server/paths.ts";
import type { CronRun, CronTask } from "../server/cron/types.ts";

function makeTask(overrides: Partial<CronTask> = {}): CronTask {
  return {
    id: "cron_test1",
    botId: "amy",
    name: "每日构建巡检",
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" },
    prompt: "检查构建",
    enabled: true,
    createdAt: 1000,
    modifiedAt: 1000,
    ...overrides,
  };
}

test("写入与读回任务", async () => {
  await withTempHome(() => {
    const store = new CronStore();
    store.upsert("amy", makeTask());
    const list = store.list("amy");
    assert.equal(list.length, 1);
    assert.equal(list[0]!.name, "每日构建巡检");
    assert.deepEqual(list[0]!.schedule, {
      kind: "cron",
      expr: "0 9 * * *",
      tz: "Asia/Shanghai",
    });
    assert.equal(store.get("amy", "cron_test1")?.id, "cron_test1");
  });
});

test("覆盖写保留原始创建时间", async () => {
  await withTempHome(() => {
    const store = new CronStore();
    store.upsert("amy", makeTask({ createdAt: 111 }));
    const updated = store.upsert("amy", makeTask({ name: "改名了", createdAt: 999 }));
    assert.equal(updated.name, "改名了");
    assert.equal(updated.createdAt, 111);
  });
});

test("删除后从 cron.json 里真的移除", async () => {
  await withTempHome(() => {
    const store = new CronStore();
    store.upsert("amy", makeTask());
    store.upsert("amy", makeTask({ id: "cron_keep", name: "留下的" }));
    assert.equal(store.remove("amy", "cron_test1"), true);
    assert.equal(store.list("amy").length, 1);
    assert.equal(store.get("amy", "cron_test1"), undefined);
    // 文件里也不留残留
    const raw = JSON.parse(fs.readFileSync(paths.cronConfigFile("amy"), "utf8")) as {
      tasks: { id: string }[];
    };
    assert.deepEqual(
      raw.tasks.map((t) => t.id),
      ["cron_keep"],
    );
    // 重复删除返回 false
    assert.equal(store.remove("amy", "cron_test1"), false);
  });
});

test("listAll 汇总所有 Bot", async () => {
  await withTempHome(() => {
    const store = new CronStore();
    store.upsert("amy", makeTask({ id: "cron_a", botId: "amy" }));
    store.upsert("other", makeTask({ id: "cron_b", botId: "other" }));
    const all = store.listAll();
    assert.equal(all.length, 2);
    assert.deepEqual(
      all.map((t) => t.id).sort(),
      ["cron_a", "cron_b"],
    );
  });
});

test("执行记录：追加 + 分页 + 按任务过滤", async () => {
  await withTempHome(() => {
    const store = new CronStore();
    store.upsert("amy", makeTask());
    const mk = (id: string, startedAt: number, taskId = "cron_test1"): CronRun => ({
      id,
      taskId,
      botId: "amy",
      startedAt,
      endedAt: startedAt + 100,
      durationMs: 100,
      status: "completed",
      summary: `摘要 ${id}`,
    });
    store.appendRun("amy", mk("run1", 1000));
    store.appendRun("amy", mk("run2", 2000));
    store.appendRun("amy", mk("run3", 3000, "cron_other"));

    const runs = store.listRuns("amy", "cron_test1");
    assert.equal(runs.length, 2);
    // 最新在前
    assert.equal(runs[0]!.id, "run2");

    const limited = store.listRuns("amy", "cron_test1", { limit: 1 });
    assert.equal(limited.length, 1);
    assert.equal(limited[0]!.id, "run2");

    // before 翻页
    const older = store.listRuns("amy", "cron_test1", { before: 2000 });
    assert.equal(older.length, 1);
    assert.equal(older[0]!.id, "run1");
  });
});

test("执行记录文件末行截断不报错", async () => {
  await withTempHome(() => {
    const store = new CronStore();
    store.upsert("amy", makeTask());
    store.appendRun("amy", {
      id: "run1",
      taskId: "cron_test1",
      botId: "amy",
      startedAt: 1000,
      status: "completed",
    });
    // 模拟崩溃残留的半截行
    fs.appendFileSync(paths.cronRunsFile("amy"), '{"id":"run2","tas');
    const runs = store.listRuns("amy", "cron_test1");
    assert.equal(runs.length, 1);
  });
});

test("执行目标：session 落盘、main 不落盘、老文件读回主会话", async () => {
  await withTempHome(() => {
    const store = new CronStore();

    // session 才写 target
    store.upsert("amy", makeTask({ id: "cron_s", target: "session" }));
    const rawSession = JSON.parse(fs.readFileSync(paths.cronConfigFile("amy"), "utf8")) as {
      tasks: Record<string, unknown>[];
    };
    const sessionFile = rawSession.tasks.find((t) => t.id === "cron_s")!;
    assert.equal(sessionFile.target, "session");
    assert.equal(store.get("amy", "cron_s")?.target, "session");

    // main（显式或缺失）都不落 target
    store.upsert("amy", makeTask({ id: "cron_m", target: "main" }));
    store.upsert("amy", makeTask({ id: "cron_d" }));
    const raw = JSON.parse(fs.readFileSync(paths.cronConfigFile("amy"), "utf8")) as {
      tasks: Record<string, unknown>[];
    };
    for (const id of ["cron_m", "cron_d"]) {
      const file = raw.tasks.find((t) => t.id === id)!;
      assert.equal("target" in file, false, `${id} 不该落 target`);
      assert.equal(store.get("amy", id)?.target, undefined);
    }
  });
});

test("执行目标：老的 cron.json（无 target 字段）读回主会话", async () => {
  await withTempHome(() => {
    // 手写一份 P1 之前格式的任务文件
    fs.mkdirSync(paths.botDir("amy"), { recursive: true });
    fs.writeFileSync(
      paths.cronConfigFile("amy"),
      JSON.stringify({
        tasks: [
          {
            id: "cron_old",
            bot_id: "amy",
            name: "老任务",
            schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" },
            prompt: "老提示词",
            enabled: true,
            created_at: 1000,
            modified_at: 1000,
            is_del: false,
          },
        ],
      }),
      "utf8",
    );
    const task = new CronStore().get("amy", "cron_old");
    assert.equal(task?.name, "老任务");
    assert.equal(task?.target, undefined);
  });
});

test("执行记录：target 往返", async () => {
  await withTempHome(() => {
    const store = new CronStore();
    store.upsert("amy", makeTask({ target: "session" }));
    store.appendRun("amy", {
      id: "run1",
      taskId: "cron_test1",
      botId: "amy",
      startedAt: 1000,
      status: "completed",
      target: "session",
    });
    store.appendRun("amy", {
      id: "run2",
      taskId: "cron_test1",
      botId: "amy",
      startedAt: 2000,
      status: "completed",
    });
    const runs = store.listRuns("amy", "cron_test1");
    assert.equal(runs[0]!.target, undefined);
    assert.equal(runs[1]!.target, "session");
  });
});
