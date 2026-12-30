<p align="center">
  <img src="assets/logo-256.png" width="128" alt="AmiCrew">
</p>

<h1 align="center">AmiCrew</h1>

<p align="center"><b>Bot partners that each do their own job</b></p>

<p align="center"><a href="README.md">简体中文</a> | English</p>

AmiCrew — a Bot-first AI Agent platform. Easy to use, a joy to use, and kind to your wallet.

https://github.com/user-attachments/assets/25820d8c-2a92-4d3e-b35b-f25afa533588

## Why AmiCrew

### A room full of companions, not just a tool

Every Bot is its own individual: its own working directory, its own identity, its own memory, its own personality. And they all know you.

Need a frontend developer? Create a frontend Bot. Need a language tutor? Create a tutor Bot.

The left column is a Bot list that looks like a chat app — unread messages, pending tasks and running jobs all sit on the avatar. Most AI products give you *conversations*: they sink to the bottom once you're done, and the next topic starts from zero. Here you're looking at a room of companions — who's busy, who's waiting on you, who owes you a follow-up — all visible at a glance. You're not just using an AI tool; you're working alongside a group of companions.

### Bots can hand work to each other — and spawn avatars

A Bot can pass a suitable task to another Bot, and the result lands back in your conversation automatically.

Want to do something in parallel? Spawn an avatar (`/avatar`) — same Bot, same working directory, a fresh context — and the conclusion is pasted back when it's done.

### Context doesn't get more expensive the longer you talk

Before each request, message shaping compresses finished turns into a single question-and-answer, keeping only the conclusions and the evidence. You just talk to your Bot; your token bill stays reasonable.

Long-term memory has two zones (long / recent). On the first message of each day, the app replays yesterday into a single headline — it will remember what you said last week.

### It really does grow up

Installed from source (git clone), the primary Bot can update itself: edit code, run tests, verify, restart, and roll back if it fails. Ask for a feature and it's live as soon as the Bot finishes.

Cron jobs plus tasks keep it around: a cron job is "what to do at what time", a task is "what needs doing". Tasks a Bot assigns to itself wait for your approval before they run.

### It runs on your own machine

No telemetry, nothing sent back. The only network requests go to the model services and MCP servers **you** configure.

Connect Feishu / DingTalk / Telegram / Discord / Slack / Mattermost, and you can boss them around from anywhere.

## Screenshots

<table>
  <tr>
    <td colspan="3" align="center">
      <b>Main window</b> · an IM-style Bot list, with unread / tasks / running jobs on the avatar<br><br>
      <img src="assets/screenshot-home.png" alt="Main window" width="310">
      <br><br>
    </td>
  </tr>
  <tr>
    <td width="33%" align="center">
      <b>Memory</b> · long-term / recent zones, with the character budget in plain sight<br><br>
      <img src="assets/screenshot-memory.png" alt="Memory" width="240">
      <br><br>
    </td>
    <td width="33%" align="center">
      <b>Tasks</b> · self-assigned work waits for your approval<br><br>
      <img src="assets/screenshot-tasks.png" alt="Tasks" width="240">
      <br><br>
    </td>
    <td width="33%" align="center">
      <b>Cron jobs</b> · schedules, prompts and run history<br><br>
      <img src="assets/screenshot-cron.png" alt="Cron jobs" width="240">
      <br><br>
    </td>
  </tr>
</table>

## Getting started

Requires Node.js 22.19+.

### Install from npm

**npx (recommended, nothing global)**

```bash
npx amicrew
```

The first run installs into `~/.amicrew/app`, starts the service and **opens the browser** automatically. If it doesn't open, visit <http://127.0.0.1:5175> manually.

**Global install**

```bash
npm install -g amicrew
amicrew
```

After that, a single `amicrew` starts it. Add `--port 5275` if the port is taken, `--no-open` to skip the browser window; see `amicrew --help` for other commands.

To upgrade: `npx amicrew@latest` or `npm install -g amicrew@latest` (the Bot's own `amicrew_selfupdate` can also upgrade the npm install; it restarts after installing the latest version).

### Install from source

```bash
git clone https://github.com/amicrew/amicrew.git
cd amicrew
npm install
npm run supervisor
```

Open <http://127.0.0.1:5175>; the primary Bot is created on first launch.

If you already have an AmiCrew instance running on this machine, give this copy its own data directory and port so the two don't share state:

```bash
AMICREW_HOME=~/.amicrew-dev npm run supervisor -- --port 5275
```

**Local development**

For backend work use `npm run dev` (`node --watch`): saving files under `server/` restarts automatically, but it **interrupts any turn in progress** and self-update is unavailable — so use `npm run supervisor` for daily use.

```bash
npm run web:dev
```

The frontend runs on <http://127.0.0.1:5176> with hot reload; the backend is still the 5175 above, so keep both running.

Release build (compiles `server` → `dist/` and builds the web UI): `npm run build`.

### Connect a model

Already have an API key set up locally? You can be chatting in **1 minute**: on first opening the Models page (**Config › Models**, before any provider is connected), AmiCrew automatically detects API key configs from **pi, Claude Code, Codex CLI, CodeBuddy CLI, Qwen Code and ZCode** on your machine, shows an import card, and imports the ones you tick — picking a default model for you.

- **Imports API keys only, not subscription OAuth**: Claude Pro/Max or ChatGPT Plus OAuth logins are skipped (to avoid refresh-token conflicts); if you only have a subscription login, add an API key or a custom endpoint.
- Importing copies settings into `~/.amicrew` — **your original tools' config files are never modified**.

If there's nothing to import, open **Config › Models**, pick a provider from the list (40+ built-in providers) and paste its API key. If yours isn't there, add a custom endpoint (OpenAI- or Anthropic-compatible) at the bottom of the same page.

Migrating from pi and want its model list and settings copied too? You can also run the manual CLI import (it does not migrate automatically on install):

```bash
npx amicrew auth import
```

It reads `~/.pi/agent` by default and copies `auth.json`, `models.json`, `models-store.json`, `settings.json` into `~/.amicrew`. Files with content are skipped; empty ones (`{}`) are overwritten directly; add `--overwrite` to replace everything. Global installs use `amicrew auth import`.

---

**Stuck?** Open an [issue](https://github.com/amicrew/amicrew/issues) with your OS version, Node version and the exact error — every report gets read right now.

## Credits

AmiCrew is built on [pi](https://github.com/earendil-works/pi) (`@earendil-works/pi-coding-agent`): prompt assembly, the tool protocol, Agent Skills and session management all come from it.

We picked pi as the foundation because we love its philosophy of simplicity — it matches exactly what AmiCrew wants to be.

## Permissions and containerization

**There is no built-in sandbox.** Like pi, AmiCrew does not restrict access to the filesystem, processes, network or credentials — it runs with the permissions of the user and process that launched it.

In other words, **it can do everything you can do on your machine**. The Bot guidelines spell out the boundaries, and flagship models are usually restrained enough — but that's "usually", not a guarantee. So treat it as "another you on your own machine": only connect model services and MCP servers you trust.

If you need a stronger boundary, containerize or sandbox AmiCrew. Also recommended:

- Don't run it as root / administrator
- Don't run it on a production machine holding sensitive data
- If you're unsure what it might touch, try it on an idle machine first

## Docs

`docs/` (Chinese for now): [Features](docs/features.md) · [Pages & UI](docs/pages.md) · [Context & memory](docs/context.md) · [Skills & MCP](docs/integrations.md) · [RPC](docs/rpc.md) · [Storage layout](docs/storage.md)

## License

[MIT](LICENSE). Early stage: the core works and is covered by tests, but interfaces are still moving.
