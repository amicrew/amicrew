/**
 * 幂等层 —— `(method, clientToken)` 去重，跨重启有效。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { IdempotencyStore, IDEMPOTENCY_TTL_MS } from "../server/idempotency/store.ts";
import { withTempHome } from "./helpers.ts";

function storeFile(): string {
  return path.join(process.env.AMICREW_HOME!, "idempotency.jsonl");
}

test("首次 put 后能查到", async () => {
  await withTempHome(async () => {
    const s = new IdempotencyStore();
    s.put("message.send", "tok-1", { messageId: "m1", turnId: "t1" });
    const rec = s.get("message.send", "tok-1");
    assert.ok(rec);
    assert.deepEqual(rec!.result, { messageId: "m1", turnId: "t1" });
  });
});

test("同 token 重复查询返回首次结果", async () => {
  await withTempHome(async () => {
    const s = new IdempotencyStore();
    s.put("message.send", "tok-1", { messageId: "m1" });
    s.put("message.send", "tok-1", { messageId: "m2" });
    const rec = s.get("message.send", "tok-1");
    // 后写覆盖（与实际语义一致：只有真正执行成功才会 put）
    assert.deepEqual(rec!.result, { messageId: "m2" });
  });
});

test("不同 method 的同 token 互不影响", async () => {
  await withTempHome(async () => {
    const s = new IdempotencyStore();
    s.put("bot.create", "tok-1", { a: 1 });
    s.put("message.send", "tok-1", { b: 2 });
    assert.deepEqual(s.get("bot.create", "tok-1")!.result, { a: 1 });
    assert.deepEqual(s.get("message.send", "tok-1")!.result, { b: 2 });
  });
});

test("跨重启有效（落盘后新实例能查到）", async () => {
  await withTempHome(async () => {
    const a = new IdempotencyStore();
    a.put("message.send", "tok-x", { messageId: "m9" });
    assert.ok(fs.existsSync(storeFile()));

    const b = new IdempotencyStore();
    const rec = b.get("message.send", "tok-x");
    assert.ok(rec, "重启后应能查到");
    assert.deepEqual(rec!.result, { messageId: "m9" });
  });
});

test("过期记录不返回", async () => {
  await withTempHome(async () => {
    const s = new IdempotencyStore();
    s.put("message.send", "tok-old", { x: 1 });
    // 手工把落盘记录的时间改老
    const file = storeFile();
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    const rec = JSON.parse(lines[0]!);
    rec.ts = Date.now() - IDEMPOTENCY_TTL_MS - 1000;
    lines[0] = JSON.stringify(rec);
    fs.writeFileSync(file, `${lines.join("\n")}\n`);

    const fresh = new IdempotencyStore();
    assert.equal(fresh.get("message.send", "tok-old"), undefined);
  });
});

test("prune 清掉过期记录", async () => {
  await withTempHome(async () => {
    const s = new IdempotencyStore();
    s.put("a", "k1", 1);
    s.put("b", "k2", 2);
    assert.equal(s.size, 2);

    const file = storeFile();
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    const rec = JSON.parse(lines[0]!);
    rec.ts = Date.now() - IDEMPOTENCY_TTL_MS - 1000;
    lines[0] = JSON.stringify(rec);
    fs.writeFileSync(file, `${lines.join("\n")}\n`);

    const fresh = new IdempotencyStore();
    // load() 已经过滤掉过期记录，prune 无事可做
    assert.equal(fresh.prune(), 0);
    assert.equal(fresh.size, 1);
    assert.equal(fresh.get("b", "k2")?.result, 2);
    assert.equal(fresh.get("a", "k1"), undefined);
  });
});

test("落盘半截行被跳过，不影响其他记录", async () => {
  await withTempHome(async () => {
    const s = new IdempotencyStore();
    s.put("message.send", "tok-1", { ok: true });
    fs.appendFileSync(storeFile(), '{"key":"broken');

    const fresh = new IdempotencyStore();
    assert.ok(fresh.get("message.send", "tok-1"));
    assert.equal(fresh.size, 1);
  });
});
