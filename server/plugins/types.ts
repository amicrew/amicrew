/**
 * 插件（pi 扩展）清单 —— amicrew 自己的真相。
 *
 * 为什么不让 pi 的 `settings.json.packages` 当真相：
 *   1. pi 的 packages 只有一个 source 列表，**没有「启停」概念**；
 *   2. `settings.json` 是 pi CLI 与 amicrew 共用的文件，两边都写会互相覆盖；
 *   3. amicrew 需要额外的元信息（安装时间、加载诊断），pi 不记。
 *
 * 所以：plugins.json 是**意图**（装了哪些、启不启用），
 * `settings.json.packages` 是 pi 的**执行态**（由 plugins.json 同步而来）。
 * 外部（pi CLI）直接写进 settings.json 的包视为「外来包」，插件清单不接管，
 * 但照样会被 pi 加载 —— 两边互不覆盖。
 */

/** 插件清单文件格式（`~/.amicrew/plugins.json`）。 */
export type PluginFile = {
  version: 1;
  plugins: PluginEntry[];
};

/** 单个插件条目。 */
export type PluginEntry = {
  /** 插件 id（npm 包名 / 仓库名 / 目录名）—— CLI 与人工辨识用。 */
  id: string;
  /** pi 包 source：`npm:pkg@1.0.0` / git URL / 本地路径。 */
  source: string;
  /** 是否启用。禁用 = 不进 settings.packages，但保留已装文件（启用即刻生效）。 */
  enabled: boolean;
  /** 首次安装时间（ISO 字符串）。 */
  installedAt: string;
};

/** 插件状态（清单条目 + 运行时观测）。 */
export type PluginStatus = PluginEntry & {
  /** 是否已装到 `~/.amicrew/npm/node_modules`（或本地路径存在）。 */
  installed: boolean;
  /** 加载期诊断 —— 扩展加载失败的原因（来自 pi 的 loader）。 */
  error?: string;
};
