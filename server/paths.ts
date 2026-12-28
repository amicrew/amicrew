/**
 * 路径布局：~/.amicrew（pi 的 agentDir）。
 *
 * 测试用 AMICREW_HOME 覆盖，避免污染真实配置目录。
 *   AMICREW_HOME=/tmp/amicrew-test node server/index.ts serve
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

/**
 * agentDir 根目录。
 *
 * 惰性读取 `AMICREW_HOME`（而非模块加载时缓存），便于测试在运行时切换到临时目录。
 */
export function agentDir(): string {
  const override = process.env.AMICREW_HOME;
  return override ? path.resolve(override) : path.join(os.homedir(), ".amicrew");
}

export const paths = {
  /** agentDir 根 */
  get root(): string {
    return agentDir();
  },
  /** pi 原生配置根 */
  get authFile(): string {
    return path.join(agentDir(), "auth.json");
  },
  get modelsFile(): string {
    return path.join(agentDir(), "models.json");
  },
  /** pi 写入的「已启用模型」存储（FileModelsStore） */
  get modelsStoreFile(): string {
    return path.join(agentDir(), "models-store.json");
  },
  get settingsFile(): string {
    return path.join(agentDir(), "settings.json");
  },
  /** 联网搜索配置（服务商 / key / baseUrl；0600，key 不入日志）。 */
  get websearchFile(): string {
    return path.join(agentDir(), "websearch.json");
  },
  get mcpFile(): string {
    return path.join(agentDir(), "mcp.json");
  },
  /** 进程环境变量的补丁文件（给 MCP 的 `${VAR}` 用，见 agentEnv.ts） */
  get envFile(): string {
    return path.join(agentDir(), "env.json");
  },
  /** 全局技能 */
  get globalSkillsDir(): string {
    return path.join(agentDir(), "skills");
  },
  get userProfileFile(): string {
    return path.join(agentDir(), "USER.md");
  },
  /**
   * 全局系统提示词（GLOBAL.md）。
   *
   * 命名说明：**不能**叫 `SYSTEM.md` —— pi 原生把 `<agentDir>/SYSTEM.md` 当作
   * *custom system prompt*（`resource-loader.js` 的 `discoverSystemPromptFile`），
   * 它会**整体顶掉** pi 默认的 preamble / tools / rules / docs 四段。
   * amicrew 之前又把它当 `global_prompt` 段注入一次 → 同一份内容进两遍，
   * 且 pi 原生提示词整段消失。
   *
   * `GLOBAL.md` / `USER.md` / 单数 `AGENT.md` 都不与 pi 原生机制冲突。
   */
  get globalPromptFile(): string {
    return path.join(agentDir(), "GLOBAL.md");
  },
  /**
   * Bot 级提示词（bots/<botId>/AGENT.md）。
   *
   * 用单数 `AGENT.md`：pi 原生只认复数 `AGENTS.md`，单数可避免被原生重复加载。
   */
  botPromptFile(botId: string): string {
    return path.join(this.botDir(botId), "AGENT.md");
  },
  /**
   * Bot 长期记忆（`bots/<botId>/MEMORY.md`）。
   *
   * 与 `AGENT.md` 同级：一个存人格（用户维护），一个存记忆（跨天自动整理）。
   * 两区格式与预算见 memory/store.ts。
   */
  botMemoryFile(botId: string): string {
    return path.join(this.botDir(botId), "MEMORY.md");
  },
  /** 记忆状态（提取游标 `lastExtractDate` / 上次复盘结果）。 */
  botMemoryStateFile(botId: string): string {
    return path.join(this.botDir(botId), "memory-state.json");
  },
  /** 记忆备份目录（每次写入前的旧快照，保留 7 天 / ≤60 份）。 */
  botMemoryBackupDir(botId: string): string {
    return path.join(this.botDir(botId), "memory-backup");
  },
  /**
   * 任务列表（bots/<botId>/tasks.json）。
   *
   * 与 `cron.json` 分文件：定时任务是「几点干什么」的闹钟，任务是「要干什么」的清单 ——
   * 前者是调度配置，后者是有生命周期的实体（提案 / 审批 / 执行 / 完成）。
   * 混在一起的话，任务的状态流转会污染调度器的读写热点。
   *
   * 运行时状态（静默锚点、runner 停用原因）也存在这个文件里 —— 见 `tasks/store.ts`。
   */
  botTasksFile(botId: string): string {
    return path.join(this.botDir(botId), "tasks.json");
  },
  /** 所有 Bot */
  get botsDir(): string {
    return path.join(agentDir(), "bots");
  },
  botDir(botId: string): string {
    return path.join(agentDir(), "bots", botId);
  },
  /**
   * Bot 的默认工作目录（`bots/<botId>/workspace`）。
   *
   * 新建 Bot 不该把用户家目录当工作区 —— 每个 Bot 的东西收在自己的目录下，
   * 右侧文件树也只看到自己的地盘。目录名保持小写 `bots`：Windows 不分大小写，
   * 但 Linux / macOS 分 —— 改成 `Bots` 会让已有安装的数据看起来全丢。
   */
  botWorkspaceDir(botId: string): string {
    return path.join(this.botDir(botId), "workspace");
  },
  /** Bot 配置 */
  botConfigFile(botId: string): string {
    return path.join(agentDir(), "bots", botId, "bot.json");
  },
  /**
   * Bot 专属 MCP 配置（bots/<botId>/mcp.json）。
   *
   * 全局那份由 pi 原生读；这份是 amicrew 的**约定**，由 `McpService.createLoader`
   * 在 `session_start` 时合并进该会话的配置里（pi 的 `loadConfig` 钩子让我们
   * 完全控制「连哪些 server」），所以 pi 不需要知道这个文件存在。
   *
   * 为什么不让 Bot 级写回全局文件：写全局 = 影响所有 Bot，且卸载会连带删掉
   * 别人在用的条目。分文件才能做到「装给这个 Bot 自己用」。
   */
  botMcpFile(botId: string): string {
    return path.join(this.botDir(botId), "mcp.json");
  },
  /** 渠道凭证（0600）：每个平台一个文件，`bots/<botId>/<platform>.json`。 */
  channelConfigFile(botId: string, platform: string): string {
    return path.join(agentDir(), "bots", botId, `${platform}.json`);
  },
  /** 飞书凭证（0600）—— 旧路径，保留给还在用扁平接口的调用方。 */
  feishuConfigFile(botId: string): string {
    return this.channelConfigFile(botId, "feishu");
  },
  /** 定时任务配置（按 Bot 存） */
  cronConfigFile(botId: string): string {
    return path.join(agentDir(), "bots", botId, "cron.json");
  },
  /** 定时任务执行记录（append-only JSONL） */
  cronRunsFile(botId: string): string {
    return path.join(agentDir(), "bots", botId, "cron_runs.jsonl");
  },
  /**
   * Bot 派发记录（append-only JSONL）。
   *
   * 按**发起方** bot 存 —— 派发是主 bot 的行为，记录只对主 bot 有意义。
   */
  botDispatchesFile(botId: string): string {
    return path.join(agentDir(), "bots", botId, "bot_dispatches.jsonl");
  },
  /**
   * 分身记录（append-only JSONL，两行式：创建 / 终结）。
   *
   * 与 `bot_dispatches.jsonl` 同款：按 Bot 存，一个分身一份会话。
   */
  avatarsFile(botId: string): string {
    return path.join(agentDir(), "bots", botId, "avatars.jsonl");
  },
  /**
   * 最近一次入站所在的会话（每 Bot 一条）。
   *
   * **必须落盘**：渠道的「上次在哪个会话」原本只在内存里，
   * 进程一重启就没了 —— 重启通知就回不到飞书（定时任务回投同理）。
   */
  lastChatFile(botId: string): string {
    return path.join(agentDir(), "bots", botId, "last-chat.json");
  },
  /** 额度窗口状态（全局，按 provider 分键 —— 额度是账号级的） */
  quotaFile(): string {
    return path.join(agentDir(), "quota.json");
  },
  /** 插件清单（pi 扩展）—— amicrew 自己的真相 */
  pluginsFile(): string {
    return path.join(agentDir(), "plugins.json");
  },
  /** 技能启停状态（与技能文件分开，见 skills/store.ts） */
  skillsStateFile(): string {
    return path.join(agentDir(), "skills.json");
  },
  /**
   * 技能市场来源记录（本地技能是从市场哪个源装来的，见 skills/marketStore.ts）。
   * 与启停状态分开 —— 一个记「从哪来」，一个记「开不开」。
   */
  skillsMarketFile(): string {
    return path.join(agentDir(), "skills-market.json");
  },
  /**
   * MCP 市场来源记录（`~/.amicrew/mcp-market.json`）。
   *
   * 记「mcp.json 里哪个 server 是从市场哪个源装来的」。
   * 与 `mcp.json` 分开 —— 一个是配置本身，一个是来源溯源。
   */
  get mcpMarketFile(): string {
    return path.join(agentDir(), "mcp-market.json");
  },
  /**
   * 自更新状态目录（重启请求 / 连续失败计数 / 上一个可用版本）。
   *
   * **故意放在仓库外**：自愈回滚要 `git reset --hard`，
   * 仓库里的文件会被一起回滚掉 —— 放在这儿才活得下来。
   */
  get stateDir(): string {
    return path.join(agentDir(), "state");
  },
  /** 待生效的重启请求 */
  get pendingRestartFile(): string {
    return path.join(this.stateDir, "pending-restart.json");
  },
  /** 连续启动失败计数（熔断用） */
  get restartAttemptsFile(): string {
    return path.join(this.stateDir, "restart-attempts.json");
  },
  /** 上一个可用版本（回滚目标） */
  get lastGoodCommitFile(): string {
    return path.join(this.stateDir, "last-good-commit.json");
  },
  /**
   * 单实例锁（pid + 启动时刻）。
   *
   * 重启恢复要读别的会话文件，多实例并存时会去「恢复」另一个进程正在跑的回合。
   */
  get instanceLockFile(): string {
    return path.join(this.stateDir, "instance.lock");
  },
  /** 重启恢复的幂等表（同一 turnId 只恢复一次） */
  get recoveryFile(): string {
    return path.join(this.stateDir, "restart-recovery.json");
  },
  /**
   * 下一轮队列的落盘快照（重启不丢排队中的消息）。
   *
   * 队列原本纯内存，进程一重启（自更新 / 崩溃 / 开机重启）就整份消失，
   * 用户看到的是「排着队，然后没了」（2026-12-10 实例：两条消息被重启吞掉）。
   */
  get pendingQueueFile(): string {
    return path.join(this.stateDir, "pending-queue.json");
  },
  /**
   * 侧栏已读水位（botId → 最后读到的消息时间戳）。
   *
   * 原先存浏览器 localStorage，换 origin（localhost:5176 / 127.0.0.1:5175）
   * 就丢 —— 挪到服务端后所有入口共用一份。
   */
  get readWatermarkFile(): string {
    return path.join(this.stateDir, "read-watermarks.json");
  },
  /** Bot 专属技能 */
  botSkillsDir(botId: string): string {
    return path.join(agentDir(), "bots", botId, "skills");
  },
  /** pi 原生会话目录（唯一真相） */
  sessionsDir(botId: string): string {
    return path.join(agentDir(), "bots", botId, "sessions");
  },
  /**
   * 每日对话导出（记忆原料）：`sessions/YYYY-MM-DD.chat.txt`。
   *
   * **故意**与 jsonl 同目录：一个 Bot 的对话只有一处。索引只认 `.jsonl`
   *（`storage/index.ts` 的 `rebuild` / `rescan`），txt 不会被当成会话。
   */
  sessionTxtFile(botId: string, date: string): string {
    return path.join(this.sessionsDir(botId), `${date}.chat.txt`);
  },
  /**
   * 当日主线摘要（跨天复盘产物）：`sessions/YYYY-MM-DD.summary.txt`。
   *
   * 与原料 txt 同目录、名字可辨认：`memory/service.ts` 的原料枚举只认
   * `YYYY-MM-DD.chat.txt`，摘要文件不会被当成原料再喂一遍。
   */
  sessionSummaryFile(botId: string, date: string): string {
    return path.join(this.sessionsDir(botId), `${date}.summary.txt`);
  },
  /**
   * 定时任务独立会话目录。
   *
   * **故意**放在 `sessions/` 之外：`SessionIndex` 只扫 `sessions/`，
   * 所以独立会话的消息 / 回合 / 用量都不会出现在 `message.list` / `turn.get` 里 ——
   * 它是后台执行线，不是第二个对话窗口。
   */
  cronSessionsDir(botId: string): string {
    return path.join(agentDir(), "bots", botId, "cron");
  },
  /**
   * 分身独立会话目录（`bots/<botId>/avatar/`）。
   *
   * 与 `cron/` 并列、同样在 `sessions/` 之外：一个分身一份 jsonl，用完即弃，
   * 不参与索引与主会话历史。
   */
  avatarSessionsDir(botId: string): string {
    return path.join(agentDir(), "bots", botId, "avatar");
  },
  /**
   * 在指定目录里按 sessionId 找会话文件。
   *
   * pi 的 SessionManager 决定文件名：`<时间戳>_<sessionId>.jsonl`（见 session-manager.js）。
   * amicrew 不重命名 —— 重命名会让 pi 内部的 sessionFile 缓存失效。
   * 所以这里按 sessionId **查找**实际文件，而不是拼接。
   */
  findSessionFileIn(dir: string, sessionId: string): string | undefined {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return undefined;
    }
    const suffix = `_${sessionId}.jsonl`;
    const hit = names.find((n) => n.endsWith(suffix));
    return hit ? path.join(dir, hit) : undefined;
  },
  /** 会话文件路径（主会话目录）。 */
  findSessionFile(botId: string, sessionId: string): string | undefined {
    return this.findSessionFileIn(this.sessionsDir(botId), sessionId);
  },
  /** 会话文件路径（供外部复用）；不存在返回 undefined。 */
  sessionFile(botId: string, sessionId: string): string | undefined {
    return this.findSessionFile(botId, sessionId);
  },
  /**
   * 从 pi 的会话文件名解析 sessionId：`2026-11-22T03-05-04-993Z_abc12345.jsonl` → `abc12345`。
   *
   * 按**第一个**下划线切，不能用 `lastIndexOf` —— pi 的 sessionId 本身可能含下划线
   * （amicrew 用 `s_xxxxxxxx` 形式的 id）。切错会把 `s_g9t7ciyn2oht` 解析成
   * `g9t7ciyn2oht`，与 `findSessionFile` 用的完整 id 对不上 → **同一个文件被索引两次**
   * （两个不同的 Map key 指向同一个 file）→ `message.list` 遍历两遍 →
   * 页面上每条消息与回合都显示两遍。
   */
  parseSessionId(fileName: string): string | undefined {
    if (!fileName.endsWith(".jsonl")) return undefined;
    const stem = fileName.slice(0, -".jsonl".length);
    const idx = stem.indexOf("_");
    return idx >= 0 ? stem.slice(idx + 1) : stem;
  },
  /** 附件索引目录（`_index.json`），按需创建（首次写索引时由 writeFileAtomic 建） */
  blobsDir(botId: string): string {
    return path.join(agentDir(), "bots", botId, "blobs");
  },
};

/** 确保目录存在（递归）。 */
export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * 原子 + 耐久写文件：先写临时文件、**fsync 落盘**再 rename。
 * 私密文件（凭证）用 0600。
 *
 * 为什么要 fsync：只做 `writeFileSync` + `rename` 只有原子性、没有持久性 ——
 * 掉电/硬杀后 NTFS 可能先把「改名 + 文件大小」的元数据落盘、数据页没落，
 * 结果就是「大小正确、内容全 NUL」的文件（2026-12-04 事故：state/ 下两个
 * JSON 变全 0，supervisor 启动即崩）。fsync 把数据赶在 rename 之前落盘。
 */
export function writeFileAtomic(file: string, content: string, mode?: number): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, "w", mode ?? 0o666);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * 读 JSON 文件；不存在返回 undefined。
 *
 * 损坏（半截 JSON / 掉电后的全 NUL）**不抛**：改名成 `.corrupt-<ts>` 留证 + 告警，
 * 按「不存在」返回，让调用方走缺失分支 —— 一个坏文件不能挡住整个服务启动
 * （同 2026-12-04 事故；`readAttempts` 之类本来就写着「坏了都当 0」）。
 * 读失败（非 ENOENT，如权限）仍然抛。
 */
export function readJsonFile<T>(file: string): T | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    const reason = (err as Error).message;
    const backup = `${file}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(file, backup);
      console.warn(`[amicrew] JSON 损坏，已改名留证：${file} → ${backup}（${reason}）`);
    } catch {
      console.warn(`[amicrew] JSON 损坏（改名留证失败，按不存在处理）：${file}（${reason}）`);
    }
    return undefined;
  }
}

/** 写 JSON 文件（带缩进，便于人工查看与 diff）。 */
export function writeJsonFile(file: string, value: unknown, mode?: number): void {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}
