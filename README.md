<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
  <img src=".github/assets/logo.svg" width="88" height="88" alt="SuDuo logo">
</picture>

# SuDuo

**AI sets the pace. Your team sets the course.**

A self-hosted requirements workspace for teams that build with AI coding agents: Codex, Claude Code and more.

[![Release](https://img.shields.io/github/v/release/iam-sue/suduo-workbench?color=3451D1&label=release)](https://github.com/iam-sue/suduo-workbench/releases)
[![CI](https://github.com/iam-sue/suduo-workbench/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/iam-sue/suduo-workbench/actions/workflows/ci.yml)
[![License: PolyForm Noncommercial 1.0.0](https://img.shields.io/badge/license-PolyForm%20Noncommercial%201.0.0-3451D1)](LICENSE)
[![Client: macOS | Windows](https://img.shields.io/badge/client-macOS%20%7C%20Windows-12A594)](client/README.md)
[![Server: Linux + Docker](https://img.shields.io/badge/server-Linux%20%2B%20Docker-12A594)](cloud/DEPLOYMENT.md)

[Website](https://suduo.dev/) · [Quick start](#quick-start) · [How it works](#how-it-works) · [Commercial use](COMMERCIAL.md) · [Changelog](CHANGELOG.md) · [中文](README.zh-CN.md)

</div>

<br>

![A requirement in SuDuo: the description, attachments, discussion and activity on the left; status, priority, the local code folder and local sessions on the right; "Start session" at the top](.github/assets/screenshot-requirement-en.png)

<p align="center"><sub>SuDuo is available in English and Simplified Chinese; see <a href="#language">Language</a>.</sub></p>

## What is SuDuo

SuDuo (速舵) is where a development team keeps its requirements and discussions, and where each developer turns a requirement into an AI coding session on their own computer.

- **Shared requirements, on your own server.** Requirements, attachments and discussion rooms live on a server your team deploys. Everyone works from the same board.
- **From requirement to agent in one click.** Start a local session from any requirement with Codex (included) or another agent you have installed and signed in to, such as Claude Code or OpenCode. The agent reads the requirement through SuDuo's tools and writes its conclusions back.
- **Agents that work together.** An agent can read another session, hand a task to another agent and wait for the result, or ask a second agent for a review. Two agents can also try the same task in separate git worktrees so you keep the better version.
- **Your code stays on your machine.** Repositories, agent sessions and sign-ins stay on each developer's computer. There is no SuDuo service in between.

## How it works

<img src=".github/assets/architecture.svg" width="100%" alt="The team server stores projects, requirements, comments, attachments and discussion rooms. Each developer's computer runs SuDuo in the browser, a local service that listens only on 127.0.0.1, the Codex CLI and the repositories. Codex calls your model provider directly.">

| On the team server | On each developer's computer |
|---|---|
| Projects, requirements, comments and attachments | Code repositories |
| Discussion rooms, messages and room files | Agent sessions, approvals and their history |
| Accounts, project members and activity history | Codex configuration and model credentials; other agents' own configuration and sign-in (SuDuo never reads them) |
| Answers from agents that members share into a room | Which local folder belongs to which project |
| Handoffs, review reports and session snapshots that members publish to a requirement | Drafts you haven't published, and parallel-trial worktrees |
| Project AI rules, and collaboration records (metadata only; can be turned off per session) | |
| Team ops accounts (passwords stored encrypted) and their usage log | Query results and command output from ops accounts (kept in the session) |

1. **Deploy the server** once per team: one command on a Linux server with Docker.
2. **Run the client** on each computer and connect it to the server.
3. **Choose the folder** where each project's code lives.
4. **Discuss a requirement, then start a session from it.** The agent you choose works in that folder.

## Features

**Requirements**

- Board and list views, seven statuses, assignees and `REQ-n` numbers
- Requirement pages with Markdown, comments, attachments (newest first) and a full activity history
- Priorities (urgent, high, medium, low) that order the board and the list
- Files in comments, kept with the comment; save one as an attachment when it belongs to the requirement
- Overview of status distribution, flow over time and requirements that have stalled
- My work: what needs your answer, your requirements, your sessions and recent activity
- Lark board: connect a Lark Base table to a project and switch between the SuDuo board and the Lark board. Sign in with your own Lark account; start sessions and discussions from Lark rows. Agents ask before they write to Lark, and changes proposed in discussions are written by the person who confirms them. See the [client guide](client/README.md#lark-board)

**Projects and team**

- Project members and roles: a project is visible only to its members. Admins handle project settings, members, the external board and ops accounts, and every member keeps doing day-to-day work as before. Agents in sessions work as the person who started the session, never with more rights. See the [client guide](client/README.md#project-members)
- Team ops accounts: admins register MySQL and SSH accounts and assign them to members. Agents in sessions query databases and run commands through SuDuo's tools without seeing the passwords. Writes ask you first, and writes in production ask every time. Assigned members can view a password to take over by hand in an emergency, and every use is recorded. See the [client guide](client/README.md#ops-accounts)

**Discussion rooms**

- A room for every project, and rooms for individual requirements
- Threads, @mentions, files and video
- Shared agents: share your agent (Codex or Claude Code) into a room, and teammates can @ it. It runs read-only on your computer, can't read SuDuo's data folder or the agent's configuration folder, and replies in the thread
- Floating room windows that stay open while you move around

**Local AI workbench**

- Agents: Codex is included. Claude Code (through Anthropic's Claude Agent SDK) and agents that speak the Agent Client Protocol (Antigravity CLI, OpenCode, Gemini CLI, Qwen Code, GitHub Copilot CLI, Cursor CLI, Kimi Code) run with your own installation and sign-in. Codex, Claude Code, Antigravity CLI and OpenCode have been tested end to end. The others are set up from their official documentation: Gemini CLI, Qwen Code and GitHub Copilot CLI have been tested up to sign-in; Cursor CLI and Kimi Code have not been tested yet
- Sessions linked to requirements, with tools to read the requirement, record conclusions, and list or create requirements (each new one confirmed by you first). Sessions name themselves after the first message
- My capabilities: give SuDuo your MCP servers and Skills once, and every agent gets them in each session, without SuDuo changing the agents' own configuration. Before an MCP tool writes anything, SuDuo asks you to approve it once, approve all writes for the rest of the session, or decline it
- Working together: reference another session, delegate a task to another agent, ask for a read-only cross review, and run parallel trials in git worktrees. There's no limit on how many agents run at once; each session runs one turn at a time
- Share to the requirement: handoffs, review reports and session snapshots, previewed before publishing with a check for likely secrets. Project AI rules apply to every agent without changing files in your repository
- Approvals, commands, file changes and diffs in one timeline
- Git checkpoints: an optional checkpoint before every turn, and one-click restore
- Skills, `@` file references and a message queue in the composer
- File paths in answers open a preview at the right line, or open in VS Code
- English and Simplified Chinese interface, light and dark themes, keyboard shortcuts and a command palette

**Self-hosting**

- One script installs, upgrades, backs up and restores the server
- Backups cover the database and file volumes together; upgrades back up first
- Mirrors for mainland China with `--mirror cn`
- The client tells you when its version differs from the server's

<table>
  <tr>
    <td width="50%"><img src=".github/assets/screenshot-board-en.png" alt="Requirements board with a column for each status"></td>
    <td width="50%"><img src=".github/assets/screenshot-discussion-en.png" alt="Project room with messages from four teammates"></td>
  </tr>
  <tr>
    <td align="center"><sub>Requirements board</sub></td>
    <td align="center"><sub>Project discussion room</sub></td>
  </tr>
</table>

## Quick start

| | You need |
|---|---|
| Team server | Ubuntu 22.04 / 24.04 (other Linux: best effort), 2 CPU cores, 4 GB RAM, Docker with Compose, git |
| Each computer | macOS 13.5+ (Apple silicon or Intel) or Windows 10 / 11 (x64). The desktop app needs nothing else; running from source needs Node.js 24 LTS (24.10+), pnpm 10.25 and git |
| Agents | Codex is included and needs a ChatGPT sign-in or an API key for OpenAI or a compatible service: its own, or your key that SuDuo keeps on your computer. Other agents are optional: install them and sign in with their own commands (Claude Code can also use a key kept by SuDuo) |

**1. Deploy the server** (once per team, on the server):

```bash
git clone https://github.com/iam-sue/suduo-workbench.git
cd suduo-workbench
git checkout "$(git describe --tags --abbrev=0)"   # the latest release
cd cloud
sudo ./scripts/suduo-cloud.sh install               # add --mirror cn in mainland China
```

The script prints the address when the server is ready. The [deployment guide](cloud/DEPLOYMENT.md) covers upgrades, backups and HTTPS.

**2. Install the client** (each person, on their own computer). Either:

- **Desktop app (trial):** download the installer from the [latest release](https://github.com/iam-sue/suduo-workbench/releases/latest): `…-mac-arm64.dmg` for Apple silicon, `…-mac-x64.dmg` for Intel Macs, `SuDuo-Setup-…-x64.exe` for Windows. It isn't signed yet, so the first time you open it you allow it once: on macOS click **Open Anyway** under **System Settings → Privacy & Security**; on Windows click **More info → Run anyway**. The [client guide](client/README.md#desktop-app-trial) has the details.
- **From source** (the same commands work in Terminal and PowerShell):

```bash
git clone https://github.com/iam-sue/suduo-workbench.git
cd suduo-workbench
git checkout "$(git describe --tags --abbrev=0)"   # use the same release as your server
cd client
pnpm install
pnpm start
```

`pnpm start` checks your environment, builds SuDuo the first time (about 1–2 minutes), starts it on `http://127.0.0.1:8787` and opens your browser. Use the same release as your server. Run `pnpm start` whenever you want to open SuDuo (if it's already running, it only opens the browser): local pages have to be opened from the launcher, and typing the address or opening a bookmark shows "Open SuDuo from its launcher".

**3. Connect.** The first-run setup walks you through it: enter the server address and register (then ask a project admin to add you to a project, or create one yourself and become its admin), pick the AI agents you use and connect each one (for Codex, sign in with ChatGPT or enter your own API key, which SuDuo keeps on this computer; you can skip this and do it later under **Settings → AI Agents**), then choose the folder for your project. Open a requirement and start a session.

The [client guide](client/README.md) covers connecting your AI agents in detail, updating, where your data is kept, and troubleshooting.

## Language

SuDuo's interface is available in English and Simplified Chinese. It follows your system language by default (as your browser reports it); to change it, go to **Settings → Appearance → Language**. Each person chooses their own language. If you used an earlier version and your browser's language isn't Chinese, the interface switches to English after the upgrade; choose **简体中文** there to switch back.

- **Only SuDuo's own text changes language.** Menus, messages, errors and the records SuDuo adds to activity feeds and rooms appear in each person's own language. What people write (requirements, comments, room messages, file names) and Codex's answers are shown exactly as written, never translated.
- **Agents.** The instructions and tool descriptions SuDuo gives an agent are in the language the session was started in, and stay that way if you switch the interface later. SuDuo asks the agent to reply in the language you write in, so a question in Chinese normally gets an answer in Chinese even when the interface is in English. SuDuo never translates agents' answers.
- **Command line.** `pnpm start`, `pnpm run doctor` and the server script follow the system locale. Set `SUDUO_LOCALE=zh-CN` or `SUDUO_LOCALE=en` to choose. Ubuntu servers often default to `C.UTF-8`, which gives English. See the [client guide](client/README.md#language) and the [deployment guide](cloud/DEPLOYMENT.md#script-language).

## Status

SuDuo is in early access. The latest release is 0.20.1, which fixes scrolling on iPhone, long approval cards and the Claude Code model list. 0.20.0: the desktop app updates itself in a few seconds without a new installer (hot updates); projects invite members in the app or with an invite link, and the server rate-limits sign-ins and lets you change your password; an In progress board with alerts when sessions finish; a file viewer, voice input, and one-click agent updates. 0.19.0 connected rooms and sessions, added remote access from an iPad or iPhone through your own Cloudflare tunnel with a phone layout and push notifications, and lead + workers presets. 0.18.0 added Google Antigravity CLI (`agy`) with `Claude + agy` lead + workers, common file types in sessions, rooms and requirements, and background subagents tracked until they wrap up. 0.17.0 gave projects a memory and a knowledge base, a document-driven way of working, lead + workers with per-model agent profiles, and sandboxed commands for Claude Code in “Ask when out of bounds”. 0.16.0 added marking sessions and requirement groups as blocked, parked or ended with notes, with ended ones in their own view; clickable generated files, paths outside the project and folders in answers; and the whole requirement in a requirement session's side panel. 0.15.0 gave projects admins and members, and admins can assign the team's MySQL and SSH accounts to members, which agents in sessions use without seeing the passwords. The session list is grouped by source, with pinning and drag-to-reorder; Lark rows show their comments; there's no longer a limit on how many agents run at once; and Claude Code keeps its background work running. 0.14.0 let a project connect a Lark Base table: the SuDuo board and the Lark board sit side by side, you sign in with your own Lark account, and you start sessions and discussions from Lark rows. Agents ask before they write to Lark, and changes proposed in discussions are written by the person who confirms them. 0.13.0 added My capabilities: your MCP servers and Skills for every AI agent. The desktop app for macOS and Windows (from 0.9.0) is a trial.

- The desktop app isn't signed yet. From 0.11.0 it tells you when a new version is out: on Windows it installs the update in the app; on macOS you download it from the releases page. Running from source still works.
- Projects now have admins and members, but the server has no invitations and no way to turn off registration yet: anyone who can reach it can register (they start out in no project and can't see any). Keep it on a private network or VPN, or behind a reverse proxy with access control.
- Tested on macOS (Apple silicon) and on Ubuntu 22.04 / 24.04 servers. Windows and Intel Macs are supported but have had less testing.

See the [changelog](CHANGELOG.md) and [releases](https://github.com/iam-sue/suduo-workbench/releases).

## FAQ

<details>
<summary><b>Does my code go to the server?</b></summary>
<br>

No. Agents run on your computer, in your folder. The server only receives what you post there yourself: requirements, comments, messages, the files you attach to requirements and comments, and the confirmed versions published with earlier versions of SuDuo (which can include files from your project folder). If you share your agent into a room, its answers and what it did are posted in that room and can include code. When you use a team ops account, the statement or command (shortened) goes into the usage log on the team server; query results and command output don't.

Handoffs, review reports and session snapshots go to the server only when you publish them: you see the full content first, local paths are replaced, and SuDuo flags anything that looks like a secret. Collaboration records (who used which agent on a requirement, for what, its status and branch name; no conversation or code) are sent by default and can be turned off per session; the record that a session was opened is sent when the session starts, before you can turn it off.

</details>

<details>
<summary><b>Can SuDuo's authors or the team server see my model credentials or requests?</b></summary>
<br>

No. Codex keeps its own configuration in `~/.codex` and talks to your model provider directly; SuDuo doesn't change that folder. If you give SuDuo your own API key for Codex or Claude Code, SuDuo keeps it on your computer (in its data folder, readable only by you) and passes it only to sessions SuDuo starts. Other agents keep their own configuration and sign-in; SuDuo only runs their official CLIs and never reads their credential files. Nothing is sent to SuDuo's authors, and credentials never go to the team server. Team ops accounts are the exception: they're the team's own accounts, registered on the team server by project admins and stored encrypted; see the [deployment guide](cloud/DEPLOYMENT.md#ops-accounts).

</details>

<details>
<summary><b>Do I need to install Codex separately?</b></summary>
<br>

No. The desktop app includes the Codex CLI version that this SuDuo release is tested with (0.159.2 for SuDuo 0.20.1), and `pnpm install` installs the same version when you run from source. Either way it uses the same `~/.codex` as a Codex CLI you may already have, and SuDuo doesn't change it. Other agents are optional and you install them yourself; when you use Claude Code, its use is subject to Anthropic's terms.

</details>

<details>
<summary><b>Can my company use SuDuo?</b></summary>
<br>

Yes. Start right away and register within 30 days. Registration is a short email and is currently free. See [License and commercial use](#license-and-commercial-use).

</details>

<details>
<summary><b>Does the client run on Linux?</b></summary>
<br>

Linux is not a supported client platform, but the client runs there for development and testing. See [CONTRIBUTING.md](CONTRIBUTING.md).

</details>

## License and commercial use

SuDuo is **source-available, not open source**. It is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE), copyright sue.

| Who | What to do |
|---|---|
| Individuals: personal study, research, hobby projects with no anticipated commercial application | Free, no registration |
| Schools, public research organizations, charities and government institutions | Free, no registration |
| Companies and other for-profit organizations, including internal-only use | Start right away and **register within 30 days** by emailing license@suduo.dev. Registration is currently free |

[COMMERCIAL.md](COMMERCIAL.md) explains what counts as commercial use and what to include in the email. Contributions require agreeing to the [Contributor License Agreement](CLA.md). Third-party licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Contributing and contact

- **Bugs and questions**: [GitHub Issues](https://github.com/iam-sue/suduo-workbench/issues)
- **Contributing**: [CONTRIBUTING.md](CONTRIBUTING.md)
- **Security issues**: email security@suduo.dev rather than opening a public issue
- **Commercial registration**: license@suduo.dev

Codex and OpenAI are trademarks of OpenAI; Claude and Claude Code are trademarks of Anthropic. Other agent names belong to their owners. SuDuo is not affiliated with or endorsed by OpenAI, Anthropic or any other agent vendor. See [TRADEMARKS.md](TRADEMARKS.md).

<div align="center">
<br>
<sub>SuDuo · 速舵 · © 2026 sue</sub>
</div>
