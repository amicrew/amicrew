/**
 * pi 的 agentDir 环境变量 —— **必须在任何 pi 模块被求值前生效**。
 *
 * 背景：pi 生态里的扩展普遍用 `getAgentDir()` 找自己的配置目录
 * （例如扩展自己的 web-search.json、mcp-adapter.json）。
 * pi 的 `getAgentDir()` 读 `PI_CODING_AGENT_DIR`，缺省是 `~/.pi/agent` ——
 * 而 amicrew 的 agentDir 是 `~/.amicrew`（或 AMICREW_HOME）。
 *
 * 不设这个变量，扩展会把配置写到 `~/.pi/agent`，与 amicrew 分家。
 *
 * ESM 的 import 会被提升，所以这个副作用必须放在**单独一个模块**里，
 * 并在入口文件的**第一个 import** 引入 —— 模块求值顺序 = import 语句顺序。
 */
import fs from "node:fs";
import { agentDir, paths } from "./paths.ts";
import { AMICREW_USER_MESSAGE_CUSTOM_TYPES } from "./storage/amicrewTypes.ts";
import { repoRoot } from "./selfupdate/repo.ts";

process.env.PI_CODING_AGENT_DIR = agentDir();

/**
 * `~/.amicrew/env.json` → process.env。
 *
 * 为什么需要：pi 的 MCP 配置支持在 `headers` / `env` 里写 `${NAME}`，值取自
 * **进程环境** —— 而「进程环境」原本取决于 supervisor 从哪个 shell 起来，换个
 * 启动方式就没了。于是把密钥放这个文件（平铺字符串字典），进程启动时并进来。
 *
 * 已经存在的变量**不覆盖** —— 显式 export 的值优先，便于临时调试。
 * 文件缺失是常态（绝大多数部署不需要）。
 */
function loadEnvFile(): void {
  const file = paths.envFile;
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (err) {
    console.warn(`[amicrew] ${file} 不是合法 JSON，已忽略：${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.warn(`[amicrew] ${file} 顶层必须是对象，已忽略`);
    return;
  }
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== "string" || process.env[name] !== undefined) continue;
    process.env[name] = value;
  }
}

loadEnvFile();

/**
 * 仓库根环境变量：技能里写 `$AMICREW_REPO_ROOT` 就能拿到源码目录，
 * 不必在提示词 / 技能文件里烤死绝对路径（npm 安装形态与本地开发都成立）。
 * 放在 env.json 之后：显式 export 或 env.json 里的值优先。
 */
process.env.AMICREW_REPO_ROOT ??= repoRoot();

/**
 * 用户输入的 customType —— 扩展据此认出「用户说的话」。
 *
 * amicrew 的用户输入不走 pi 的 `user` 消息，而是 `custom_message` entry
 * （customType = "amicrew.message"），pi 把它投影成 role = "custom" 的消息。
 * 于是扩展看到的会话里一条 `user` 消息都没有：轮起点（用户开口）得靠
 * customType 认，否则基于「轮」的上下文塑形（塑形一类）整个不生效。
 *
 * 这里用环境变量announce，扩展自己决定要不要读：
 *   PI_USER_MESSAGE_CUSTOM_TYPES=amicrew.message
 *
 * 扩展的配置文件（`~/.amicrew/web-search.json` 等）优先于这个值。
 */
process.env.PI_USER_MESSAGE_CUSTOM_TYPES = AMICREW_USER_MESSAGE_CUSTOM_TYPES;
