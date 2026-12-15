/**
 * 回合完成提示 —— 声音 + tab 标题计数。
 *
 * 为什么要单独一个模块：这是**旁路通知**，不进 reducer、不进 toast
 * （toast 是底部居中的操作反馈，2.6s 一闪而过；完成提示是事件通知，混进去
 * 会把真正的错误提示淹掉）。
 *
 * 规则（都是刻意收紧的，避免很快变噪音）：
 *   - 只提示**用户发起**的回合（web 输入 / 飞书里本人说的）；
 *     定时任务、派发与回投、留言、重启通知这些自治回合一律不出声。
 *   - 用户自己点「停止」的回合不提示（他自己知道）。
 *   - 声音：只要是用户发起的回合就响 —— 同时和多个 Bot 聊时靠它分辨谁答完了。
 *   - tab 标题 + 图标：只在**人不在这个窗口**（页面不可见或窗口失焦）时提醒 ——
 *     标题和图标一起闪，闪够次数后**停在高亮态**（不无限闪下去招人烦），
 *     人回到窗口（聚焦 / 点进页面）立刻取消高亮并清零。
 *     高亮态标题带上**刚答完的 Bot 名字**（`🔔 Leo(2) amicrew`），暗相位只有 `amicrew` ——
 *     长度一长一短，整条标签栏跟着抖，比只换图标抓眼（tab 本身的颜色网页改不了）。
 *
 * 声音用 WebAudio 现场合成，不引入音频文件。浏览器要求先有用户手势才允许出声，
 * 所以首次点击 / 按键时解锁；没解锁过就静默跳过（不弹错误、不刷控制台警告）。
 */
import type { MessageSource } from "./rpc";

const BASE_TITLE = "amicrew";
/** 存 "off" 可静音（暂无 UI 开关，先留这个逃生口）。 */
const SOUND_KEY = "amicrew.notify.sound";

const hasDom = typeof window !== "undefined" && typeof document !== "undefined";

/** 人不在这个窗口：页面不可见，或窗口失焦。 */
function isAway(): boolean {
  return document.hidden || !document.hasFocus();
}

/** 这一轮是不是用户自己发起的。 */
function isUserInitiated(source: MessageSource | undefined): boolean {
  return source?.kind === "user" || source?.kind === "channel";
}

// ── 声音 ────────────────────────────────────────────────────
let audio: AudioContext | null = null;

function ensureAudio(): AudioContext | null {
  if (audio) return audio;
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    audio = new Ctor();
  } catch {
    audio = null;
  }
  return audio;
}

/** 首次用户手势时解锁（浏览器自动播放策略）。 */
function unlock(): void {
  const ac = ensureAudio();
  if (ac && ac.state === "suspended") void ac.resume().catch(() => {});
}

/** 一声短促的提示音。 */
function tone(ac: AudioContext, freq: number, at: number, dur: number): void {
  const osc = ac.createOscillator();
  const gain = ac.createGain();
  osc.type = "sine";
  osc.frequency.value = freq;
  // 从近乎无声起振再衰减 —— 直接给满幅会有「咔」的爆音
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(0.16, at + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(gain);
  gain.connect(ac.destination);
  osc.start(at);
  osc.stop(at + dur + 0.02);
}

function soundEnabled(): boolean {
  try {
    return window.localStorage.getItem(SOUND_KEY) !== "off";
  } catch {
    return true; // 隐私模式等读不到存储 —— 默认开
  }
}

function playSound(failed: boolean): void {
  const ac = audio;
  // 还没发生过用户手势 → 没建过上下文：此时强播只会被浏览器拦下并刷警告
  if (!ac) return;
  const fire = (): void => {
    if (ac.state !== "running") return;
    const t = ac.currentTime + 0.01;
    if (failed) {
      // 失败两声低音 —— 听得出和成功不一样
      tone(ac, 440, t, 0.14);
      tone(ac, 440, t + 0.17, 0.14);
    } else {
      tone(ac, 880, t, 0.16);
    }
  };
  if (ac.state === "running") {
    fire();
    return;
  }
  // 之前解锁过、但被浏览器挂起了（长时间后台等）—— 续一下再响
  void ac.resume().then(fire).catch(() => {});
}

// ── tab 标题 + 图标提醒 ────────────────────────────────────
/**
 * 「高亮」在浏览器里只能靠**换内容**落地：tab 本身的颜色改不了。
 * 所以标题在「🔔 名字(n) amicrew」和「amicrew」之间切，图标在红 / 蓝两版 π 之间切，两者同相位闪。
 * 后台 tab 的定时器会被浏览器节流到 ~1s，间隔取 800ms 实际会慢一点，无所谓。
 */
const BLINK_MS = 800;
/** 闪够这么多次就停在高亮态，等人回来看。 */
const BLINK_TIMES = 8;
/** 标题里 Bot 名字最长几个字（超了截断，免得标题把标签栏撑得老长）。 */
const NAME_MAX = 16;
const ICON_LINK_ID = "amicrew-icon";

/** π 字标图标：圆角方块 + 白色 π（用路径画，不依赖字体）。 */
function iconDataUrl(fill: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
    `<rect width="32" height="32" rx="8" fill="${fill}"/>` +
    `<path d="M8 11.5h16M12.5 11.5V22M19.5 11.5v7.5a2.5 2.5 0 0 0 2.5 2.5" fill="none" ` +
    `stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** 常态：主题强调色（tokens.css 的 --accent）。 */
const ICON_PLAIN = iconDataUrl("#3b5bdb");
/** 提醒：换成红色 —— 16px 下比加个红点显眼得多。 */
const ICON_ALERT = iconDataUrl("#e5484d");

let awayCount = 0;
/** 最近一次答完的 Bot 名字（高亮态标题里显示）。 */
let lastBotName = "";
let blinkTimer: number | null = null;
/** 闪烁相位：true = 高亮态。 */
let lit = false;
let blinkLeft = 0;

function shortName(name: string): string {
  const n = name.trim();
  return n.length > NAME_MAX ? `${n.slice(0, NAME_MAX - 1)}…` : n;
}

function renderAlert(): void {
  if (lit && awayCount > 0) {
    const who = lastBotName ? `${shortName(lastBotName)}(${awayCount}) ` : `(${awayCount}) `;
    document.title = `🔔 ${who}${BASE_TITLE}`;
  } else {
    document.title = BASE_TITLE;
  }
  const link = document.getElementById(ICON_LINK_ID) as HTMLLinkElement | null;
  if (link) link.href = lit && awayCount > 0 ? ICON_ALERT : ICON_PLAIN;
}

function stopBlink(): void {
  if (blinkTimer !== null) {
    window.clearInterval(blinkTimer);
    blinkTimer = null;
  }
}

/** 从高亮态起闪；闪够 BLINK_TIMES 次后停在高亮态。 */
function startBlink(): void {
  stopBlink();
  lit = true;
  blinkLeft = BLINK_TIMES;
  renderAlert();
  blinkTimer = window.setInterval(() => {
    blinkLeft -= 1;
    if (blinkLeft <= 0) {
      stopBlink();
      lit = true; // 停在高亮，等人回来看
      renderAlert();
      return;
    }
    lit = !lit;
    renderAlert();
  }, BLINK_MS);
}

function clearAway(): void {
  if (awayCount === 0) return;
  awayCount = 0;
  lastBotName = "";
  stopBlink();
  lit = false;
  renderAlert();
}

if (hasDom) {
  window.addEventListener("pointerdown", unlock);
  window.addEventListener("keydown", unlock);
  // 人回到窗口 → 取消高亮、清零（他看到了）
  window.addEventListener("focus", clearAway);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) clearAway();
  });
  // 兜底：窗口没失焦但人直接点了页面（focus 事件可能不来）
  window.addEventListener("pointerdown", () => {
    if (!document.hidden) clearAway();
  });
  renderAlert(); // 挂上常态图标
}

/**
 * 一个回合走到了终态 —— 按上面的规则决定要不要提示。
 *
 * @param source 本回合的输入来源（服务端随终态事件发出）
 * @param status 回合终态（`completed` / `failed` / `aborted`）
 * @param botName 答完的 Bot 名字（标题里显示；拿不到就不显示名字）
 */
export function notifyTurnDone(
  source: MessageSource | undefined,
  status: string,
  botName?: string,
): void {
  if (!hasDom) return;
  if (!isUserInitiated(source)) return;
  if (status === "aborted") return; // 用户自己点的停止
  if (soundEnabled()) playSound(status === "failed");
  if (isAway()) {
    awayCount += 1;
    if (botName) lastBotName = botName;
    startBlink();
  }
}
