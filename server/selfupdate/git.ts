/**
 * git 封装 —— 自更新要动分支、要合并、要回滚。
 *
 * 只用同步调用：这些都是秒级的小操作（不像验证套件要跑十几秒）。
 * 每次调用都带 `cwd`（仓库根），避免误操作到别的仓库。
 */
import { spawnSync } from "node:child_process";

export type GitResult = {
  ok: boolean;
  /** 退出码（被信号杀死时为 null） */
  code: number | null;
  stdout: string;
  stderr: string;
};

export function git(args: string[], cwd: string): GitResult {
  const res = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    // 不弹窗（凭据助手的 GUI 提示会卡住进程）
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    ok: res.status === 0,
    code: res.status,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? res.error?.message ?? "").trim(),
  };
}

/** 当前分支名（detached HEAD 时返回 "HEAD"）。 */
export function currentBranch(cwd: string): string {
  const res = git(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  return res.ok ? res.stdout : "";
}

/** 当前 HEAD 的完整 sha。 */
export function headCommit(cwd: string): string {
  const res = git(["rev-parse", "HEAD"], cwd);
  return res.ok ? res.stdout : "";
}

/**
 * 猜发布分支：本地 `main` / `master` 哪个存在就用哪个（`main` 优先）。
 *
 * 不能把发布分支硬编码成某一个（老仓库是 master，新的是 main）——
 * 猜错会让自更新在「合并到发布分支」这一步直接失败。
 * 两个都没有时回落到当前分支，让报错自己浮上来。
 */
export function detectReleaseBranch(cwd: string): string {
  for (const name of ["main", "master"]) {
    if (revParse(cwd, `refs/heads/${name}`) !== "") return name;
  }
  return currentBranch(cwd) || "main";
}

/** 工作区是否有未提交改动。 */
export function isDirty(cwd: string): boolean {
  const res = git(["status", "--porcelain"], cwd);
  return res.ok && res.stdout !== "";
}

/** 未提交改动的文件列表。 */
export function dirtyFiles(cwd: string): string[] {
  const res = git(["status", "--porcelain"], cwd);
  if (!res.ok || res.stdout === "") return [];
  return res.stdout
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter((line) => line !== "");
}

/** 两个提交之间改动的文件列表。 */
export function changedFilesSince(cwd: string, from: string): string[] {
  if (!from) return [];
  const res = git(["diff", "--name-only", `${from}..HEAD`], cwd);
  if (!res.ok || res.stdout === "") return [];
  return res.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
}

/** 取某个引用（分支 / 提交）当前的 sha。 */
export function revParse(cwd: string, ref: string): string {
  const res = git(["rev-parse", ref], cwd);
  return res.ok ? res.stdout : "";
}

/**
 * 把 `source` 分支快进合并到 `target` 分支。
 *
 * 只允许 `--ff-only`：
 * 目标分支上已经有新提交时**不做自动合并** —— 让 Amy 自己去解冲突，
 * 而不是让服务在重启前偷偷制造一个合并提交。
 */
export function mergeInto(cwd: string, target: string, source: string): GitResult {
  const checkout = git(["checkout", target], cwd);
  if (!checkout.ok) return checkout;
  return git(["merge", "--ff-only", source], cwd);
}

/**
 * 删掉已经合并进发布分支的功能分支。
 *
 * 用 `-d` 而不是 `-D`：没合并的分支 git 会自己拒绝，不会误删还没落地的改动。
 * 调用方必须在**已经离开该分支**之后调用（合并后 HEAD 在发布分支上）。
 */
export function deleteBranch(cwd: string, branch: string): GitResult {
  return git(["branch", "-d", branch], cwd);
}

/** 回滚：`checkout <branch>` + `reset --hard <commit>`。 */
export function resetTo(cwd: string, branch: string, commit: string): GitResult {
  const checkout = git(["checkout", branch], cwd);
  if (!checkout.ok) return checkout;
  return git(["reset", "--hard", commit], cwd);
}
