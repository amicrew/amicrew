/**
 * 自更新服务 —— 「改代码 → 验证 → 重启 → 知道自己重启过」的闭环。
 *
 * 约束、进程模型、闸门、回滚熔断、权限边界 —— 本文件是它们的实现。
 *
 * 三件事，按顺序：
 *
 *   ① **请求重启**（`requestRestart`，由 `amicrew_selfupdate` 工具触发）
 *      只允许**主 bot**；改动必须在独立分支上；
 *      先跑验证闸门，全绿才继续；然后合并到发布分支、写重启请求、优雅退出（退出码 75）。
 *
 *   ② **启动后处理**（`onBoot`）
 *      读重启请求 → 投一条通知进 bot 的会话（Amy 于是知道自己重启过）；
 *      连续启动失败达阈值 → 自动回滚到上一个可用版本，再重启一次。
 *
 *   ③ **记录可用版本**（`onBoot` 里的延时任务）
 *      进程活过启动宽限期 → 当前代码记为「可用版本」，作为回滚目标。
 *
 * 为什么退出码是 75（EX_TEMPFAIL）：**supervisor 靠它区分「有意重启」与「崩了」**。
 * 75 → 清零失败计数、重新拉起；其他退出码 → 计数 +1。
 */
import { PRIMARY_BOT_ID } from "../bots/registry.ts";
import type { BotRegistry } from "../bots/registry.ts";
import { now } from "../protocol/ids.ts";
import { runGate, type GateOptions } from "./gate.ts";
import {
  changedFilesSince,
  currentBranch,
  deleteBranch,
  detectReleaseBranch,
  dirtyFiles,
  headCommit,
  isDirty,
  mergeInto,
  resetTo,
  revParse,
} from "./git.ts";
import { repoRoot } from "./repo.ts";
import { paths } from "../paths.ts";
import { appDirOf, installNpm, isNpmInstall, packageVersion, type InstallResult } from "./npm.ts";
import {
  clearPendingRestart,
  readAttempts,
  readGoodCommit,
  readPendingRestart,
  resetAttempts,
  writeGoodCommit,
  writePendingRestart,
} from "./store.ts";
import type { GateResult, PendingRestart } from "./types.ts";

/** 有意重启的退出码（EX_TEMPFAIL）。supervisor 靠它区分重启与崩溃。 */
export const RESTART_EXIT_CODE = 75;

/** 连续启动失败多少次就回滚（用户拍板：2 次）。 */
export const ROLLBACK_THRESHOLD = 2;

/** 启动宽限期：活过这么久才算「这版代码是好的」。 */
export const BOOT_GRACE_MS = 8_000;

/** 投通知前等一会儿 —— 让飞书长连接连上，否则投递会失败。 */
export const NOTICE_DELAY_MS = 3_000;

/** 回合结束后再等一会儿 —— 让回合结果投递到飞书（投递是异步的，没被 await）。 */
export const SHUTDOWN_GRACE_MS = 1_500;

/**
 * 是否允许在「没有 supervisor 托管」时重启。
 *
 * 没有 supervisor 时退出码 75 = **服务永久下线**（没人拉起它）——
 * 所以默认拒绝。要在开发环境手动玩，用 AMICREW_ALLOW_UNSUPERVISED_RESTART=1 放行。
 */
export function isSupervised(): boolean {
  return process.env.AMICREW_SUPERVISED === "1";
}

export type SelfUpdateServiceOptions = {
  bots: BotRegistry;
  /** 仓库根（默认按模块位置反推） */
  cwd?: string;
  /** 发布分支（缺省自动识别 main / master，可用 AMICREW_RELEASE_BRANCH 覆盖） */
  releaseBranch?: string;
  /** 跑验证闸门（测试注入假实现） */
  gate?: (opts: GateOptions) => Promise<GateResult>;
  /** 等某个 Bot 的当前回合结束（退出前用） */
  waitIdle?: (botId: string) => Promise<void>;
  /** 触发进程退出（index.ts 注入：优雅关闭 → exit(code)） */
  requestShutdown?: (code: number) => void;
  /** 回合结束后到退出之间的等待（毫秒，测试用 0 跳过） */
  shutdownGraceMs?: number;
  /** 启动宽限期（毫秒，测试用小的） */
  bootGraceMs?: number;
  /** 把通知投进某个 Bot 的会话（启动后注入通知用） */
  deliverNotice?: (botId: string, text: string) => Promise<void> | void;
  /** npm 安装器（测试注入假实现） */
  npmInstaller?: (appDir: string, spec: string) => Promise<InstallResult>;
  log?: (level: "info" | "warn" | "error", message: string) => void;
};

export type RestartRequest = {
  /** 发起方 Bot（必须是主 bot） */
  botId: string;
  /** 改动原因 */
  reason: string;
  /** 改动所在分支（默认当前分支） */
  branch?: string;
  /** 是否合并到发布分支（默认 true） */
  merge?: boolean;
  /** 重启后留给 Amy 继续说的话 */
  note?: string;
};

export type RestartResult = {
  ok: boolean;
  error?: string;
  /** 验证结果（跑了才有） */
  gate?: GateResult;
  /** 分支 / 提交 / 改动文件（成功才有） */
  branch?: string;
  commit?: string;
  changedFiles?: string[];
  /** 是否已排期重启 */
  scheduled?: boolean;
};

export type BootOutcome = {
  /** normal=普通启动；notified=重启后已投通知；rollback=已回滚待重启；stuck=回滚不了，需要人工 */
  action: "normal" | "notified" | "rollback" | "stuck";
  detail?: string;
};

export type SelfUpdateStatus = {
  repo: string;
  releaseBranch: string;
  branch: string;
  commit: string;
  dirty: boolean;
  dirtyFiles: string[];
  pendingRestart: boolean;
  attempts: number;
  goodCommit?: { branch: string; commit: string };
};

export class SelfUpdateService {
  #bots: BotRegistry;
  #cwd: string;
  #releaseBranch: string;
  #gate: (opts: GateOptions) => Promise<GateResult>;
  #waitIdle: ((botId: string) => Promise<void>) | undefined;
  #requestShutdown: ((code: number) => void) | undefined;
  #shutdownGraceMs: number;
  #deliverNotice: ((botId: string, text: string) => Promise<void> | void) | undefined;
  #log: (level: "info" | "warn" | "error", message: string) => void;
  /** 状态目录：构造时定下（定时器回调里再惰性读 paths 会读到别的 AMICREW_HOME）。 */
  #stateDir: string;
  #bootGraceMs: number;
  /**
   * npm 安装形态（`npx amicrew` 装到 `~/.amicrew/app`）：没有 .git，
   * 升级走 `npm install amicrew@latest` 而不是 git 分支。
   * 构造时定下 —— 运行中再检测会随文件状态漂移。
   */
  #npm: boolean;
  #installNpm: (appDir: string, spec: string) => Promise<InstallResult>;

  constructor(opts: SelfUpdateServiceOptions) {
    this.#bots = opts.bots;
    this.#cwd = opts.cwd ?? repoRoot();
    // 发布分支：显式传入 > 环境变量 > 自动识别（main / master）。
    // 不自动识别的话，仓库默认分支叫 main 时自更新会在合并那一步永远失败。
    this.#releaseBranch =
      opts.releaseBranch ??
      process.env.AMICREW_RELEASE_BRANCH?.trim() ??
      detectReleaseBranch(this.#cwd);
    this.#gate = opts.gate ?? runGate;
    this.#waitIdle = opts.waitIdle;
    this.#requestShutdown = opts.requestShutdown;
    this.#shutdownGraceMs = opts.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
    this.#bootGraceMs = opts.bootGraceMs ?? BOOT_GRACE_MS;
    this.#deliverNotice = opts.deliverNotice;
    this.#log = opts.log ?? (() => {});
    this.#stateDir = paths.stateDir;
    this.#npm = isNpmInstall(this.#cwd);
    this.#installNpm = opts.npmInstaller ?? installNpm;
  }

  /** 是否是 npm 安装形态（npx）。 */
  get npmMode(): boolean {
    return this.#npm;
  }

  get cwd(): string {
    return this.#cwd;
  }

  get releaseBranch(): string {
    return this.#releaseBranch;
  }

  // ── ① 请求重启 ────────────────────────────────────────────────────────

  /**
   * 请求重启（改代码 → 验证 → 合并 → 写请求 → 退出）。
   *
   * 失败**不重启、不计熔断** —— 闸门没过是 Amy 自己能修的。
   */
  async requestRestart(req: RestartRequest): Promise<RestartResult> {
    // 只有主 bot 能重启（工具层已过滤一遍，这里再校验一次 —— 进程层兜底）
    let isPrimary = false;
    try {
      isPrimary = this.#bots.get(req.botId).isPrimary;
    } catch {
      return { ok: false, error: `Bot 不存在：${req.botId}` };
    }
    if (!isPrimary) {
      return { ok: false, error: "只有主 bot 可以触发自更新（重启会中断所有会话）" };
    }
    if (!req.reason || req.reason.trim() === "") {
      return { ok: false, error: "必须说明改动原因（reason）" };
    }
    // 没有 supervisor 托管 → 退出后没人拉起 → 服务永久下线
    if (!isSupervised() && process.env.AMICREW_ALLOW_UNSUPERVISED_RESTART !== "1") {
      return {
        ok: false,
        error:
          "当前进程不是由 supervisor 托管，重启后不会自动拉起（服务会永久下线）。" +
          "请改用 `npm run supervisor` 启动，或设 AMICREW_ALLOW_UNSUPERVISED_RESTART=1 强制放行。",
      };
    }

    // npm 安装形态：没有 git 仓库，走 npm 通道（装最新版 → 重启）
    if (this.#npm) return this.#requestNpmUpdate(req);

    const branch = req.branch?.trim() || currentBranch(this.#cwd);
    if (!branch) {
      return { ok: false, error: "拿不到当前分支（不是 git 仓库？）" };
    }
    const merge = req.merge !== false;

    // 改动必须另起分支：直接在发布分支上改，等于没有回滚点
    if (merge && branch === this.#releaseBranch) {
      return {
        ok: false,
        error: `改动必须在独立分支上（当前在发布分支 ${this.#releaseBranch}）—— 先切一个分支再改`,
      };
    }

    // 工作区脏 = 有没提交的改动 → 重启后跑的不是你改的那份代码
    if (isDirty(this.#cwd)) {
      return {
        ok: false,
        error: `工作区还有未提交的改动，先提交再重启：${dirtyFiles(this.#cwd).join(", ")}`,
      };
    }

    // 闸门：全绿才允许重启
    this.#log("info", `[selfupdate] 开始验证（${branch}）…`);
    const gate = await this.#gate({ cwd: this.#cwd });
    if (!gate.ok) {
      const failed = gate.steps.find((s) => !s.ok);
      this.#log("error", `[selfupdate] 验证未通过：${gate.failed_step ?? "未知"}`);
      return {
        ok: false,
        gate,
        error: `验证未通过：${gate.failed_step ?? "未知步骤"}\n${failed?.output ?? ""}`.trim(),
      };
    }
    this.#log(
      "info",
      `[selfupdate] 验证通过（${gate.steps.length} 步，${(gate.duration_ms / 1000).toFixed(1)}s）`,
    );

    // 合并到发布分支（只允许快进；冲突让 Amy 自己去解）
    let releaseBranch = branch;
    let commit = headCommit(this.#cwd);
    if (merge) {
      // 改动清单要相对**发布分支合并前**的那一版算 ——
      // 快进合并后 HEAD 没变，拿功能分支的 sha 去 diff 会得到空清单。
      const releaseBefore = revParse(this.#cwd, this.#releaseBranch);
      const merged = mergeInto(this.#cwd, this.#releaseBranch, branch);
      if (!merged.ok) {
        return {
          ok: false,
          gate,
          error: `合并到 ${this.#releaseBranch} 失败（可能需要手动解冲突）：${merged.stderr || merged.stdout}`,
        };
      }
      releaseBranch = this.#releaseBranch;
      commit = headCommit(this.#cwd);
      // 合并完顺手删掉功能分支 —— 不然每次自更新都留一个分支，越攒越多。
      // 删不掉不影响重启（分支留着不碍事，代码已经在发布分支上了）。
      const deleted = deleteBranch(this.#cwd, branch);
      this.#log(
        deleted.ok ? "info" : "warn",
        deleted.ok
          ? `[selfupdate] 已删除已合并分支 ${branch}`
          : `[selfupdate] 分支 ${branch} 未删除（可手动删）：${deleted.stderr || deleted.stdout}`,
      );
      const changed = changedFilesSince(this.#cwd, releaseBefore);
      this.#log("info", `[selfupdate] 已合并到 ${releaseBranch}（${commit.slice(0, 7)}）`);
      const pending = this.#buildPending(req, branch, releaseBranch, commit, changed, gate);
      writePendingRestart(pending);
      this.#scheduleExit(req.botId);
      return { ok: true, gate, branch: releaseBranch, commit, changedFiles: changed, scheduled: true };
    }

    const changed = changedFilesSince(this.#cwd, readGoodCommit()?.commit ?? "");
    const pending = this.#buildPending(req, branch, releaseBranch, commit, changed, gate);
    writePendingRestart(pending);
    this.#scheduleExit(req.botId);
    return { ok: true, gate, branch, commit, changedFiles: changed, scheduled: true };
  }

  /**
   * npm 通道的自更新：把 `amicrew@latest` 装进 appDir → 写重启请求 → 排期退出。
   *
   * 没有「验证闸门」也没有「分支」—— npm 上的版本是已经发布出去的成品，
   * 验证在发布前做；装坏了靠下一次启动的连续失败计数自愈回滚（见 `#rollback`）。
   */
  async #requestNpmUpdate(req: RestartRequest): Promise<RestartResult> {
    const from = packageVersion(this.#cwd);
    const appDir = appDirOf(this.#cwd);
    this.#log("info", `[selfupdate] npm 更新：${from} → amicrew@latest（${appDir}）…`);
    const res = await this.#installNpm(appDir, "amicrew@latest");
    if (!res.ok) {
      return {
        ok: false,
        error: `npm 安装失败（amicrew@latest）：${res.output.slice(-2000)}`,
      };
    }
    const to = res.version ?? "";
    if (to === from) {
      return { ok: true, commit: to, branch: "npm", changedFiles: [], scheduled: false };
    }
    this.#log("info", `[selfupdate] 已安装 amicrew ${to}（当前 ${from}），准备重启`);
    const pending = this.#buildPending(req, "npm", "npm", to, [], {
      ok: true,
      steps: [],
      duration_ms: 0,
    });
    writePendingRestart(pending);
    this.#scheduleExit(req.botId);
    return { ok: true, branch: "npm", commit: to, changedFiles: [], scheduled: true };
  }

  #buildPending(
    req: RestartRequest,
    branch: string,
    releaseBranch: string,
    commit: string,
    changed: string[],
    gate: GateResult,
  ): PendingRestart {
    return {
      kind: "restart",
      requested_at: now(),
      bot_id: req.botId,
      reason: req.reason.trim(),
      branch,
      release_branch: releaseBranch,
      commit,
      changed_files: changed,
      gate,
      ...(req.note && req.note.trim() !== "" ? { note: req.note.trim() } : {}),
    };
  }

  /**
   * 排期退出。
   *
   * **不能 await**：等回合结束这件事本身就跑在回合里（工具调用），
   * 直接等会死锁 —— 回合要等工具返回，工具要等回合结束。
   * 所以这里丢后台跑，工具立刻返回，模型把「要重启了」说出来，
   * 回合结束后再退。
   */
  #scheduleExit(botId: string): void {
    void (async () => {
      try {
        if (this.#waitIdle) await this.#waitIdle(botId);
      } catch {
        /* ignore */
      }
      await sleep(this.#shutdownGraceMs);
      this.#log("info", `[selfupdate] 回合已结束，退出进程（code=${RESTART_EXIT_CODE}）`);
      this.#requestShutdown?.(RESTART_EXIT_CODE);
    })();
  }

  // ── ② 启动后处理 ──────────────────────────────────────────────────────

  /**
   * 启动后处理：回滚判定 → 投通知 → 记可用版本。
   */
  async onBoot(): Promise<BootOutcome> {
    const attempts = readAttempts();
    if (attempts.count >= ROLLBACK_THRESHOLD) {
      return this.#rollback(attempts.count);
    }

    const pending = readPendingRestart();
    if (pending) {
      clearPendingRestart();
      this.#log(
        "info",
        `[selfupdate] 检测到重启请求（${pending.reason}）→ 通知 ${pending.bot_id}`,
      );
      this.#scheduleNotice(pending);
      this.#scheduleGoodCommitRecord();
      return { action: "notified" };
    }

    this.#scheduleGoodCommitRecord();
    return { action: "normal" };
  }

  /** 连续启动失败 → 回滚到上一个可用版本。 */
  async #rollback(count: number): Promise<BootOutcome> {
    const good = readGoodCommit();
    if (!good) {
      this.#log(
        "error",
        `[selfupdate] 连续 ${count} 次启动失败，且没有可用版本可回滚 —— 需要人工介入`,
      );
      return { action: "stuck", detail: "没有可回滚的版本" };
    }
    const res = this.#npm
      ? await this.#rollbackNpm(good.commit)
      : resetTo(this.#cwd, good.branch, good.commit);
    if (!res.ok) {
      this.#log("error", `[selfupdate] 回滚失败：${res.stderr || res.stdout}`);
      return { action: "stuck", detail: res.stderr || res.stdout };
    }
    const label = versionLabel(good.branch, good.commit);
    this.#log("warn", `[selfupdate] 已回滚到 ${label}`);

    // 写一份回滚通知 —— 回滚后的下一个进程会把它投给用户
    writePendingRestart({
      kind: "rollback",
      requested_at: now(),
      bot_id: PRIMARY_BOT_ID,
      reason: `自愈回滚：连续 ${count} 次启动失败`,
      branch: good.branch,
      release_branch: good.branch,
      commit: good.commit,
      changed_files: [],
      gate: { ok: false, steps: [], duration_ms: 0, failed_step: "启动自检" },
      note: `已自动回滚到上一个可用版本（${label}）。请人工复查这次改动。`,
    });
    resetAttempts();

    // 退出 → supervisor 重新拉起（这次跑的是回滚后的代码）
    setTimeout(() => this.#requestShutdown?.(RESTART_EXIT_CODE), 200);
    return { action: "rollback", detail: label };
  }

  /** npm 形态的回滚：装回上一个可用版本号（`resetTo` 的 npm 等价物）。 */
  async #rollbackNpm(version: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    if (!version) return { ok: false, stdout: "", stderr: "回滚目标缺版本号" };
    const res = await this.#installNpm(appDirOf(this.#cwd), `amicrew@${version}`);
    return { ok: res.ok, stdout: res.output, stderr: res.output };
  }

  /** 投通知（延后一点，等飞书长连接连上）。 */
  #scheduleNotice(pending: PendingRestart): void {
    const text = this.buildNotice(pending);
    setTimeout(() => {
      void Promise.resolve(this.#deliverNotice?.(pending.bot_id, text)).catch((err) => {
        this.#log("error", `[selfupdate] 重启通知投递失败：${errText(err)}`);
      });
    }, NOTICE_DELAY_MS);
  }

  /** 进程活过宽限期 → 当前代码记为「可用版本」（回滚目标）。 */
  #scheduleGoodCommitRecord(): void {
    setTimeout(() => {
      if (this.#npm) {
        const version = packageVersion(this.#cwd);
        if (!version) return;
        writeGoodCommit({ branch: "npm", commit: version, recorded_at: now() }, this.#stateDir);
        this.#log("info", `[selfupdate] 已记录可用版本 npm@${version}`);
        return;
      }
      const branch = currentBranch(this.#cwd);
      const commit = headCommit(this.#cwd);
      if (!branch || !commit) return;
      writeGoodCommit({ branch, commit, recorded_at: now() }, this.#stateDir);
      this.#log("info", `[selfupdate] 已记录可用版本 ${branch}@${commit.slice(0, 7)}`);
    }, this.#bootGraceMs);
  }

  /** 生成投给 Amy 的通知正文。 */
  buildNotice(pending: PendingRestart): string {
    const lines: string[] = [];
    if (pending.kind === "rollback") {
      lines.push("【系统通知】服务刚刚完成了自愈回滚。");
      lines.push(`原因：${pending.reason}`);
      lines.push(`当前版本：${versionLabel(pending.release_branch, pending.commit)}`);
    } else {
      lines.push("【系统通知】服务刚刚完成了一次重启。");
      lines.push(`改动原因：${pending.reason}`);
      lines.push(`当前版本：${versionLabel(pending.release_branch, pending.commit)}`);
      if (pending.changed_files.length > 0) {
        lines.push(`改动文件（${pending.changed_files.length}）：${pending.changed_files.join("、")}`);
      }
      const steps = pending.gate.steps
        .map((s) => `${s.name} ${s.ok ? "✅" : "❌"}（${(s.duration_ms / 1000).toFixed(1)}s）`)
        .join(" / ");
      if (steps) lines.push(`重启前验证：${steps}`);
    }
    if (pending.note) lines.push(pending.note);
    lines.push("请据此向用户汇报（不要复述本通知的格式）。");
    return lines.join("\n");
  }

  // ── 状态查询 ──────────────────────────────────────────────────────────

  /** 当前自更新相关状态（给工具的 status 动作用）。 */
  status(): SelfUpdateStatus {
    const good = readGoodCommit();
    if (this.#npm) {
      const good = readGoodCommit();
      const version = packageVersion(this.#cwd);
      return {
        repo: this.#cwd,
        releaseBranch: "npm",
        branch: "npm",
        commit: version,
        dirty: false,
        dirtyFiles: [],
        pendingRestart: readPendingRestart() !== undefined,
        attempts: readAttempts().count,
        ...(good ? { goodCommit: { branch: good.branch, commit: good.commit } } : {}),
      };
    }
    return {
      repo: this.#cwd,
      releaseBranch: this.#releaseBranch,
      branch: currentBranch(this.#cwd),
      commit: headCommit(this.#cwd),
      dirty: isDirty(this.#cwd),
      dirtyFiles: dirtyFiles(this.#cwd),
      pendingRestart: readPendingRestart() !== undefined,
      attempts: readAttempts().count,
      ...(good ? { goodCommit: { branch: good.branch, commit: good.commit } } : {}),
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 版本展示：npm 形态没有 commit，只有版本号。 */
function versionLabel(branch: string, commit: string): string {
  return branch === "npm" ? `amicrew ${commit}` : `${branch} @ ${commit.slice(0, 7)}`;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
