/**
 * 自更新状态存储 —— `~/.amicrew/state/` 下的三个 JSON 文件。
 *
 * 三个文件都**在仓库外**：自愈回滚要 `git reset --hard`，
 * 仓库里的文件会被一起回滚掉，放在仓库外才活得下来。
 *
 *   - `pending-restart.json`   待生效的重启请求（写于退出前，读于启动后）
 *   - `restart-attempts.json`  连续启动失败计数（**跨进程**——进程重启后内存计数就没了）
 *   - `last-good-commit.json`  上一个可用版本（回滚目标）
 *
 * 计数文件由 supervisor 与 amicrew 进程**共同**写：
 * supervisor 在子进程异常退出时 +1，amicrew 在「有意重启」（退出码 75）时清零。
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir, paths, readJsonFile, writeJsonFile } from "../paths.ts";
import { now } from "../protocol/ids.ts";
import type { GoodCommit, PendingRestart, RestartAttempts } from "./types.ts";

/** 读待生效的重启请求；没有返回 undefined。 */
export function readPendingRestart(): PendingRestart | undefined {
  return readJsonFile<PendingRestart>(paths.pendingRestartFile);
}

/** 写待生效的重启请求（原子写）。 */
export function writePendingRestart(pending: PendingRestart): void {
  ensureDir(paths.stateDir);
  writeJsonFile(paths.pendingRestartFile, pending);
}

/** 清掉待生效的重启请求（已消费或已回滚）。 */
export function clearPendingRestart(): void {
  try {
    fs.rmSync(paths.pendingRestartFile, { force: true });
  } catch {
    /* ignore */
  }
}

/** 读连续失败计数；没有或坏了都当 0。 */
export function readAttempts(): RestartAttempts {
  const raw = readJsonFile<RestartAttempts>(paths.restartAttemptsFile);
  if (!raw || typeof raw.count !== "number" || !Number.isFinite(raw.count)) {
    return { count: 0, updated_at: now() };
  }
  return raw;
}

/** 写连续失败计数。 */
export function writeAttempts(attempts: RestartAttempts): void {
  ensureDir(paths.stateDir);
  writeJsonFile(paths.restartAttemptsFile, attempts);
}

/** 连续失败计数 +1（子进程异常退出时由 supervisor 调用）。 */
export function bumpAttempts(error?: string): RestartAttempts {
  const prev = readAttempts();
  const next: RestartAttempts = {
    count: prev.count + 1,
    updated_at: now(),
    ...(error ? { last_error: error } : {}),
  };
  writeAttempts(next);
  return next;
}

/** 连续失败计数清零（有意重启 / 回滚完成后）。 */
export function resetAttempts(): void {
  writeAttempts({ count: 0, updated_at: now() });
}

/** 读上一个可用版本；没有返回 undefined。 */
export function readGoodCommit(): GoodCommit | undefined {
  return readJsonFile<GoodCommit>(paths.lastGoodCommitFile);
}

/**
 * 写上一个可用版本。
 *
 * `stateDir` 可由调用方显式传入：这个写操作常常发生在**定时器**里，
 * 惰性读 `paths` 会拿到「定时器触发时」的 `AMICREW_HOME`（测试里已恢复成真实目录）。
 */
export function writeGoodCommit(good: GoodCommit, stateDir: string = paths.stateDir): void {
  ensureDir(stateDir);
  writeJsonFile(path.join(stateDir, "last-good-commit.json"), good);
}
