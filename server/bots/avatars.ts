/**
 * Bot 头像预设白名单。
 *
 * 头像是一张**内置 SVG 小角色**（见 `web/src/components/avatars.tsx`），
 * 落盘只存预设 id，不存图片、也不存 emoji：
 *
 *   - 白名单挡住「前端传来一个不存在的 id」—— 那会在界面上渲染成一张破图；
 *   - 存 id 而不是 SVG 文本，bot.json 保持可读、可手改；
 *   - 新增预设只需在两处各加一行：这里加 id，avatars.tsx 加画法。
 *     `test/bot-avatars.test.ts` 会校对两边的 id 列表一致，防止改了一边忘另一边。
 *
 * 未设置头像（字段缺省或空串）的 Bot 用**名称首字**兜底 —— 见前端 Avatar 组件。
 */
export const AVATAR_IDS = [
  "sunny",
  "coral",
  "mint",
  "sky",
  "violet",
  "slate",
  "navy",
  "lime",
  "amber",
  "rose",
] as const;

export type AvatarId = (typeof AVATAR_IDS)[number];

/** 预设 id → 中文标签（与前端 `avatars.tsx` 的 `label` 一致，测试校对）。 */
export const AVATAR_LABELS: Record<AvatarId, string> = {
  sunny: "暖阳",
  coral: "珊瑚",
  mint: "薄荷",
  sky: "天蓝",
  violet: "紫夜",
  slate: "石墨",
  navy: "深海",
  lime: "青柠",
  amber: "琥珀",
  rose: "玫瑰",
};

/** 给模型看的头像选项说明：`sunny（暖阳）/ coral（珊瑚）/ …`。 */
export function avatarChoicesText(): string {
  return AVATAR_IDS.map((id) => `${id}（${AVATAR_LABELS[id]}）`).join(" / ");
}

/** 主 Bot 首次创建时用的预设（热情那一档的第一个）；普通 Bot 不传 avatar 就是名称首字头像。 */
export const DEFAULT_AVATAR_ID: AvatarId = "sunny";

/** 是否是已知的预设 id。 */
export function isAvatarId(value: unknown): value is AvatarId {
  return typeof value === "string" && (AVATAR_IDS as readonly string[]).includes(value);
}
