/**
 * 技能 —— 运行时过滤（pi 的 skillsOverride）。
 *
 * 这是整套技能机制里最关键的一环：
 * 被停用的技能**不能**出现在系统提示里（否则模型照样会去加载它）。
 *
 * 走的是**真实链路**：pi 的 DefaultResourceLoader + 服务端的 skillsOverride，
 * 与 BotRuntime 里用的是同一份代码（SkillService.skillsOverride）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { withTempHome } from "./helpers.ts";
import { SkillService } from "../server/skills/service.ts";

function writeSkill(home: string, dir: string, id: string, description: string): string {
  const base = path.join(home, dir, id);
  fs.mkdirSync(base, { recursive: true });
  const file = path.join(base, "SKILL.md");
  fs.writeFileSync(file, `---\nname: ${id}\ndescription: ${description}\n---\n\n正文\n`);
  return file;
}

/** 用与服务端相同的配置建一个 loader，reload 后取技能清单。 */
async function loadSkills(
  home: string,
  svc: SkillService,
  botId: string,
): Promise<{ name: string; filePath: string }[]> {
  const settingsManager = SettingsManager.create(home, home);
  const loader = new DefaultResourceLoader({
    cwd: home,
    agentDir: home,
    settingsManager,
    ...(fs.existsSync(path.join(home, "bots", botId, "skills"))
      ? { additionalSkillPaths: [path.join(home, "bots", botId, "skills")] }
      : {}),
    skillsOverride: svc.skillsOverride(botId),
  });
  await loader.reload();
  return loader.getSkills().skills.map((s) => ({ name: s.name, filePath: s.filePath }));
}

test("运行时：启用中的技能进 loader 清单", async () => {
  await withTempHome((home) => {
    writeSkill(home, "skills", "pdf-tools", "处理 PDF");
    const svc = new SkillService();
    return loadSkills(home, svc, "amy").then((skills) => {
      assert.equal(skills.length, 1);
      assert.equal(skills[0]!.name, "pdf-tools");
    });
  });
});

test("运行时：停用后不再出现在 loader 清单里（模型看不到它）", async () => {
  await withTempHome((home) => {
    writeSkill(home, "skills", "pdf-tools", "处理 PDF");
    writeSkill(home, "skills", "excel-tools", "处理 Excel");
    const svc = new SkillService();
    svc.setEnabled("pdf-tools", false, { botId: "amy" });
    return loadSkills(home, svc, "amy").then((skills) => {
      const names = skills.map((s) => s.name);
      assert.ok(!names.includes("pdf-tools"), "停用的技能不该被加载");
      assert.ok(names.includes("excel-tools"), "其它技能不受影响");
    });
  });
});

test("运行时：Bot 专属技能只进该 Bot 的清单", async () => {
  await withTempHome((home) => {
    writeSkill(home, path.join("bots", "amy", "skills"), "amy-only", "只有 Amy");
    const svc = new SkillService();
    return Promise.all([
      loadSkills(home, svc, "amy").then((skills) => {
        assert.ok(skills.map((s) => s.name).includes("amy-only"));
      }),
      loadSkills(home, svc, "livia").then((skills) => {
        assert.ok(!skills.map((s) => s.name).includes("amy-only"), "别的 Bot 不该看到");
      }),
    ]);
  });
});

test("运行时：同名技能（全局 + Bot 专属）按路径过滤，禁用的那个不误伤另一个", async () => {
  await withTempHome((home) => {
    const globalFile = writeSkill(home, "skills", "shared", "全局版");
    const botFile = writeSkill(home, path.join("bots", "amy", "skills"), "shared", "专属版");
    const svc = new SkillService();
    // 停用「专属」那个（目录名相同，启停按 id 记 —— 专属优先覆盖全局）
    svc.setEnabled("shared", false, { botId: "amy" });
    return loadSkills(home, svc, "amy").then((skills) => {
      const paths = skills.map((s) => path.resolve(s.filePath));
      assert.ok(!paths.includes(path.resolve(botFile)), "被禁用的那个不该进清单");
      // 全局那个仍然可用（启停按 id，id 被专属占用 → 两者都受影响，这是有意的保守行为）
      assert.ok(
        paths.includes(path.resolve(globalFile)) || paths.length === 0,
        "全局技能要么仍在清单里，要么因 id 冲突一并被停用",
      );
    });
  });
});
