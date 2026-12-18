/**
 * 各平台通道的公共部分 —— 选项形状、白名单准入、显示名缓存。
 */
import type { ChannelState } from "../protocol/types.ts";
import type { ChannelConfig } from "./config.ts";
import type { CreateWebSocket, FetchLike } from "./net.ts";
import type { InboundMessage } from "./types.ts";

/** 所有通道实现的构造入参（测试可注入假 fetch / 假 WebSocket）。 */
export type ChannelOptions = {
  config: ChannelConfig;
  onMessage: (msg: InboundMessage) => void | Promise<void>;
  onState?: (state: ChannelState, detail?: string) => void;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  fetchImpl?: FetchLike;
  createWebSocket?: CreateWebSocket;
};

/**
 * 白名单准入（v1 唯一的准入规则）。
 *
 * 名单为空 = 拒绝所有人 —— 这条在每个通道里都再校验一次，
 * 不依赖上层是否记得检查。
 */
export function isAllowed(config: ChannelConfig, senderId: string): boolean {
  return config.allowedUsers.includes(senderId);
}

/**
 * 显示名缓存。
 *
 * 查不到真名时也缓存（负缓存）—— 否则每条消息都会去撞一次必然失败的接口
 * （比如没开通讯录权限）。
 */
export class NameCache {
  readonly #map = new Map<string, string | null>();

  async resolve(id: string, fetchName: () => Promise<string | undefined>): Promise<string | undefined> {
    if (this.#map.has(id)) return this.#map.get(id) ?? undefined;
    let name: string | undefined;
    try {
      name = await fetchName();
    } catch {
      name = undefined;
    }
    this.#map.set(id, name && name.trim() ? name.trim() : null);
    return this.#map.get(id) ?? undefined;
  }
}

/** 通道状态的小工具：状态 + detail 一起改，并通知上层。 */
export class StateHolder {
  #state: ChannelState = "disconnected";
  #detail: string | undefined;
  readonly #onState?: (state: ChannelState, detail?: string) => void;

  constructor(onState?: (state: ChannelState, detail?: string) => void) {
    this.#onState = onState;
  }

  get state(): ChannelState {
    return this.#state;
  }

  get detail(): string | undefined {
    return this.#detail;
  }

  set(state: ChannelState, detail?: string): void {
    this.#state = state;
    this.#detail = detail;
    this.#onState?.(state, detail);
  }
}

/** `setTimeout` 的 promise 版（可被 unref，不挡进程退出）。 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}
