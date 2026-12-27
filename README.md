<p align="center">
  <img src="assets/logo-256.png" width="128" alt="AmiCrew">
</p>

<h1 align="center">AmiCrew</h1>

<p align="center"><b>Super-Agents on your own machine — robot partners that grow with you.</b></p>

<p align="center">English | <a href="README.zh-CN.md">简体中文</a></p>

Connect it to your IM, hand it your computer — and you have your own personal agent.

## Features

**A simpler mental model** — bots are the center of the design. Every bot is an individual, with its own temperament, memory and responsibilities. Talk to it the way you talk to a person, with no limit on context, so you never have to explain the background all over again. Need a frontend developer? Create a frontend bot. Need a language tutor? Create a tutor bot. Whatever role you need, you build a partner for it.

**Featherweight** — message shaping keeps only the conclusions and the evidence in the conversation, and memory keeps only what actually matters. Enough for everyday work, and kind to your token bill.

**Open by default** — nothing is hidden behind presets. It works out of the box, and every part of it can be changed.

**Your data stays yours** — everything runs on your own machine. No telemetry, nothing sent back. The only network requests go to the model services and MCP servers **you** configure.

## Interface

![AmiCrew main window](assets/screenshot-home.png)

## Getting started

Requires Node.js 22.19+.

**One command (npx, recommended)**

```bash
npx amicrew
```

Installs into `~/.amicrew/app`, starts the service and opens the browser (Windows / macOS / Linux; `--no-open` to skip, `--port` to change port).
To upgrade: run `npx amicrew@latest` again — or let the bot's own `amicrew_selfupdate` do it (it installs the latest version and restarts).

**From source (for development)**

```bash
git clone https://github.com/amicrew/amicrew.git
cd amicrew
npm install
npm run dev
```

Open <http://127.0.0.1:5175>. The primary bot is created on first launch.

If an AmiCrew instance is already running on this machine, give the dev copy its own data dir and port so the two don't share state:

```bash
AMICREW_HOME=~/.amicrew-dev npm run dev -- --port 5176
```

**Connect a model** — open **Config › Models**, pick a provider from the list (43 built in) and paste its API key. If yours isn't there, add a custom endpoint (OpenAI- or Anthropic-compatible) at the bottom of the same page. (Migrating from a Pi setup? `npx amicrew auth import --from ~/.pi/agent` copies your existing `auth.json` / `models.json` over. Other commands: `npx amicrew --help`.)

## Local development

```bash
npm run web:dev
```

The frontend runs on <http://127.0.0.1:5176> and reloads as you edit; the backend is still the 5175 above, so keep both running.

Release build (compiles `server` → `dist/` and builds the web UI): `npm run build`.

## On sandboxing

There is no sandbox. I use AmiCrew every day and have never felt the need for one — the bot guidelines spell out the boundaries, and today's flagship models are smart and restrained enough to respect them. Besides, a model that has truly gone off the rails isn't going to be held back by a few lines of code that check which files it may read or write 🤷

So treat it as another you on your own machine: only connect model services and MCP servers you trust.

## Docs

`docs/`: [Features](docs/features.md) · [Pages & UI](docs/pages.md) · [Context & memory](docs/context.md) · [Skills & MCP](docs/integrations.md) · [RPC](docs/rpc.md) · [Storage layout](docs/storage.md)

## License

[MIT](LICENSE). Early stage: the core works and is covered by tests, but interfaces are still moving.
