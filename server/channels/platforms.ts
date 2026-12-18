/**
 * 渠道平台注册表 —— 「有哪些平台、各自要填什么、怎么接」的唯一真相。
 *
 * 为什么把表单结构放在服务端：前端渠道页按这份规格**自动渲染**，
 * 加一个平台 = 加一段规格 + 一个通道实现，不用再写一遍表单。
 * 规格只描述「要什么」，不含任何凭证值。
 *
 * 共同约定（v1，所有平台一致）：
 *   - **只做单聊**（DM）：群聊 / 频道消息一律忽略，不做 @ 门控。
 *   - **白名单准入**：`allowedUsers` 为空 = 拒绝所有人（安全默认）。
 *   - 文本消息为主；图片 / 文件等附件暂不处理（飞书除外，它已经有落盘能力）。
 */

/** 支持的平台 id。 */
export type PlatformId = "feishu" | "telegram" | "discord" | "slack" | "mattermost" | "dingtalk";

/** 凭证表单的一个字段。 */
export type FieldSpec = {
  key: string;
  label: string;
  /** 密钥：写入后不回显，前端留空 = 不修改。 */
  secret?: boolean;
  /** 必填：缺了就不算「已配置」，通道不会启动。 */
  required?: boolean;
  placeholder?: string;
  /** 字段下方的填写说明。 */
  help?: string;
};

/** 一个平台的完整规格。 */
export type PlatformSpec = {
  id: PlatformId;
  /** 显示名（同时是来源标注的默认前缀）。 */
  label: string;
  /** 一句话说明。 */
  blurb: string;
  fields: FieldSpec[];
  /** 白名单输入框的标题。 */
  allowlistLabel: string;
  /** 白名单里填什么 id。 */
  allowlistHint: string;
  allowlistPlaceholder: string;
  /** 接入步骤（前端「怎么接」清单）。 */
  setup: string[];
  /** 单条消息长度上限 —— 超长由通道分片。 */
  textLimit: number;
};

export const PLATFORMS: Record<PlatformId, PlatformSpec> = {
  feishu: {
    id: "feishu",
    label: "飞书",
    blurb: "飞书自建应用机器人，长连接收事件，本机不需要公网地址。",
    fields: [
      {
        key: "appId",
        label: "App ID",
        required: true,
        placeholder: "cli_xxxxxxxx",
        help: "飞书开放平台 › 凭证与基础信息。",
      },
      {
        key: "appSecret",
        label: "App Secret",
        secret: true,
        required: true,
        help: "需开启「使用长连接接收事件」并订阅 im.message.receive_v1。",
      },
    ],
    allowlistLabel: "允许用户",
    allowlistHint: "单聊白名单（open_id，ou_ 开头）。为空则拒绝所有人。",
    allowlistPlaceholder: "每行一个 open_id\nou_xxxxxxxxxxxxxxxx",
    setup: [
      "在飞书开放平台创建企业自建应用，拿到 App ID / App Secret。",
      "「事件与回调」里选「使用长连接接收事件」，订阅 im.message.receive_v1。",
      "「权限管理」里开通 im:message、im:message:send_as_bot（发消息）、im:resource（收附件）。",
      "把应用发布到企业，机器人就能在单聊里被找到。",
    ],
    textLimit: 8000,
  },
  telegram: {
    id: "telegram",
    label: "Telegram",
    blurb: "Bot API 长轮询收消息，本机不需要公网地址。",
    fields: [
      {
        key: "botToken",
        label: "Bot Token",
        secret: true,
        required: true,
        placeholder: "123456789:AA...",
        help: "找 @BotFather 发 /newbot 创建机器人后获得。",
      },
    ],
    allowlistLabel: "允许用户",
    allowlistHint: "单聊白名单（Telegram 数字用户 id）。为空则拒绝所有人。",
    allowlistPlaceholder: "每行一个用户 id\n123456789",
    setup: [
      "在 Telegram 里找 @BotFather，发 /newbot，按提示起名，拿到 Bot Token。",
      "想拿自己的用户 id：找 @userinfobot 发任意消息，它会回你的数字 id。",
      "直接私聊你的机器人即可对话（不需要把它拉进群）。",
    ],
    textLimit: 4096,
  },
  discord: {
    id: "discord",
    label: "Discord",
    blurb: "Gateway 长连接收私信，本机不需要公网地址。",
    fields: [
      {
        key: "botToken",
        label: "Bot Token",
        secret: true,
        required: true,
        placeholder: "MT...",
        help: "Developer Portal › 你的应用 › Bot › Reset Token。",
      },
    ],
    allowlistLabel: "允许用户",
    allowlistHint: "单聊白名单（Discord 用户 id，18 位数字）。为空则拒绝所有人。",
    allowlistPlaceholder: "每行一个用户 id\n123456789012345678",
    setup: [
      "在 Discord Developer Portal 创建 Application，在 Bot 页拿 Token。",
      "Bot 页打开「MESSAGE CONTENT INTENT」（否则收不到消息正文）。",
      "用 OAuth2 把机器人拉进你的服务器 —— Discord 只允许机器人给「有共同服务器」的用户发私信。",
      "用户 id：客户端开「开发者模式」后，右键用户 › 复制用户 ID。",
    ],
    textLimit: 2000,
  },
  slack: {
    id: "slack",
    label: "Slack",
    blurb: "Socket Mode 长连接收私信，本机不需要公网地址。",
    fields: [
      {
        key: "botToken",
        label: "Bot Token",
        secret: true,
        required: true,
        placeholder: "xoxb-...",
        help: "OAuth & Permissions › 安装到工作区后拿到的 Bot User OAuth Token。",
      },
      {
        key: "appToken",
        label: "App Token",
        secret: true,
        required: true,
        placeholder: "xapp-...",
        help: "Basic Information › App-Level Tokens，scope 选 connections:write。",
      },
    ],
    allowlistLabel: "允许用户",
    allowlistHint: "单聊白名单（成员 id，U 开头）。为空则拒绝所有人。",
    allowlistPlaceholder: "每行一个成员 id\nU0123ABCDEF",
    setup: [
      "在 api.slack.com/apps 创建 App。",
      "OAuth & Permissions › Scopes 加 chat:write、im:history、users:read，装到工作区拿 Bot Token。",
      "Socket Mode 打开，生成 App-Level Token（connections:write）。",
      "Event Subscriptions 打开，订阅 message.im（私信）。",
      "成员 id：点用户头像 › 复制成员 ID（U 开头）。",
    ],
    textLimit: 3000,
  },
  mattermost: {
    id: "mattermost",
    label: "Mattermost",
    blurb: "自建 / 云端 Mattermost，WebSocket 收私信 + REST 发消息。",
    fields: [
      {
        key: "serverUrl",
        label: "服务器地址",
        required: true,
        placeholder: "https://mm.example.com",
        help: "Mattermost 服务器根地址（含协议）。",
      },
      {
        key: "token",
        label: "Bot Token",
        secret: true,
        required: true,
        help: "机器人账号或个人访问令牌的 token。",
      },
    ],
    allowlistLabel: "允许用户",
    allowlistHint: "单聊白名单（Mattermost 用户 id，26 位）。为空则拒绝所有人。",
    allowlistPlaceholder: "每行一个用户 id\nabcdefghijklmnopqrstuvwxyz",
    setup: [
      "在 Mattermost 里建一个机器人账号（或用个人账号），拿到访问令牌。",
      "把令牌填进 Bot Token，服务器地址填你的 Mattermost 根地址。",
      "给机器人发私信即可对话；用户 id 可在用户资料里看到。",
    ],
    textLimit: 4000,
  },
  dingtalk: {
    id: "dingtalk",
    label: "钉钉",
    blurb: "钉钉机器人 Stream 模式，长连接收消息，本机不需要公网地址。",
    fields: [
      {
        key: "clientId",
        label: "Client ID",
        required: true,
        placeholder: "dingxxxxxxxx",
        help: "钉钉开放平台 › 你的应用 › 凭证与基础信息（AppKey）。",
      },
      {
        key: "clientSecret",
        label: "Client Secret",
        secret: true,
        required: true,
        help: "同页面（AppSecret）。",
      },
    ],
    allowlistLabel: "允许用户",
    allowlistHint: "单聊白名单（员工 userId / staffId）。为空则拒绝所有人。",
    allowlistPlaceholder: "每行一个 userId\nmanager1234",
    setup: [
      "在钉钉开放平台创建应用（企业内部应用），拿到 Client ID / Client Secret。",
      "「添加应用能力」里加上机器人。",
      "机器人的消息接收模式选「Stream 模式」。",
      "把机器人加为联系人后即可单聊；员工 userId 在通讯录里能看到。",
    ],
    textLimit: 5000,
  },
};

/** 所有平台 id（展示顺序即此顺序）。 */
export const PLATFORM_IDS = Object.keys(PLATFORMS) as PlatformId[];

export function isPlatformId(value: unknown): value is PlatformId {
  return typeof value === "string" && Object.hasOwn(PLATFORMS, value);
}

export function platformSpec(platform: PlatformId): PlatformSpec {
  return PLATFORMS[platform];
}

/** 必填字段（缺任何一个都不算「已配置」）。 */
export function requiredFields(platform: PlatformId): FieldSpec[] {
  return PLATFORMS[platform].fields.filter((f) => f.required);
}

/** 凭证是否齐全。 */
export function hasAllCredentials(
  platform: PlatformId,
  credentials: Record<string, string>,
): boolean {
  return requiredFields(platform).every((f) => (credentials[f.key] ?? "").trim() !== "");
}
