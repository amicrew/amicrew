/**
 * 全站唯一的图标集。
 *
 * 以前这里是 Unicode 几何符号 + emoji 混着来（◈ ✦ ≡ ⚙ ⏱ 📦 🔌 ✈），
 * 同一个界面里既有细线符号又有彩色 emoji，配置条六个 chip 还全用同一个 ◈ ——
 * 看着像没做完。现在统一成一套：**24 网格、1.8 描边、圆头圆角、线性、跟随 currentColor**。
 *
 * 约定：
 *   - 只画 3–21 这个范围内的东西，四周留 3 的余量，视觉重心才一致；
 *   - 实心图标（star / more）自己声明 fill，其余一律不填；
 *   - 图标是「辅助」，默认 aria-hidden；要读屏念出来就传 title。
 */
import type { ReactNode } from "react";

const STROKE = 1.8;

const ICONS = {
  plus: <path d="M12 5v14M5 12h14" />,

  /** 配置 —— 滑杆。比齿轮好画，而且在 16px 下更清楚。 */
  sliders: (
    <>
      <path d="M4 7h6M14 7h6M4 12h10M18 12h2M4 17h4M12 17h8" />
      <circle cx="12" cy="7" r="2" />
      <circle cx="16" cy="12" r="2" />
      <circle cx="10" cy="17" r="2" />
    </>
  ),

  /** 用量 —— 柱状图 */
  chart: <path d="M4 20h16M8 20v-6M12 20V9M16 20v-9" />,

  /** 派发 / 发送 —— 纸飞机 */
  send: <path d="M21.5 2.5 11 13M21.5 2.5l-7 19-3.5-8.5-8.5-3.5z" />,

  /** 技能 —— 星芒 */
  sparkle: (
    <>
      <path d="M11 4l1.6 4.9 4.9 1.6-4.9 1.6L11 17l-1.6-4.9L4.5 10.5l4.9-1.6z" />
      <path d="M18 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z" />
    </>
  ),

  /** MCP —— 三个节点连成枢纽 */
  hub: (
    <>
      <circle cx="6" cy="7" r="2.2" />
      <circle cx="18" cy="7" r="2.2" />
      <circle cx="12" cy="18" r="2.2" />
      <path d="M8.2 7h7.6M7.6 8.9l3.3 7.2M16.4 8.9l-3.3 7.2" />
    </>
  ),

  /** 模型 —— 立方体 */
  cube: <path d="M12 3.5l7.5 4.2v8.6L12 20.5l-7.5-4.2V7.7zM12 12l7.5-4.3M12 12v8.5M12 12L4.5 7.7" />,

  /** 提示词 —— 三行字 */
  text: <path d="M5 7h14M5 12h14M5 17h9" />,

  /** USER 偏好 —— 人 */
  user: (
    <>
      <circle cx="12" cy="8.5" r="3.5" />
      <path d="M5.5 19.5a6.5 6.5 0 0 1 13 0" />
    </>
  ),

  /** 消息塑形 —— 漏斗（把历史过一遍） */
  funnel: <path d="M4.5 5.5h15l-6 7v5.5l-3 1.5v-7z" />,

  /** 提案 —— 灯泡（有个想法待批） */
  bulb: (
    <>
      <circle cx="12" cy="9.5" r="5.5" />
      <path d="M9.5 17.5h5M10.5 20.5h3" />
    </>
  ),

  /** 渠道 —— 对话气泡 */
  chat: (
    <path d="M5 5.5h14A1.5 1.5 0 0 1 20.5 7v8a1.5 1.5 0 0 1-1.5 1.5H11l-4.5 3.5v-3.5H5A1.5 1.5 0 0 1 3.5 15V7A1.5 1.5 0 0 1 5 5.5z" />
  ),

  /** 任务 —— 清单 */
  list: <path d="M9.5 6.5h10M9.5 12h10M9.5 17.5h10M4 6.8l1.4 1.4L8 5.6" />,

  /** 定时 —— 钟 */
  clock: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),

  /** 基础 —— 机器人脸 */
  bot: (
    <>
      <path d="M6 8.5h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM12 8.5v-3M9.5 5.5h5" />
      <path d="M9.5 12.5v1M14.5 12.5v1" />
    </>
  ),

  /** 记忆 —— 摊开的本子 */
  book: (
    <path d="M12 6.5c-1.7-1.1-3.8-1.5-6.5-1.3v12c2.7-.2 4.8.2 6.5 1.3 1.7-1.1 3.8-1.5 6.5-1.3v-12c-2.7-.2-4.8.2-6.5 1.3zM12 6.5v12" />
  ),

  folder: (
    <path d="M3.5 7a2 2 0 0 1 2-2h3.8l2 2.5h7.2a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5.5a2 2 0 0 1-2-2z" />
  ),

  file: <path d="M6.5 3.5h7l5 5V19a1.5 1.5 0 0 1-1.5 1.5H6.5A1.5 1.5 0 0 1 5 19V5a1.5 1.5 0 0 1 1.5-1.5zM13.5 3.5v5h5" />,

  search: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="M15.5 15.5 20 20" />
    </>
  ),

  key: (
    <>
      <circle cx="8" cy="14.5" r="3.5" />
      <path d="M10.6 12 19 3.5M16 6.5l2.5 2.5" />
    </>
  ),

  /** 图片附件 */
  image: (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2" />
      <circle cx="8.5" cy="10" r="1.5" />
      <path d="M4.5 17.5l4.5-4.5 3.5 3.5 3-3 4 4" />
    </>
  ),

  /** 文件附件 */
  paperclip: (
    <path d="M19 11.5l-7.2 7.2a4.2 4.2 0 0 1-6-6l7.6-7.6a2.9 2.9 0 0 1 4.1 4.1l-7.5 7.5a1.6 1.6 0 0 1-2.2-2.2l6.9-6.9" />
  ),

  /** 托管的 MCP 服务器 */
  cloud: <path d="M7 18.5a4 4 0 0 1-.4-8 5.5 5.5 0 0 1 10.6 1.5A3.3 3.3 0 0 1 17 18.5z" />,

  /** 刷新 */
  refresh: (
    <>
      <path d="M19.5 12a7.5 7.5 0 1 1-2.4-5.5" />
      <path d="M19.5 4.5v4h-4" />
    </>
  ),

  /** 问题反馈 —— 小虫子 */
  bug: (
    <>
      <path d="M8 9.5a4 4 0 0 1 8 0v4a4 4 0 0 1-8 0z" />
      <path d="M8 11.5H4.5M19.5 11.5H16M8 15.5l-3 2M16 15.5l3 2M12 5v4.5M8.5 7.5 6.5 5M15.5 7.5l2-2.5" />
    </>
  ),

  check: <path d="M5.5 12.5l4 4 9-9" />,
  close: <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />,
  edit: <path d="M4.5 19.5h4l10-10a2.1 2.1 0 0 0-3-3l-10 10zM14 7l3 3" />,
  arrowLeft: <path d="M19 12H5.5M11 6.5 5.5 12l5.5 5.5" />,
  chevronDown: <path d="M6.5 9.5 12 15l5.5-5.5" />,
  chevronRight: <path d="M9.5 6.5 15 12l-5.5 5.5" />,

  /** 主 Bot 标记 —— 实心星 */
  star: (
    <path
      d="M12 4l2.4 5 5.4.7-4 3.8 1 5.4-4.8-2.7-4.8 2.7 1-5.4-4-3.8 5.4-.7z"
      fill="currentColor"
      stroke="none"
    />
  ),

  /** 主 Bot 标记 —— 实心皇冠 */
  crown: (
    <path
      d="M5 16 3 5l5.5 5L12 4l3.5 6L21 5l-2 11H5zm14 3c0 .6-.4 1-1 1H6c-.6 0-1-.4-1-1v-1h14v1z"
      fill="currentColor"
      stroke="none"
    />
  ),

  /** 更多操作 —— 三个实心点 */
  more: (
    <>
      <circle cx="6" cy="12" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="18" cy="12" r="1.5" fill="currentColor" stroke="none" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;

export function Icon({
  name,
  size = 16,
  stroke = STROKE,
  className,
  title,
}: {
  name: IconName;
  /** 渲染尺寸（px）。菜单 16，状态栏 / 附件 14，空态 24。 */
  size?: number;
  /**
   * 描边粗细（24 网格里的单位）。实际像素 = stroke × size / 24。
   * 默认 1.8 在 16px 下约 1.2px；缩到 12px 要加粗（传 3 ≈ 1.5px），否则线细到看不见。
   */
  stroke?: number;
  className?: string;
  /** 传了就当有语义的图标（aria-label），不传则对读屏隐藏。 */
  title?: string;
}) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      {ICONS[name]}
    </svg>
  );
}
