/**
 * 消息塑形 —— 纯函数单测。
 *
 * 全部用**结构化的假消息**：塑形只认 role / customType / content / timestamp，
 * 不需要真的开 pi 会话。摘要调用不在被测范围内（`summarizeRounds` 需要网络），
 * 这里只验证「摘要文本作为参数传进来之后发生什么」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CONFIG,
  DEFAULT_SUMMARY_PROMPT,
  SUMMARY_GUIDE,
  clearPlanLog,
  clearShapingMemo,
  estimateTextTokens,
  isRoundStart,
  logPlan,
  normalizeShapingConfig,
  planShaping,
  clearShapingFailure,
  markShapingFailure,
  shapingFailureActive,
  SUMMARY_FAILURE_COOLDOWN_MS,
  renderTranscript,
  lengthGuidance,
  type ShapeMessage,
} from "../server/runtime/shaping.ts";
import { AMICREW_SHAPING_CUSTOM_TYPE } from "../server/storage/amicrewTypes.ts";

/** 测试里会带一些塑形不关心的字段（api / usage / toolCallId…），用开放类型装。 */
type Msg = ShapeMessage & Record<string, unknown>;

let clock = 1_700_000_000_000;

/** 用户输入（amicrew.message：web / 飞书 / 定时任务 / 派发全走这个）。 */
function prompt(text: string, extra: Partial<ShapeMessage> = {}): Msg {
  return {
    role: "custom",
    customType: "amicrew.message",
    content: `[2026-12-02 12:00] ${text}`,
    display: true,
    details: { note: false },
    timestamp: clock++,
    ...extra,
  };
}

function note(text: string): Msg {
  return prompt(text, { details: { note: true } });
}

function assistant(
  text: string,
  opts: { tool?: boolean; stopReason?: string; error?: string } = {},
): Msg {
  const content: unknown[] = [];
  if (text) content.push({ type: "text", text });
  if (opts.tool) content.push({ type: "toolCall", id: `c${clock}`, name: "bash", arguments: {} });
  return {
    role: "assistant",
    content,
    api: "anthropic",
    provider: "test",
    model: "test-model",
    usage: { inputTokens: 1, outputTokens: 1 },
    stopReason: opts.stopReason ?? "stop",
    timestamp: clock++,
    ...(opts.error ? { errorMessage: opts.error } : {}),
  };
}

function toolResult(text: string, opts: { isError?: boolean } = {}): Msg {
  return {
    role: "toolResult",
    toolCallId: `c${clock}`,
    toolName: "bash",
    content: [{ type: "text", text }],
    isError: opts.isError ?? false,
    timestamp: clock++,
  };
}

function thinking(text: string): Msg {
  return { role: "assistant", content: [{ type: "thinking", thinking: text }], timestamp: clock++ };
}

/** 一轮：prompt → （工具过程）→ 最终回复 */
function round(
  question: string,
  answer: string,
  opts: { tools?: boolean } = {},
): Msg[] {
  const out: Msg[] = [prompt(question)];
  if (opts.tools) {
    out.push(thinking("想一想"), assistant("先跑一下", { tool: true }));
    out.push(toolResult("工具输出：一大堆细节"));
    out.push(assistant("", { tool: true }));
    out.push(toolResult("工具输出：更多细节"));
  }
  out.push(assistant(answer));
  return out;
}

const PLAN = { budgetTokens: 20000, keepRatio: 0.7 };

function shape(messages: Msg[], opts: Partial<typeof PLAN> = {}) {
  return planShaping(messages, { ...PLAN, ...opts });
}

test("过程折叠：已结束的轮只剩 prompt + 最终文字", () => {
  const messages = [...round("第一个问题", "第一个答案", { tools: true }), ...round("第二个问题", "第二个答案", { tools: true }), prompt("第三个问题")];
  const plan = shape(messages);

  assert.equal(plan.changed, true);
  const roles = plan.messages.map((m) => m.role);
  assert.deepEqual(roles, ["custom", "assistant", "custom", "assistant", "custom"]);
  // 工具调用、工具结果、thinking、中途叙述全部消失
  assert.equal(plan.messages.some((m) => m.role === "toolResult"), false);
  assert.equal(plan.messages.some((m) => m.content && JSON.stringify(m.content).includes("toolCall")), false);
  assert.equal(plan.messages.some((m) => JSON.stringify(m.content ?? "").includes("先跑一下")), false);
  assert.equal(plan.messages[1]?.content && (plan.messages[1]!.content as { text: string }[])[0]!.text, "第一个答案");
  // 在飞的末轮（还没有回复）原样保留
  assert.equal(plan.messages[4], messages[messages.length - 1]);
});

test("末轮在飞：工具调用与结果都留着", () => {
  const done = round("老问题", "老答案");
  const flying = [prompt("新问题"), assistant("查一下", { tool: true }), toolResult("输出内容")];
  const plan = shape([...done, ...flying]);
  const tail = plan.messages.slice(-3);
  assert.deepEqual(
    tail.map((m) => m.role),
    ["custom", "assistant", "toolResult"],
  );
});

test("steer 切开的前半段（倒数第二轮、仍带 tool_use）原样保留", () => {
  const messages = [
    ...round("老问题", "老答案"),
    prompt("被切开的问题"),
    assistant("跑工具", { tool: true }),
    toolResult("工具结果"),
    prompt("补充一句（steer）"),
    assistant("收尾答案"),
  ];
  const plan = shape(messages);
  // 老轮被折成两条；被切开那轮的 prompt/tool_use/toolResult 全在
  const kept = plan.messages.slice(2);
  assert.equal(kept.length, 5);
  assert.equal(kept[1]?.role, "assistant");
  assert.ok(JSON.stringify(kept[1]!.content).includes("toolCall"));
  assert.equal(kept[2]?.role, "toolResult");
});

test("中断轮：倒数第二轮宽限整轮，更早的折成一条普通回复", () => {
  const messages = [
    ...round("第一轮", "第一轮答案"),
    prompt("第二轮（被中断）"),
    assistant("我查到这里", { tool: true }),
    toolResult("工具输出"),
    assistant("", { stopReason: "aborted", error: "Operation aborted" }),
    ...round("第三轮", "第三轮答案"),
    prompt("第四轮（在飞）"),
  ];
  const plan = shape(messages);
  const flat = plan.messages;

  // 第二轮在倒数第三位 → 折叠：prompt + 一条 stop 回复，正文带 provider 原话
  const failed = flat.filter((m) => m.role === "assistant" && JSON.stringify(m.content).includes("Operation aborted"));
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.stopReason, "stop");
  assert.equal("errorMessage" in failed[0]!, false);
  assert.ok(JSON.stringify(failed[0]!.content).includes("我查到这里"));
  assert.equal(flat.some((m) => m.role === "toolResult"), false);
});

test("中断轮宽限恰好一轮：连续两个中断轮，只有最近那个整轮留着", () => {
  const messages = [
    ...round("正常一轮", "答案"),
    prompt("中断 A"),
    assistant("A 干活", { tool: true }),
    toolResult("A 结果"),
    assistant("", { stopReason: "aborted" }),
    prompt("中断 B"),
    assistant("B 干活", { tool: true }),
    toolResult("B 结果"),
    assistant("", { stopReason: "error", error: "boom" }),
    prompt("新问题"),
  ];
  const plan = shape(messages);
  const toolResults = plan.messages.filter((m) => m.role === "toolResult");
  // 只有一个工具结果活着 —— 倒数第二轮（中断 B）
  assert.equal(toolResults.length, 1);
  assert.ok(JSON.stringify(toolResults[0]!.content).includes("B 结果"));
  // 中断 A 已折叠成带错误文本的普通回复
  assert.ok(plan.messages.some((m) => JSON.stringify(m.content).includes("（已中断）")));
});

test("正常结束的轮不受宽限影响（倒数第二轮照折）", () => {
  const messages = [
    ...round("最后一轮之前", "答案", { tools: true }),
    prompt("最后一轮（在飞）"),
  ];
  const plan = shape(messages);
  assert.deepEqual(
    plan.messages.map((m) => m.role),
    ["custom", "assistant", "custom"],
  );
});

test("没有文字的失败轮：兜底成「（已中断）」", () => {
  const messages = [
    prompt("要失败的一轮"),
    assistant("", { stopReason: "error" }),
    prompt("下一轮"),
    prompt("再下一轮"),
    prompt("在飞"),
  ];
  const plan = shape(messages);
  assert.ok(plan.messages.some((m) => JSON.stringify(m.content).includes("（已中断）")));
});

test("工具结果里的错误作为失败文本", () => {
  const messages = [
    prompt("第一轮"),
    assistant("", { tool: true }),
    toolResult("command not found: foo", { isError: true }),
    assistant("", { stopReason: "error" }),
    prompt("第二轮"),
    prompt("第三轮"),
    prompt("在飞"),
  ];
  const plan = shape(messages);
  assert.ok(plan.messages.some((m) => JSON.stringify(m.content).includes("command not found: foo")));
});

test("留言不是轮起点，也不会被丢掉", () => {
  assert.equal(
    isRoundStart({ role: "custom", customType: "amicrew.message", details: { note: true } }),
    false,
  );
  const messages = [
    ...round("真问题", "真答案", { tools: true }),
    note("这是我插的一句留言"),
    ...round("第二个问题", "第二个答案"),
  ];
  const plan = shape(messages);
  // 留言贴在它所在的那一轮里，折叠后仍然可见
  assert.ok(plan.messages.some((m) => JSON.stringify(m.content).includes("插的一句留言")));
});

test("pi 的压缩摘要原位保留，只压它后面的轮", () => {
  const messages: Msg[] = [
    { role: "compactionSummary", summary: "早先的内容都被压了", tokensBefore: 90000, timestamp: clock++ },
    ...round("压缩后第一轮", "答案一", { tools: true }),
    ...round("压缩后第二轮", "答案二"),
    prompt("在飞"),
  ];
  const plan = shape(messages);
  assert.equal(plan.messages[0]?.role, "compactionSummary");
  assert.deepEqual(
    plan.messages.slice(1).map((m) => m.role),
    ["custom", "assistant", "custom", "assistant", "custom"],
  );
});

test("一条 prompt 都没有：原样返回、不需要改写", () => {
  const messages: Msg[] = [assistant("我从哪来的"), toolResult("结果")];
  const plan = shape(messages);
  assert.equal(plan.changed, false);
  assert.equal(plan.dropped.length, 0);
});

test("没有过程消息可丢的会话：changed = false", () => {
  const messages = [...round("一", "答案一"), ...round("二", "答案二"), prompt("在飞")];
  const plan = shape(messages);
  assert.equal(plan.changed, false);
});

test("超预算：从最新往回保留约 keepRatio，切点之前的轮整批换摘要", () => {
  const filler = "a".repeat(4000); // ≈1000 token
  const messages: Msg[] = [];
  for (let i = 0; i < 10; i++) messages.push(...round(`问题 ${i} ${filler}`, `答案 ${i} ${filler}`));
  messages.push(prompt("在飞的那一轮"));

  const plan = shape(messages, { budgetTokens: 3000, keepRatio: 0.7 });
  // 每轮 ≈2008 token；预算 3000 触发，保留目标 2100 → 只留 1 个已结束轮
  assert.equal(plan.stats.dropped, 9);
  assert.equal(plan.stats.kept, 2); // 1 个已结束 + 1 个在飞
  assert.ok(plan.dropped.length > 0);
  // 摘要在最前，紧跟其后的仍然是最后那个已结束轮
  const withSummary = plan.withSummary(`${SUMMARY_GUIDE}\n摘要正文`);
  assert.equal(withSummary[0]?.customType, AMICREW_SHAPING_CUSTOM_TYPE);
  assert.equal(withSummary[0]?.content, `${SUMMARY_GUIDE}\n摘要正文`);
  assert.ok(JSON.stringify(withSummary[1]!.content).includes("问题 9"));
  // 被换掉的轮确实没了
  assert.equal(JSON.stringify(withSummary).includes("问题 0 "), false);
});

test("未超预算：过程照样折叠，但一轮都不换、不生成摘要", () => {
  const messages = [...round("一", "答案一"), ...round("二", "答案二"), prompt("在飞")];
  const plan = shape(messages, { budgetTokens: 20000 });
  assert.equal(plan.dropped.length, 0);
  assert.equal(plan.stats.kept, 3);
  assert.equal(plan.messages.some((m) => m.customType === AMICREW_SHAPING_CUSTOM_TYPE), false);
});

test("budgetTokens = 0：不设上限，只做过程清理", () => {
  const filler = "a".repeat(40000);
  const messages = [...round(filler, filler), ...round(filler, filler), prompt("在飞")];
  const plan = shape(messages, { budgetTokens: 0 });
  assert.equal(plan.dropped.length, 0);
});

test("已有 amicrew.shaping 摘要：以它为起点，它之前的消息不进预算、不再喂给摘要器", () => {
  clearShapingMemo();
  const filler = "a".repeat(4000);
  const messages: Msg[] = [
    ...round(`远古问题 ${filler}`, `远古答案 ${filler}`),
    {
      role: "custom",
      customType: AMICREW_SHAPING_CUSTOM_TYPE,
      content: `${SUMMARY_GUIDE}\n这是一段旧摘要`,
      display: false,
      timestamp: clock++,
    },
    ...round("之后的一轮", "之后的答案", { tools: true }),
    prompt("在飞"),
  ];
  const plan = shape(messages, { budgetTokens: 3000 });
  // 旧摘要那一段不进预算 → 不该触发换轮
  assert.equal(plan.dropped.length, 0);
  // 旧摘要原样留在请求里（不重复生成）
  const marker = plan.messages.find((m) => m.customType === AMICREW_SHAPING_CUSTOM_TYPE);
  assert.ok(marker && String(marker.content).includes("这是一段旧摘要"));
  // 起点之前的消息被彻底忽略：远古轮不在结果里
  assert.equal(JSON.stringify(plan.messages).includes("远古问题"), false);
});

test("再次触发：旧摘要 + 新切点前的轮，产出仍是**一条**摘要消息", () => {
  clearShapingMemo();
  const filler = "a".repeat(4000);
  const messages: Msg[] = [
    {
      role: "custom",
      customType: AMICREW_SHAPING_CUSTOM_TYPE,
      content: `${SUMMARY_GUIDE}\n旧摘要正文`,
      display: false,
      timestamp: clock++,
    },
    ...round(`a ${filler}`, `b ${filler}`),
    ...round(`c ${filler}`, `d ${filler}`),
    ...round(`e ${filler}`, `f ${filler}`),
    prompt("在飞"),
  ];
  const plan = shape(messages, { budgetTokens: 3000 });
  assert.ok(plan.dropped.length > 0);
  // 旧摘要文本要一起喂给摘要器（否则第一批历史彻底消失）
  assert.equal(plan.prevSummary, `${SUMMARY_GUIDE}\n旧摘要正文`);
  const out = plan.withSummary(`${SUMMARY_GUIDE}\n新摘要`);
  assert.equal(out.filter((m) => m.customType === AMICREW_SHAPING_CUSTOM_TYPE).length, 1);
});

test("同一进程内的下个请求：靠内存记忆接住起点，不重复丢轮", () => {
  clearShapingMemo("s_test");
  const filler = "a".repeat(4000);
  const messages: Msg[] = [];
  for (let i = 0; i < 6; i++) messages.push(...round(`问题 ${i} ${filler}`, `答案 ${i} ${filler}`));
  messages.push(prompt("在飞"));

  const first = planShaping(messages, { budgetTokens: 3000, keepRatio: 0.7, sessionKey: "s_test" });
  assert.ok(first.dropped.length > 0);
  first.commit(`${SUMMARY_GUIDE}\n第一次摘要`);

  // pi 的 agent.state.messages 还没有这条摘要（写盘不刷新状态）—— 记忆要顶住
  const again = planShaping(messages, { budgetTokens: 3000, keepRatio: 0.7, sessionKey: "s_test" });
  const againMarker = again.messages.find((m) => m.customType === AMICREW_SHAPING_CUSTOM_TYPE);
  assert.ok(againMarker, "记忆没接住 → 摘要会在请求里消失");
  assert.ok(String(againMarker.content).includes("第一次摘要"));
  // 起点之后的轮照常折叠，但边界还是上次那条摘要的位置
  assert.equal(JSON.stringify(again.messages).includes("问题 0 "), false);

  clearShapingMemo("s_test");
});

test("落盘 marker 记锚点：重启后从保留轮接回来，不把保留轮一起作废", () => {
  // 实际顺序：摘要只能 append 到会话尾部，保留轮排在它**前面**。
  // 起点若取 marker 自己的位置 → 保留轮全被当成「已被代表」，一写摘要就清空上下文。
  clearShapingMemo("s_anchor");
  const filler = "a".repeat(2000);
  const messages: Msg[] = [];
  for (let i = 0; i < 6; i++) messages.push(...round(`问题 ${i} ${filler}`, `答案 ${i} ${filler}`));

  const first = planShaping(messages, { budgetTokens: 3000, keepRatio: 0.7, sessionKey: "s_anchor" });
  assert.ok(first.dropped.length > 0);
  assert.ok(first.stats.kept > 0);
  assert.ok(first.anchor.before || first.anchor.after);

  const marker: Msg = {
    role: "custom",
    customType: AMICREW_SHAPING_CUSTOM_TYPE,
    content: `${SUMMARY_GUIDE}\n落盘摘要`,
    display: false,
    details: { level: first.stats.level, ...first.anchor },
    timestamp: clock++,
  };
  // 清掉内存记忆 = 模拟重启：只剩磁盘上那条 marker
  clearShapingMemo("s_anchor");
  const onDisk = [...messages, marker, ...round(`重启后的问题 ${filler}`, `重启后的答案 ${filler}`)];
  const again = planShaping(onDisk, { budgetTokens: 3000, keepRatio: 0.7, sessionKey: "s_anchor" });

  // 摘要只有一条且在最前（marker 本体在尾部，不能被当成消息发出去）
  const markers = again.messages.filter((m) => m.customType === AMICREW_SHAPING_CUSTOM_TYPE);
  assert.equal(markers.length, 1);
  assert.ok(String(again.messages[0]?.content).includes("落盘摘要"));
  // 保留轮接回来了；被摘要代表的老轮不再出现
  assert.ok(again.stats.kept > 0, "保留轮被当成「已代表」清空了");
  assert.ok(JSON.stringify(again.messages).includes("重启后的问题"));
  assert.ok(JSON.stringify(again.messages).includes("问题 5 "));
  assert.equal(JSON.stringify(again.messages).includes("问题 0 "), false);

  clearShapingMemo("s_anchor");
});

test("摘要渲染：只出「用户 / 模型」两栏，不夹工具细节", () => {
  const text = renderTranscript([
    prompt("帮我看构建"),
    thinking("思考一下"),
    assistant("", { tool: true }),
    toolResult("巨大的日志"),
    assistant("找到了，是 tsc 报错"),
  ]);
  assert.ok(text.includes("【用户】"));
  assert.ok(text.includes("tsc 报错"));
  assert.equal(text.includes("巨大的日志"), false);
});

test("长度交代：目标进提示词，我们不做截断", () => {
  const guide = lengthGuidance(2000);
  assert.ok(guide.includes("2000 token"));
  assert.ok(guide.includes("2667 汉字"));
  assert.ok(guide.includes("以内"));
});

test("默认摘要提示词是三段式提炼，不许逐条复述", () => {
  assert.ok(DEFAULT_SUMMARY_PROMPT.includes("【主线】"));
  assert.ok(DEFAULT_SUMMARY_PROMPT.includes("【结论】"));
  assert.ok(DEFAULT_SUMMARY_PROMPT.includes("【未完成】"));
  assert.ok(DEFAULT_SUMMARY_PROMPT.includes("提炼而不是复述"));
});

test("配置归一化：非法值退回默认，空白提示词按默认处理", () => {
  const config = normalizeShapingConfig({
    budgetTokens: -5,
    keepRatio: 7,
    summaryPrompt: "   ",
    summaryMaxTokens: 10,
    summaryThinking: "follow",
  });
  assert.equal(config.budgetTokens, DEFAULT_CONFIG.budgetTokens);
  assert.equal(config.keepRatio, DEFAULT_CONFIG.keepRatio);
  assert.equal(config.summaryPrompt, DEFAULT_SUMMARY_PROMPT);
  assert.equal(config.summaryMaxTokens, DEFAULT_CONFIG.summaryMaxTokens);
  // 摘要思考强度没有 follow：默认 low，非法值退回默认
  assert.equal(config.summaryThinking, "low");
  assert.equal(normalizeShapingConfig({ summaryThinking: "high" }).summaryThinking, "high");
  assert.equal(normalizeShapingConfig({}).summaryThinking, DEFAULT_CONFIG.summaryThinking);
  assert.equal(normalizeShapingConfig({ budgetTokens: 0 }).budgetTokens, 0);
});

test("摘要失败冷却：冷却期内不再重试，过点自动解除", () => {
  clearShapingMemo();
  assert.equal(shapingFailureActive("s_cool", 1000), false);
  markShapingFailure("s_cool", 1000);
  assert.equal(shapingFailureActive("s_cool", 1000 + 1000), true);
  assert.equal(shapingFailureActive("s_cool", 1000 + SUMMARY_FAILURE_COOLDOWN_MS + 1), false);
  // 成功一次就把失败记录清掉
  markShapingFailure("s_cool", 5000);
  clearShapingFailure("s_cool");
  assert.equal(shapingFailureActive("s_cool", 5000), false);
});

test("确定性：同样输入两次调用结果一致", () => {
  const messages = [...round("一", "答案一", { tools: true }), ...round("二", "答案二"), prompt("在飞")];
  const a = shape(messages);
  const b = shape(messages);
  assert.deepEqual(a.stats, b.stats);
  assert.deepEqual(
    a.messages.map((m) => [m.role, m.timestamp]),
    b.messages.map((m) => [m.role, m.timestamp]),
  );
});

test("记账日志去重：同一会话同一形态只打一次，形态变了立刻打", () => {
  clearPlanLog();
  const shapes: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    shapes.push(args.map(String).join(" "));
  };
  try {
    const plan = shape([...round("一", "答案一", { tools: true }), prompt("在飞")]);
    logPlan("t", plan, "fold", "s_log");
    logPlan("t", plan, "fold", "s_log"); // 同形态：静默
    assert.equal(shapes.length, 1, "同一形态只打一次");
    assert.equal(shapes[0]!.includes("fold=only"), true);

    // 又一轮被折进来 → 形态变了，必须打
    logPlan("t", shape([...round("一", "答案一", { tools: true }), ...round("二", "答案二", { tools: true }), prompt("在飞")]), "fold", "s_log");
    assert.equal(shapes.length, 2, "形态变化要打");

    // 换会话：互不影响
    const other = shape([...round("一", "答案一", { tools: true }), prompt("在飞")]);
    logPlan("t", other, "fold", "s_log2");
    assert.equal(shapes.length, 3, "不同会话各自记账");

    // 摘要形态带着 mode 区分，不会和折叠形态混
    logPlan("t", other, "summary", "s_log2");
    assert.equal(shapes.length, 4);
  } finally {
    console.log = original;
    clearPlanLog();
  }
});
