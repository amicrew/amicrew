<p align="center">
  <img src="assets/logo-256.png" width="128" alt="AmiCrew">
</p>

<h1 align="center">AmiCrew</h1>

<p align="center"><b>各司其职的 Bot 伙伴</b></p>

<p align="center">简体中文 | <a href="README.en.md">English</a></p>

AmiCrew —— 以 Bot 为核心的 AI Agent 平台。易用、好用、高性价比。

https://github.com/user-attachments/assets/25820d8c-2a92-4d3e-b35b-f25afa533588

## 为什么是 AmiCrew

### 一屋子同伴，不只是一个工具

每个 Bot 都是独立个体：自己的工作目录、自己的身份、自己的记忆、自己的个性。同时，它们都认得你。

需要个前端开发？建一个前端 Bot。需要个外语老师？建个外教 Bot。

左栏是仿 IM 的 Bot 列表，未读、待办、正在跑的任务都挂在头像上。市面上的 AI 大多是「会话」：聊完就沉底，换个话题又从零开始。这里你面对的是「一屋子同伴」—— 谁在忙、谁在等你、谁欠着件事，一眼就看得见。你不只是在用 AI 工具，而是在跟一群同伴共事。

### Bot 之间能派活，还能开分身

Bot 可以把合适的活派给别的 Bot，结果自动回投到你的会话里。

一件事想并发做？开个分身（`/avatar`）—— 同一个 Bot、同一个工作目录、全新的上下文，跑完结论自动贴回来。

### 上下文不会越聊越贵

每次请求前，消息塑形把已经结束的回合压成「一问一答」，只留结论和证据。你只管与 Bot 聊，token 账单还很好看。

长期记忆分两区（长期 / 近期），每天第一次开口时程序自动把昨天复盘成一条主线 —— 它会记得你上周说过什么。

### 它真的会长大

git clone 安装模式下，主 Bot 有自更新能力：自己改代码、跑测试、验证、重启，失败自动回滚。想要什么功能，它改完就生效。

定时任务 + 待办让它一直在那儿：闹钟是「几点干什么」，待办是「要干什么」；Bot 自己给自己派的活要你点头才执行。

### 跑在你自己电脑上

没有遥测，不回传任何数据。唯一的网络请求，是发往**你自己配置**的模型服务和 MCP 服务器。

接上飞书 / 钉钉 / Telegram / Discord / Slack / Mattermost，人在外面也能使唤它们。

## 界面预览

<table>
  <tr>
    <td colspan="3" align="center">
      <b>主界面</b> · 仿 IM 的 Bot 列表，未读 / 待办 / 正在跑的都挂在头像上<br><br>
      <img src="assets/screenshot-home.png" alt="主界面" width="310">
      <br><br>
    </td>
  </tr>
  <tr>
    <td width="33%" align="center">
      <b>记忆</b> · 长期 / 近期两区，字数预算一眼看清<br><br>
      <img src="assets/screenshot-memory.png" alt="记忆" width="240">
      <br><br>
    </td>
    <td width="33%" align="center">
      <b>待办</b> · 自己派的活要你点头才执行<br><br>
      <img src="assets/screenshot-tasks.png" alt="待办" width="240">
      <br><br>
    </td>
    <td width="33%" align="center">
      <b>定时任务</b> · 任务、提示词、执行记录<br><br>
      <img src="assets/screenshot-cron.png" alt="定时任务" width="240">
      <br><br>
    </td>
  </tr>
</table>

## 快速开始

需要 Node.js 22.19+。

### 从 npm 安装

**npx（推荐，不占全局）**

```bash
npx amicrew
```

首次运行会装到 `~/.amicrew/app`，然后起服务并**自动打开浏览器**。没打开的话手动访问 <http://127.0.0.1:5175>。

**npm 全局安装**

```bash
npm install -g amicrew
amicrew
```

以后一行 `amicrew` 启动。端口被占加 `--port 5275`，不想开窗加 `--no-open`；其他命令看 `amicrew --help`。

升级：`npx amicrew@latest` 或 `npm install -g amicrew@latest`（Bot 自己的 `amicrew_selfupdate` 在 npm 形态下也能升，装完最新版后重启）。

### 从源码安装

```bash
git clone https://github.com/amicrew/amicrew.git
cd amicrew
npm install
npm run supervisor
```

打开 <http://127.0.0.1:5175>，主 Bot 会在首次启动时自动创建。

如果本机已经跑着一个 AmiCrew 实例，给这份换个数据目录和端口，免得两边共用状态：

```bash
AMICREW_HOME=~/.amicrew-dev npm run supervisor -- --port 5275
```

**本地开发**

调服务端代码时用 `npm run dev`（`node --watch`）：改 `server/` 下的文件会自动重启生效，但**会打断正在进行的对话回合**，也不支持自更新 —— 所以日常使用请用 `npm run supervisor`。

```bash
npm run web:dev
```

前端跑在 <http://127.0.0.1:5176>，改代码即时生效；后端还是上面那个 5175，两个要一起开着。

发布构建（编译 `server` → `dist/` + 构建前端）：`npm run build`。

### 接入模型

本地配过 API key 的话，最快 **1 分钟开聊**：首次打开模型页（**配置 › 模型**，尚未接入模型时）会自动检测本机 **pi、Claude Code、Codex CLI、CodeBuddy CLI、Qwen Code、ZCode** 里的 API key 配置，弹出导入卡，勾选后一键导入，并自动选定默认模型。

- **只导 API key，不导官方订阅 OAuth**：Claude Pro/Max、ChatGPT Plus 等订阅登录不会被导入（避免刷新令牌互相挤下线），纯订阅用户请填 API key 或加自定义端点。
- 导入是复制配置到 `~/.amicrew`，**不会修改原工具的配置文件**。

没有可导入的配置时，从名单里选一个提供商（支持 40+ 家内置模型商）填入 API key；没有你用的那家，就在同一页底部加自定义端点（OpenAI 兼容 / Anthropic 兼容）。

从 pi 迁过来、想连模型列表与设置一起拷过来的话，也可以手动执行一次命令行导入（安装时不会自动迁移）：

```bash
npx amicrew auth import
```

默认读 `~/.pi/agent`，会把 `auth.json`、`models.json`、`models-store.json`、`settings.json` 拷到 `~/.amicrew`；目标文件有内容会跳过，空文件（`{}`）会被直接覆盖，要全量覆盖加 `--overwrite`。全局安装的用 `amicrew auth import`。

---

**卡住了？** 开个 [Issue](https://github.com/amicrew/amicrew/issues)，带上系统版本、Node 版本和报错原文 —— 现在每个反馈都会被认真看。

## 致敬

AmiCrew 以 [pi](https://github.com/earendil-works/pi)（`@earendil-works/pi-coding-agent`）为底座：提示词装配、工具协议、Agent Skills、会话管理都来自它。

选择 pi 当底座，是因为很喜欢它简洁的设计理念，这和 AmiCrew 想做的不谋而合。

## 权限与容器化

**没有内置沙箱。** 和 pi 一样，AmiCrew 不限制文件系统、进程、网络或凭据的访问权限 —— 它默认以启动它的用户和进程的权限运行。

也就是说，**它在你机器上能做的事，和你自己能做的一样多**。Bot 守则里写了边界，旗舰模型通常也足够克制，但那是「通常」，不是保证。所以请把它当成「你本机的另一个你」：只接入你信任的模型服务和 MCP 服务器。

需要更强边界的话，请把 AmiCrew 容器化或沙箱化。也建议：

- 别用 root / 管理员身份跑
- 别在存着敏感数据的生产机上跑
- 拿不准它会动什么，就先在一个闲置机器上跑

## 文档

`docs/`：[功能行为](docs/features.md) · [页面与交互](docs/pages.md) · [上下文与记忆](docs/context.md) · [技能与 MCP](docs/integrations.md) · [RPC](docs/rpc.md) · [目录布局](docs/storage.md)

## 许可

[MIT](LICENSE)。项目处于早期阶段：核心功能可用且有测试覆盖，接口仍在演进。
