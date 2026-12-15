/**
 * 记忆 P6 —— 按天划分会话 + 复盘昨天（原「做梦」定时任务搬进程序）。
 *
 * 守三件事：
 *   1. 判据是**文件事实**（今天的 jsonl 在不在），不是另一份账本；
 *   2. 跨天只做两件互不阻塞的事：换会话（判据归 `RuntimePool` 现问）+ 后台复盘（异步、失败不报错）；
 *   3. 逐天提炼：今天以前、最近 7 天、游标一天天推进，失败就停在当天不越过。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { paths } from "../server/paths.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { RuntimePool } from "../server/runtime/runtimePool.ts";
import { MemoryService, type DaySummaryRecord } from "../server/memory/service.ts";
import { DailyRollover } from "../server/memory/rollover.ts";
import { dateKey } from "../server/memory/export.ts";
import { loadMemory, readMemoryState } from "../server/memory/store.ts";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const TODAY = dateKey(NOW);
const YESTERDAY = dateKey(NOW - 86_400_000);

function writeBot(home: string): void {
  const dir = path.join(home, "bots", "amy");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "bot.json"),
    JSON.stringify({ id: "amy", name: "Amy", is_primary: true, workspace_path: home }),
    "utf8",
  );
}

function writeTxt(botId: string, date: string, body: string): void {
  const dir = paths.sessionsDir(botId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    paths.sessionTxtFile(botId, date),
    `[${date} 10:00] 用户：\n${body}\n\n`,
    "utf8",
  );
}

/** 按 pi 的命名写一个空会话文件：`<ISO>_<sessionId>.jsonl`。 */
function writeSessionFile(botId: string, sessionId: string, at: number): string {
  const dir = paths.sessionsDir(botId);
  fs.mkdirSync(dir, { recursive: true });
  const iso = new Date(at).toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `${iso}_${sessionId}.jsonl`);
  fs.writeFileSync(file, "", "utf8");
  return file;
}

/** 建一个带 sessionId 的 bot，返回注册表与 bot。 */
function makeBot(home: string): { bots: BotRegistry; botId: string; sessionId: string } {
  const bots = new BotRegistry();
  const bot = bots.create({ name: "Amy", workspacePath: home });
  const sessionId = bots.ensureSessionId(bot.id);
  return { bots, botId: bot.id, sessionId };
}

// ── 判据：今天的 jsonl 在不在 ───────────────────────────────────────────

test("needsRollover：会话文件是今天的 → 不划分", async () => {
  await withTempHome(async (home) => {
    const { bots, botId, sessionId } = makeBot(home);
    writeSessionFile(botId, sessionId, NOW);
    const rollover = new DailyRollover({ bots, memory: new MemoryService(), log: () => {}, now: () => NOW });
    assert.equal(rollover.needsRollover(botId, NOW), false);
  });
});

test("needsRollover：会话文件是昨天的 → 划分", async () => {
  await withTempHome(async (home) => {
    const { bots, botId, sessionId } = makeBot(home);
    writeSessionFile(botId, sessionId, NOW - 86_400_000);
    const rollover = new DailyRollover({ bots, memory: new MemoryService(), log: () => {}, now: () => NOW });
    assert.equal(rollover.needsRollover(botId, NOW), true);
  });
});

test("needsRollover：还没有会话文件（新 Bot）→ 划分", async () => {
  await withTempHome(async (home) => {
    const { bots, botId } = makeBot(home);
    const rollover = new DailyRollover({ bots, memory: new MemoryService(), log: () => {}, now: () => NOW });
    assert.equal(rollover.needsRollover(botId, NOW), true);
  });
});

// ── 跨天动作 ────────────────────────────────────────────────────────────

test("beforeTurn：跨天只起一次复盘，不动 sessionId（换会话归 RuntimePool）", async () => {
  await withTempHome(async (home) => {
    const { bots, botId, sessionId } = makeBot(home);
    writeSessionFile(botId, sessionId, NOW - 86_400_000);
    writeTxt(botId, YESTERDAY, "把定时任务的投递拆掉。");

    const calls: { date: string }[] = [];
    const memory = {
      summarizeDays: async (
        _botId: string,
        opts: { summarize: (i: { date: string; txt: string }) => Promise<string | undefined> },
      ) => {
        // 模拟真实链路：喂进去的 txt 是真的从文件读出来的
        const txt = fs.readFileSync(paths.sessionTxtFile(botId, YESTERDAY), "utf8");
        calls.push({ date: YESTERDAY });
        assert.match(txt, /把定时任务的投递拆掉/);
        await opts.summarize({ date: YESTERDAY, txt });
        return [{ date: YESTERDAY, status: "ok", chars: 3 }] as DaySummaryRecord[];
      },
    } as unknown as MemoryService;

    const rollover = new DailyRollover({ bots, memory, log: () => {}, now: () => NOW });
    rollover.beforeTurn(botId);
    assert.equal(bots.get(botId).sessionId, sessionId, "换会话不归这层管");

    // 复盘是后台跑的 —— 等它落地
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && calls.length === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(calls, [{ date: YESTERDAY }]);
  });
});

test("beforeTurn：今天已经换过（jsonl 在）→ 什么都不做", async () => {
  await withTempHome(async (home) => {
    const { bots, botId, sessionId } = makeBot(home);
    writeSessionFile(botId, sessionId, NOW);
    let called = 0;
    const memory = {
      summarizeDays: async () => {
        called++;
        return [];
      },
    } as unknown as MemoryService;
    const rollover = new DailyRollover({ bots, memory, log: () => {}, now: () => NOW });
    rollover.beforeTurn(botId);
    // 后台那条线根本没起来
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(called, 0);
  });
});

test("接上判据后：跨天的会话在建运行时前就换掉", async () => {
  await withTempHome(async (home) => {
    const { bots, botId, sessionId } = makeBot(home);
    writeSessionFile(botId, sessionId, NOW - 86_400_000); // 昨天的 jsonl
    writeTxt(botId, YESTERDAY, "把投递拆掉。");
    const memory = { summarizeDays: async () => [] } as unknown as MemoryService;
    const rollover = new DailyRollover({ bots, memory, log: () => {}, now: () => NOW });
    const pool = new RuntimePool({ bots, bus: new EventBus() });
    pool.setSessionRotationGate((id) => rollover.needsRollover(id));

    // 冷启动（运行时不存在）→ 建之前就换，不等空闲
    await pool.get(botId);
    assert.notEqual(bots.get(botId).sessionId, sessionId, "跨天应换到新会话");
  });
});

// ── 逐天提炼 ────────────────────────────────────────────────────────────

test("summarizeDays：昨天的 txt 变成一条主线，游标推进；今天的不碰", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    writeTxt("amy", YESTERDAY, "昨天的对话");
    writeTxt("amy", TODAY, "今天的对话");
    const service = new MemoryService();

    const records = await service.summarizeDays("amy", {
      now: NOW,
      summarize: async ({ date }) => `${date} 的主线。`,
    });

    assert.deepEqual(
      records.map((r) => [r.date, r.status]),
      [[YESTERDAY, "ok"]],
      "当天不总结：txt 还在追加，总结它等于总结半成品",
    );
    assert.equal(
      fs.readFileSync(paths.sessionSummaryFile("amy", YESTERDAY), "utf8").trim(),
      `${YESTERDAY} 的主线。`,
    );
    assert.deepEqual(
      loadMemory("amy").zones.recent.map((e) => e.date),
      [YESTERDAY],
    );
    assert.equal(readMemoryState("amy").lastExtractDate, YESTERDAY);
  });
});

test("summarizeDays：提炼失败 → 停在当天，游标不动", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    writeTxt("amy", dateKey(NOW - 2 * 86_400_000), "前天");
    writeTxt("amy", YESTERDAY, "昨天");
    const service = new MemoryService();

    const records = await service.summarizeDays("amy", {
      now: NOW,
      summarize: async () => undefined,
    });

    assert.equal(records.length, 1, "失败就停，不再往下追（否则游标越过失败那天）");
    assert.equal(records[0]!.status, "failed");
    assert.equal(readMemoryState("amy").lastExtractDate, undefined);
    assert.equal(loadMemory("amy").zones.recent.length, 0);
  });
});

test("summarizeDays：只处理最近 7 天，更早的不喂模型", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    for (let n = 10; n >= 1; n--) writeTxt("amy", dateKey(NOW - n * 86_400_000), `第 ${n} 天`);
    const service = new MemoryService();
    const seen: string[] = [];

    await service.summarizeDays("amy", {
      now: NOW,
      summarize: async ({ date }) => {
        seen.push(date);
        return `${date} 主线。`;
      },
    });

    assert.equal(seen.length, 7);
    assert.deepEqual(seen.sort(), [7, 6, 5, 4, 3, 2, 1].map((n) => dateKey(NOW - n * 86_400_000)).sort());
    assert.equal(readMemoryState("amy").lastExtractDate, YESTERDAY, "游标推到最新一天");
  });
});
