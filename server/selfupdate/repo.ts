/**
 * 仓库根定位 —— 自更新要在这里跑验证、跑 git。
 *
 * 默认按本文件的位置反推（`<repo>/server/selfupdate/repo.ts` → `<repo>`），
 * 可用 `AMICREW_REPO_ROOT` 覆盖（测试与「源码不在默认位置」的部署用）。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

export function repoRoot(): string {
  const override = process.env.AMICREW_REPO_ROOT;
  if (override && override.trim() !== "") return path.resolve(override.trim());
  // fileURLToPath(import.meta.url) = <repo>/server/selfupdate/repo.ts
  // 往上三级 = <repo>
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

// 真实验证用
