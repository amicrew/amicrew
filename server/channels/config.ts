/**
 * 渠道配置读写（所有平台共用一套语义）。
 *
 * 位置：`~/.amicrew/bots/{botId}/<platform>.json`（权限 0600）。
 *
 * 为什么凭证不进 bot.json：bot.json 是普通配置、会被备份/同步/展示；
 * 密钥必须单独隔离，且不能被前端回显。
 *
 * 文件形状（各平台一致，凭证的键由 `platforms.ts` 的规格决定）：
 * ```json
 * { "platform": "telegram", "enabled": true, "allowedUsers": ["123"], "credentials": { "botToken": "..." } }
 * ```
 * 旧的飞书配置是扁平形状（`appId` / `appSecret` 写在顶层）—— 读的时候
 * 自动归一，写的永远是新形状，不需要迁移脚本。
 */
import fs from "node:fs";
import path from "node:path";
import { paths } from "../paths.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { hasAllCredentials, isPlatformId, PLATFORM_IDS, type PlatformId } from "./platforms.ts";

/** 归一化后的渠道配置。 */
export type ChannelConfig = {
  platform: PlatformId;
  enabled: boolean;
  /** 单聊白名单（平台用户 id）。空数组 = 拒绝所有人。 */
  allowedUsers: string[];
  /** 凭证（键见平台规格；可能含密钥）。 */
  credentials: Record<string, string>;
};

/** 写入时的 patch：没传的字段保持原值。 */
export type ChannelConfigPatch = {
  /**
   * 凭证补丁。**值为 undefined 或空串 = 保留原值**（前端不回显密钥，
   * 改别的字段不该把密钥擦掉）；要清空某个密钥请显式传 `null`。
   */
  credentials?: Record<string, string | null | undefined>;
  allowedUsers?: string[];
  enabled?: boolean;
};

function normalize(raw: unknown, platform: PlatformId): ChannelConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const credentials: Record<string, string> = {};
  const fromNew = r.credentials;
  if (fromNew && typeof fromNew === "object") {
    for (const [k, v] of Object.entries(fromNew as Record<string, unknown>)) {
      if (typeof v === "string") credentials[k] = v;
    }
  } else {
    // 旧形状（只有飞书写过）：凭证平铺在顶层。
    for (const key of ["appId", "appSecret"]) {
      if (typeof r[key] === "string") credentials[key] = r[key] as string;
    }
  }
  return {
    platform,
    enabled: r.enabled !== false,
    allowedUsers: Array.isArray(r.allowedUsers)
      ? (r.allowedUsers as unknown[]).filter((u): u is string => typeof u === "string")
      : [],
    credentials,
  };
}

/** 读配置；不存在 / 解析失败返回 undefined。 */
export function readChannelConfig(botId: string, platform: PlatformId): ChannelConfig | undefined {
  const file = paths.channelConfigFile(botId, platform);
  if (!fs.existsSync(file)) return undefined;
  try {
    return normalize(JSON.parse(fs.readFileSync(file, "utf8")), platform);
  } catch {
    return undefined;
  }
}

/** 凭证是否齐全（缺必填项 = 通道不会启动）。 */
export function isConfigured(config: ChannelConfig | undefined): boolean {
  return !!config && hasAllCredentials(config.platform, config.credentials);
}

/**
 * 写入配置（合并 patch）。
 *
 * - 必填凭证缺失 → 抛 `INVALID_ARGUMENT`（不写半截配置）。
 * - 写完收紧权限到 0600。
 */
export function writeChannelConfig(
  botId: string,
  platform: PlatformId,
  patch: ChannelConfigPatch,
): ChannelConfig {
  const current = readChannelConfig(botId, platform);
  const credentials: Record<string, string> = { ...(current?.credentials ?? {}) };
  for (const [key, value] of Object.entries(patch.credentials ?? {})) {
    if (value === null) delete credentials[key];
    else if (typeof value === "string" && value.trim()) credentials[key] = value.trim();
  }

  const next: ChannelConfig = {
    platform,
    enabled: patch.enabled ?? current?.enabled ?? true,
    allowedUsers: patch.allowedUsers
      ? [...new Set(patch.allowedUsers.map((u) => u.trim()).filter(Boolean))]
      : (current?.allowedUsers ?? []),
    credentials,
  };

  if (!hasAllCredentials(platform, next.credentials)) {
    throw new ProtocolError("INVALID_ARGUMENT", "凭证不完整：必填项不能为空", {
      botId,
      platform,
    });
  }

  const file = paths.channelConfigFile(botId, platform);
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
export function deleteChannelConfig(botId: string, platform: PlatformId): void {
  try {
    fs.rmSync(paths.channelConfigFile(botId, platform), { force: true });
  } catch {
    // 忽略
  }
}

/** 删除该 Bot 的全部渠道配置。 */
export function deleteAllChannelConfigs(botId: string): void {
  for (const platform of PLATFORM_IDS) deleteChannelConfig(botId, platform);
}

/** 该 Bot 已写过配置的平台。 */
export function listConfiguredPlatforms(botId: string): PlatformId[] {
  return PLATFORM_IDS.filter((p) => fs.existsSync(paths.channelConfigFile(botId, p)));
}

// ── 飞书旧接口（保持兼容：调用方与测试还在用扁平形状）─────────────────────

/** 旧的飞书配置形状。 */
export type FeishuConfig = {
  appId: string;
  appSecret: string;
  allowedUsers: string[];
  enabled: boolean;
};

export function readFeishuConfig(botId: string): FeishuConfig | undefined {
  const config = readChannelConfig(botId, "feishu");
  if (!config) return undefined;
  const appId = config.credentials.appId ?? "";
  const appSecret = config.credentials.appSecret ?? "";
  if (!appId || !appSecret) return undefined;
  return { appId, appSecret, allowedUsers: [...config.allowedUsers], enabled: config.enabled };
}

export function writeFeishuConfig(
  botId: string,
  patch: Partial<Omit<FeishuConfig, "appSecret">> & { appSecret?: string },
): FeishuConfig {
  const next = writeChannelConfig(botId, "feishu", {
    credentials: {
      ...(patch.appId !== undefined ? { appId: patch.appId } : {}),
      ...(patch.appSecret !== undefined ? { appSecret: patch.appSecret } : {}),
    },
    ...(patch.allowedUsers ? { allowedUsers: patch.allowedUsers } : {}),
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
  });
  return {
    appId: next.credentials.appId ?? "",
    appSecret: next.credentials.appSecret ?? "",
    allowedUsers: [...next.allowedUsers],
    enabled: next.enabled,
  };
}

/** 删除飞书配置（Bot 被删时调用）。 */
export function deleteFeishuConfig(botId: string): void {
  deleteChannelConfig(botId, "feishu");
}

/** 断言平台 id 合法（RPC 入参用）。 */
export function requirePlatform(value: unknown): PlatformId {
  if (!isPlatformId(value)) {
    throw new ProtocolError("INVALID_ARGUMENT", `未知的渠道平台：${String(value)}`, {
      supported: PLATFORM_IDS,
    });
  }
  return value;
}
