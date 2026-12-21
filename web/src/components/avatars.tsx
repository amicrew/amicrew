/**
 * Bot 头像 —— 一组内置的 40px 小角色（SVG），加渲染与选择器。
 *
 * 约定（都是踩过的坑，别改回去）：
 *   - 画布固定 `viewBox="0 0 40 40"`，背景**铺满整块**（不是圆）——
 *     头像位是圆角方形，背景画成圆会在四角留白；铺满后由容器裁圆角。
 *   - 脸部元素按 40px 实际尺寸设计：眼距 ~10px、眼半径 ~2px、嘴线宽 2px。
 *     再细的细节（睫毛、发丝）在 40px 下只会变成脏点。
 *   - 颜色是**身份色**，可以跳出色板；界面骨架仍是冷灰。
 *   - 有头像就不再用 emoji 代表头像：老配置里的 `icon` 一律忽略，
 *     没有头像的 Bot 用**名称首字**兜底。
 *
 * 预设 id 必须与 `server/bots/avatars.ts` 的白名单一致（`test/bot-avatars.test.ts` 校对）。
 */
import type { JSX } from "react";
import s from "./avatars.module.css";

export type AvatarPreset = {
  id: string;
  label: string;
  render: () => JSX.Element;
};

/** 暖黑 —— 五官用色（比纯黑柔和，避免在彩色脸上显脏）。 */
const INK = "#2B1B12";

export const AVATAR_PRESETS: AvatarPreset[] = [
  {
    // 热情：大笑 + 腮红
    id: "sunny",
    label: "暖阳",
    render: () => (
      <>
        <rect width="40" height="40" fill="#FFE9A8" />
        <circle cx="20" cy="21" r="13" fill="#FFC53D" />
        <circle cx="15.2" cy="18.8" r="2" fill="#4A2E0A" />
        <circle cx="24.8" cy="18.8" r="2" fill="#4A2E0A" />
        <path
          d="M14.4 23.8c1.4 3 3.4 4.5 5.6 4.5s4.2-1.5 5.6-4.5"
          fill="none"
          stroke="#4A2E0A"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <circle cx="11.6" cy="23.4" r="2" fill="#FF8A5B" opacity="0.6" />
        <circle cx="28.4" cy="23.4" r="2" fill="#FF8A5B" opacity="0.6" />
      </>
    ),
  },
  {
    // 乐天：笑眼 + 圆方脸
    id: "coral",
    label: "珊瑚",
    render: () => (
      <>
        <rect width="40" height="40" fill="#FFDCD5" />
        <rect x="7.5" y="8.5" width="25" height="25" rx="10" fill="#FF7A6B" />
        <path
          d="M13 20.4c1-2 3-2 4 0M23 20.4c1-2 3-2 4 0"
          fill="none"
          stroke="#4A1410"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <path
          d="M15.2 25.4c1.2 2.1 2.9 3.1 4.8 3.1s3.6-1 4.8-3.1"
          fill="none"
          stroke="#4A1410"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </>
    ),
  },
  {
    // 好奇：大眼睛 + 小圆嘴
    id: "mint",
    label: "薄荷",
    render: () => (
      <>
        <rect width="40" height="40" fill="#D5F5E8" />
        <circle cx="20" cy="21" r="13" fill="#2FBF8F" />
        <circle cx="15" cy="18.8" r="3.7" fill="#FFFFFF" />
        <circle cx="25" cy="18.8" r="3.7" fill="#FFFFFF" />
        <circle cx="15.7" cy="19.3" r="1.9" fill="#0F3D2E" />
        <circle cx="25.7" cy="19.3" r="1.9" fill="#0F3D2E" />
        <circle cx="20" cy="26.4" r="1.8" fill="#0F3D2E" />
      </>
    ),
  },
  {
    // 干练：护目镜（酷）
    id: "sky",
    label: "天蓝",
    render: () => (
      <>
        <rect width="40" height="40" fill="#D8E9FF" />
        <circle cx="20" cy="21" r="13" fill="#3D8BFD" />
        <rect x="7.4" y="15.2" width="25.2" height="6.8" rx="3.4" fill="#12284A" />
        <path
          d="M10.8 17.6h4.2"
          stroke="#8DBBFF"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <path
          d="M15.8 25.8c1.1 1.3 2.5 1.9 4.2 1.9s3.1-.6 4.2-1.9"
          fill="none"
          stroke="#12284A"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </>
    ),
  },
  {
    // 冷静：天线 + 半睁眼 + 平嘴
    id: "violet",
    label: "紫夜",
    render: () => (
      <>
        <rect width="40" height="40" fill="#E7DEFF" />
        <path d="M20 9V6" stroke="#5B3FD6" strokeWidth="2" strokeLinecap="round" />
        <circle cx="20" cy="5" r="1.9" fill="#5B3FD6" />
        <rect x="7.5" y="9" width="25" height="24.5" rx="10" fill="#7A5AF8" />
        <path
          d="M13.6 19.6h3.6M22.8 19.6h3.6M17.2 25.6h5.6"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </>
    ),
  },
  {
    // 专业：方脸 + 眼镜
    id: "slate",
    label: "石墨",
    render: () => (
      <>
        <rect width="40" height="40" fill="#E4E8EF" />
        <rect x="7.5" y="8.5" width="25" height="25" rx="8" fill="#4B5563" />
        <circle cx="15" cy="19.2" r="3.4" fill="none" stroke="#E5E7EB" strokeWidth="1.6" />
        <circle cx="25" cy="19.2" r="3.4" fill="none" stroke="#E5E7EB" strokeWidth="1.6" />
        <path d="M18.4 19.2h3.2" stroke="#E5E7EB" strokeWidth="1.6" />
        <circle cx="15" cy="19.2" r="1.2" fill="#E5E7EB" />
        <circle cx="25" cy="19.2" r="1.2" fill="#E5E7EB" />
        <path d="M17 26h6" stroke="#E5E7EB" strokeWidth="2" strokeLinecap="round" />
      </>
    ),
  },
  {
    // 沉稳：深海 + 气泡
    id: "navy",
    label: "深海",
    render: () => (
      <>
        <rect width="40" height="40" fill="#CFE4F7" />
        <circle cx="20" cy="21.5" r="13" fill="#1E3A8A" />
        <circle cx="15.2" cy="20.4" r="1.9" fill="#FFFFFF" />
        <circle cx="24.8" cy="20.4" r="1.9" fill="#FFFFFF" />
        <path d="M17 26.2h6" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" />
        <circle cx="30.4" cy="10.2" r="2" fill="#FFFFFF" opacity="0.9" />
        <circle cx="33.4" cy="15" r="1.3" fill="#FFFFFF" opacity="0.75" />
      </>
    ),
  },
  {
    // 鬼马：眨一只眼 + 张嘴笑
    id: "lime",
    label: "青柠",
    render: () => (
      <>
        <rect width="40" height="40" fill="#EAF8C9" />
        <circle cx="20" cy="21" r="13" fill="#84CC16" />
        <circle cx="15" cy="18.8" r="2" fill={INK} />
        <path
          d="M22.6 19.4c1-1.9 3-1.9 4 0"
          fill="none"
          stroke={INK}
          strokeWidth="2"
          strokeLinecap="round"
        />
        <path d="M14.6 24h10.8c0 2.5-2.4 4.4-5.4 4.4S14.6 26.5 14.6 24z" fill={INK} />
      </>
    ),
  },
  {
    // 话痨：耳机 + 微笑
    id: "amber",
    label: "琥珀",
    render: () => (
      <>
        <rect width="40" height="40" fill="#FFE7C9" />
        <path
          d="M8.6 22c0-6.3 5.1-11.4 11.4-11.4S31.4 15.7 31.4 22"
          fill="none"
          stroke="#7C2D12"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
        <circle cx="20" cy="22.4" r="12" fill="#F59E0B" />
        <rect x="5" y="18.6" width="4.8" height="8" rx="2.4" fill="#7C2D12" />
        <rect x="30.2" y="18.6" width="4.8" height="8" rx="2.4" fill="#7C2D12" />
        <circle cx="15.4" cy="21" r="1.9" fill="#3F1B06" />
        <circle cx="24.6" cy="21" r="1.9" fill="#3F1B06" />
        <path
          d="M15.6 25.6c1.1 1.6 2.6 2.4 4.4 2.4s3.3-.8 4.4-2.4"
          fill="none"
          stroke="#3F1B06"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </>
    ),
  },
  {
    // 元气：蝴蝶结 + 张嘴笑
    id: "rose",
    label: "玫瑰",
    render: () => (
      <>
        <rect width="40" height="40" fill="#FFDCEA" />
        <circle cx="20" cy="22" r="12.5" fill="#EC4899" />
        <path d="M20 10.2l-4.8-3.4v6.8z" fill="#BE185D" />
        <path d="M20 10.2l4.8-3.4v6.8z" fill="#BE185D" />
        <circle cx="15.4" cy="20.4" r="1.9" fill="#4A0B26" />
        <circle cx="24.6" cy="20.4" r="1.9" fill="#4A0B26" />
        <path d="M15 24.8h10c0 2.4-2.2 4.2-5 4.2s-5-1.8-5-4.2z" fill="#4A0B26" />
      </>
    ),
  },
];

const PRESET_BY_ID = new Map(AVATAR_PRESETS.map((p) => [p.id, p]));

/**
 * 主 Bot（Amy）首次创建时用的预设 —— 与 `server/bots/avatars.ts` 的 DEFAULT_AVATAR_ID 一致。
 *
 * 新建 Bot **不用**它：新建时默认「名称首字」（不传 avatar），见 `NewBotDialog`。
 */
export const DEFAULT_AVATAR_ID = "sunny";

/** 名称首字：拉丁字母取大写，中文取第一个字；空名给个问号占位。 */
export function initialOf(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toUpperCase() : "?";
}

/**
 * 头像位。`avatar` 是预设 id（空 / 未知 → 名称首字兜底）。
 *
 * `active` 只影响首字兜底的配色（选中行用强调色），有头像时无差别。
 */
export function Avatar({
  avatar,
  name,
  size = 40,
  active = false,
}: {
  avatar?: string;
  name: string;
  size?: number;
  active?: boolean;
}) {
  const preset = avatar ? PRESET_BY_ID.get(avatar) : undefined;
  if (!preset) {
    return (
      <span
        className={active ? `${s.initial} ${s.initialOn}` : s.initial}
        style={{ width: size, height: size, fontSize: Math.round(size * 0.45) }}
        aria-hidden="true"
      >
        {initialOf(name)}
      </span>
    );
  }
  return (
    <svg
      className={s.av}
      width={size}
      height={size}
      viewBox="0 0 40 40"
      role="img"
      aria-label={`${name} 的头像`}
    >
      {preset.render()}
    </svg>
  );
}

/**
 * 头像选择器 —— 「首字」格（= 清空头像）单独一行，下面平铺全部预设。
 *
 * 「首字」是兜底而不是第 11 个预设，混排时容易被当成小角色之一，所以独占一行。
 * 选中态用描边而不是缩放：40px 下缩放会让脸变形。
 */
export function AvatarPicker({
  value,
  name,
  onChange,
}: {
  value: string;
  /** 用于「首字」格预览（跟着名称输入实时变） */
  name: string;
  onChange: (avatar: string) => void;
}) {
  const tiles = AVATAR_PRESETS.map((p) => (
    <button
      key={p.id}
      type="button"
      role="radio"
      aria-checked={value === p.id}
      aria-label={p.label}
      title={p.label}
      className={value === p.id ? `${s.tile} ${s.tileOn}` : s.tile}
      onClick={() => onChange(p.id)}
    >
      <Avatar avatar={p.id} name={p.label} />
    </button>
  ));
  return (
    <div className={s.picker} role="radiogroup" aria-label="头像">
      <div className={s.initialRow}>
        <button
          type="button"
          role="radio"
          aria-checked={value === ""}
          aria-label="用名称首字"
          title="用名称首字"
          className={value === "" ? `${s.tile} ${s.tileOn}` : s.tile}
          onClick={() => onChange("")}
        >
          <Avatar avatar="" name={name || "Bot"} />
        </button>
      </div>
      <div className={s.presets}>{tiles}</div>
    </div>
  );
}
