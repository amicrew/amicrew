/**
 * 回合结束 → 右栏工作目录刷新。
 *
 * 与完成提示音用的是同一个信号：store 收到回合终态事件（completed / aborted /
 * failed）时广播一次，带上刚结束回合所属的 Bot。只刷新当前正在看这个 Bot 目录的
 * 右栏；右栏没挂载（未打开）时请求直接丢弃，不排队、不报错。
 */

type Listener = (botId: string) => void;

const listeners = new Set<Listener>();

/** 订阅刷新请求；返回退订函数。 */
export function onWorkspaceRefresh(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** 广播一次刷新请求。 */
export function requestWorkspaceRefresh(botId: string): void {
  // 复制一份再遍历：回调里可能退订（React 严格模式下的双挂载）
  for (const fn of [...listeners]) fn(botId);
}
