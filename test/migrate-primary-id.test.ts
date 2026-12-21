/**
 * 主 Bot id 迁移（`amy` → `bot_chief`）。
 *
 * 盯的是四件事：
 *   - 老安装的数据**一个不丢**（会话、记忆、凭证、技能、渠道都跟着目录走）；
 *   - 存了 bot id 的文件都被改过来（定时任务、任务、派发记录、技能禁用清单、
 *     排队快照、重启请求）；
 *   - **幂等**：跑第二遍什么都不写；
 *   - 不该动的一律不动：会话历史、用户自己填的工作目录、提示词里出现的 "amy"。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { paths } from "../server/paths.ts";
import { PRIMARY_BOT_ID } from "../server/bots/registry.ts";
import { LEGACY_PRIMARY_BOT_ID, migratePrimaryBotId } from "../server/bots/migratePrimaryId.ts";

const LEGACY = LEGACY_PRIMARY_BOT_ID;

/** 会话文件名（真实安装是 `<ISO时间>_<sessionId>.jsonl`）。 */
const SESSION_FILE = "2026-12-18T09-20-08-908Z_s_legacy.jsonl";

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

/** 造一个「v0.1.x 老安装」：主 Bot 叫 amy，带会话 / 记忆 / 凭证 / 定时任务 / 派发记录。 */
function seedLegacyInstall(): void {
  const dir = paths.botDir(LEGACY);
  fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(dir, "workspace"), { recursive: true });
  fs.mkdirSync(path.join(dir, "skills"), { recursive: true });
  fs.mkdirSync(path.join(dir, "blobs"), { recursive: true });

  writeJson(paths.botConfigFile(LEGACY), {
    id: LEGACY,
    name: "Amy",
    is_primary: true,
    workspace_path: paths.botWorkspaceDir(LEGACY),
    skill_ids: [],
    mcp_ids: [],
    cron_task_ids: ["cron_1"],
    session_id: "s_legacy",
    avatar: "sunny",
    tag: "主 bot",
    status: "idle",
    created_at: 1,
    modified_at: 2,
    is_del: false,
  });
  fs.writeFileSync(paths.botPromptFile(LEGACY), "你是主Bot，拥有调度其他Bot的能力\n");
  fs.writeFileSync(paths.botMemoryFile(LEGACY), "## 长期\n- [2026-12-18] 记住的事\n");
  writeJson(paths.channelConfigFile(LEGACY, "feishu"), { app_id: "cli_x", app_secret: "s" });
  fs.writeFileSync(
    path.join(paths.sessionsDir(LEGACY), SESSION_FILE),
    `${JSON.stringify({ type: "message", role: "user", content: "amy 帮我看看" })}\n`,
  );
  fs.writeFileSync(path.join(dir, "workspace", "note.txt"), "工作目录里的东西");

  writeJson(paths.cronConfigFile(LEGACY), {
    tasks: [
      { id: "cron_1", bot_id: LEGACY, name: "每日巡检", prompt: "看看 amy", enabled: true, created_at: 1, modified_at: 2, is_del: false },
    ],
  });
  fs.writeFileSync(
    paths.cronRunsFile(LEGACY),
    `${JSON.stringify({ id: "run_1", task_id: "cron_1", bot_id: LEGACY, started_at: 1, status: "ok" })}\n`,
  );
  writeJson(paths.botTasksFile(LEGACY), {
    version: 1,
    tasks: [{ id: "task_1", bot_id: LEGACY, description: "干活", source: { kind: "bot" }, status: "proposed", priority: "normal", proposed_at: 1, attempts: 0, created_at: 1, modified_at: 2, is_del: false }],
    state: { last_turn_end_at: 3 },
  });
  // 另一个 Bot：它的派发记录里指向主 Bot（主 Bot 换 id 后也得跟着改）
  writeJson(paths.botConfigFile("bot_helper"), {
    id: "bot_helper",
    name: "帮手",
    is_primary: false,
    workspace_path: paths.botWorkspaceDir("bot_helper"),
    skill_ids: [],
    mcp_ids: [],
    cron_task_ids: [],
    status: "idle",
    created_at: 1,
    modified_at: 2,
    is_del: false,
  });
  fs.writeFileSync(
    paths.botDispatchesFile("bot_helper"),
    `${JSON.stringify({ id: "d_1", requester_bot_id: "bot_helper", target_bot_id: LEGACY, prompt: "在吗", status: "done", started_at: 1, created_at: 1, modified_at: 2, is_del: false })}\n`,
  );
  fs.writeFileSync(
    paths.botDispatchesFile(LEGACY),
    `${JSON.stringify({ id: "d_2", requester_bot_id: LEGACY, target_bot_id: "bot_helper", prompt: "去干活", status: "done", started_at: 1, created_at: 1, modified_at: 2, is_del: false })}\n`,
  );

  writeJson(paths.skillsStateFile(), { version: 1, disabled: { "*": ["pdf-tools"], [LEGACY]: ["excel-tools"] } });
  writeJson(paths.pendingQueueFile, {
    version: 1,
    items: [{ botId: LEGACY, input: { botId: LEGACY, text: "排队中", source: { kind: "ui" } }, ids: { messageId: "m1", turnId: "t1" }, createdAt: 1 }],
  });
  writeJson(paths.recoveryFile, { version: 1, recovered: [{ botId: LEGACY, sessionId: "s_legacy", turnId: "t9", at: 1 }] });
  writeJson(paths.pendingRestartFile, { kind: "restart", requested_at: 1, bot_id: LEGACY, reason: "改了点东西", branch: "main", release_branch: "main", commit: "abc", changed_files: [], gate: { ok: true, steps: [] } });
}

test("老安装：目录改名，数据一个不丢，id 引用全部改过来", async () => {
  await withTempHome(() => {
    seedLegacyInstall();
    const before = fs.readFileSync(path.join(paths.sessionsDir(LEGACY), SESSION_FILE), "utf8");

    const out = migratePrimaryBotId();
    assert.equal(out.renamed, true);
    assert.equal(out.skipped, undefined);
    assert.ok(!fs.existsSync(paths.botDir(LEGACY)), "旧目录应当消失");
    assert.ok(fs.existsSync(paths.botDir(PRIMARY_BOT_ID)), "新目录应当存在");

    // bot.json：id 与工作目录
    const cfg = readJson<{ id: string; workspace_path: string; session_id: string; is_primary: boolean }>(
      paths.botConfigFile(PRIMARY_BOT_ID),
    );
    assert.equal(cfg.id, PRIMARY_BOT_ID);
    assert.equal(cfg.workspace_path, paths.botWorkspaceDir(PRIMARY_BOT_ID));
    assert.equal(cfg.session_id, "s_legacy");
    assert.equal(cfg.is_primary, true);

    // 跟着目录走的东西都在
    assert.ok(fs.existsSync(paths.botPromptFile(PRIMARY_BOT_ID)));
    assert.ok(fs.existsSync(paths.botMemoryFile(PRIMARY_BOT_ID)));
    assert.ok(fs.existsSync(paths.channelConfigFile(PRIMARY_BOT_ID, "feishu")));
    assert.ok(fs.existsSync(path.join(paths.botWorkspaceDir(PRIMARY_BOT_ID), "note.txt")));
    assert.equal(
      fs.readFileSync(path.join(paths.sessionsDir(PRIMARY_BOT_ID), SESSION_FILE), "utf8"),
      before,
      "会话内容原样",
    );

    // 存了 id 的文件
    const cron = readJson<{ tasks: { bot_id: string; prompt: string }[] }>(paths.cronConfigFile(PRIMARY_BOT_ID));
    assert.equal(cron.tasks[0]!.bot_id, PRIMARY_BOT_ID);
    assert.equal(cron.tasks[0]!.prompt, "看看 amy", "提示词正文里的 amy 不动");
    const run = JSON.parse(fs.readFileSync(paths.cronRunsFile(PRIMARY_BOT_ID), "utf8").trim()) as { bot_id: string };
    assert.equal(run.bot_id, PRIMARY_BOT_ID);
    const tasks = readJson<{ tasks: { bot_id: string }[] }>(paths.botTasksFile(PRIMARY_BOT_ID));
    assert.equal(tasks.tasks[0]!.bot_id, PRIMARY_BOT_ID);
    const mine = JSON.parse(fs.readFileSync(paths.botDispatchesFile(PRIMARY_BOT_ID), "utf8").trim()) as {
      requester_bot_id: string;
      target_bot_id: string;
    };
    assert.equal(mine.requester_bot_id, PRIMARY_BOT_ID);
    assert.equal(mine.target_bot_id, "bot_helper");
    const theirs = JSON.parse(fs.readFileSync(paths.botDispatchesFile("bot_helper"), "utf8").trim()) as {
      target_bot_id: string;
    };
    assert.equal(theirs.target_bot_id, PRIMARY_BOT_ID, "别的 Bot 的派发记录也要跟着改");

    const skills = readJson<{ disabled: Record<string, string[]> }>(paths.skillsStateFile());
    assert.deepEqual(skills.disabled[PRIMARY_BOT_ID], ["excel-tools"]);
    assert.equal(skills.disabled[LEGACY], undefined);
    assert.deepEqual(skills.disabled["*"], ["pdf-tools"]);

    const queue = readJson<{ items: { botId: string; input: { botId: string } }[] }>(paths.pendingQueueFile);
    assert.equal(queue.items[0]!.botId, PRIMARY_BOT_ID);
    assert.equal(queue.items[0]!.input.botId, PRIMARY_BOT_ID);
    const recovery = readJson<{ recovered: { botId: string }[] }>(paths.recoveryFile);
    assert.equal(recovery.recovered[0]!.botId, PRIMARY_BOT_ID);
    const pending = readJson<{ bot_id: string }>(paths.pendingRestartFile);
    assert.equal(pending.bot_id, PRIMARY_BOT_ID);
  });
});

test("幂等：第二遍什么都不写", async () => {
  await withTempHome(() => {
    seedLegacyInstall();
    migratePrimaryBotId();

    const watched = [
      paths.botConfigFile(PRIMARY_BOT_ID),
      paths.cronConfigFile(PRIMARY_BOT_ID),
      paths.botTasksFile(PRIMARY_BOT_ID),
      paths.cronRunsFile(PRIMARY_BOT_ID),
      paths.botDispatchesFile(PRIMARY_BOT_ID),
      paths.botDispatchesFile("bot_helper"),
      paths.skillsStateFile(),
      paths.pendingQueueFile,
      paths.recoveryFile,
      paths.pendingRestartFile,
    ];
    const before = watched.map((f) => fs.readFileSync(f, "utf8"));

    const out = migratePrimaryBotId();
    assert.equal(out.renamed, false);
    assert.deepEqual(out.rewritten, []);
    assert.deepEqual(
      watched.map((f) => fs.readFileSync(f, "utf8")),
      before,
      "第二遍不该改任何一个字节",
    );
  });
});

test("全新安装 / 已迁移：什么都不做", async () => {
  await withTempHome(() => {
    const out = migratePrimaryBotId();
    assert.equal(out.renamed, false);
    assert.deepEqual(out.rewritten, []);
    assert.equal(fs.existsSync(paths.botsDir), false, "不该凭空建目录");
  });
});

test("半途崩过：目录已改名但 bot.json 还是旧 id —— 补齐", async () => {
  await withTempHome(() => {
    seedLegacyInstall();
    fs.renameSync(paths.botDir(LEGACY), paths.botDir(PRIMARY_BOT_ID));

    const out = migratePrimaryBotId();
    assert.equal(out.renamed, false);
    const cfg = readJson<{ id: string; workspace_path: string }>(paths.botConfigFile(PRIMARY_BOT_ID));
    assert.equal(cfg.id, PRIMARY_BOT_ID);
    assert.equal(cfg.workspace_path, paths.botWorkspaceDir(PRIMARY_BOT_ID));
  });
});

test("新旧目录同时存在：什么都不动，只报告", async () => {
  await withTempHome(() => {
    seedLegacyInstall();
    writeJson(paths.botConfigFile(PRIMARY_BOT_ID), { id: PRIMARY_BOT_ID, name: "新来的", is_primary: true });

    const out = migratePrimaryBotId();
    assert.equal(out.renamed, false);
    assert.deepEqual(out.rewritten, []);
    assert.ok(out.skipped && out.skipped.includes(LEGACY));
    assert.ok(fs.existsSync(paths.botDir(LEGACY)), "两边都留着");
    assert.equal(
      readJson<{ name: string }>(paths.botConfigFile(PRIMARY_BOT_ID)).name,
      "新来的",
      "新目录里的东西不该被覆盖",
    );
  });
});

test("用户自己填的工作目录：不碰", async () => {
  await withTempHome(() => {
    seedLegacyInstall();
    const custom = path.join(paths.root, "my-workspace");
    const cfgFile = paths.botConfigFile(LEGACY);
    const cfg = readJson<Record<string, unknown>>(cfgFile);
    cfg.workspace_path = custom;
    writeJson(cfgFile, cfg);

    migratePrimaryBotId();
    const after = readJson<{ id: string; workspace_path: string }>(paths.botConfigFile(PRIMARY_BOT_ID));
    assert.equal(after.id, PRIMARY_BOT_ID);
    assert.equal(after.workspace_path, custom, "自定义工作目录必须原样保留");
  });
});

test("坏文件不拦路：坏行原样留着，其余照改", async () => {
  await withTempHome(() => {
    seedLegacyInstall();
    const runs = paths.cronRunsFile(LEGACY);
    fs.writeFileSync(
      runs,
      `这不是 JSON\n${JSON.stringify({ id: "run_2", bot_id: LEGACY, started_at: 2, status: "ok" })}\n`,
    );

    migratePrimaryBotId();
    const lines = fs.readFileSync(paths.cronRunsFile(PRIMARY_BOT_ID), "utf8").trim().split("\n");
    assert.equal(lines[0], "这不是 JSON", "坏行原样");
    assert.equal((JSON.parse(lines[1]!) as { bot_id: string }).bot_id, PRIMARY_BOT_ID);
  });
});
