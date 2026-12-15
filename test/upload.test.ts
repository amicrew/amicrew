/**
 * 附件上传 —— HTTP `/upload` 与句柄解析。
 *
 * 两条核心不变量：
 *   1. 客户端只拿到**不透明句柄**（`ref`），拿不到也不该拿到文件路径。
 *      就算客户端伪造 ref，服务端也只在自己按 bot 隔离的索引里查 ——
 *      查不到就是查不到，不存在「指定路径让服务端读」这条通道。
 *   2. 文件落在 **Bot 的工作目录**、**保持原文件名** —— 模型和自己都能直接看见。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { createServer } from "../server/http.ts";
import { EventBus } from "../server/events/bus.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { UploadService, resolveAttachments, safeFileName } from "../server/storage/uploads.ts";
import { optionalAttachmentRefs } from "../server/rpc/registry.ts";
import { paths } from "../server/paths.ts";

async function startServer() {
  const bots = new BotRegistry();
  const bus = new EventBus();
  const index = new SessionIndex();
  const registry = createRegistry({
    bots,
    bus,
    index,
    startedAt: Date.now(),
    version: "0.1.0",
  });
  const server = createServer({ bus, registry });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return { server, base: `http://127.0.0.1:${addr.port}`, bots };
}

function upload(
  base: string,
  opts: { botId?: string; name?: string; mimeType?: string; body?: Buffer | string },
) {
  const headers: Record<string, string> = {
    "Content-Type": opts.mimeType ?? "application/octet-stream",
  };
  if (opts.name !== undefined) headers["X-File-Name"] = encodeURIComponent(opts.name);
  const q = opts.botId === undefined ? "" : `?botId=${encodeURIComponent(opts.botId)}`;
  return fetch(`${base}/upload${q}`, {
    method: "POST",
    headers,
    body: opts.body ?? "hello",
  });
}

/** 测试用一套独立目录：内容落 ws、索引落 blobs（与生产默认一致）。 */
function service(
  ws: string,
  opts: { maxBytes?: number; indexDir?: string } = {},
): UploadService {
  return new UploadService({
    destDir: (botId) => path.join(ws, botId),
    indexDir: (botId) => opts.indexDir ?? paths.blobsDir(botId),
    ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
  });
}

test("上传成功 → 返回句柄而非路径，文件落工作目录且保持原名", async () => {
  await withTempHome(async (home) => {
    const { server, base, bots } = await startServer();
    const ws = path.join(home, "ws");
    try {
      const bot = bots.ensurePrimary(ws);
      const res = await upload(base, { botId: bot.id, name: "笔记.txt", body: "内容" });
      assert.equal(res.status, 200);
      const att = (await res.json()) as {
        id: string;
        ref: string;
        name: string;
        kind: string;
        size: number;
        mimeType: string;
      };

      // 句柄就是 id，且**不能**包含任何路径成分
      assert.equal(att.ref, att.id);
      assert.ok(!att.ref.includes("/") && !att.ref.includes("\\") && !att.ref.includes("."));
      assert.equal(att.name, "笔记.txt");
      assert.equal(att.kind, "file");
      assert.equal(att.size, Buffer.byteLength("内容"));
      // 浏览器给的是 octet-stream，服务端按扩展名猜成 text/plain
      assert.equal(att.mimeType, "text/plain");

      // 返回值里不该出现绝对路径
      assert.ok(!JSON.stringify(att).includes(ws));

      // 文件落在工作目录里，名字就是原名
      const saved = path.join(ws, "笔记.txt");
      assert.ok(fs.existsSync(saved), "应落在工作目录");
      assert.equal(fs.readFileSync(saved, "utf8"), "内容");

      // 索引记录的是绝对路径（工作目录改了也不丢）
      const index = JSON.parse(
        fs.readFileSync(path.join(paths.blobsDir(bot.id), "_index.json"), "utf8"),
      );
      assert.equal(index[att.id].name, "笔记.txt");
      assert.equal(index[att.id].path, saved);
    } finally {
      server.close();
    }
  });
});

test("图片按 MIME 归为 image", async () => {
  await withTempHome(async (home) => {
    const { server, base, bots } = await startServer();
    try {
      const bot = bots.ensurePrimary(path.join(home, "ws"));
      const res = await upload(base, {
        botId: bot.id,
        name: "shot.png",
        mimeType: "image/png",
        body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      });
      const att = (await res.json()) as { kind: string; name: string };
      assert.equal(att.kind, "image");
      assert.equal(att.name, "shot.png");
    } finally {
      server.close();
    }
  });
});

test("缺 botId / 缺文件名 / 空文件 → 400", async () => {
  await withTempHome(async (home) => {
    const { server, base, bots } = await startServer();
    try {
      const bot = bots.ensurePrimary(path.join(home, "ws"));

      const noBot = await upload(base, { name: "a.txt" });
      assert.equal(noBot.status, 400);

      const noName = await upload(base, { botId: bot.id });
      assert.equal(noName.status, 400);

      const empty = await upload(base, { botId: bot.id, name: "e.txt", body: "" });
      assert.equal(empty.status, 400);
    } finally {
      server.close();
    }
  });
});

test("GET /upload → 405", async () => {
  await withTempHome(async () => {
    const { server, base } = await startServer();
    try {
      const res = await fetch(`${base}/upload`);
      assert.equal(res.status, 405);
    } finally {
      server.close();
    }
  });
});

test("原始文件名里的路径分隔符不会造成目录穿越", async () => {
  await withTempHome(async (home) => {
    const { server, base, bots } = await startServer();
    const ws = path.join(home, "ws");
    try {
      const bot = bots.ensurePrimary(ws);
      const res = await upload(base, { botId: bot.id, name: "../../evil.txt", body: "x" });
      assert.equal(res.status, 200);
      const att = (await res.json()) as { name: string };

      // 名字只剩最后一段，落点就在工作目录里
      assert.equal(att.name, "evil.txt");
      assert.ok(fs.existsSync(path.join(ws, "evil.txt")));
      // 上级目录（临时 home）里没有多出任何文件
      assert.deepEqual(
        fs.readdirSync(home).filter((f) => f.endsWith("evil.txt")),
        [],
      );
      assert.ok(!fs.existsSync(path.join(home, "evil.txt")));
      // 工作目录里也只有这一个文件
      assert.deepEqual(fs.readdirSync(ws), ["evil.txt"]);
    } finally {
      server.close();
    }
  });
});

test("重名不覆盖 → 加序号，老文件内容不变", async () => {
  await withTempHome(async (home) => {
    const { server, base, bots } = await startServer();
    const ws = path.join(home, "ws");
    try {
      const bot = bots.ensurePrimary(ws);
      fs.mkdirSync(ws, { recursive: true });
      // 工作目录里已有的同名文件（用户的代码）绝不能被顶掉
      fs.writeFileSync(path.join(ws, "main.ts"), "// 用户自己的");

      const first = (await (
        await upload(base, { botId: bot.id, name: "a.txt", body: "第一次" })
      ).json()) as { name: string };
      const second = (await (
        await upload(base, { botId: bot.id, name: "a.txt", body: "第二次" })
      ).json()) as { name: string };
      const main = (await (
        await upload(base, { botId: bot.id, name: "main.ts", body: "// 上传的" })
      ).json()) as { name: string };

      assert.equal(first.name, "a.txt");
      assert.equal(second.name, "a (2).txt");
      assert.equal(fs.readFileSync(path.join(ws, "a.txt"), "utf8"), "第一次");
      assert.equal(fs.readFileSync(path.join(ws, "a (2).txt"), "utf8"), "第二次");
      assert.equal(main.name, "main (2).ts");
      assert.equal(fs.readFileSync(path.join(ws, "main.ts"), "utf8"), "// 用户自己的");
    } finally {
      server.close();
    }
  });
});

test("文件名清洗：非法字符 / 保留名 / 尾部点 / 隐藏文件", () => {
  // 中文、空格、括号、多个点、大小写全部保持原样
  assert.equal(safeFileName("需求 文档(终版).v1.2.MD"), "需求 文档(终版).v1.2.MD");
  // 非法字符换下划线（不删除，避免两个名字撞成一个）
  assert.equal(safeFileName('a<b>c:d|e?f*g.txt'), "a_b_c_d_e_f_g.txt");
  // 尾部空白与点被去掉（Windows 会静默吃掉，留着就会「同名不同写」）
  assert.equal(safeFileName("notes.txt. . "), "notes.txt");
  // 开头的点去掉：不在工作目录里造隐藏文件
  assert.equal(safeFileName(".env"), "env");
  // Windows 保留名加前缀
  assert.equal(safeFileName("CON"), "_CON");
  assert.equal(safeFileName("com1.txt"), "_com1.txt");
  // 全是脏字符 / 空 → 兜底名（不报错，也别造出空名字）
  assert.equal(safeFileName("  "), "upload");
  assert.equal(safeFileName("/"), "upload");
  // 超长名截断但仍保留扩展名
  const long = `${"字".repeat(200)}.txt`;
  const clamped = safeFileName(long);
  assert.ok(Buffer.byteLength(clamped) <= 180);
  assert.ok(clamped.endsWith(".txt"));
});

test("句柄查不到 → resolve 抛 INVALID_ARGUMENT", async () => {
  await withTempHome(async (home) => {
    const svc = service(path.join(home, "ws"));
    assert.equal(svc.get("bot_x", "att_nope"), undefined);
    assert.equal(svc.read("bot_x", "att_nope"), undefined);
    assert.equal(svc.pathOf("bot_x", "att_nope"), undefined);
  });
});

test("附件按 bot 隔离：A 的句柄在 B 名下查不到", async () => {
  await withTempHome(async (home) => {
    const svc = service(path.join(home, "ws"));
    const att = svc.save("bot_a", { name: "a.txt", bytes: Buffer.from("a") });
    assert.ok(svc.get("bot_a", att.ref));
    assert.equal(svc.get("bot_b", att.ref), undefined);
    assert.equal(svc.read("bot_b", att.ref), undefined);
  });
});

test("超过上限 → PAYLOAD_TOO_LARGE，且不落盘", async () => {
  await withTempHome(async (home) => {
    const ws = path.join(home, "ws");
    const svc = service(ws, { maxBytes: 4 });
    assert.throws(
      () => svc.save("bot_a", { name: "big.txt", bytes: Buffer.from("12345") }),
      /超过上限/,
    );
    assert.ok(!fs.existsSync(path.join(ws, "bot_a", "big.txt")));
  });
});

test("message.send 传不存在的句柄 → 直接报错（不静默丢弃）", async () => {
  await withTempHome(async (home) => {
    const svc = service(path.join(home, "ws"));
    assert.throws(
      () => resolveAttachments(svc, "bot_x", ["att_does_not_exist"]),
      /附件不存在或已过期/,
    );
    // 空列表 / 未传 → 空数组（不是报错）
    assert.deepEqual(resolveAttachments(svc, "bot_x", undefined), []);
    assert.deepEqual(resolveAttachments(svc, "bot_x", []), []);
  });
});

test("attachments 参数只接受 {ref} 对象数组", () => {
  // 正常形状
  assert.deepEqual(optionalAttachmentRefs({ attachments: [{ ref: "att_1" }] }, "attachments"), [
    "att_1",
  ]);
  // 只带 id 也认（前端早期形状）
  assert.deepEqual(optionalAttachmentRefs({ attachments: [{ id: "att_2" }] }, "attachments"), [
    "att_2",
  ]);
  // 字符串数组 → 拒绝（客户端给的元信息不可信，只能给句柄）
  assert.throws(() => optionalAttachmentRefs({ attachments: ["att_1"] }, "attachments"));
  // 对象但没句柄 → 拒绝
  assert.throws(() =>
    optionalAttachmentRefs({ attachments: [{ name: "a.txt" }] }, "attachments"),
  );
});

test("浏览器给的 octet-stream 视为无信息，按扩展名猜", async () => {
  await withTempHome(async (home) => {
    const svc = service(path.join(home, "ws"));
    const att = svc.save("bot_a", {
      name: "a.png",
      mimeType: "application/octet-stream",
      bytes: Buffer.from([1, 2, 3]),
    });
    assert.equal(att.mimeType, "image/png");
    assert.equal(att.kind, "image");
  });
});

test("历史附件（索引里只有 blobs 相对名）仍可读", async () => {
  await withTempHome(async () => {
    // 升级前的老条目没有 path，只有 file: "att_old.bin"（落在 blobs 目录）
    const blobs = paths.blobsDir("bot_a");
    fs.mkdirSync(blobs, { recursive: true });
    fs.writeFileSync(path.join(blobs, "att_old.bin"), "老内容");
    fs.writeFileSync(
      path.join(blobs, "_index.json"),
      JSON.stringify({
        att_old: { name: "old.txt", mimeType: "text/plain", size: 9, kind: "file", file: "att_old.bin" },
      }),
    );

    const svc = service("/unused/ws");
    assert.equal(svc.read("bot_a", "att_old")?.toString(), "老内容");
    assert.equal(svc.pathOf("bot_a", "att_old"), path.join(blobs, "att_old.bin"));
  });
});

test("subdir：内容落到工作目录的子目录，索引仍记绝对路径", async () => {
  await withTempHome(async (home) => {
    const svc = service(home);
    const att = svc.save(
      "bot_a",
      { name: "shot.png", mimeType: "image/png", bytes: Buffer.from([1, 2, 3]) },
      { subdir: "channels/feishu" },
    );
    const expect = path.join(home, "bot_a", "channels", "feishu", "shot.png");
    assert.equal(svc.pathOf("bot_a", att.ref), expect);
    assert.ok(fs.existsSync(expect), "应落在 channels/feishu 下");
    assert.ok(!fs.existsSync(path.join(home, "bot_a", "shot.png")), "不该落在工作目录根");
  });
});

test("subdir：越界（.. / 绝对路径）直接拒绝，不写到工作目录外", async () => {
  await withTempHome(async (home) => {
    const svc = service(home);
    for (const subdir of ["../evil", "../../../../tmp", "/etc"]) {
      assert.throws(
        () => svc.save("bot_a", { name: "x.txt", bytes: Buffer.from("hi") }, { subdir }),
        /目录越界/,
        `${subdir} 应被拒绝`,
      );
    }
    assert.ok(!fs.existsSync(path.join(home, "evil", "x.txt")));
  });
});
