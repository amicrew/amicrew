/**
 * 技能服务 —— 发现 / 启停 / 增删改 / 运行时过滤。
 *
 * 覆盖三件容易出错的事：
 *   1. 发现逻辑与 pi 一致（用 pi 的 loader —— 缺 description 的技能不该被当成可用技能）
 *   2. 启停状态独立于技能文件（改启停不动用户写的 SKILL.md）
 *   3. 运行时过滤按**文件路径**（名字会重复，按名字过滤会错杀）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { SkillService } from "../server/skills/service.ts";
import { readSkillState } from "../server/skills/store.ts";

/** 在临时 home 里写一个技能目录。 */
function writeSkill(
  home: string,
  dir: string,
  id: string,
  frontmatter: string,
  body = "正文",
): string {
  const base = path.join(home, dir, id);
  fs.mkdirSync(base, { recursive: true });
  const file = path.join(base, "SKILL.md");
  fs.writeFileSync(file, `---\n${frontmatter}\n---\n\n${body}\n`);
  return file;
}

test("发现：全局目录里的技能能被列出", async () => {
  await withTempHome((home) => {
    writeSkill(home, "skills", "pdf-tools", "name: pdf-tools\ndescription: 处理 PDF");
    const svc = new SkillService();
    const list = svc.list();
    assert.equal(list.length, 1);
    assert.equal(list[0]!.id, "pdf-tools");
    assert.equal(list[0]!.name, "pdf-tools");
    assert.equal(list[0]!.description, "处理 PDF");
    assert.equal(list[0]!.scope, "global");
    assert.equal(list[0]!.enabled, true);
  });
});

test("发现：缺 description 的技能会被标记为有问题（pi 不会加载它）", async () => {
  await withTempHome((home) => {
    writeSkill(home, "skills", "broken", "name: broken");
    const svc = new SkillService();
    const list = svc.list();
    const entry = list.find((e) => e.id === "broken");
    assert.ok(entry, "应该仍能列出来（让用户看得见问题）");
    assert.ok(entry!.error, "应该有诊断信息");
    // 有诊断的技能不进运行时允许清单
    assert.equal(svc.enabledPaths("leo").has(entry!.filePath), false);
  });
});

test("作用域：Bot 专属技能只对该 Bot 可见；同 id 时专属覆盖全局", async () => {
  await withTempHome((home) => {
    writeSkill(home, "skills", "shared", "name: shared-global\ndescription: 全局版");
    writeSkill(home, path.join("bots", "leo", "skills"), "shared", "name: shared-bot\ndescription: 专属版");
    writeSkill(home, path.join("bots", "livia", "skills"), "only-livia", "name: only-livia\ndescription: 只有 Livia");
    const svc = new SkillService();

    const leo = svc.list({ botId: "leo" });
    const shared = leo.find((e) => e.id === "shared");
    assert.ok(shared);
    assert.equal(shared!.scope, "bot");
    assert.equal(shared!.description, "专属版", "同 id 时 Bot 专属覆盖全局");
    assert.equal(leo.filter((e) => e.id === "only-livia").length, 0);

    const livia = svc.list({ botId: "livia" });
    assert.equal(livia.filter((e) => e.id === "only-livia").length, 1);

    // 不带 botId → 全量（全局 + 各 Bot 专属）
    const all = svc.list();
    assert.ok(all.some((e) => e.id === "only-livia" && e.scope === "bot"));
    assert.ok(all.some((e) => e.id === "shared" && e.scope === "global"));
  });
});

test("启停：默认全启用；停用写进 skills.json 且不动技能文件", async () => {
  await withTempHome((home) => {
    const file = writeSkill(home, "skills", "pdf-tools", "name: pdf-tools\ndescription: 处理 PDF");
    const before = fs.readFileSync(file, "utf8");
    const svc = new SkillService();

    assert.equal(svc.isEnabled("pdf-tools", "leo"), true);
    svc.setEnabled("pdf-tools", false, { botId: "leo" });

    assert.equal(svc.isEnabled("pdf-tools", "leo"), false, "对该 Bot 停用");
    assert.equal(svc.isEnabled("pdf-tools", "livia"), true, "对别的 Bot 仍启用");
    assert.equal(fs.readFileSync(file, "utf8"), before, "技能文件不能被改");

    const state = readSkillState();
    assert.deepEqual(state.disabled["leo"], ["pdf-tools"]);

    // 启停状态在允许清单里体现
    assert.equal(svc.enabledPaths("leo").has(path.resolve(file)), false);
    assert.equal(svc.enabledPaths("livia").has(path.resolve(file)), true);
  });
});

test("启停：不传 botId → 全局停用（对所有 Bot 生效）", async () => {
  await withTempHome((home) => {
    writeSkill(home, "skills", "pdf-tools", "name: pdf-tools\ndescription: 处理 PDF");
    const svc = new SkillService();
    svc.setEnabled("pdf-tools", false);
    assert.equal(svc.isEnabled("pdf-tools", "leo"), false);
    assert.equal(svc.isEnabled("pdf-tools", "livia"), false);
    assert.deepEqual(readSkillState().disabled["*"], ["pdf-tools"]);
  });
});

test("新增：写入目录式 SKILL.md，frontmatter 由服务统一生成", async () => {
  await withTempHome((home) => {
    const svc = new SkillService();
    const entry = svc.save({
      id: "excel-tools",
      name: "Excel 工具",
      description: "读写 xlsx",
      content: "## 用法\n\n用 python 处理。",
    });
    assert.equal(entry.id, "excel-tools");
    assert.equal(entry.description, "读写 xlsx");
    const file = path.join(home, "skills", "excel-tools", "SKILL.md");
    assert.ok(fs.existsSync(file));
    const text = fs.readFileSync(file, "utf8");
    assert.ok(text.startsWith("---\n"));
    assert.ok(text.includes("name: Excel 工具"));
    assert.ok(text.includes("description: 读写 xlsx"));
    assert.ok(text.includes("## 用法"));
  });
});

test("新增：id 非法 / 缺 description → 报错", async () => {
  await withTempHome(() => {
    const svc = new SkillService();
    assert.throws(() => svc.save({ id: "Bad_Id", description: "x", content: "" }), /不合法/);
    assert.throws(() => svc.save({ id: "ok", description: "  ", content: "" }), /description/);
  });
});

test("删除：连目录一起删", async () => {
  await withTempHome((home) => {
    writeSkill(home, "skills", "pdf-tools", "name: pdf-tools\ndescription: 处理 PDF");
    const svc = new SkillService();
    assert.equal(svc.remove("pdf-tools"), true);
    assert.equal(fs.existsSync(path.join(home, "skills", "pdf-tools")), false);
    assert.equal(svc.remove("pdf-tools"), false);
  });
});

test("删除：Bot 页不能删全局技能（会连带别的 Bot 一起失去它）", async () => {
  await withTempHome((home) => {
    const file = writeSkill(home, "skills", "pdf-tools", "name: pdf-tools\ndescription: 处理 PDF");
    const svc = new SkillService();
    assert.throws(
      () => svc.remove("pdf-tools", { botId: "leo" }),
      /全局技能/,
      "传 botId 删全局技能应该报错，而不是默默删掉全局目录",
    );
    // 全局技能必须还在
    assert.equal(fs.existsSync(file), true);
    assert.equal(svc.isEnabled("pdf-tools", "livia"), true);
  });
});

test("删除：Bot 页能删自己的专属技能，且不影响全局同名技能", async () => {
  await withTempHome((home) => {
    writeSkill(home, "skills", "pdf-tools", "name: pdf-tools\ndescription: 全局版");
    writeSkill(home, path.join("bots", "leo", "skills"), "pdf-tools", "name: pdf-tools\ndescription: 专属版");
    const svc = new SkillService();
    // 专属覆盖全局 → 看到的是专属那份
    assert.equal(svc.get("pdf-tools", { botId: "leo" })!.scope, "bot");
    assert.equal(svc.remove("pdf-tools", { botId: "leo" }), true);
    // 专属没了 → 退回看到全局那份
    const after = svc.get("pdf-tools", { botId: "leo" });
    assert.equal(after!.scope, "global");
    assert.equal(fs.existsSync(path.join(home, "skills", "pdf-tools")), true);
  });
});

test("读取：返回 SKILL.md 全文", async () => {
  await withTempHome((home) => {
    writeSkill(home, "skills", "pdf-tools", "name: pdf-tools\ndescription: 处理 PDF", "细节正文");
    const svc = new SkillService();
    const detail = svc.read("pdf-tools");
    assert.ok(detail);
    assert.ok(detail!.content.includes("description: 处理 PDF"));
    assert.ok(detail!.content.includes("细节正文"));
  });
});
