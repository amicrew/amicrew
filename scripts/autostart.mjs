#!/usr/bin/env node
/**
 * amicrew 快捷启动 —— 开机自启与桌面 AmiCrew.lnk 走同一套动作：
 * 分别开一个**可见的命令行窗口**跑
 *   - `npm run supervisor`（后端，默认 127.0.0.1:5175）
 *   - `npm run web:dev`   （前端 vite，默认 127.0.0.1:5176）
 *
 * 为什么是可见窗口而不是后台 / 隐藏进程：开发环境要能看日志、能 Ctrl+C 停掉，
 * 窗口一关服务就停，符合直觉。用 .vbs 只是为了让「拉窗口的这段胶水」不留黑框。
 *
 * 为什么先探端口（真实风险，不是洁癖）：
 *   supervisor 不做端口抢占：已在跑时再起一个会 EADDRINUSE → 记一次失败 →
 *   连续 2 次失败会触发 amicrew 自愈 **git reset --hard 回滚代码**。所以「已在跑」必须跳过。
 *   探活用 TCP 连接而不是 HTTP：进程刚起、端口已 listen、路由还没装载时也能判对。
 *
 * 结构上本脚本只有两件事：
 *   - `boot`：开机时被 .vbs 调用一次，开那两个窗口；
 *   - `open`：点桌面 AmiCrew.lnk 时调用，开窗口 → 等后端就绪 → 再开浏览器；
 *   - `install / uninstall / status`：维护启动文件夹里的 .vbs 与桌面快捷方式。
 *
 * 用法：
 *   node scripts/autostart.mjs install [--port 5175] [--web-port 5176]
 *   node scripts/autostart.mjs uninstall
 *   node scripts/autostart.mjs status [--port 5175] [--web-port 5176]
 *   node scripts/autostart.mjs open [--port 5175] [--web-port 5176]
 *   node scripts/autostart.mjs boot [--port 5175] [--web-port 5176]
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "../server/paths.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SELF = fileURLToPath(import.meta.url);

/** 自启文件名（启动文件夹里就这一个）。 */
const VBS_NAME = "amicrew-autostart.vbs";
/** 桌面快捷方式名。 */
const SHORTCUT_NAME = "AmiCrew";
/** 端口探活超时 —— 本机连接，1 秒都算宽裕。 */
const PROBE_TIMEOUT_MS = 1000;
/** 桌面启动时等后端就绪的上限（首次启动要加载 + 起路由，给宽一点）。 */
const OPEN_WAIT_MS = 40_000;
/** 探活轮询间隔。 */
const POLL_MS = 500;

function parseArgs(argv) {
  const args = {
    port: Number.parseInt(process.env.AMICREW_PORT ?? "5175", 10),
    webPort: Number.parseInt(process.env.AMICREW_WEB_PORT ?? "5176", 10),
    host: "127.0.0.1",
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--port" || flag === "-p") {
      const v = Number.parseInt(argv[++i] ?? "", 10);
      if (Number.isFinite(v)) args.port = v;
    } else if (flag === "--web-port") {
      const v = Number.parseInt(argv[++i] ?? "", 10);
      if (Number.isFinite(v)) args.webPort = v;
    }
  }
  return args;
}

const { port: PORT, webPort: WEB_PORT, host: HOST } = parseArgs(process.argv.slice(3));
const BASE_URL = `http://${HOST}:${PORT}`;
const WEB_URL = `http://${HOST}:${WEB_PORT}`;

/** 胶水层自己的日志（开机时 .vbs 隐藏跑，stdout 没人看，出错只能落文件）。 */
const LOG_FILE = path.join(agentDir(), "state", "autostart.log");

function log(message) {
  console.log(`[amicrew:autostart] ${message}`);
}

function writeLog(message) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `[amicrew:autostart] ${new Date().toISOString()} ${message}\n`);
  } catch {
    /* 写不了日志不影响判定 */
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 只读 shell 的 Windows 目录（PowerShell 取，兼容 OneDrive 重定向的桌面）。 */
function windowsFolders() {
  const ps = "[Environment]::GetFolderPath('Desktop');[Environment]::GetFolderPath('Startup')";
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    encoding: "utf8",
    windowsHide: true,
  });
  const lines = (r.stdout ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length < 2) return undefined;
  return { desktop: lines[0], startup: lines[1] };
}

function probeHost(host, targetPort) {
  return new Promise((resolve) => {
    const socket = net.connect({ port: targetPort, host });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(PROBE_TIMEOUT_MS, () => done(false));
  });
}

/**
 * 端口是否已被占用（有人 listen 就算）。
 *
 * IPv4 / IPv6 环回都探一遍：vite 默认只 listen `[::1]`，旧版只探 127.0.0.1 会误判
 * 「没起」，于是又拉一个窗口，vite 自动退到 5177 —— 假复现成两套前端。
 */
async function isPortOpen(targetPort) {
  for (const host of [HOST, "::1"]) {
    if (await probeHost(host, targetPort)) return true;
  }
  return false;
}

/** amicrew 是否真的活着（能跑到 bot.list 才算，光端口 listen 可能是别的进程）。 */
async function isAlive() {
  try {
    const res = await fetch(`${BASE_URL}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "bot.list" }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return false;
    const body = await res.json();
    return Array.isArray(body?.result?.bots);
  } catch {
    return false;
  }
}

/** 等 amicrew 就绪（窗口刚起来时端口可能还没 listen）。 */
async function waitUntilAlive(maxMs) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (await isAlive()) return true;
    await sleep(POLL_MS);
  }
  return false;
}

/**
 * 开一个可见的命令行窗口跑 npm 脚本。
 *
 * 用 `start` 起独立控制台（而不是直接 spawn cmd）：窗口是否显示由 `start` 决定，
 * 不受父进程（.vbs 隐藏跑的那个 node）的窗口状态影响；窗口标题也方便区分。
 * `cmd /k` 让脚本退出/崩掉后窗口留在原地，错误看得见。
 */
function startConsoleWindow(title, script) {
  const line = `start "amicrew ${title}" /D "${REPO}" cmd /k "npm run ${script}"`;
  const child = spawn("cmd.exe", ["/c", line], {
    cwd: REPO,
    detached: true,
    stdio: "ignore",
    windowsHide: false,
    windowsVerbatimArguments: true,
    env: { ...process.env, AMICREW_PORT: String(PORT), AMICREW_HOST: HOST },
  });
  child.unref();
}

/**
 * 启动开发环境：后端 + 前端各一个窗口，已在跑的那个跳过。
 * 开机自启与桌面快捷方式共用这一份逻辑（两边行为必须一致）。
 */
async function launchDev() {
  if (await isPortOpen(PORT)) {
    log(`后端 ${BASE_URL} 已在运行，跳过 supervisor 窗口。`);
  } else {
    startConsoleWindow("supervisor", "supervisor");
    log(`已打开窗口：npm run supervisor（${BASE_URL}）`);
  }

  if (await isPortOpen(WEB_PORT)) {
    log(`前端 ${WEB_URL} 已在运行，跳过 web:dev 窗口。`);
  } else {
    startConsoleWindow("web:dev", "web:dev");
    log(`已打开窗口：npm run web:dev（${WEB_URL}）`);
  }
}

/** Chrome 的常见安装位置（优先用它开窗口 / 当快捷方式图标）。 */
const CHROME_PATHS = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")
    : "",
];

/** Edge 的常见安装位置（Chrome 不在时的备选）。 */
const EDGE_PATHS = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
];

function findChrome() {
  return CHROME_PATHS.filter(Boolean).find((p) => fs.existsSync(p));
}

function findEdge() {
  return EDGE_PATHS.find((p) => fs.existsSync(p));
}

/** 开窗口用哪个浏览器：Chrome 优先，其次 Edge，都没有就交给系统默认浏览器。 */
function findBrowser() {
  return findChrome() ?? findEdge();
}

/** 开窗口：有 Chrome/Edge 就用 --app（无地址栏，像原生应用），否则交给系统默认浏览器。 */
function openBrowser(url) {
  const browser = findBrowser();
  const [cmd, argv] = browser ? [browser, [`--app=${url}`]] : ["cmd", ["/c", "start", "", url]];
  const child = spawn(cmd, argv, { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

/**
 * 桌面快捷方式（AmiCrew.lnk）走这里：起两个窗口 → 等后端就绪 → 开浏览器。
 * 开发时前端在 vite（5176），优先开它；vite 没起来才退回 5175。
 */
async function open() {
  await launchDev();
  if (!(await waitUntilAlive(OPEN_WAIT_MS))) {
    log(`等了 ${OPEN_WAIT_MS / 1000}s 后端仍未就绪，请看 supervisor 窗口里的报错。`);
    return process.exit(1);
  }
  const url = (await isPortOpen(WEB_PORT)) ? WEB_URL : BASE_URL;
  openBrowser(url);
  log(`已打开窗口：${url}`);
}

/** 开机时那一次：与 open 一样起窗口，但不自动开浏览器（登录就弹窗太粗暴）。 */
async function boot() {
  await launchDev();
  writeLog(`开机自启完成（后端 ${BASE_URL}，前端 ${WEB_URL}）`);
}

/**
 * 桌面快捷方式 —— 指向本脚本的 `open`（起窗口，再开浏览器），图标借用 Chrome（没有则 Edge）。
 * 两个浏览器都取不到就退回普通 .url（只能开网页）。
 */
function writeShortcut(desktop) {
  const browser = findBrowser();
  const lnk = path.join(desktop, `${SHORTCUT_NAME}.lnk`);

  if (!browser) {
    const urlFile = path.join(desktop, `${SHORTCUT_NAME}.url`);
    fs.writeFileSync(urlFile, `[InternetShortcut]\r\nURL=${WEB_URL}\r\n`);
    return urlFile;
  }

  const ps = [
    "$ws = New-Object -ComObject WScript.Shell",
    `$sc = $ws.CreateShortcut("${lnk}")`,
    `$sc.TargetPath = "${process.execPath}"`,
    `$sc.Arguments = """${SELF}"" open --port ${PORT} --web-port ${WEB_PORT}"`,
    `$sc.WorkingDirectory = "${REPO}"`,
    `$sc.IconLocation = "${browser}"`,
    "$sc.WindowStyle = 7",
    "$sc.Save()",
  ].join(";");
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true });
  if (r.status !== 0 || !fs.existsSync(lnk)) return undefined;
  return lnk;
}

/** .vbs 内容 —— 保持纯 ASCII，避免脚本宿主按 ANSI 解析出乱码。 */
function vbsContent() {
  const run = `"""${process.execPath}"" ""${SELF}"" boot --port ${PORT} --web-port ${WEB_PORT}"`;
  return [
    "' Generated by amicrew. Opens two dev console windows on login (supervisor + web:dev).",
    "' Remove autostart: node scripts/autostart.mjs uninstall",
    "Set sh = CreateObject(\"WScript.Shell\")",
    `sh.CurrentDirectory = "${REPO}"`,
    `sh.Run ${run}, 0, False`,
    "",
  ].join("\r\n");
}

function removeFile(file) {
  if (!file || !fs.existsSync(file)) return false;
  fs.rmSync(file, { force: true });
  return true;
}

function shortcutPath(desktop) {
  const lnk = path.join(desktop, `${SHORTCUT_NAME}.lnk`);
  const url = path.join(desktop, `${SHORTCUT_NAME}.url`);
  return fs.existsSync(lnk) ? lnk : fs.existsSync(url) ? url : undefined;
}

async function install() {
  const folders = windowsFolders();
  if (!folders) {
    log("取不到桌面/启动文件夹路径，安装中止。");
    return process.exit(1);
  }

  const vbs = path.join(folders.startup, VBS_NAME);
  fs.mkdirSync(folders.startup, { recursive: true });
  fs.writeFileSync(vbs, vbsContent());
  log(`已启用开机自启：${vbs}`);

  const shortcut = writeShortcut(folders.desktop);
  if (shortcut) log(`桌面快捷方式：${shortcut}`);
  else log("桌面快捷方式创建失败（不影响自启）。");

  log(`下次登录会自动开两个窗口：npm run supervisor → ${BASE_URL}，npm run web:dev → ${WEB_URL}`);
}

async function uninstall() {
  const folders = windowsFolders();
  if (!folders) {
    log("取不到启动文件夹路径，卸载中止。");
    return process.exit(1);
  }
  const vbs = path.join(folders.startup, VBS_NAME);
  log(removeFile(vbs) ? `已删除 ${vbs}` : "开机自启本来就没装。");

  const sc = shortcutPath(folders.desktop);
  if (removeFile(sc)) log(`已删除桌面快捷方式：${sc}`);
  log("正在运行的 amicrew 不受影响（关掉那两个命令行窗口即停）。");
}

async function status() {
  const folders = windowsFolders();
  const vbs = folders ? path.join(folders.startup, VBS_NAME) : undefined;
  const sc = folders ? shortcutPath(folders.desktop) : undefined;

  log(`开机自启：${vbs && fs.existsSync(vbs) ? `已启用（${vbs}）` : "未启用"}`);
  log(`桌面快捷方式：${sc ?? "无"}`);
  log(`后端 ${BASE_URL}：${(await isAlive()) ? "运行中" : (await isPortOpen(PORT)) ? "端口占用但未就绪" : "未运行"}`);
  log(`前端 ${WEB_URL}：${(await isPortOpen(WEB_PORT)) ? "运行中" : "未运行"}`);
  if (fs.existsSync(LOG_FILE)) {
    const st = fs.statSync(LOG_FILE);
    log(`自启日志：${LOG_FILE}（更新于 ${st.mtime.toLocaleString()}）`);
  }
  if (vbs && !fs.existsSync(vbs)) log("启用自启：node scripts/autostart.mjs install");
}

const command = process.argv[2];

if (process.platform !== "win32") {
  log(`当前平台 ${process.platform} 未实现自启安装（本脚本只处理 Windows 启动文件夹）。`);
  process.exit(1);
}

const actions = { install, uninstall, status, open, boot };
if (!command || !actions[command]) {
  log("用法：node scripts/autostart.mjs <install|uninstall|status|open|boot> [--port 5175] [--web-port 5176]");
  process.exit(command ? 1 : 0);
}

// boot / open 出错时没人盯着终端，必须落进日志
actions[command]().catch((err) => {
  const message = `失败：${err?.message ?? err}`;
  if (command === "boot" || command === "open") writeLog(message);
  log(message);
  process.exit(1);
});
