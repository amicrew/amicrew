/**
 * 飞书渠道配置读写。
 *
 * 位置：`~/.amicrew/bots/{botId}/feishu.json`（权限 0600）。
 *
 * 为什么凭证不进 bot.json：bot.json 是普通配置、会被备份/同步/展示；
 * appSecret 必须单独隔离，且不能被前端回显。
 */
import fs from "node:fs";
import path from "node:path";
import { paths } from "../paths.ts";
import { ProtocolError } from "../protocol/errors.ts";
import type { ChannelState } from "../protocol/types.ts";
import type { FeishuConfig } from "./types.ts";

/** 读配置；不存在返回 undefined。 */
export function readFeishuConfig(botId: string): FeishuConfig | undefined {
  const file = paths.feishuConfigFile(botId);
  if (!fs.existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<FeishuConfig>;
    if (!raw.appId || !raw.appSecret) return undefined;
    return {
      appId: raw.appId,
      appSecret: raw.appSecret,
      allowedUsers: Array.isArray(raw.allowedUsers) ? [...raw.allowedUsers] : [],
      enabled: raw.enabled !== false,
    };
  } catch {
    return undefined;
  }
}

/**
 * 写入配置（合并 patch）。
 *
 * - appSecret 不传则保留原值（前端不回显它，改其他项不该把凭证擦掉）。
 * - 写完收紧权限到 0600。
 */
export function writeFeishuConfig(
  botId: string,
  patch: Partial<Omit<FeishuConfig, "appSecret">> & { appSecret?: string },
): FeishuConfig {
  const current = readFeishuConfig(botId);
  const next: FeishuConfig = {
    appId: patch.appId?.trim() || current?.appId || "",
    appSecret: patch.appSecret?.trim() || current?.appSecret || "",
    allowedUsers: patch.allowedUsers
      ? [...new Set(patch.allowedUsers.map((u) => u.trim()).filter(Boolean))]
      : (current?.allowedUsers ?? []),
    enabled: patch.enabled ?? current?.enabled ?? true,
  };
  if (!next.appId || !next.appSecret) {
    throw new ProtocolError("INVALID_ARGUMENT", "appId 与 appSecret 均不能为空", {
      botId,
    });
  }
  const file = paths.feishuConfigFile(botId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows 上 chmod 语义有限，忽略
  }
  return next;
}

/** 删除配置（Bot 被删时调用）。 */
export function deleteFeishuConfig(botId: string): void {
  const file = paths.feishuConfigFile(botId);
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // 忽略
  }
}
