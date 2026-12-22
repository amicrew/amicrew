/**
 * 右栏文件树 → 输入框：把一个路径作为**整块**插进输入框。
 *
 * 为什么用这么一个小总线，而不是把 Composer 的状态提升到 App：
 * 两者是 App 里的兄弟节点，输入框的整块逻辑（内边距、整块删除、光标规则）全在
 * Composer 内部。提升状态要把那一整套一起搬上去；这里只让 Composer 订阅一个
 * 「请插入」请求，插入仍然走它自己的那条路径，零重复逻辑。
 *
 * 订阅者只有 Composer 一个；没挂载时请求直接丢弃（不排队、不报错）。
 */

export type InsertRequest = { path: string; kind: "dir" | "file" };

type Listener = (req: InsertRequest) => void;

const listeners = new Set<Listener>();

/** 订阅插入请求；返回退订函数。 */
export function onInsert(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** 请求把一个路径插进输入框（相对工作目录的路径）。 */
export function requestInsert(req: InsertRequest): void {
  // 复制一份再遍历：回调里可能退订（React 严格模式下的双挂载）
  for (const fn of [...listeners]) fn(req);
}
