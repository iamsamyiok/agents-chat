# Agents Chat

One page to command a team of AI agents: you state the goal, a butler agent breaks it down, schedules and dispatches sub-agents that work in parallel and review each other's output. Runs locally, data never leaves your machine, single-file portable exe available. → [中文文档](README.md)

> Positioning: Vibe Kanban (28k★) is unmaintained and Crystal went commercial — Agents Chat is the actively maintained free open-source option in this space, with scheduled tasks, human approval gates and card-based collaboration on top.

[![npm downloads](https://img.shields.io/npm/dm/agents-chat-cli.svg)](https://www.npmjs.com/package/agents-chat-cli)
[![npm version](https://img.shields.io/npm/v/agents-chat-cli.svg)](https://www.npmjs.com/package/agents-chat-cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![Agents Chat demo: group orchestration, parallel execution, automatic review](https://raw.githubusercontent.com/iamsamyiok/agents-chat/master/docs/demo.gif)

## Quick Start (30 seconds)

```bash
# Install (Node >= 18; or grab the portable exe — see below)
npm install -g agents-chat-cli

# Launch: opens the browser automatically; first run has a guided tour —
# click "Try the demo" to see the full flow without any AI kernel installed
agents-chat
```

Without a kernel it runs in demo mode (simulated output) so you can explore the UI first:

```bash
# Recommended kernel (any one; restart agents-chat afterwards)
npm install -g opencode-ai
```

## What It Does

| Capability | Description |
|---|---|
| Group orchestration | Type a request; the butler agent splits it into a staged plan, dispatches sub-agents in parallel, auto-reviews and re-runs failures |
| AI team generation | Describe the job; the kernel generates a whole agent team (names / icons / skills / prompts) for preview and one-click apply |
| AI planning board | Chat-style planning: describe a goal, the AI asks clarifying questions, then produces a task list with dependencies you can import |
| Batch tasks | Paste a list (`1. xxx` per line) to import many tasks at once, drag to reorder, run in batch |
| Scheduled tasks | Prefix a line with a time (`2026-08-18 13:07 generate daily report`) to schedule it; missed schedules replay on startup; optional autostart |
| Git isolation | Per-task git worktree branches that never touch each other; review per-file diffs, merge or discard with one click |
| Human approval gates | Plans and deliverables pause for your approval — in-app or via Feishu interactive cards |

## Install

### npm (recommended)

```bash
npm install -g agents-chat-cli
```

> The npm package is `agents-chat-cli`; the command is `agents-chat`.
>
> postinstall pre-installs the OpenCode kernel (up to 5 min; skip with `AGENTS_CHAT_AUTO_INSTALL=0`). The Feishu bridge SDK ships as an optional dependency — `npm i -g agents-chat-cli --omit=optional` gives you a truly dependency-free install (only the Feishu bridge is disabled).

### Portable exe (Windows, no install)

Download `AgentsChat-Portable-*.exe` from [Releases](https://github.com/iamsamyiok/agents-chat/releases), double-click to run. Data lives next to the exe in `.data/`. Built-in self-update (`agents-chat update` or the in-page prompt). Linux / macOS: use npm.

- SmartScreen warning → "More info" → "Run anyway"

## Commands

```bash
agents-chat              # launch (runs in background, opens browser)
agents-chat status       # running status
agents-chat stop         # stop (cleans up child AI processes)
agents-chat update       # self-update
agents-chat autostart on # start at login (recommended for unattended scheduled tasks)
```

## Configuration

Config lives in `~/.agents-chat/.env` (`.data/.env` for the exe), all optional:

```bash
AGENTS_CHAT_WEBHOOK_URL=      # webhook for task-completion forwarding
AGENTS_CHAT_PRUNE_DAYS=15     # history retention days
AGENTS_CHAT_TIMEOUT_MS=600000 # per-task timeout
AGENTS_CHAT_AUTO_APPROVE=0    # disable OpenCode auto-approval
```

See `.env.example` and the in-page Help for the full reference.

## Kernels

OpenCode (recommended) / Claude Code / Codex CLI / pi — switchable from the UI. Orchestration is deeply integrated with OpenCode; other kernels run tasks as single-turn chats.

## FAQ

**Q: What is agents-chat-cli?**
A: An open-source CLI that puts multiple AI agents (OpenCode / Claude Code / Codex / pi) into one WeChat-style group chat to collaborate. Local-first, 13,000+ npm installs, zero required runtime deps.

**Q: How is it different from LangChain / CrewAI?**
A: Those are orchestration frameworks you code against; Agents Chat is a ready-to-use chat product — zero-code orchestration designed for individual developers' local multi-agent work.

**Q: Why does install pull in extra packages? Can I turn it off?**
A: postinstall pre-installs the OpenCode kernel (skip: `AGENTS_CHAT_AUTO_INSTALL=0`); the Feishu SDK is an optional dependency (skip: `--omit=optional`, only the Feishu bridge is lost). Neither affects core features.

**Q: Which models are supported?**
A: Whatever your kernel supports: OpenCode / Codex / Claude Code take official and local models; pi takes any OpenAI-compatible endpoint.

## License

MIT — see [LICENSE](LICENSE). Chinese docs: [README.md](README.md) · Changelog: [CHANGELOG.md](CHANGELOG.md)
