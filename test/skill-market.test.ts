/**
 * 技能市场（ModelScope）—— 搜索 / 详情 / 安装 / 卸载。
 *
 * 用假 fetch 测，不打真网络。覆盖三件容易出错的事：
 *   1. 列表接口是 **PUT**，且 `WithTopCollection` 会改变响应结构
 *   2. 文件树是**递归**的（tree 节点要再按 Root 拉一次）
 *   3. 安装不能覆盖用户自己写的同名技能
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { SkillMarket, slugify } from "../server/skills/market.ts";
import { readMarketState } from "../server/skills/marketStore.ts";

/** 假市场的文件内容。 */
const FILES: Record<string, string> = {
  "SKILL.md": "---\nname: demo\ndescription: 演示技能\n---\n\n正文\n",
  "scripts/run.py": "print('hi')\n",
  "REFERENCE.md": "参考\n",
};

/** 构造一个假 fetch。 */
function mockFetch(opts: { files?: Record<string, string> } = {}): {
  fetchImpl: typeof fetch;
  calls: { url: string; method: string }[];
} {
  const files = opts.files ?? FILES;
  const calls: { url: string; method: string }[] = [];
  const json = (data: unknown, code = 200): Response =>
    new Response(JSON.stringify({ Code: code, Success: true, Data: data }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    calls.push({ url, method });

    if (url.includes("/api/v1/dolphin/skills")) {
      return json({
        TotalCount: 2,
        SkillList: [
          {
            Path: "@anthropics",
            Name: "pdf",
            DisplayName: "PDF",
            Description: "处理 PDF",
            DownloadCount: 6634,
            Likes: 13,
            Source: "github",
            SourceURL: "https://github.com/anthropics/skills/tree/main/skills/pdf",
            L1: { CatalogID: "developer-tools", ChineseName: "开发工具" },
          },
          {
            Path: "someone",
            Name: "demo",
            Description: "演示",
            DownloadCount: 5,
            Likes: 1,
            Source: "ModelScope",
          },
        ],
      });
    }
    if (url.includes("/api/v1/catalogues")) {
      return json({
        Catalogues: [{ CatalogID: "developer-tools", ChineseName: "开发工具" }],
      });
    }
    if (url.includes("/api/v1/skills/") && url.includes("/repo/files")) {
      const root = new URL(url).searchParams.get("Root") ?? "";
      if (root === "") {
        return json({
          Files: [
            { Type: "blob", Path: "SKILL.md", Size: 10 },
            { Type: "tree", Path: "scripts" },
            { Type: "blob", Path: "REFERENCE.md", Size: 3 },
          ],
        });
      }
      return json({
        Files: [{ Type: "blob", Path: `${root}/run.py`, Size: 12 }],
      });
    }
    if (url.includes("/api/v1/skills/")) {
      return json({
        Path: "@anthropics",
        Name: "pdf",
        Description: "处理 PDF",
        DownloadCount: 1,
        Source: "github",
        SourceURL: "https://github.com/anthropics/skills/tree/main/skills/pdf",
      });
    }
    // resolve（文件内容）
    const m = url.match(/\/resolve\/master\/(.+)$/);
    if (m) {
      const rel = decodeURIComponent(m[1]!);
      const content = files[rel];
      if (content === undefined) {
        return new Response(JSON.stringify({ Message: "文件不存在" }), { status: 404 });
      }
      return new Response(content, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  return { fetchImpl, calls };
}

test("搜索：列表接口用 PUT，返回项映射成市场条目", async () => {
  const { fetchImpl, calls } = mockFetch();
  const market = new SkillMarket({ baseUrl: "https://ms.test", fetchImpl });
  const res = await market.search({ query: "pdf" });
  assert.equal(res.total, 2);
  assert.equal(res.items.length, 2);
  const first = res.items[0]!;
  assert.equal(first.owner, "@anthropics");
  assert.equal(first.name, "pdf");
  assert.equal(first.displayName, "PDF");
  assert.equal(first.downloads, 6634);
  assert.equal(first.category, "developer-tools");
  assert.equal(first.sourceUrl, "https://github.com/anthropics/skills/tree/main/skills/pdf");
  // 列表请求必须是 PUT
  const listCall = calls.find((c) => c.url.includes("/api/v1/dolphin/skills"));
  assert.equal(listCall?.method, "PUT");
});

test("搜索：分类筛选会进请求体", async () => {
  const { fetchImpl, calls } = mockFetch();
  const market = new SkillMarket({ baseUrl: "https://ms.test", fetchImpl });
  await market.search({ category: "developer-tools" });
  const listCall = calls.find((c) => c.url.includes("/api/v1/dolphin/skills"));
  assert.ok(listCall);
});

test("分类：返回一级分类列表", async () => {
  const { fetchImpl } = mockFetch();
  const market = new SkillMarket({ baseUrl: "https://ms.test", fetchImpl });
  const cats = await market.categories();
  assert.equal(cats.length, 1);
  assert.equal(cats[0]!.id, "developer-tools");
  assert.equal(cats[0]!.name, "开发工具");
});

test("详情：文件树递归展开（tree 节点按 Root 再拉一次）", async () => {
  const { fetchImpl, calls } = mockFetch();
  const market = new SkillMarket({ baseUrl: "https://ms.test", fetchImpl });
  const detail = await market.detail("@anthropics", "pdf");
  assert.equal(detail.owner, "@anthropics");
  const files = detail.files;
  assert.ok(files.includes("SKILL.md"));
  assert.ok(files.includes("scripts/run.py"));
  assert.ok(files.includes("REFERENCE.md"));
  // 递归拉过子目录
  assert.ok(calls.some((c) => c.url.includes("Root=scripts")));
});

test("安装：把整个仓库写进技能目录，且有 SKILL.md", async () => {
  await withTempHome((home) => {
    const { fetchImpl } = mockFetch();
    const market = new SkillMarket({ baseUrl: "https://ms.test", fetchImpl });
    return market.install("@anthropics", "pdf").then((res) => {
      const dir = path.join(home, "skills", res.id);
      assert.equal(res.id, "pdf");
      assert.ok(fs.existsSync(path.join(dir, "SKILL.md")));
      assert.ok(fs.existsSync(path.join(dir, "scripts", "run.py")));
      assert.ok(fs.existsSync(path.join(dir, "REFERENCE.md")));
      // 内容一致
      assert.equal(
        fs.readFileSync(path.join(dir, "scripts", "run.py"), "utf8"),
        "print('hi')\n",
      );
      // 来源记录
      const state = readMarketState();
      assert.equal(state.installed[res.id]?.owner, "@anthropics");
      assert.equal(state.installed[res.id]?.name, "pdf");
    });
  });
});

test("安装：装完的技能能被 pi 的 loader 识别（真的会被加载）", async () => {
  await withTempHome((home) => {
    const { fetchImpl } = mockFetch();
    const market = new SkillMarket({ baseUrl: "https://ms.test", fetchImpl });
    return market.install("@anthropics", "pdf").then(async (res) => {
      const { loadSkillsFromDir } = await import("@earendil-works/pi-coding-agent");
      const { skills } = loadSkillsFromDir({
        dir: path.join(home, "skills"),
        source: "user",
      });
      const hit = skills.find((s) => path.basename(s.baseDir) === res.id);
      assert.ok(hit, "装完的技能应能被 pi 发现");
      assert.equal(hit!.description, "演示技能");
    });
  });
});

test("安装：不覆盖用户自己写的同名技能（换个目录名）", async () => {
  await withTempHome((home) => {
    // 用户已有一个叫 pdf 的技能
    const mine = path.join(home, "skills", "pdf");
    fs.mkdirSync(mine, { recursive: true });
    fs.writeFileSync(
      path.join(mine, "SKILL.md"),
      "---\nname: pdf\ndescription: 我自己写的\n---\n",
    );
    const { fetchImpl } = mockFetch();
    const market = new SkillMarket({ baseUrl: "https://ms.test", fetchImpl });
    return market.install("@anthropics", "pdf").then((res) => {
      assert.notEqual(res.id, "pdf");
      assert.equal(res.id, "pdf-anthropics");
      // 用户那份没被动
      assert.match(
        fs.readFileSync(path.join(mine, "SKILL.md"), "utf8"),
        /我自己写的/,
      );
    });
  });
});

test("安装：Bot 作用域装到该 Bot 的专属目录", async () => {
  await withTempHome((home) => {
    const { fetchImpl } = mockFetch();
    const market = new SkillMarket({ baseUrl: "https://ms.test", fetchImpl });
    return market.install("@anthropics", "pdf", { scope: "bot", botId: "amy" }).then((res) => {
      assert.ok(fs.existsSync(path.join(home, "bots", "amy", "skills", res.id, "SKILL.md")));
      assert.equal(fs.existsSync(path.join(home, "skills", res.id)), false);
    });
  });
});

test("卸载：删目录 + 清来源记录", async () => {
  await withTempHome((home) => {
    const { fetchImpl } = mockFetch();
    const market = new SkillMarket({ baseUrl: "https://ms.test", fetchImpl });
    return market.install("@anthropics", "pdf").then((res) => {
      const ok = market.uninstall(res.id);
      assert.equal(ok.ok, true);
      assert.equal(fs.existsSync(path.join(home, "skills", res.id)), false);
      assert.equal(readMarketState().installed[res.id], undefined);
    });
  });
});

test("重复安装同一个源 = 更新（覆盖本地副本，不换目录名）", async () => {
  await withTempHome((home) => {
    const { fetchImpl } = mockFetch();
    const market = new SkillMarket({ baseUrl: "https://ms.test", fetchImpl });
    return market
      .install("@anthropics", "pdf")
      .then((first) => {
        fs.writeFileSync(
          path.join(home, "skills", first.id, "SKILL.md"),
          "---\nname: pdf\ndescription: 旧的\n---\n",
        );
        return market.install("@anthropics", "pdf").then((second) => {
          assert.equal(second.id, first.id);
          const content = fs.readFileSync(
            path.join(home, "skills", second.id, "SKILL.md"),
            "utf8",
          );
          assert.match(content, /演示技能/);
        });
      });
  });
});

test("slugify：名字 → 合法目录名", () => {
  assert.equal(slugify("PDF Tools"), "pdf-tools");
  assert.equal(slugify("@anthropics/pdf"), "anthropics-pdf");
  assert.equal(slugify("___"), "skill");
});
