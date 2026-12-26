#!/usr/bin/env node
/**
 * 发布构建：把 `server/**.ts` 编译成 `dist/**.js`，并构建前端 `web/dist`。
 *
 * 为什么要编译：Node 的类型剥离**不支持 node_modules 里的 .ts**
 * （ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING）—— npx 装下来的包就在 node_modules 里，
 * 所以发布包只能带 JS。
 *
 * 开发时不用它：源码直接跑（`node server/index.ts serve`），Node 22.19+ 原生剥类型。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(cmd, args) {
  // Windows 上 npm / npx 是 .cmd，必须经 shell；整条拼成字符串避免 DEP0190 警告
  // （参数全是脚本里的常量，无外部输入）。
  const r = process.platform === "win32"
    ? spawnSync([cmd, ...args].join(" "), { cwd: root, stdio: "inherit", shell: true })
    : spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

fs.rmSync(path.join(root, "dist"), { recursive: true, force: true });
run("npx", ["tsc", "-p", "tsconfig.build.json"]);
run("npm", ["run", "web:build"]);
console.log("[amicrew] 发布构建完成：dist/ + web/dist/");
