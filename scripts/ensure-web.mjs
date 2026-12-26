#!/usr/bin/env node
// 让 README 里的三行命令在全新 clone 下真的能跑起来：
//   npm install  → 顺手装好 web/ 的依赖（根目录没有 workspaces，npm 不会自动装）
//   npm run dev  → web/dist 不存在时先构建一次（后端伺服的就是 web/dist）
// 两者都是「缺了才做」，已存在就立刻返回，不拖慢日常开发。
//
// 用法：node scripts/ensure-web.mjs install | build
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const web = join(root, "web");

function npm(args) {
  // Windows 上 npm 是 .cmd，Node 直接 spawn 会 EINVAL，必须走 shell。
  // 传整条命令字符串（而不是 args 数组 + shell）可以避开 Node 的 DEP0190 警告；
  // 这里的参数全是脚本里的固定字面量，没有外部输入，拼字符串是安全的。
  const r = spawnSync(`npm ${args.join(" ")}`, { cwd: root, stdio: "inherit", shell: true });
  if (r.error) {
    console.error(`[ensure-web] 无法执行 npm ${args.join(" ")}：${r.error.message}`);
    process.exit(1);
  }
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const mode = process.argv[2];

// npm 安装包（npx）里只有 web/dist、没有 web/package.json —— 没有可安装的依赖，直接跳过。
// 不然 postinstall 会去 npm install 一堆 vite/react，装完还没用。
if (!existsSync(join(web, "package.json"))) {
  process.exit(0);
}

if (mode === "install") {
  if (!existsSync(join(web, "node_modules"))) {
    console.log("[ensure-web] 安装 web/ 依赖…");
    npm(["install", "--prefix", "web"]);
  }
} else if (mode === "build") {
  if (!existsSync(join(web, "dist", "index.html"))) {
    console.log("[ensure-web] 未找到 web/dist，先构建前端…");
    npm(["run", "web:build"]);
  }
} else {
  console.error("用法：node scripts/ensure-web.mjs install | build");
  process.exit(1);
}
