/**
 * Bot 提示词规范 —— 每个 Bot 的 `AGENT.md` 必须含四个基础章节。
 *
 * 只是「格式规范」：章节必须出现，内容由写的人按该 Bot 的职责写实。
 * 主 Bot 用 `amicrew_bot` 建 / 改其他 Bot 的提示词时按这个规范校验（见 tool.ts）；
 * 用户在页面上手改不拦（那是用户的地盘）。
 */
export const BOT_PROMPT_SECTIONS = ["身份", "使命", "沟通风格", "边界"] as const;

/** 返回提示词里缺失的基础章节名（空数组 = 合规）。 */
export function missingBotPromptSections(text: string): string[] {
  return BOT_PROMPT_SECTIONS.filter((name) => {
    const re = new RegExp(`^#{1,3}[ \\t]*${name}[ \\t]*[:：]?[ \\t]*$`, "m");
    return !re.test(text);
  });
}

/** 不合规时的报错文案（把缺哪几节说清楚，模型照着重写一次即可）。 */
export function botPromptSpecError(missing: string[]): string {
  return (
    `botPrompt 缺少基础章节：${missing.map((s) => `## ${s}`).join(" / ")}。` +
    `Bot 提示词必须含 ${BOT_PROMPT_SECTIONS.map((s) => `## ${s}`).join(" / ")} 四个二级章节，请补齐后重试。`
  );
}
