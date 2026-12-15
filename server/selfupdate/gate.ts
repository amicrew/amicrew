/**
 * 验证闸门 —— 重启前必须跑的那套检查。
 *
 * 存在的理由：**自我改进 + 没有验证 = 自我破坏**。
 * Leo 改完代码直接重启，改坏了就是「服务起不来 → 反复重启」的死循环。
 * 所以重启前先跑一遍能自动判断对错的检查，全绿才允许重启。
 *
 * 四步（缺一不可）：
 *   ① 单元测试        —— 行为有没有改坏
 *   ② 服务端类型检查  —— TS 编译不过 = 起不来
 *   ③ 前端类型检查    —— 改的是 web/ 时兜底
 *   ④ 前端构建        —— **改了前端不 build，重启后端毫无变化**（http.ts 托管的是 web/dist）
 *
 * 失败**不重启、不计熔断**（熔断只算「重启后起不来」）——
 * 闸门失败是 Leo 自己能修的，不该惊动回滚机制。
 */
import { spawn } from "node:child_process";
import type { GateResult, GateStep } from "./types.ts";

export type GateStepSpec = {
  /** 步骤名（展示用） */
  name: string;
  /** 可执行文件 */
  command: string;
  /** 参数 */
  args: string[];
};

/** 默认闸门步骤。 */
export const DEFAULT_GATE_STEPS: readonly GateStepSpec[] = [
  { name: "单元测试", command: "npm", args: ["test"] },
  { name: "服务端类型检查", command: "npx", args: ["tsc", "--noEmit", "-p", "tsconfig.json"] },
  { name: "前端类型检查", command: "npm", args: ["run", "web:typecheck"] },
  { name: "前端构建", command: "npm", args: ["run", "web:build"] },
];

/** 单步超时（毫秒）—— 超时按失败算。 */
export const DEFAULT_STEP_TIMEOUT_MS = 5 * 60_000;

/** 失败时保留的输出尾部长度。 */
const OUTPUT_TAIL = 4000;

const IS_WINDOWS = process.platform === "win32";

export type GateOptions = {
  /** 仓库根（命令在这里跑） */
  cwd: string;
  /** 自定义步骤（测试用） */
  steps?: readonly GateStepSpec[];
  /** 单步超时 */
  timeoutMs?: number;
};

/**
 * 跑完整套闸门。
 *
 * **不短路**：每一步都跑完 —— 一次把问题全报出来，
 * 免得 Leo 修一个跑一次。
 */
export async function runGate(opts: GateOptions): Promise<GateResult> {
  const steps = opts.steps ?? DEFAULT_GATE_STEPS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const started = Date.now();

  const results: GateStep[] = [];
  for (const spec of steps) {
    results.push(await runStep(spec, opts.cwd, timeoutMs));
  }

  const failed = results.find((s) => !s.ok);
  return {
    ok: failed === undefined,
    steps: results,
    duration_ms: Date.now() - started,
    ...(failed ? { failed_step: failed.name } : {}),
  };
}

/** 跑一步。 */
function runStep(spec: GateStepSpec, cwd: string, timeoutMs: number): Promise<GateStep> {
  return new Promise((resolve) => {
    const started = Date.now();
    // Windows 上 npm / npx 是 .cmd，**必须**经 shell 执行；
    // 但 `shell:true` + args 数组会触发 Node 的弃用警告（参数只拼接不转义）。
    // 所以 Windows 下拼成一条命令字符串（参数全是代码里的常量，无注入面），
    // 非 Windows 保持参数数组。
    const child = IS_WINDOWS
      ? spawn([spec.command, ...spec.args].join(" "), {
          cwd,
          shell: true,
          windowsHide: true,
          env: { ...process.env, CI: "1", NO_COLOR: "1" },
        })
      : spawn(spec.command, spec.args, {
          cwd,
          windowsHide: true,
          env: { ...process.env, CI: "1", NO_COLOR: "1" },
        });

    let output = "";
    let timedOut = false;
    const collect = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > 40_000) output = output.slice(-20_000);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        name: spec.name,
        command: `${spec.command} ${spec.args.join(" ")}`,
        ok: false,
        exit_code: null,
        duration_ms: Date.now() - started,
        output: `无法启动命令：${err instanceof Error ? err.message : String(err)}`,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const ok = !timedOut && code === 0;
      resolve({
        name: spec.name,
        command: `${spec.command} ${spec.args.join(" ")}`,
        ok,
        exit_code: code,
        duration_ms: Date.now() - started,
        output: ok ? "" : tail(output, timedOut ? `（超时 ${timeoutMs}ms）\n${output}` : output),
      });
    });
  });
}

/** 取输出尾部。 */
function tail(text: string, extra?: string): string {
  const body = extra ?? text;
  return body.length > OUTPUT_TAIL ? `…（已截断）\n${body.slice(-OUTPUT_TAIL)}` : body;
}

/**
 * 杀整个进程树。
 *
 * Windows 上 `child.kill()` 只杀 shell，npm 那个孙子还活着（会锁住 node_modules）；
 * 用 taskkill /T 一次带走整棵。
 */
function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (IS_WINDOWS) {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
}
