#!/usr/bin/env node
/**
 * amicrew 启动器（npm bin）—— `npx amicrew`。
 *
 * 三件事：
 *   ① 把当前版本装进 `~/.amicrew/app`（只装一次；版本变了才重装）；
 *   ② 用 supervisor 拉起服务（`AMICREW_SUPERVISED=1` → 自更新才能被允许）；
 *   ③ 等端口就绪后开浏览器（`--no-open` 可关掉）。
 *
 * 为什么还要再装一份、而不是直接跑 npx 缓存里那份：
 *   npx 缓存是临时的（每次换版本就换目录），而 supervisor 需要一直盯着同一个
 *   入口；装到 `~/.amicrew/app` 后，升级就是 `npm install amicrew@latest`，
 *   与 git 源码部署的「自更新」互不干扰（见 server/selfupdate/service.ts 的 npm 通道）。
 *
 * 用法：npx amicrew [--port 5175] [--host 127.0.0.1] [--no-open]
 *       npx amicrew auth import [--from ~/.pi/agent] [--overwrite]
 *       npx amicrew plugin list|install <source>|remove <id>|enable <id>|disable <id>
 *       npx amicrew --help
 *
 * 子命令（auth / plugin / --help / 未知命令）装好之后直接转给 `dist/index.js`，
 * 不拉起 supervisor —— 否则 `npx amicrew auth import` 会被当成无参数启动服务。
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ── Node 版本守卫（模块体最前面）──────────────────────────────────────────
// npm 只会给一句 EBADENGINE 警告、不拦安装，低版本会一路装完再崩在莫名其妙的地方；
// 这里先给一句人话再退出。改 package.json 的 engines 时记得同步这里。
const [NODE_MAJOR, NODE_MINOR] = process.versions.node.split(".").map(Number);
if (NODE_MAJOR < 22 || (NODE_MAJOR === 22 && NODE_MINOR < 19)) {
  console.error(
    `[amicrew] 需要 Node.js 22.19+，当前是 v${process.versions.node}。升级后重跑即可（nvm use 22 / 官网装新版）。`,
  );
  process.exit(1);
}

/** 自己这个包的位置（npx 缓存里的 <pkg>/bin/amicrew.mjs）与版本。 */
const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "package.json"), "utf8")).version;

/** agentDir（与 server/paths.ts 同一个规则：AMICREW_HOME 优先，否则 ~/.amicrew）。 */
function agentDir() {
  const override = process.env.AMICREW_HOME;
  return override ? path.resolve(override) : path.join(os.homedir(), ".amicrew");
}

/** 正式安装目录：`~/.amicrew/app`（里面是 node_modules/amicrew + package.json）。 */
const APP_DIR = path.join(agentDir(), "app");
const INSTALLED = path.join(APP_DIR, "node_modules", "amicrew");

/** 要安装的 npm 规格：默认钉住当前版本（npx amicrew@x.y.z 即装 x.y.z）。 */
const SPEC_OVERRIDE = process.env.AMICREW_NPM_SPEC?.trim() || "";
const SPEC = SPEC_OVERRIDE || `amicrew@${VERSION}`;

/** 比较 x.y.z（缺段当 0）。a > b 返回 1，相等 0，a < b 返回 -1。 */
function compareVersions(a, b) {
  const pa = String(a).split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b).split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

const IS_WIN = process.platform === "win32";

function log(message) {
  console.log(`[amicrew] ${message}`);
}

/** 跑 npm（Windows 上 npm 是 .cmd，必须经 shell；参数全是常量/本包版本，无注入面）。 */
function npm(args) {
  const command = ["npm", ...args];
  const r = IS_WIN
    ? spawnSync(command.join(" "), { stdio: "inherit", shell: true })
    : spawnSync(command[0], command.slice(1), { stdio: "inherit" });
  return { ok: r.status === 0, error: r.error?.message };
}

/** 已装版本的 package.json；没装返回 undefined。 */
function installedManifest() {
  try {
    return JSON.parse(fs.readFileSync(path.join(INSTALLED, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
}

/** 确保 `~/.amicrew/app` 里装的就是当前这个版本。 */
function ensureInstalled() {
  const installed = installedManifest();
  if (installed?.version === VERSION) return true;

  // 已装版本比启动器新（比如全局还停在旧版、app 已经被新版装过）：不降级，直接用现有的。
  // 否则在某个路径上运行一次旧版启动器，就会把 app 退回旧版，来回打架。
  if (!SPEC_OVERRIDE && installed?.version && compareVersions(installed.version, VERSION) > 0) {
    log(
      `已装 amicrew ${installed.version} 比当前启动器 ${VERSION} 新，不降级（继续用已装的）`,
    );
    log(`要升级启动器：npm i -g amicrew@latest`);
    return true;
  }

  const downgrade = installed?.version && compareVersions(VERSION, installed.version) < 0;
  log(
    installed
      ? `${downgrade ? "回退" : "升级"} ${installed.version} → ${VERSION}（${APP_DIR}）…`
      : `首次安装到 ${APP_DIR} …`,
  );
  fs.mkdirSync(APP_DIR, { recursive: true });
  // 先放一份空 package.json，npm 才知道这是它自己管的目录
  const pkgFile = path.join(APP_DIR, "package.json");
  if (!fs.existsSync(pkgFile)) {
    fs.writeFileSync(
      pkgFile,
      `${JSON.stringify({ name: "amicrew-app", private: true, version: "0.0.0" }, null, 2)}\n`,
    );
  }
  const r = npm(["install", "--prefix", APP_DIR, "--omit=dev", "--no-audit", "--no-fund", SPEC]);
  if (!r.ok) {
    console.error(`[amicrew] 安装失败：${r.error ?? "npm install 返回非 0"}（规格：${SPEC}）`);
    return false;
  }
  if (!fs.existsSync(path.join(INSTALLED, "dist", "index.js"))) {
    console.error(`[amicrew] 安装后找不到 ${path.join(INSTALLED, "dist", "index.js")}`);
    return false;
  }
  log(`已安装 amicrew ${installedManifest()?.version ?? VERSION} → ${INSTALLED}`);
  return true;
}

function parseArgs(argv) {
  const args = {
    host: process.env.AMICREW_HOST ?? "127.0.0.1",
    port: Number.parseInt(process.env.AMICREW_PORT ?? "5175", 10),
    open: true,
    passthrough: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" || arg === "-p") {
      const v = Number.parseInt(argv[++i] ?? "", 10);
      if (Number.isFinite(v)) args.port = v;
      args.passthrough.push("--port", String(args.port));
    } else if (arg === "--host") {
      const v = argv[++i];
      if (v) args.host = v;
      args.passthrough.push("--host", v ?? args.host);
    } else if (arg === "--no-open") {
      args.open = false;
    } else {
      args.passthrough.push(arg);
    }
  }
  return args;
}

function portOpen(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(800);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/** 等端口就绪后开浏览器（不阻塞服务；最多等 60s）。 */
async function openWhenReady(url, host, port) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (await portOpen(host, port)) {
      const [cmd, argv] = IS_WIN
        ? ["cmd", ["/c", "start", "", url]]
        : process.platform === "darwin"
          ? ["open", [url]]
          : ["xdg-open", [url]];
      const child = spawn(cmd, argv, { detached: true, stdio: "ignore", windowsHide: true });
      child.on("error", () => {});
      child.unref();
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

const args = parseArgs(process.argv.slice(2));

if (!ensureInstalled()) process.exit(1);

/** 这是 CLI 子命令（而不是要拉起服务）吗。 */
function isCliCommand(argv) {
  const first = argv[0];
  if (!first) return false;
  if (first === "serve" || first.startsWith("-") && first !== "--help" && first !== "-h") return false;
  return true;
}

if (isCliCommand(process.argv.slice(2))) {
  const entry = path.join(INSTALLED, "dist", "index.js");
  const r = spawnSync(process.execPath, [entry, ...process.argv.slice(2)], {
    cwd: APP_DIR,
    stdio: "inherit",
    env: process.env,
  });
  process.exit(r.status ?? 1);
}

const supervisor = path.join(INSTALLED, "scripts", "supervisor.mjs");
if (!fs.existsSync(supervisor)) {
  console.error(`[amicrew] 安装不完整：找不到 ${supervisor}`);
  process.exit(1);
}

if (args.open) {
  void openWhenReady(`http://${args.host}:${args.port}`, args.host, args.port);
}

const child = spawn(process.execPath, [supervisor, ...args.passthrough], {
  // cwd 用 APP_DIR，不能用 INSTALLED：Windows 上进程的 cwd 会锁住目录，
  // 升级时 npm 改名换新版会 EBUSY
  cwd: APP_DIR,
  stdio: "inherit",
  env: { ...process.env, AMICREW_PORT: String(args.port), AMICREW_HOST: args.host },
});

// 终端里的 Ctrl+C 也会发给子进程（同进程组）；这里只把退出码带出去
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    /* 等子进程自己收尾退出 */
  });
}

child.on("exit", (code) => process.exit(code ?? 0));
