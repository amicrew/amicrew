/**
 * 渠道入站附件 —— 飞书发来的图片 / 文件 / 语音落盘到 `工作目录/channels/feishu/`。
 *
 * 钉住四件事：
 *   1. 附件**先落盘再给路径**（不做 base64 内联），提示词里是子目录的绝对路径；
 *   2. 落点是 `工作目录/channels/<渠道id>/`，不污染工作目录根；
 *   2. 单个附件落盘失败**不废掉整条消息**，在清单里如实标「保存失败」；
 *   3. 正文里 `![image](key)` / `<file key=.../>` 这类占位标记必须被剔掉
 *      —— fileKey 对模型没用，留着只是噪音。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { ChannelManager } from "../server/channels/manager.ts";
import { writeFeishuConfig } from "../server/channels/config.ts";
import { UploadService } from "../server/storage/uploads.ts";
import { stripResourceTags } from "../server/channels/feishuChannel.ts";
import type { ChannelState, MessageSource } from "../server/protocol/types.ts";
import type {
  ChannelLike,
  InboundAttachment,
  InboundMessage,
  SchedulerLike,
} from "../server/channels/types.ts";

/** 假通道：把入站消息直接送给 manager。 */
class FakeChannel implements ChannelLike {
  state: ChannelState = "disconnected";
  detail: string | undefined;
  readonly marked: string[] = [];
  #onMessage: (msg: InboundMessage) => void | Promise<void>;

  constructor(onMessage: (msg: InboundMessage) => void | Promise<void>) {
    this.#onMessage = onMessage;
  }

  async connect(): Promise<void> {
    this.state = "connected";
  }
  async disconnect(): Promise<void> {
    this.state = "disconnected";
  }
  async send(): Promise<void> {}
  async markProcessing(messageId: string): Promise<void> {
    this.marked.push(messageId);
  }
  async clearProcessing(): Promise<void> {}

  async deliver(msg: Partial<InboundMessage> & { platformEventId: string }): Promise<void> {
    await this.#onMessage({
      chatId: "oc_bot",
      senderId: "ou_1",
      text: "",
      messageId: msg.platformEventId,
      createdAt: Date.now(),
      ...msg,
    });
  }
}

/** 假调度器：只记下模型实际会收到的文本。 */
class FakeScheduler implements SchedulerLike {
  readonly texts: string[] = [];

  async submit(
    _origin: "ui" | "channel" | "cron",
    input: { botId: string; text: string; source: MessageSource },
  ): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    this.texts.push(input.text);
    return { messageId: "msg_1", turnId: "turn_1", queued: false };
  }
}

function makeHarness(opts?: { maxBytes?: number }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicrew-att-"));
  const svc = new UploadService({
    destDir: () => dir,
    indexDir: () => path.join(dir, "_index"),
    ...(opts?.maxBytes ? { maxBytes: opts.maxBytes } : {}),
  });

  const bots = new BotRegistry();
  const scheduler = new FakeScheduler();
  const channels = new Map<string, FakeChannel>();
  const manager = new ChannelManager({
    bots,
    scheduler,
    index: new SessionIndex(),
    bus: new EventBus(),
    attachments: svc,
    createChannel: (botId, _config, handlers) => {
      const ch = new FakeChannel(handlers.onMessage);
      channels.set(botId, ch);
      return ch;
    },
  });

  const botId = bots.create({ name: "附件 Bot", workspacePath: dir }).id;
  writeFeishuConfig(botId, {
    appId: "cli_a",
    appSecret: "secret_a",
    allowedUsers: ["ou_1"],
    enabled: true,
  });

  return { dir, svc, manager, channels, scheduler, botId };
}

function att(partial: Partial<InboundAttachment> & { fileName: string }): InboundAttachment {
  return {
    kind: "image",
    mimeType: "image/png",
    bytes: Buffer.from("fake-bytes"),
    ...partial,
  };
}

test("渠道附件 · 图片与文件落盘后，提示词里给绝对路径", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    await h.manager.start(h.botId);
    const channel = h.channels.get(h.botId)!;

    await channel.deliver({
      platformEventId: "om_1",
      text: "看看这个",
      attachments: [
        att({ fileName: "image-20261130-213000.png", mimeType: "image/png" }),
        att({ kind: "file", fileName: "需求文档.md", mimeType: "text/markdown", bytes: Buffer.from("# hi") }),
      ],
    });

    // 两个文件都落到 工作目录/channels/feishu/ 下，且保持原名
    const attachDir = path.join(h.dir, "channels", "feishu");
    assert.ok(fs.existsSync(path.join(attachDir, "image-20261130-213000.png")), "图片应落盘到 channels/feishu");
    assert.ok(fs.existsSync(path.join(attachDir, "需求文档.md")), "文件应落盘到 channels/feishu");
    assert.ok(!fs.existsSync(path.join(h.dir, "需求文档.md")), "不应落在工作目录根");

    const text = h.scheduler.texts[0] ?? "";
    assert.ok(text.startsWith("看看这个"), "原文应保留在最前");
    assert.match(text, /已保存到工作目录/, "应说明附件已落盘");
    assert.ok(text.includes(path.join(attachDir, "image-20261130-213000.png")), "应给图片绝对路径");
    assert.ok(text.includes(path.join(attachDir, "需求文档.md")), "应给文件绝对路径");

    assert.equal(channel.marked[0], "om_1", "应给飞书侧打处理中表情");
    fs.rmSync(h.dir, { recursive: true, force: true });
  });
});

test("渠道附件 · 纯附件消息（没有文字）也要跑回合", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    await h.manager.start(h.botId);
    const channel = h.channels.get(h.botId)!;

    await channel.deliver({
      platformEventId: "om_2",
      text: "",
      attachments: [att({ fileName: "image-20261130-213001.png" })],
    });

    assert.equal(h.scheduler.texts.length, 1, "纯图片消息应提交回合");
    assert.match(h.scheduler.texts[0] ?? "", /已保存到工作目录/);
    fs.rmSync(h.dir, { recursive: true, force: true });
  });
});

test("渠道附件 · 超过上限的文件不丢整条消息，标注保存失败", async () => {
  await withTempHome(async () => {
    // 上限压到 4 字节，稳定触发
    const h = makeHarness({ maxBytes: 4 });
    await h.manager.start(h.botId);
    const channel = h.channels.get(h.botId)!;

    await channel.deliver({
      platformEventId: "om_3",
      text: "这个大吗",
      attachments: [att({ kind: "file", fileName: "大文件.zip", bytes: Buffer.from("0123456789") })],
    });

    const text = h.scheduler.texts[0] ?? "";
    assert.match(text, /^这个大吗/, "原文仍要进来");
    assert.match(text, /大文件\.zip.*保存失败/, "超限附件应标注保存失败");
    assert.ok(!fs.existsSync(path.join(h.dir, "channels", "feishu", "大文件.zip")), "超限文件不应落盘");
    fs.rmSync(h.dir, { recursive: true, force: true });
  });
});

test("渠道附件 · 正文里的资源占位标记被剔掉", () => {
  assert.equal(stripResourceTags("![image](img_v2_abc)"), "");
  assert.equal(stripResourceTags('看图 ![image](img_v2_abc) 谢谢'), "看图  谢谢");
  assert.equal(stripResourceTags('<file key="file_v2_x" name="a.png"/>'), "");
  assert.equal(stripResourceTags('<audio key="aud_1" duration="12s"/>'), "");
  assert.equal(stripResourceTags("普通文本"), "普通文本", "无标记时原样返回");
});
