/**
 * 测试公共工具：每个测试用独立的临时 AMICREW_HOME。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 创建临时 agentDir，并在测试结束后清理。 */
export function withTempHome<T>(fn: (home: string) => T | Promise<T>): Promise<T> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "amicrew-test-"));
  const prev = process.env.AMICREW_HOME;
  process.env.AMICREW_HOME = home;
  try {
    const result = fn(home);
    if (result instanceof Promise) {
      return result.finally(() => {
        if (prev === undefined) delete process.env.AMICREW_HOME;
        else process.env.AMICREW_HOME = prev;
        fs.rmSync(home, { recursive: true, force: true });
      });
    }
    if (prev === undefined) delete process.env.AMICREW_HOME;
    else process.env.AMICREW_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
    return Promise.resolve(result);
  } catch (err) {
    if (prev === undefined) delete process.env.AMICREW_HOME;
    else process.env.AMICREW_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
    throw err;
  }
}

/**
 * 去掉定时任务的「触发头」，取出正文。
 *
 * 定时任务触发的正文是 `本次任务由定时任务「<name>」触发。\n\n<正文>`。
 * 断言**正文**的用例用它，避免把头部格式钉死在每个测试里
 * （头的格式另有专门用例，见 `test/cron-trigger-header.test.ts`）。
 */
export function cronBody(text: string): string {
  const sep = text.indexOf("\n\n");
  return sep >= 0 && text.startsWith("本次任务由定时任务") ? text.slice(sep + 2) : text;
}
