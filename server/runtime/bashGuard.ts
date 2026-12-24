/**
 * bash 闸门 —— **只挡不可逆的窄集合**，不做通用收口。
 *
 * 为什么要有它：
 *   bash 工具直接跑在用户真实工作机上、没有沙箱，而 cron / 派发起的回合**无人值守**。
 *   那时模型如果把 `rm -rf /`、`dd of=/dev/nvme0n1`、`git push -f origin main`
 *   发下来，没人能拦 —— 一次就够毁掉仓库或系统。
 *   selfupdate / cron / task 三个工具都各自做了自治限制，只剩 bash 全开这一层。
 *
 * 为什么只挡这么窄：
 *   闸门越宽，误杀越多；误杀会让定时任务干不成活（自主性比安全感更值钱）。
 *   所以只收「删根 / 家目录、磁盘级写入、电源、强推默认分支、脏树 reset --hard」
 *   这类**出事就无法挽回**的动作，其余一律放行。
 *
 * 为什么自治回合比交互回合严：
 *   无人值守时「询问」等于放行 —— 模型会自己往下跑。
 *   所以自治回合命中即 block，交互回合只挡零误报的那一组（删根 / 磁盘 / 电源），
 *   git 类放行（用户就在旁边，看得见，也知道自己在干什么）。
 *
 * 纯函数：`guardBash` 按语句拆分 + 正则判定，无 IO、无副作用（<5ms）。
 * 唯一要外部事实的是「工作区脏不脏」—— 由调用方探测后经 `ctx.workspaceDirty` 传入，
 * 探测本身在 `isWorktreeDirty()`，且只在 `needsWorkspaceState()` 为真时才调用。
 */
import { spawnSync } from "node:child_process";
import type { MessageSource } from "../protocol/types.ts";

export type BashGuardContext = {
  /** 本回合来源。缺省按交互回合（最宽松）处理。 */
  source?: MessageSource;
  /**
   * 工作区是否有未提交改动（`git status --porcelain` 非空）。
   * `undefined` = 没探测，`git reset --hard` 按「脏」保守处理。
   */
  workspaceDirty?: boolean;
};

export type BashGuardVerdict =
  | { decision: "allow"; rule?: undefined; reason?: undefined }
  | { decision: "block"; rule: string; reason: string };

const ALLOW: BashGuardVerdict = { decision: "allow" };

function block(rule: string, reason: string): BashGuardVerdict {
  return { decision: "block", rule, reason };
}

/** 自治回合：cron / 派发 / 分身（无人值守，命中即拦）。其余都算交互。 */
function isAutonomous(source?: MessageSource): boolean {
  return source?.kind === "cron" || source?.kind === "bot" || source?.kind === "avatar";
}

// ---------------------------------------------------------------- 解析

/**
 * 按语句拆开：`&&` `||` `;` 换行 `|` 都是边界。
 *
 * 为什么必须拆：整条命令做模式匹配会把 `cd / && rm -rf *` 当成一条「不像危险」的串，
 * 而真正的破坏发生在第二段、且目标 `*` 要结合前一段的 `cd` 才看得出含义。
 */
function splitStatements(command: string): string[] {
  return command
    .split(/\r?\n|&&|\|\||;|\|/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** 去引号的空白切词 —— `rm -rf "/"` 与 `rm -rf /` 必须等价。 */
function tokenize(input: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let open = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
        open = true;
      } else if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        cur += input[++i]!;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      open = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (open) out.push(cur);
      cur = "";
      open = false;
      continue;
    }
    cur += ch;
    open = true;
  }
  if (open) out.push(cur);
  return out;
}

/** 取可执行名（去掉 `/sbin/reboot`、`C:\Windows\shutdown.exe` 这类路径前缀）。 */
function exeName(token: string | undefined): string {
  if (!token) return "";
  const base = token.replace(/\\/g, "/").split("/").pop() ?? token;
  return base.replace(/\.exe$/i, "");
}

/**
 * 去掉包装命令（`sudo`、`env`、`nohup`、`xargs`…）和环境变量赋值。
 *
 * 不剥这一层，`sudo rm -rf /` 的可执行名就是 `sudo`，规则直接漏掉。
 */
const WRAPPERS = new Set(["sudo", "doas", "env", "command", "nohup", "exec", "time", "xargs"]);

function stripWrappers(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      i += 1;
      continue;
    }
    if (WRAPPERS.has(exeName(t).toLowerCase())) {
      i += 1;
      // `sudo -n` / `xargs -0` 这类选项
      while (i < tokens.length && tokens[i]!.startsWith("-")) i += 1;
      continue;
    }
    break;
  }
  return i > 0 ? tokens.slice(i) : tokens;
}

/** 根 / 家目录 / 盘符根 —— 这些位置上的递归删除是不可逆的。 */
function isRootPath(target: string): boolean {
  if (!target) return false;
  const t = target.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (t === "/" || t === "/*") return true;
  if (t === "~" || t === "~/" || t === "~/*") return true;
  if (/^\$(HOME|\{HOME\})(\/\*)?\/?$/.test(t)) return true;
  if (/^%(USERPROFILE|HOMEPATH)%(\/\*)?\/?$/i.test(t)) return true;
  // 盘符根：C:  C:\  C:/  C:\*  C:/*
  if (/^[A-Za-z]:(|\/|\/\*)$/.test(t)) return true;
  return false;
}

// ---------------------------------------------------------------- 硬规则（交互 + 自治都拦）

function rmRule(tokens: string[], rootCwd: boolean): BashGuardVerdict | undefined {
  if (exeName(tokens[0]) !== "rm") return undefined;
  const args = tokens.slice(1);
  const flags = args.filter((a) => a.startsWith("-"));
  const targets = args.filter((a) => !a.startsWith("-"));
  const recursive = flags.some(
    (f) => f === "--recursive" || (/^-[a-zA-Z]+$/.test(f) && /[rR]/.test(f)),
  );
  if (!recursive) return undefined;

  for (const t of targets) {
    if (isRootPath(t)) {
      return block("rm-root", `递归删除根目录或家目录：${t}（不可逆）`);
    }
  }
  // `cd / && rm -rf *` —— 目标看起来是通配符，但工作目录已经是根
  if (rootCwd) {
    for (const t of targets) {
      if (t === "*" || t === "./*" || t === "." || t === ".." || t === "../*") {
        return block("rm-root-content", `工作目录是根目录时递归删除全部内容：${t}（不可逆）`);
      }
    }
  }
  return undefined;
}

/** 块设备：写进去就是毁盘。 */
const BLOCK_DEVICE = "(?:sd|nvme|hd|disk|mmcblk|vd|xvd)";
const DD_OF_DEVICE = new RegExp(`^of=/dev/${BLOCK_DEVICE}`);
const REDIRECT_DEVICE = new RegExp(`>>?\\s*/dev/${BLOCK_DEVICE}`);

function diskRule(raw: string, tokens: string[]): BashGuardVerdict | undefined {
  const head = exeName(tokens[0]);
  const args = tokens.slice(1);

  if (/^mkfs(\.[a-z0-9]+)?$/i.test(head)) {
    return block("disk-mkfs", `格式化文件系统：${head}（不可逆）`);
  }
  if (
    head === "wipefs" &&
    args.some((a) => a === "--all" || (/^-[a-zA-Z]+$/.test(a) && a.includes("a")))
  ) {
    return block("disk-wipefs", "wipefs -a 擦除文件系统签名（不可逆）");
  }
  if (head === "dd" && args.some((a) => DD_OF_DEVICE.test(a))) {
    return block("disk-dd", "dd 直接写块设备（不可逆）");
  }
  if (REDIRECT_DEVICE.test(raw)) {
    return block("disk-redirect", "重定向写入块设备（不可逆）");
  }
  return undefined;
}

function powerRule(tokens: string[]): BashGuardVerdict | undefined {
  const head = exeName(tokens[0]).toLowerCase();
  const args = tokens.slice(1);

  if (head === "shutdown" || head === "reboot" || head === "poweroff" || head === "halt") {
    return block("power", `${head} 会关掉用户的工作机`);
  }
  if (
    head === "systemctl" &&
    args.some((a) => /^(poweroff|reboot|halt|kexec)(\.target)?$/.test(a))
  ) {
    return block("power", `systemctl ${args.join(" ")} 会关掉用户的工作机`);
  }
  if (head === "stop-computer" || head === "restart-computer") {
    return block("power", `${head} 会关掉/重启用户的工作机`);
  }
  return undefined;
}

// ---------------------------------------------------------------- git 规则（只拦自治回合）

/** 解析 `git [-C x] <sub> ...`，跳过全局选项。 */
function gitSub(tokens: string[]): { sub: string; rest: string[] } | undefined {
  if (exeName(tokens[0]) !== "git") return undefined;
  let i = 1;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (t === "-C" || t === "-c" || t === "--git-dir" || t === "--work-tree") {
      i += 2;
      continue;
    }
    if (t.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }
  if (i >= tokens.length) return undefined;
  return { sub: tokens[i]!, rest: tokens.slice(i + 1) };
}

function isForceFlag(flag: string): boolean {
  if (flag.startsWith("--")) {
    return (
      flag === "--force" ||
      flag === "--force-if-includes" ||
      flag === "--force-with-lease" ||
      flag.startsWith("--force-with-lease=")
    );
  }
  return /^-[a-zA-Z]+$/.test(flag) && flag.includes("f");
}

/** `main` / `master` / `refs/heads/main` / `HEAD:main` / `+main` 都算默认分支。 */
function isDefaultBranchRef(ref: string): boolean {
  const r = ref.replace(/^\+/, "");
  const tail = r.includes(":") ? r.slice(r.lastIndexOf(":") + 1) : r;
  const name = tail.replace(/^refs\/heads\//, "");
  return name === "main" || name === "master";
}

function gitRule(tokens: string[], ctx: BashGuardContext): BashGuardVerdict | undefined {
  const parsed = gitSub(tokens);
  if (!parsed) return undefined;
  const { sub, rest } = parsed;

  if (sub === "push") {
    if (!rest.some((t) => t.startsWith("-") && isForceFlag(t))) return undefined;
    const words = rest.filter((t) => !t.startsWith("-"));
    const refspecs = words.slice(1); // words[0] 是远端名
    if (refspecs.length === 0) {
      return block(
        "git-push-force",
        "强制推送没有指定目标分支（默认分支大概率就是 main/master，会改写远端历史）",
      );
    }
    const hit = refspecs.find(isDefaultBranchRef);
    if (hit) {
      return block("git-push-force", `强制推送默认分支 ${hit}（会改写远端历史，不可逆）`);
    }
    return undefined;
  }

  if (sub === "reset" && rest.some((t) => t === "--hard")) {
    if (ctx.workspaceDirty === false) return undefined;
    return block(
      "git-reset-hard-dirty",
      ctx.workspaceDirty
        ? "工作区有未提交改动，git reset --hard 会把它们直接丢掉"
        : "工作区状态未探测，按有未提交改动处理（git reset --hard 会丢弃改动）",
    );
  }

  if (sub === "clean") {
    const chars = new Set<string>();
    for (const t of rest) {
      if (/^-[a-zA-Z]+$/.test(t)) for (const c of t.slice(1)) chars.add(c);
    }
    if (chars.has("f") && chars.has("d") && chars.has("x")) {
      return block(
        "git-clean-fdx",
        "git clean -fdx 会删掉未跟踪与忽略的文件（.env、本地配置、构建产物全没了）",
      );
    }
  }

  return undefined;
}

// ---------------------------------------------------------------- 入口

/**
 * 判定一条 bash 命令。
 *
 * 逐语句扫描（拆语句 + 跟 `cd`），命中第一条规则就返回；
 * 全部干净才 allow。顺序无关紧要，因为规则之间不重叠。
 */
export function guardBash(command: string, ctx: BashGuardContext = {}): BashGuardVerdict {
  if (!command || typeof command !== "string") return ALLOW;
  const autonomous = isAutonomous(ctx.source);
  // 当前目录是否已被 `cd` 到根 —— 只在同一条命令内跟踪
  let rootCwd = false;

  for (const raw of splitStatements(command)) {
    const tokens = stripWrappers(tokenize(raw));
    if (tokens.length === 0) continue;

    if (exeName(tokens[0]) === "cd") {
      const targets = tokens.slice(1).filter((t) => !t.startsWith("-"));
      rootCwd = isRootPath(targets[targets.length - 1] ?? "");
      continue;
    }

    const hard = rmRule(tokens, rootCwd) ?? diskRule(raw, tokens) ?? powerRule(tokens);
    if (hard) return hard;
    if (!autonomous) continue;
    const soft = gitRule(tokens, ctx);
    if (soft) return soft;
  }

  return ALLOW;
}

/**
 * 这条命令判定时需不需要「工作区脏不脏」这个外部事实。
 *
 * 只对 `git reset --hard` 为真 —— 别的规则都不看工作区，
 * 免得每条 bash 都白跑一次 `git status`（那是几十毫秒的 IO）。
 */
export function needsWorkspaceState(command: string): boolean {
  if (!command || typeof command !== "string") return false;
  for (const raw of splitStatements(command)) {
    const parsed = gitSub(stripWrappers(tokenize(raw)));
    if (parsed?.sub === "reset" && parsed.rest.includes("--hard")) return true;
  }
  return false;
}

/**
 * 探测工作区是否有未提交改动。
 *
 * 失败（不是仓库 / git 不存在 / 超时）返回 `undefined` = 未知，
 * 交给 `guardBash` 按保守方向处理 —— 宁可拦一次也不需要静默放行。
 */
export function isWorktreeDirty(cwd: string): boolean | undefined {
  try {
    const res = spawnSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 2000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    if (res.error || res.status !== 0) return undefined;
    return (res.stdout ?? "").trim().length > 0;
  } catch {
    return undefined;
  }
}
