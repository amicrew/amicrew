/**
 * npm 安装形态的自更新通道 —— `npx amicrew` 装出来的那份（没有 .git）。
 *
 * 源码部署走 git（独立分支 → 验证 → 合并 → 重启）；npm 包没有仓库，没有分支可切，
 * 升级就一条路：`npm install --prefix <app> amicrew@<版本>`。
 *
 * 目录关系：
 *   appDir   = ~/.amicrew/app                     （bin/amicrew.mjs 建的）
 *   pkgRoot  = ~/.amicrew/app/node_modules/amicrew（= repoRoot()，程序跑在这里）
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** 这是 npm 装出来的那份吗（没有 .git 就是）。
 *
 * 光看「没有 .git」不够：用户下载 zip 解包的源码也没 .git。
 * 所以再认一个 npm 布局的特征：路径里有 node_modules、且带 dist/index.js（编译产物）。
 */
export function isNpmInstall(repoRoot: string): boolean {
  if (fs.existsSync(path.join(repoRoot, ".git"))) return false;
  const inNodeModules = repoRoot.split(/[\\/]/).includes("node_modules");
  return inNodeModules && fs.existsSync(path.join(repoRoot, "dist", "index.js"));
}

/** 包根目录对应的 appDir（`<app>/node_modules/amicrew` → `<app>`）。 */
export function appDirOf(repoRoot: string): string {
  const nodeModules = path.dirname(path.resolve(repoRoot));
  // 不是标准的 node_modules 布局就退回包根（别把版本装到奇怪的地方去）
  return path.basename(nodeModules) === "node_modules" ? path.dirname(nodeModules) : repoRoot;
}

/** 某个包根目录的版本号（读 package.json；读不到返回 ""）。 */
export function packageVersion(root: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : "";
  } catch {
    return "";
  }
}

export type InstallResult = {
  ok: boolean;
  /** 安装后的版本（成功才有） */
  version?: string;
  output: string;
};

const IS_WINDOWS = process.platform === "win32";

/**
 * 把 npm 包装进 appDir（升级 / 回滚共用）。
 *
 * 返回前不校验「版本变了没有」—— 装的就是 spec 指的那份，
 * 版本号由调用方 compare。
 */
export function installNpm(appDir: string, spec: string, timeoutMs = 180_000): Promise<InstallResult> {
  return new Promise((resolve) => {
    const args = ["install", "--prefix", appDir, "--omit=dev", "--no-audit", "--no-fund", spec];
    const child = IS_WINDOWS
      ? spawn(["npm", ...args].join(" "), { cwd: appDir, shell: true, windowsHide: true })
      : spawn("npm", args, { cwd: appDir, windowsHide: true });

    let output = "";
    const collect = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > 20_000) output = output.slice(-10_000);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, timeoutMs);

    const finish = (ok: boolean) => {
      clearTimeout(timer);
      const installed = path.join(appDir, "node_modules", "amicrew");
      const version = packageVersion(installed);
      resolve({
        ok: ok && version !== "",
        ...(version ? { version } : {}),
        output: timedOut ? `（超时 ${timeoutMs}ms）\n${output}` : output,
      });
    };

    child.on("error", (err) => {
      output += `\n无法启动 npm：${err.message}`;
      finish(false);
    });
    child.on("close", (code) => finish(code === 0));
  });
}
