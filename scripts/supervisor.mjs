#!/usr/bin/env node
/**
 * amicrew 进程守护 —— **唯一的拉起入口**。
 *
 * amicrew 自己不自拉（端口竞态 / 崩溃循环无出口 /
 * 没地方做回滚），改由本脚本按退出码决定「重启」还是「记一次失败」。
 *
 * 为什么不写成「amicrew 关自己再拉自己」：
 *   - 端口竞态：新进程起来时旧 socket 可能还没释放（Windows 上尤其容易 EADDRINUSE）；
 *   - 崩溃循环没有出口：改坏 → 重启 → 起不来 → 再拉，无限循环；
 *   - 没有地方做回滚与自检。
 *
 * 所以职责切开：
 *   - **amicrew 进程**：验证 → 合并 → 写重启请求 → 优雅退出（退出码 75）；
 *   - **本脚本**：盯着子进程 → 按退出码决定「重启」还是「记一次失败」→ 重新拉起。
 *
 * 退出码约定：
 *   - 0   正常退出（人主动停的）→ supervisor 一并退出；
 *   - 75  有意重启（EX_TEMPFAIL）→ 清零失败计数，稍等重新拉起；
 *   - 其他 = 崩了 → 失败计数 +1；连续 2 次由 amicrew 进程自行回滚到上一个可用版本；
 *   连续崩溃超过上限 → supervisor 停下并报错（防止无限重启）。
 *
 * 用法：
 *   node scripts/supervisor.mjs [--port 5175] [--host 127.0.0.1]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 两种安装形态：
//   - 源码：本脚本在 <repo>/scripts/，入口 server/index.ts（Node 直接剥类型）；
//   - npm 包（npx 装到 ~/.amicrew/app/node_modules/amicrew）：入口 dist/index.js，
//     而 node_modules 里的 .ts 不能被 Node 剥类型（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），
//     所以状态读写也要走编译后的那份。
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(REPO, "dist", "index.js");
/** 这是 npm 包装上的（`<app>/node_modules/amicrew`，没 .git）吗。 */
const IS_NPM =
  REPO.split(/[\\/]/).includes("node_modules") &&
  !fs.existsSync(path.join(REPO, ".git")) &&
  fs.existsSync(DIST);
/**
 * 子进程的 cwd。
 *
 * **不能是包目录本身**：Windows 上进程的 cwd 会锁住那个目录，
 * 升级时 npm 要把 `node_modules/amicrew` 改名换新版 → EBUSY。
 * npm 形态用 appDir（`node_modules` 的上一层），源码形态就是仓库根。
 */
const CHILD_CWD = IS_NPM ? path.dirname(path.dirname(REPO)) : REPO;
const ENTRY = fs.existsSync(path.join(REPO, "server", "index.ts"))
  ? path.join(REPO, "server", "index.ts")
  : DIST;
const STORE = fs.existsSync(path.join(REPO, "server", "selfupdate", "store.ts"))
  ? "../server/selfupdate/store.ts"
  : "../dist/selfupdate/store.js";
const { bumpAttempts, readAttempts, resetAttempts } = await import(STORE);

/** 有意重启的退出码 —— 与 server/selfupdate/service.ts 的 RESTART_EXIT_CODE 一致。 */
const RESTART_EXIT_CODE = 75;

/** 连续崩溃上限 —— 超过就停下等人（amicrew 自己的回滚阈值是 2，这里是最后一道保险）。 */
const MAX_CONSECUTIVE_CRASHES = 5;

/** 重启前等多久（让端口释放干净）。 */
const RESTART_DELAY_MS = 1500;

/** 崩溃后等多久再拉起。 */
const CRASH_DELAY_MS = 3000;

function parseArgs(argv) {
  const args = { host: process.env.AMICREW_HOST ?? "127.0.0.1", port: Number.parseInt(process.env.AMICREW_PORT ?? "5175", 10) };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" || arg === "-p") {
      const v = Number.parseInt(argv[++i] ?? "", 10);
      if (Number.isFinite(v)) args.port = v;
    } else if (arg === "--host" || arg === "-h") {
      const v = argv[++i];
      if (v) args.host = v;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

/** 当前子进程。 */
let child = null;
/** 是否正在收尾（收到 SIGINT/SIGTERM）—— 这时不再拉起。 */
let stopping = false;

function log(message) {
  console.log(`[amicrew:supervisor] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 拉起 amicrew。 */
function start() {
  log(`启动 amicrew（http://${args.host}:${args.port}）…`);
  child = spawn(
    process.execPath,
    [ENTRY, "serve", "--port", String(args.port), "--host", args.host],
    {
      cwd: CHILD_CWD,
      stdio: "inherit",
      env: { ...process.env, AMICREW_SUPERVISED: "1" },
      windowsHide: true,
    },
  );

  child.on("error", (err) => {
    log(`启动失败：${err.message}`);
  });

  child.on("close", (code, signal) => void onExit(code, signal));
}

/** 子进程退出后的处理。 */
async function onExit(code, signal) {
  child = null;
  if (stopping) {
    log("已停止。");
    process.exit(code ?? 0);
  }

  if (code === 0) {
    log("amicrew 正常退出，supervisor 一并退出。");
    process.exit(0);
  }

  if (code === RESTART_EXIT_CODE) {
    log("收到重启信号，重新拉起…");
    resetAttempts();
    await sleep(RESTART_DELAY_MS);
    start();
    return;
  }

  // 崩了
  const attempts = bumpAttempts(`退出码 ${code}${signal ? `（信号 ${signal}）` : ""}`);
  const desc = `退出码 ${code}${signal ? `（信号 ${signal}）` : ""}`;
  if (attempts.count >= 2) {
    log(`连续第 ${attempts.count} 次启动失败（${desc}）—— amicrew 会在下次启动时自动回滚到上一个可用版本。`);
  } else {
    log(`启动失败（${desc}），${CRASH_DELAY_MS / 1000}s 后重试。`);
  }
  if (attempts.count >= MAX_CONSECUTIVE_CRASHES) {
    log(`连续 ${attempts.count} 次启动失败，停止重启。请人工检查（仓库：${REPO}）。`);
    process.exit(1);
  }
  await sleep(CRASH_DELAY_MS);
  start();
}

/** 停机：把信号转给子进程。 */
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    log(`收到 ${sig}，正在停止…`);
    if (child) {
      try {
        child.kill(sig);
      } catch {
        /* ignore */
      }
      // 子进程不响应就强杀
      setTimeout(() => {
        if (child) {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }
      }, 5000).unref();
    } else {
      process.exit(0);
    }
  });
}

const before = readAttempts();
if (before.count > 0) {
  log(`上次留下了 ${before.count} 次连续启动失败的记录。`);
}
start();
