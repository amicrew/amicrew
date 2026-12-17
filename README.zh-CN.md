<p align="center">
  <img src="assets/logo-256.png" width="128" alt="AmiCrew">
</p>

# AmiCrew

**你本机的 Super-Agents，打造和你一起成长的机器人伙伴。**

[English](README.md) | 简体中文

## 功能

**简化沟通心智** —— 以 Bot 为核心的设计，每个 Bot 都是独立的、可独当一面的个体。像与人沟通那样与 Bot 沟通，支持无限上下文。

**非常轻量** —— 独特的消息塑形机制，加上轻量的记忆机制，满足日常沟通，同时非常节省 token。

**自由透明** —— 没有任何东西藏在预设后面。开箱即用，也支持你自定义各种功能设置。

**数据安全** —— 完全运行在本地，没有遥测、不回传任何数据。唯一的网络请求，是发往**你自己配置**的模型服务和 MCP 服务器。

## 演示

*演示视频即将上线。*

## 快速开始

需要 Node.js 22.19+。

```bash
git clone https://github.com/amicrew/amicrew.git
cd amicrew
npm install && npm --prefix web install
npm run web:build
npm run serve
```

打开 <http://127.0.0.1:5175>，主 Bot 会在首次启动时自动创建。

**接入模型** —— 打开 **配置 › 模型**，从名单里选一个提供商（内置 43 个）填入 API key；没有你用的那家，就在同一页底部填自定义端点（OpenAI 兼容或 Anthropic 兼容）。密钥只写在本机的 `~/.amicrew/auth.json`。

**不设沙箱** —— Bot 以你的身份运行：能读写文件、执行命令。这是刻意的取舍 —— 一个不能动手的搭档帮不上忙。请只接入你信任的模型服务和 MCP 服务器。

## 文档

`docs/`：[功能行为](docs/features.md) · [页面与交互](docs/pages.md) · [技能与 MCP](docs/integrations.md) · [RPC](docs/rpc.md) · [目录布局](docs/storage.md)

## 许可

[MIT](LICENSE)。项目处于早期阶段：核心功能可用且有测试覆盖，接口仍在演进。
