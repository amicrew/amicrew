/**
 * 「下一轮」队列的落盘快照 —— 重启不丢排队中的消息。
 *
 * 为什么需要：调度器的队列原本**纯内存**（`TurnScheduler.#queues`），
 * 进程一重启就整份消失。2026-12-10 的真实事故：用户两条消息被判成「下一轮」排队，
 * 紧接着一次自更新重启，队列原地蒸发 —— 消息既没进会话，也没人知道它被吞了。
 *
 * 落盘口径：
 *   - 只存**还没开跑**的项（出队那一刻它就变成了回合，真相在会话 jsonl 里）；
 *   - 每次入队 / 出队 / 撤回都整份重写（项数是个位数，写全量比做增量可靠）；
 *   - 写失败只告警，不阻断：队列是「附加保障」，不能反过来把消息发送打挂。
 *
 * 恢复口径：起来后**重新入队**（不重放判定、不重建回合壳），由正常 drain 流程消费。
 */
import { paths, readJsonFile, writeJsonFile } from "../paths.ts";
import { log } from "../log.ts";
import type { DeliveryTarget, SubmitInput } from "./turnScheduler.ts";

/** 一条待恢复的排队项。 */
export type StoredQueueItem = {
  botId: string;
  input: SubmitInput;
  ids: { messageId: string; turnId: string };
  createdAt: number;
  /** 出站投递目标（渠道消息才有）；重启后要重新登记，否则回复回不到原会话。 */
  delivery?: DeliveryTarget;
};

type FileShape = { version: 1; items: StoredQueueItem[] };

export class PendingQueueStore {
  #file: string;

  constructor(file?: string) {
    this.#file = file ?? paths.pendingQueueFile;
  }

  /** 读盘；文件不存在 / 损坏都当「没有排队项」。 */
  load(): StoredQueueItem[] {
    let raw: FileShape | undefined;
    try {
      raw = readJsonFile<FileShape>(this.#file);
    } catch (err) {
      log(`[queue] 读排队快照失败：${errText(err)}`);
      return [];
    }
    const items = raw?.items;
    if (!Array.isArray(items)) return [];
    return items.filter(
      (it): it is StoredQueueItem =>
        !!it &&
        typeof it.botId === "string" &&
        !!it.input &&
        typeof it.input.text === "string" &&
        !!it.ids &&
        typeof it.ids.turnId === "string" &&
        typeof it.ids.messageId === "string",
    );
  }

  /** 整份重写；空数组 = 删文件内容（留一个合法的空清单）。 */
  save(items: StoredQueueItem[]): void {
    try {
      writeJsonFile(this.#file, { version: 1, items } satisfies FileShape);
    } catch (err) {
      // 不抛：队列写不下去不该让用户的消息发不出去
      log(`[queue] 写排队快照失败：${errText(err)}`);
    }
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
