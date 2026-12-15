/**
 * 记忆 P5：Bot 配置页「记忆」的后端。
 *
 * 守六件事：
 *   1. `memory.get` 一次给全：正文 + 预算 + 各区字数 + 提取状态 + 备份份数；
 *   2. `memory.set` 与 `amicrew_memory` 走**同一条**写入路径（备份标 `-ui`、超预算拒绝、文件不变）；
 *   3. 预算 Bot 级：改一个 Bot 不动别人的，夹取 + 派生只在 budget.ts 算；
 *   4. 缺两区标题的粘贴内容**不丢**（归长期区）；
 *   5. 历史：列表新的在前、`name` 白名单防路径穿越、8 天前的快照下次写入即清掉；
 *   6. 字数口径前后端一致（前端那份在 `web/src/lib/memoryUsage.ts`）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus, type Subscriber } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { paths } from "../server/paths.ts";
import { DEFAULT_TOTAL_LIMIT, readBudget } from "../server/memory/budget.ts";
import {
  parseMemory,
  readMemoryState,
  usageOf,
  writeMemory,
  writeMemoryState,
} from "../server/memory/store.ts";
import { dateKey } from "../server/memory/export.ts";
import { usageFromText } from "../web/src/lib/memoryUsage.ts";
import type { EventEnvelope } from "../server/protocol/types.ts";

// 用真实「现在」作基准：近期区只留 7 天、备份 8 天后清，写死日期会随日历推移失效。
const NOW = Date.now();
const TODAY = dateKey(NOW);

const SAMPLE = `## 长期
- [2026-11-20] 用户偏好：中文回答、干练直接
- [2026-11-21] 决定：记忆用单文件 + 两区
  续行：不拆多文件

## 近期
- [${TODAY}] 未完成：P5 待验收
`;

/** 收集事件的假订阅者。 */
function collect(bus: EventBus): EventEnvelope[] {
  const seen: EventEnvelope[] = [];
  const sub: Subscriber = {
    push: (envelope) => seen.push(envelope),
    replay: () => ({ events: [], gap: false }),
  };
  bus.subscribe(sub);
  return seen;
}

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function setup() {
  const bus = new EventBus();
  const bots = new BotRegistry();
  const registry = createRegistry({
    bots,
    bus,
    index: new SessionIndex(),
    startedAt: NOW,
    version: "test",
  });
  const bot = bots.create({ name: "Leo", workspacePath: "/tmp/ws" });
  const other = bots.create({ name: "Other", workspacePath: "/tmp/ws2" });
  const ctx = { bus, requestId: 1 };
  return { bus, bots, registry, bot, other, ctx };
}

type GetResult = {
  path: string;
  text: string;
  usage: { long: number; recent: number; total: number };
  budget: { totalLimit: number; longPercent: number; longLimit: number; recentLimit: number };
  state: { lastExtractDate?: string };
  backupCount: number;
};

test("memory.get：空记忆给缺省预算 3200 / 50%，路径指向 bot 目录", async () => {
  await withTempHome(async () => {
    const { registry, bot, ctx } = setup();
    const res = (await registry.call("memory.get", { botId: bot.id }, ctx)) as GetResult;
    assert.equal(res.text, "");
    assert.equal(res.path, paths.botMemoryFile(bot.id));
    assert.deepEqual(res.budget, {
      totalLimit: 3200,
      longPercent: 50,
      longLimit: 1600,
      recentLimit: 1600,
    });
    assert.equal(res.usage.total, 0);
    assert.equal(res.backupCount, 0);
  });
});

test("memory.get：带上提取游标（页面才能回答「为什么昨晚没更新」）", async () => {
  await withTempHome(async () => {
    const { registry, bot, ctx } = setup();
    writeMemoryState(bot.id, { lastExtractDate: "2026-11-28", lastDreamStatus: "failed" });
    const res = (await registry.call("memory.get", { botId: bot.id }, ctx)) as GetResult & {
      state: { lastDreamStatus?: string };
    };
    assert.equal(res.state.lastExtractDate, "2026-11-28");
    assert.equal(res.state.lastDreamStatus, "failed");
  });
});

test("memory.set：落盘 + 规范化回传 + 备份标 -ui", async () => {
  await withTempHome(async () => {
    const { registry, bot, ctx } = setup();
    // 先有一份旧内容，保存时才会产生备份（首次写入不留空快照）
    writeMemory(bot.id, parseMemory(SAMPLE), { source: "ai", now: NOW });

    const changed = SAMPLE.replace("P5 待验收", "P5 已验收");
    const res = (await registry.call(
      "memory.set",
      { botId: bot.id, text: changed },
      ctx,
    )) as { usage: { total: number }; text: string; expired: number };

    assert.equal(fs.readFileSync(paths.botMemoryFile(bot.id), "utf8"), changed);
    assert.equal(res.text, changed);
    assert.equal(res.expired, 0);
    assert.ok(res.usage.total > 0);

    const backups = fs.readdirSync(paths.botMemoryBackupDir(bot.id));
    assert.equal(backups.length, 1);
    assert.match(backups[0]!, /-ui\.md$/);
    // 备份里是**旧**内容
    assert.match(
      fs.readFileSync(path.join(paths.botMemoryBackupDir(bot.id), backups[0]!), "utf8"),
      /P5 待验收/,
    );
  });
});

test("memory.set：超预算拒绝、文件未变、不留备份噪音", async () => {
  await withTempHome(async () => {
    const { registry, bot, ctx } = setup();
    writeMemory(bot.id, parseMemory(SAMPLE), { source: "ai", now: NOW });
    const before = fs.readFileSync(paths.botMemoryFile(bot.id), "utf8");
    const backupsBefore = listDir(paths.botMemoryBackupDir(bot.id)).length;

    const huge = `## 长期\n- [${TODAY}] ${"很长的记忆".repeat(1000)}\n\n## 近期\n`;
    const err = await registry
      .call("memory.set", { botId: bot.id, text: huge }, ctx)
      .then(
        () => undefined,
        (e: unknown) => e as { code?: string; data?: { usage?: { total: number } } },
      );

    assert.ok(err, "超预算必须报错");
    assert.equal(err.code, "INVALID_ARGUMENT");
    assert.ok((err.data?.usage?.total ?? 0) > 2000, "错误里要带各区字数，前端才能标红");
    assert.equal(fs.readFileSync(paths.botMemoryFile(bot.id), "utf8"), before, "文件不能变");
    assert.equal(
      listDir(paths.botMemoryBackupDir(bot.id)).length,
      backupsBefore,
      "被拒绝的写入不能留下备份",
    );
  });
});

test("调大上限后，同一份超预算正文就能保存", async () => {
  await withTempHome(async () => {
    const { registry, bot, ctx } = setup();
    const body = `## 长期\n- [${TODAY}] ${"很长的记忆".repeat(1000)}\n\n## 近期\n`;
    await assert.rejects(() => registry.call("memory.set", { botId: bot.id, text: body }, ctx));

    await registry.call("memory.setBudget", { botId: bot.id, totalLimit: 8000 }, ctx);
    const res = (await registry.call("memory.set", { botId: bot.id, text: body }, ctx)) as {
      usage: { total: number };
    };
    assert.ok(res.usage.total > 2000);
    assert.equal(fs.readFileSync(paths.botMemoryFile(bot.id), "utf8").length > 0, true);
  });
});

test("memory.setBudget：派生 1800/1200、存 snake、别人不受影响、广播 bot.updated", async () => {
  await withTempHome(async () => {
    const { registry, bot, other, ctx, bus } = setup();
    const seen = collect(bus);

    const res = (await registry.call(
      "memory.setBudget",
      { botId: bot.id, totalLimit: 3000, longPercent: 60 },
      ctx,
    )) as { budget: { totalLimit: number; longPercent: number; longLimit: number; recentLimit: number } };

    assert.deepEqual(res.budget, {
      totalLimit: 3000,
      longPercent: 60,
      longLimit: 1800,
      recentLimit: 1200,
    });
    // 落 bot.json 的 snake 字段（不进协议 Bot 类型）
    const raw = JSON.parse(fs.readFileSync(paths.botConfigFile(bot.id), "utf8")) as {
      memory?: { total_limit?: number; long_percent?: number };
    };
    assert.deepEqual(raw.memory, { total_limit: 3000, long_percent: 60 });
    // 下一个 bot 仍是缺省 —— 预算 Bot 级，不是一个全局旋钮
    assert.equal(readBudget(other.id).totalLimit, DEFAULT_TOTAL_LIMIT);
    // 页面靠这条广播刷新（预算不在 Bot 类型里，没有别的通知渠道）
    assert.ok(seen.some((e) => e.topic === "bot.updated"));
  });
});

test("memory.setBudget：越界被夹取，只传一个字段时另一半保持原值", async () => {
  await withTempHome(async () => {
    const { registry, bot, ctx } = setup();
    const big = (await registry.call(
      "memory.setBudget",
      { botId: bot.id, totalLimit: 999_999, longPercent: 5 },
      ctx,
    )) as { budget: { totalLimit: number; longPercent: number; longLimit: number } };
    assert.equal(big.budget.totalLimit, 8000);
    assert.equal(big.budget.longPercent, 30);

    const one = (await registry.call(
      "memory.setBudget",
      { botId: bot.id, longPercent: 50 },
      ctx,
    )) as { budget: { totalLimit: number; longPercent: number; longLimit: number } };
    assert.equal(one.budget.totalLimit, 8000, "没传的总上限保持原值");
    assert.equal(one.budget.longLimit, 4000);
  });
});

test("memory.set：粘贴内容缺两区标题时归长期区，不丢内容", async () => {
  await withTempHome(async () => {
    const { registry, bot, ctx } = setup();
    const pasted = `- [${TODAY}] 用户偏好：先给结论\n- [${TODAY}] 事实：线上端口 5173\n`;
    const res = (await registry.call("memory.set", { botId: bot.id, text: pasted }, ctx)) as {
      text: string;
      usage: { long: number; recent: number };
    };
    assert.match(res.text, /^## 长期\n/);
    assert.equal(res.usage.long > 0, true);
    assert.equal(res.usage.recent, 0);
    assert.match(res.text, /先给结论/);
    assert.match(res.text, /线上端口 5173/);
    assert.equal(parseMemory(res.text).long.length, 2);
  });
});

test("memory.history / memory.backup：新的在前、能看全文、挡住路径穿越", async () => {
  await withTempHome(async () => {
    const { registry, bot, ctx } = setup();
    // 前两次落成过去的快照，第三次走页面保存（真实 now）才是最新 —— 排序断言才稳定
    writeMemory(bot.id, parseMemory(SAMPLE), { source: "ai", now: NOW - 2000 });
    // 第二次写入 → 备份第一版（-ai）
    writeMemory(bot.id, parseMemory(SAMPLE.replace("P5 待验收", "P5 进行中")), {
      source: "ai",
      now: NOW - 1000,
    });
    // 第三次走页面保存 → 备份第二版（-ui）
    await registry.call(
      "memory.set",
      { botId: bot.id, text: SAMPLE.replace("P5 待验收", "P5 已完成") },
      ctx,
    );

    const list = (await registry.call("memory.history", { botId: bot.id }, ctx)) as {
      items: { name: string; source: string; bytes: number; at: string }[];
    };
    assert.equal(list.items.length, 2);
    assert.equal(list.items[0]!.source, "ui", "最新的在前");
    assert.equal(list.items[1]!.source, "ai");
    assert.ok(list.items[0]!.bytes > 0);
    assert.match(list.items[0]!.at, /^\d{4}-\d{2}-\d{2} \d{6}$/);

    const detail = (await registry.call(
      "memory.backup",
      { botId: bot.id, name: list.items[1]!.name },
      ctx,
    )) as { name: string; text: string; source: string };
    assert.equal(detail.source, "ai");
    assert.match(detail.text, /P5 待验收/, "备份是写入前的旧版本");

    // 只读返回旧版本，不改文件
    assert.match(fs.readFileSync(paths.botMemoryFile(bot.id), "utf8"), /P5 已完成/);

    const traversal = await registry
      .call("memory.backup", { botId: bot.id, name: "../../bot.json" }, ctx)
      .then(
        () => undefined,
        (e: unknown) => e as { code?: string },
      );
    assert.equal(traversal?.code, "INVALID_ARGUMENT");

    const missing = await registry
      .call("memory.backup", { botId: bot.id, name: "2020-01-01_000000-ai.md" }, ctx)
      .then(
        () => undefined,
        (e: unknown) => e as { code?: string },
      );
    assert.equal(missing?.code, "NOT_FOUND");
  });
});

test("备份轮转：8 天前的快照在下次写入时被清掉，6 天内留着", async () => {
  await withTempHome(async () => {
    const { registry, bot, ctx } = setup();
    writeMemory(bot.id, parseMemory(SAMPLE), { source: "ai", now: NOW });
    const dir = paths.botMemoryBackupDir(bot.id);
    fs.mkdirSync(dir, { recursive: true });
    // 轮转是按「写入那一刻的真实当天」算天数差，所以造样本名也得用真实当天 ——
    // 用固定的 NOW 造名，一旦跑测试的日子离 NOW 超过 7 天，「2 天前」就真成 8 天前了。
    const realNow = Date.now();
    const oldOne = `${dateKey(realNow - 8 * 86_400_000)}_120000-ai.md`;
    const freshOne = `${dateKey(realNow - 2 * 86_400_000)}_120000-ai.md`;
    fs.writeFileSync(path.join(dir, oldOne), "old");
    fs.writeFileSync(path.join(dir, freshOne), "fresh");

    await registry.call(
      "memory.set",
      { botId: bot.id, text: SAMPLE.replace("P5 待验收", "P5 已验收") },
      ctx,
    );

    const names = fs.readdirSync(dir);
    assert.ok(!names.includes(oldOne), "8 天前的快照应当被清掉");
    assert.ok(names.includes(freshOne), "6 天内的快照要留着");
  });
});

test("字数口径：前端本地算法与服务端 usageOf 一致", () => {
  const cases = [
    SAMPLE,
    SAMPLE.replace(/\n$/, ""),
    `## 长期\n- [${TODAY}] 一条\n  续行一\n  续行二\n\n## 近期\n- [${TODAY}] 另一条\n`,
    "```markdown\n" + SAMPLE + "```\n",
    `## 近期\n- 没有日期的条目\n`,
    "# 记忆\n- [${TODAY}] 区标题之前不算\n\n## 长期\n- [${TODAY}] 算\n",
    "",
  ];
  for (const text of cases) {
    assert.deepEqual(
      usageFromText(text),
      usageOf(parseMemory(text)),
      `口径不一致：${JSON.stringify(text.slice(0, 40))}`,
    );
  }
});

test("memory.*：Bot 不存在报 NOT_FOUND，而不是在别人目录里建文件", async () => {
  await withTempHome(async () => {
    const { registry, ctx } = setup();
    const err = await registry.call("memory.get", { botId: "nope" }, ctx).then(
      () => undefined,
      (e: unknown) => e as { code?: string },
    );
    assert.equal(err?.code, "NOT_FOUND");
    assert.equal(readMemoryState("nope").lastExtractDate, undefined);
  });
});
