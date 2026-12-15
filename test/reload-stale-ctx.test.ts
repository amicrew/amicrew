/**
 * 资源重载后的扩展 ctx 失效 —— 回归测试。
 *
 * 背景：技能市场 / MCP 配置变更会让 pi `session.reload()`。
 * reload 会**作废旧的扩展 ctx**（旧 ctx 调任何方法都抛
 * "This extension ctx is stale after session replacement or reload"），
 * 并重新执行扩展 factory，把**新的** ctx 交出来。
 *
 * amicrew 的 BotRuntime 若缓存了旧 ctx，重载后的第一轮对话必然失败 ——
 * 这就是技能市场上线后「和 bot 对话直接报错」的根因。
 *
 * 本测试走真实链路（真 DefaultResourceLoader + 真 AgentSession，无模型请求）：
 * 重载 → 再发消息 → 断言错误信息里**没有** stale 字样。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { EventBus } from "../server/events/bus.ts";
import { BotRuntime } from "../server/runtime/botRuntime.ts";
import type { Bot, EventEnvelope } from "../server/protocol/types.ts";

function botFixture(workspacePath: string): Bot {
  return {
    id: "leo",
    name: "Leo",
    isPrimary: true,
    workspacePath,
    skillIds: [],
    mcpIds: [],
    cronTaskIds: [],
    status: "idle",
  };
}

/** 收集总线上的所有事件（用来抓 turn.failed 里的错误正文）。 */
function collectEvents(bus: EventBus): EventEnvelope[] {
  const events: EventEnvelope[] = [];
  bus.subscribe({
    push: (envelope) => {
      events.push(envelope);
    },
    replay: () => ({ events: [], gap: false }),
  });
  return events;
}

/** 等回合落终态（turn.failed / turn.finished 之一出现）。 */
async function waitTurnEnd(events: EventEnvelope[]): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (events.some((e) => e.topic === "turn.failed" || e.topic === "turn.finished")) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("资源重载后再发消息，不会撞上「扩展 ctx 已失效」", async () => {
  await withTempHome(async (home) => {
    const bot = botFixture(path.join(home, "ws"));
    const bus = new EventBus();
    const events = collectEvents(bus);
    const rt = await BotRuntime.create({ bot, sessionId: "s1", bus });

    // 技能 / MCP 配置变更 → 立即重载（pi 会作废旧扩展 ctx 并换新的）
    const reloaded = await rt.reloadResources();
    assert.equal(reloaded, true, "空闲时重载资源应当成功");

    // 重载后发消息：走的是**新的**扩展 ctx。
    // 没有可用模型时这一轮必然失败，但失败原因不该是 stale ctx。
    let thrown: string | undefined;
    try {
      await rt.send({ text: "在吗", source: { kind: "user" } });
    } catch (err) {
      thrown = err instanceof Error ? err.message : String(err);
    }
    await waitTurnEnd(events);

    const turnErrors = events
      .filter((e) => e.topic === "turn.failed")
      .map((e) => {
        const data = e.data as { turn?: { error?: { message?: string } } };
        return data.turn?.error?.message ?? "";
      });

    const all = [thrown ?? "", ...turnErrors].join("\n");
    assert.ok(
      !all.includes("stale"),
      `重载后不该出现 stale ctx 错误，实际错误：\n${all}`,
    );

    // 回合收尾后再销毁 —— 回合进行中 dispose 会作废 ctx（那是 pi 的语义，不是本 bug）。
    rt.dispose();
  });
});
