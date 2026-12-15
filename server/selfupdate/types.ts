/**
 * 自更新（自我改进）相关类型。
 *
 * 落盘结构用 snake_case（对齐项目约定：落盘字段 snake_case，对外协议 camelCase）。
 * 这些文件在 `~/.amicrew/state/` 下 —— **不在仓库里**：
 * 回滚要 `git reset --hard`，仓库里的文件会被一起回滚掉，
 * 放在仓库外才活得下来。
 */

/** 闸门的一步（一条验证命令）。 */
export type GateStep = {
  /** 步骤名（展示用） */
  name: string;
  /** 实际执行的命令 */
  command: string;
  /** 通过与否 */
  ok: boolean;
  /** 退出码（被信号杀死时为 null） */
  exit_code: number | null;
  /** 耗时（毫秒） */
  duration_ms: number;
  /** 失败时的输出尾部（成功时为空串） */
  output: string;
};

/** 闸门整体结果。 */
export type GateResult = {
  ok: boolean;
  steps: GateStep[];
  duration_ms: number;
  /** 第一个失败的步骤名 */
  failed_step?: string;
};

/** 待生效的重启请求 —— 写在 `~/.amicrew/state/pending-restart.json`。 */
export type PendingRestart = {
  /** 请求种类：restart=正常重启；rollback=自愈回滚后的告知 */
  kind: "restart" | "rollback";
  /** 请求时刻（毫秒） */
  requested_at: number;
  /** 发起请求的 Bot（必须是主 bot） */
  bot_id: string;
  /** 改动原因（Amy 自己写的） */
  reason: string;
  /** 改动所在分支 */
  branch: string;
  /** 合并到的发布分支（未合并时与 branch 相同） */
  release_branch: string;
  /** 重启后运行的提交 */
  commit: string;
  /** 相对上一个可用版本的改动文件 */
  changed_files: string[];
  /** 验证结果摘要 */
  gate: GateResult;
  /** 留给 Amy 重启后继续说的话 */
  note?: string;
};

/** 连续启动失败计数 —— 写在 `~/.amicrew/state/restart-attempts.json`。 */
export type RestartAttempts = {
  count: number;
  updated_at: number;
  last_error?: string;
};

/** 上一个可用版本 —— 写在 `~/.amicrew/state/last-good-commit.json`。 */
export type GoodCommit = {
  branch: string;
  commit: string;
  recorded_at: number;
};
