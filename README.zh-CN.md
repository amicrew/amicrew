<p align="center">
  <img src="assets/logo-256.png" width="128" alt="AmiCrew">
</p>

<h1 align="center">AmiCrew</h1>

<p align="center"><b>你本机的 Super-Agents —— 打造和你一起成长的机器人伙伴。</b></p>

<p align="center"><a href="README.md">English</a> | 简体中文</p>

接上 IM，把电脑交给它 —— 好了，你拥有了自己的 personal agent。

## 功能

**简化沟通心智** —— 以 Bot 为核心：每个 Bot 都是一个独立的个体，有自己的脾气、记忆和职责。像和人聊天那样和它聊，上下文不设上限，不用每次从头交代背景。需要个前端开发？建一个前端 Bot。需要个外语老师？建一个外教 Bot。你需要什么角色，就建什么伙伴。

**非常轻量** —— 消息塑形只把结论和证据留在对话里，记忆只留真正要紧的事。日常够用，token 账单也好看。

**自由透明** —— 没有任何东西藏在预设后面。开箱即用，每一项也都能自己改。

**数据安全** —— 完全跑在本机，没有遥测，不回传任何数据。唯一的网络请求，是发往**你自己配置**的模型服务和 MCP 服务器。

## 界面

![AmiCrew 主界面](assets/screenshot-home.png)

## 快速开始

需要 Node.js 22.19+。

**一行命令（npx，推荐）**

```bash
npx amicrew
```

自动装到 `~/.amicrew/app`、起服务、开浏览器（Windows / macOS / Linux 通用；`--no-open` 不开窗，`--port` 换端口）。
升级：再敲一次 `npx amicrew@latest`；Bot 自己的 `amicrew_selfupdate` 也能在 npm 形态下直接升（装最新版后重启）。

**从源码跑（开发用）**

```bash
git clone https://github.com/amicrew/amicrew.git
cd amicrew
npm install
npm run dev
```

打开 <http://127.0.0.1:5175>，主 Bot 会在首次启动时自动创建。

如果本机已经跑着一个 AmiCrew 实例，给开发用的这份换个数据目录和端口，免得两边共用状态：

```bash
AMICREW_HOME=~/.amicrew-dev npm run dev -- --port 5176
```

**接入模型** —— 打开 **配置 › 模型**，从名单里选一个提供商（内置 43 个）填入 API key；没有你用的那家，就在同一页底部加一个自定义端点（OpenAI 兼容或 Anthropic 兼容）。（从 pi 迁过来的话 `npx amicrew auth import --from ~/.pi/agent` 会把现有 `auth.json` / `models.json` 拷过来；其他命令看 `npx amicrew --help`。）

## 本地开发

```bash
npm run web:dev
```

前端跑在 <http://127.0.0.1:5176>，改代码即时生效；后端还是上面那个 5175，两个要一起开着。

发布构建（编译 `server` → `dist/` + 构建前端）：`npm run build`。

## 关于沙箱

没有沙箱。我自己每天都在用 AmiCrew，从没觉得需要它 —— Bot 守则里写清楚了边界，现在的旗舰模型也足够聪明、足够克制。再说了，真要失控的模型，也不是几行简单的读写权限约束代码能拴住的 🤷

所以请把它当成「你本机的另一个你」：只接入你信任的模型服务和 MCP 服务器。

## 文档

`docs/`：[功能行为](docs/features.md) · [页面与交互](docs/pages.md) · [上下文与记忆](docs/context.md) · [技能与 MCP](docs/integrations.md) · [RPC](docs/rpc.md) · [目录布局](docs/storage.md)

## 许可

[MIT](LICENSE)。项目处于早期阶段：核心功能可用且有测试覆盖，接口仍在演进。
