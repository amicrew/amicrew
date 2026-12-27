/**
 * Bot 头像 —— 白名单与落盘行为。
 *
 * 头像存的是**预设 id**（内置 SVG 小角色），不是图片也不是 emoji：
 *   - 未知 id 一律拒绝（否则界面会渲染成一张破图）；
 *   - 空串 = 清掉头像 → 界面用名称首字兜底；
 *   - 前端预设列表与后端白名单必须一致 —— 改一边忘另一边，
 *     表现为「选得到但存不进」或「存得进但画不出来」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { BotRegistry, PRIMARY_BOT_ID } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { paths } from "../server/paths.ts";
import { AVATAR_IDS, AVATAR_LABELS, DEFAULT_AVATAR_ID, isAvatarId } from "../server/bots/avatars.ts";

type Registry = ReturnType<typeof createRegistry>;

async function withHome(fn: (registry: Registry) => Promise<void>): Promise<void> {
  await withTempHome(async () => {
    const registry = createRegistry({
      bots: new BotRegistry(),
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
    });
    await fn(registry);
  });
}

const ctx = () => ({ bus: new EventBus(), requestId: 1 });

async function codeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "(没有报错)";
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
}

test("前后端预设 id 一致（后端白名单 ↔ web 预设列表）", () => {
  const src = fs.readFileSync(
    path.join(import.meta.dirname, "..", "web", "src", "components", "avatars.tsx"),
    "utf8",
  );
  const webIds = [...src.matchAll(/^\s*id:\s*"([a-z0-9-]+)",/gm)].map((m) => m[1]!);
  assert.ok(webIds.length > 0, "应当能从 avatars.tsx 里解析出预设 id");
  assert.deepEqual(
    [...webIds].sort(),
    [...AVATAR_IDS].sort(),
    "web 的预设 id 必须与 server/bots/avatars.ts 的白名单完全一致",
  );
  assert.ok(
    src.includes(`export const DEFAULT_AVATAR_ID = "${DEFAULT_AVATAR_ID}"`),
    "前端的默认预设必须与后端 DEFAULT_AVATAR_ID 一致",
  );
  assert.ok(isAvatarId(DEFAULT_AVATAR_ID), "默认预设本身必须在白名单里");
});

test("前端预设的 label 与后端 AVATAR_LABELS 一致（模型看的中文名不能偏）", async () => {
  const src = fs.readFileSync(
    path.join(import.meta.dirname, "..", "web", "src", "components", "avatars.tsx"),
    "utf8",
  );
  const pairs = [...src.matchAll(/id:\s*"([a-z0-9-]+)",\s*\n\s*label:\s*"([^"]+)",/g)];
  const webLabels = Object.fromEntries(pairs.map((m) => [m[1]!, m[2]!]));
  assert.deepEqual(webLabels, { ...AVATAR_LABELS });
});

test("bot.create：合法预设写入 bot.json；不传则没有 avatar 字段", async () => {
  await withHome(async (registry) => {
    const { bot } = (await registry.call(
      "bot.create",
      { name: "有头像", avatar: "mint" },
      ctx(),
    )) as { bot: { id: string; avatar?: string } };
    assert.equal(bot.avatar, "mint");

    const plain = (await registry.call("bot.create", { name: "没头像" }, ctx())) as {
      bot: { id: string; avatar?: string };
    };
    assert.equal(plain.bot.avatar, undefined, "不传头像就不该凭空长出一个");

    // 落盘也要对 —— 只在返回值里对等于没存
    const file = paths.botConfigFile(bot.id);
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { avatar?: string };
    assert.equal(raw.avatar, "mint");
  });
});

test("bot.create / bot.update：未知预设一律拒绝", async () => {
  await withHome(async (registry) => {
    assert.equal(
      await codeOf(() => registry.call("bot.create", { name: "X", avatar: "nope" }, ctx())),
      "INVALID_ARGUMENT",
    );
    // emoji 不是预设 id —— 头像系统不收 emoji
    assert.equal(
      await codeOf(() => registry.call("bot.create", { name: "Y", avatar: "🦁" }, ctx())),
      "INVALID_ARGUMENT",
    );

    const { bot } = (await registry.call(
      "bot.create",
      { name: "Z", avatar: "sunny" },
      ctx(),
    )) as { bot: { id: string; avatar?: string } };
    assert.equal(
      await codeOf(() =>
        registry.call("bot.update", { botId: bot.id, patch: { avatar: "nope" } }, ctx()),
      ),
      "INVALID_ARGUMENT",
    );
    // 拒绝之后原值不能被动到
    const after = (await registry.call("bot.get", { botId: bot.id }, ctx())) as {
      bot: { avatar?: string };
    };
    assert.equal(after.bot.avatar, "sunny");
  });
});

test("bot.update：空串清掉头像（回到名称首字兜底）", async () => {
  await withHome(async (registry) => {
    const { bot } = (await registry.call(
      "bot.create",
      { name: "清头像", avatar: "rose" },
      ctx(),
    )) as { bot: { id: string } };

    const cleared = (await registry.call(
      "bot.update",
      { botId: bot.id, patch: { avatar: "" } },
      ctx(),
    )) as { bot: { avatar?: string } };
    assert.equal(cleared.bot.avatar, undefined);

    const file = paths.botConfigFile(bot.id);
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { avatar?: string };
    assert.equal(raw.avatar, undefined, "落盘里也不该留一个空串");
  });
});

test("主 Bot 首次创建就带默认头像", async () => {
  await withTempHome(() => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary("/tmp/ws");
    assert.equal(primary.id, PRIMARY_BOT_ID);
    assert.equal(primary.avatar, DEFAULT_AVATAR_ID);
  });
});
