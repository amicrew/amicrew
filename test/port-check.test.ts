/**
 * 启动前的端口探测：被占用时必须在任何初始化之前退出（exit 0，且不碰 agentDir）。
 *
 * 回归：以前端口被占是在 `server.listen()` 才炸（未捕获异常、退出码 1），
 * 而之前已经跑过渠道 / 定时任务 / 分身清扫 / 写实例锁 —— 正在跑的分身被扫成
 * failed、instance.lock 被写成短命进程的 pid、supervisor 还会记账重试。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const ENTRY = path.join(ROOT, "server", "index.ts");

/** 占住一个随机端口，返回端口与释放函数。 */
function occupy(): Promise<{ port: number; release: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        port,
        release: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

test("端口被占用：不做任何初始化直接退出（exit 0），不创建 agentDir", async () => {
  const { port, release } = await occupy();
  const home = path.join(os.tmpdir(), `amicrew-portcheck-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    const res = spawnSync(
      process.execPath,
      [ENTRY, "serve", "--port", String(port)],
      { cwd: ROOT, env: { ...process.env, AMICREW_HOME: home }, encoding: "utf8", timeout: 30_000 },
    );
    // 1) 正常退出（supervisor 视为主动停，不记账、不重试）
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    // 2) 说清原因与出路
    const out = `${res.stdout}\n${res.stderr}`;
    assert.match(out, /端口 \d+ 已被占用/);
    assert.match(out, /--port 5275/);
    // 3) 真的什么都没做：agentDir 都没建出来
    assert.equal(fs.existsSync(home), false, `不应创建任何状态文件，但存在：${home}`);
    // 4) 也没有走到后面的初始化
    assert.doesNotMatch(out, /primary bot|listening on|index rebuilt/);
  } finally {
    await release();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("端口可用：正常起服务", async () => {
  const { port, release } = await occupy();
  await release(); // 先占住拿个空闲端口，再放掉
  const home = path.join(os.tmpdir(), `amicrew-portcheck-ok-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    const { spawn } = await import("node:child_process");
    const child = spawn(
      process.execPath,
      [ENTRY, "serve", "--port", String(port)],
      { cwd: ROOT, env: { ...process.env, AMICREW_HOME: home }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (out += String(d)));
    const ok = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 30_000);
      const check = setInterval(() => {
        if (out.includes("listening on")) {
          clearTimeout(timer);
          clearInterval(check);
          resolve(true);
        }
      }, 200);
      child.on("close", () => {
        clearTimeout(timer);
        clearInterval(check);
        resolve(false);
      });
    });
    child.kill("SIGINT");
    assert.ok(ok, `服务未起来：\n${out}`);
    assert.match(out, /primary bot: bot_chief/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
