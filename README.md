<p align="center">
  <img src="assets/logo-256.png" width="128" alt="AmiCrew">
</p>

# AmiCrew

**Super-Agents on your own machine — robot partners that grow with you.**

English | [简体中文](README.zh-CN.md)

## Features

**A simpler mental model** — bot-centric by design. Every bot is an independent individual that can hold its own. Talk to a bot the way you talk to a person, with unlimited context.

**Featherweight** — a unique message-shaping mechanism plus a lightweight memory layer: enough for everyday work, and very cheap in tokens.

**Free and transparent** — nothing is hidden behind presets. It works out of the box, and every part of it can be customized.

**Your data stays yours** — runs entirely on your machine. No telemetry, nothing sent back. The only network requests go to the model services and MCP servers **you** configure.

## Demo

*Demo video coming soon.*

## Quick start

Requires Node.js 22.19+.

```bash
git clone https://github.com/amicrew/amicrew.git
cd amicrew
npm install && npm --prefix web install
npm run web:build
npm run serve
```

Then open <http://127.0.0.1:5175>. The primary bot is created on first launch.

**Connect a model** — open **Config › Models**, pick a provider from the list (43 built in) and paste its API key. If yours isn't there, add a custom endpoint (OpenAI- or Anthropic-compatible) at the bottom of the same page. Keys are written only to `~/.amicrew/auth.json` on your machine.

**No sandbox** — bots run as you: they can read and write files, run commands. A deliberate trade-off — a partner that can't get its hands dirty isn't much help. Only connect model services and MCP servers you trust.

## Docs

`docs/`: [Features](docs/features.md) · [Pages & UI](docs/pages.md) · [Skills & MCP](docs/integrations.md) · [RPC](docs/rpc.md) · [Storage layout](docs/storage.md)

## License

[MIT](LICENSE). Early stage: the core works and is covered by tests, but interfaces are still moving.
