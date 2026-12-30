# Changelog

[中文](CHANGELOG.zh-CN.md)

## 0.20.1 — 2026-12-30

A fix release that only changes the client: long sessions no longer jump while you scroll on an iPhone, long approval cards scroll, and the model list follows a Claude Code update; tasks in rooms can also read project memory. With desktop app 0.20.0, click **Update** in the app; there is nothing to reinstall.

### Changed

- **Tasks in rooms get project memory (read-only)**: when **Use memory in this project's sessions** is on, a shared agent you @ in a room starts with the project memory index and can read entries in full when it needs them. It can't save or delete any. People in the room can see what it reads out. Turn that setting off if you don't want this.
- **More project memory at the start of a session, shared out better**: the limit goes from 50 entries / 4,000 characters to 60 entries / 6,000 characters. Ways of working, facts about you and references come first, and project facts use the rest. Memories of finished requirements are no longer included at the start, but can still be listed, searched and read. The **Memory** tab shows how many entries were included, and whether each one was.
- The GitHub account was renamed, so the repository is now [`iam-sue/suduo-workbench`](https://github.com/iam-sue/suduo-workbench); in-app updates, help links and documents point there. GitHub redirects the old address, so 0.20.0 still gets updates.

### Fixed

- Scrolling a long session on an iPhone no longer makes the view jump somewhere else, and when you drag up near the bottom, new content no longer pulls you back down.
- Very long approval cards now scroll, so the buttons are no longer pushed off the screen.
- Pinning or unpinning a session over remote access no longer fails.
- The model list no longer stays out of date after Claude Code is updated: it is fetched again after an update, and each time you open a session's model menu.

### Upgrading

- The server doesn't need upgrading: only the client changed (the server's version number moves to 0.20.1 too; apart from the download address on the invitation page, its code is the same as 0.20.0).
- Desktop app 0.20.0: click **Update** in the app; it downloads the update and restarts the local service.
- Desktop apps 0.19.0 and earlier won't tell you about this release: download the installer from the [Releases page](https://github.com/iam-sue/suduo-workbench/releases/latest) and install it once. Your data is kept.
- Client run from source: `git fetch --tags && git checkout v0.20.1`, `pnpm install`, then `pnpm start`. There are no new local database migrations.

### Known limitations

- The iPhone scrolling fix is covered by automated tests; there was no further walkthrough on a real iPhone before this release.
- The other known limitations of 0.20.0 still apply.

## 0.20.0 — 2026-12-14

The desktop app now supports **hot updates**: from here on, most updates install in the app in a few seconds without a new installer. Projects can **invite members** (in-app invitations or an invite link), and the server adds **login / registration rate limiting** and **password changes**. There is a new **In progress** board with alerts when sessions finish, images and files open in a **file viewer** you can swipe through, composers take **voice input**, and every agent can **check for and install updates**; large sessions open much faster. The repository moved to `wukong988/suduo-workbench`: **desktop apps 0.19.0 and earlier won't be told about this release — download and install it once from the Releases page.** Upgrade both the server and the clients, starting with the server (new server database migrations `026` and `027`; deployments behind a reverse proxy need one new setting — see Upgrading).

### Added

- **Project invitations**: in **Project settings → Members**, admins can invite registered users in the app (they become members once they accept under **Invitations** in the sidebar) or create the project's **invite link** (everyone joins as a member; reusable; revoke or regenerate it any time). Adding someone directly still works. People with a link paste it under **Invitations** to join. The member list shows how each person joined. The client hides these entry points until the server is upgraded.
- **Login and registration rate limiting, and password changes**: the server limits login and registration attempts per source address and per account; after too many you have to wait a while before trying again. **Settings → Account** has **Change password**: this device stays signed in, and sign-ins on other devices (including live connections) stop working right away.
- **Desktop app: hot updates.** Most updates no longer need a new installer. The desktop app is now made of two layers: SuDuo's own code (the local service and the web UI, about 6 MB) and the base (the app shell and the bundled Node and Codex). When only SuDuo's own code changed, click **Update**: SuDuo downloads the new code, verifies it (a signed update manifest plus SHA-256) and restarts the local service for a few seconds. Nothing is reinstalled, and it works on the unsigned macOS trial as well as on Windows. If sessions are in progress it asks first: **Update now**, **Update on next start**, or **Cancel**. Updates that change the base still use the full installer as before.
  - **If a new version can't start**, SuDuo goes back to the last version that worked, tells you, and stops offering that build. **Use Built-in Version…** (Help menu on macOS, tray menu on Windows, and the startup failure page) returns to the version that came with the installer. The local database can't be downgraded, so if the new version already upgraded it the older one may not start; the failure page then offers **Check for updates** to get the fixed build.
  - **Update channel** under **Settings → Desktop app**: **Stable** (the default) gets released versions and checks daily; **Preview** gets the latest builds from the main branch and checks hourly. Switching doesn't change your current version or downgrade.
  - **Check for Updates…** is now also in the Help menu (macOS) and the tray menu, and the version line in Settings shows the build time, plus the installer's version once it differs.
  - Install this version's full installer once to get hot updates; earlier versions can't hot update. Client only; no database migration.

- **In progress board and alerts when sessions finish**: the sidebar has a new **In progress** page that lays out sessions from every project as **Needs me / Running / Unread / In progress**, with parked and ended ones folded away below. You can change a card's state by hand (In progress / Parked / Ended / Unread, several at once); when the session moves on, the card follows the new state and keeps its note. When the requirement it belongs to is completed it moves to Ended, and an In progress card with no activity for 7 days moves to Parked. The session list has unread dots and **Mark as read / unread**. When any session finishes, fails or needs your approval, you get an in-app alert, a system notification when the window is in the background, and a count in the title; the desktop app's Dock / taskbar badge shows "needs me + unread". **Settings → Notifications** can turn off the in-app alerts and the badge separately. The "blocked" mark in the session list is now called "In progress". New local migrations `040` and `041`.
- **File viewer**: files in rooms and threads, files in requirement attachments and comments, images in session messages and images referenced in answers all open in one full-screen viewer instead of a new page. Move between files in the same place with the arrows, ← → or a swipe (a room covers the whole room, a requirement covers its attachments and comments, a session covers one message, an answer covers that answer); Esc, swiping down or Back closes it. Images zoom, PDFs show page by page in the viewer, text is rendered the SuDuo way, and other files show a card with **Download**.
- **Voice input**: session, room and requirement comment composers have a microphone button. The recording is transcribed by the Antigravity CLI installed and signed in on your computer (your own Gemini), and by default tidied into written text (keeping only what you finally meant, dropping filler, fixing project terms); you can see the original. The result goes into the composer and is never sent automatically.
- **Agent update check and one-click update**: SuDuo checks each agent for a new version daily and when you open Settings, and shows it in the agent list, the agent page and the start dialog. **Update** runs the agent's own official update command (such as `claude update` or `agy update`) — no file downloads or replacements, no admin rights; when admin rights are needed or SuDuo can't tell how it was installed, you get a command to copy ([ADR-0035](docs/06_决策记录/ADR-0035-用户点了才替他运行Agent官方升级命令-不下载替换不提权.md)). The version is checked again afterwards, and running sessions aren't interrupted. Each agent can be set to update automatically (off by default).
- **One-click cloudflared install for remote access**: in **Settings → Remote access**, SuDuo downloads cloudflared from its official GitHub releases, checks the SHA-256 and puts it in SuDuo's data folder — no Homebrew or admin password needed; the download follows your **Network proxy** setting. The first run of a freshly installed cloudflared waits for macOS's security scan, so SuDuo gives it longer; when detection fails, it says why (couldn't start, timed out or unexpected output).

### Changed

- **The repository moved to [`wukong988/suduo-workbench`](https://github.com/wukong988/suduo-workbench).** In-app updates, help links, the licence texts and the docs now point there. Desktop app 0.19.0 and earlier look for updates at the old address and won't see new versions: download the next version from the [releases page](https://github.com/wukong988/suduo-workbench/releases/latest) once.
- **Members panel, phase 2**: delegation and review subsessions now follow the session that started them — when you mark the lead session ended they move to **Ended** with it instead of reappearing one by one in **All**, and archiving the lead archives them too (undo brings them back; subsessions still working are left alone). A subsession shown on its own still says where it came from even if its lead is archived or deleted. **End old sessions** skips sessions with delegations still running or awaiting acceptance. My work, the local sessions list in requirement / Lark row details, and command search (with no keyword) no longer list subsessions separately. If you send messages yourself in a delegated subsession, the result handed back to the lead says so, and that delegation is left out of the worker's profile by default (you can count it back in). Client only; no database migration.
- **Claude Code sessions: messages sent mid-turn go straight to Claude**: a message you send with Enter while the agent is working used to wait in SuDuo until the turn had completely finished; now it goes to Claude right away, and Claude decides whether to fold it into the current turn or take it as the next one (Codex sessions already worked this way). The interface shows what actually happened; **Stop** stops just the current turn, and a queued message can be withdrawn on its own; messages that switch mode or model still wait for the turn to end.
- **Sessions open much faster**: the latest page shows first and goes live, and earlier history fills in page by page in the background without moving what you're reading. Very long sessions used to take tens of seconds; now they're usable almost at once. The web app's static files are compressed and cached by the browser, and a few local status queries no longer scan whole tables, so refreshing the In progress board, the session list or Needs attention no longer slows other requests.
- **Gemini CLI removed**: it has been discontinued upstream. Old sessions that used it still show its name.

### Fixed

- When a turn failed or was interrupted while messages were queued, the next message is no longer sent automatically.

### Upgrading

- Upgrade the server first:
  - **If it runs behind a reverse proxy (Nginx, Caddy and so on), first add `REQUIREMENTS_TRUST_PROXY=true` to `server/.env`** (for several proxies, write how many — `2` for a CDN plus Nginx; not needed when clients connect to the service port directly). Without it, rate limiting counts everyone as the proxy's single address and soon locks everyone out together. See `cloud/DEPLOYMENT.md`.
  - Then run `sudo ./scripts/suduo-cloud.sh upgrade`: it backs up, then rebuilds and restarts. New server database migrations `026_project_invitations.sql` and `027_account_security.sql` run automatically on start (the schema becomes `027_account_security.sql`). People who are signed in stay signed in.
- Then upgrade the clients:
  - Desktop app: **0.19.0 and earlier look for updates at the old repository and won't tell you about this release.** Download the 0.20.0 installer from the [Releases page](https://github.com/wukong988/suduo-workbench/releases/latest) and install it once: on macOS, quit SuDuo from the menu bar, then replace SuDuo in Applications; on Windows, run the installer. Your data is kept. From 0.20.0 on, updates that only change SuDuo's own code install in the app.
  - Client run from source: `git fetch --tags && git checkout v0.20.0`, `pnpm install`, then `pnpm start`. New local database migrations `040` and `041` run automatically on start.

### Known limitations

- Hot updates (download → verify → restart the local service) have been run through 8 scenarios in automated tests on all three platforms; an installed app first hot-updates on the stable channel when the next release after this one is published, and downloads through a system proxy haven't been verified.
- Voice input needs the Antigravity CLI installed and signed in on your computer.
- In sessions, the file viewer only moves between images in the same message, and file paths listed in answers still open in the side panel.
- The Windows installer hasn't been tested on a real machine for this release.
- The other known limitations of 0.19.0 still apply.

## 0.19.0 — 2026-12-05

This release connects **rooms and sessions**: share a session into a room and @ it to get work done, bring room content into your own session, and share session content to a room as a card after previewing it. **Remote access** lets you use SuDuo on your Mac from an iPad or iPhone through your own Cloudflare tunnel, and the web app now **fits phones**, can be added to the Home Screen, and pushes what needs you to your phone. Lead + workers gets **work mode presets**, and the lead now actually delegates. Upgrade both the server and the clients, starting with the server (new server database migrations `024` and `025`).

### Added

- **Rooms ↔ sessions**:
  - **Share a session into a room and @ it to get work done**: from the session header **Share to… → Share to room…**, or the **My sessions** section of a room's **Shared agents** panel, share one of your local requirement / project sessions into a room (pick a duration, turn it off any time; the name defaults to the session title and can be changed). Anyone in the room can @ it from the **Sessions** group of the @ picker: the request is queued into that very session and runs with the session's own permissions, tools and context, and that turn's answer and execution process come back to the room as a thread reply. You can also @ your own unshared sessions from **My sessions (only visible to you)** — only you can use those — or pick **+ New session…**. In the session, messages that came from the room say who sent them and show just the request, and the turn is marked **Reply to room**. See [ADR-0033](docs/06_决策记录/ADR-0033-共享会话的数据与权限边界.md) for the data boundary: once shared, people in the room can ask it to do anything, its earlier conversation may surface in answers, and it runs on your own agent account and quota.
  - **Bring room content into your own session**: the session composer's @ picker has a **Rooms** group (rooms and recent threads); the room message menu has **Send to my session…** (prefilled, not sent); select text in a room message to **Quote to session**. The agent reads the room on demand with the new `suduo_room_read` tool (rooms of the same project only).
  - **Share session content to a room**: select text in a session, use **Share to room** under an answer, or **Share rounds to room…** in the session header. Preview first (local paths become relative, suspected secrets are flagged but not blocked, choose whether to include the execution process), then it shows up in the room as a card that any project member can retract (people who already saw it can't unsee it). The note can @ people, shared agents or sessions, just like a regular message.
  - Upgrade the server first: new server database migrations `024_session_shares.sql` and `025_room_share_cards.sql`, and local migration `039` on the client. Until the server is upgraded, the client hides these entry points.
- **Remote access: use SuDuo on your Mac from an iPad or iPhone**:
  - In **Settings → Remote access**, sign in with your own Cloudflare account and enter a subdomain (the domain must be on Cloudflare). SuDuo uses the `cloudflared` already installed on your computer (`brew install cloudflared`; SuDuo doesn't install it for you) to create a tunnel that reaches only your local SuDuo. If it was on, it comes back on after a restart. See [ADR-0034](docs/06_决策记录/ADR-0034-远程访问经用户自己的Cloudflare隧道-守卫只多认该域名-远程只认扫码配对的设备.md) for the boundary: the local guard accepts just that one extra hostname, and requests through the tunnel are only accepted from paired devices.
  - To connect a device the first time, click **Pair new device** on the Mac and scan the code (valid for 5 minutes, single use, and you confirm with **Pair** on the device), or enter the **access key** (6 characters by default; you can regenerate it or set your own; repeated wrong attempts are rate-limited, and too many pause key sign-in and notify the Mac). The device list shows every device, and you can remove any of them; turning remote access off removes all pairings.
  - Paired devices have full access; when a remote device turns remote access on or off, pairs a device or changes the hostname, the Mac shows a notification. Remotely, buttons that only act on the Mac (open in Finder / VS Code and so on) are hidden, and files are previewed in the browser and can be downloaded. Local images referenced in session answers now show on the Mac too. While remote access is on, the desktop app keeps the Mac from idle sleep (closing the lid still sleeps it, and it can't be reached while asleep).
- **Phone layout**: the same web app adapts to the screen width — on phones it is one column with two-level pages, a drawer for navigation and bottom sheets; the desktop layout is unchanged. Sessions, requirements and the Lark board, rooms, My work, Settings, project settings and the first-run setup all have phone layouts. A new **Needs attention** page gathers approvals waiting for you, failed rounds, delegations awaiting acceptance and room @mentions, and approvals can be granted or declined right on the card (My work on the desktop has this too). Add it to the Home Screen to use it like an app; turn on **Settings → Notifications → Push to this device** to get these pushed to your phone (the push is encrypted and sent straight from SuDuo on your Mac, only to devices signed in via remote access; on iOS, add it to the Home Screen first).
- **Work mode presets.** In **Settings → AI agents**, save the lead + workers combinations you use most (for example `Claude Code + Antigravity CLI` or `Claude Code + Antigravity CLI + Codex`; the name is optional) and pick a **default work mode** (solo or one of the presets). After choosing lead + workers in the start dialog, pick a preset from the "Preset" menu — choosing one with a different lead switches the agent above to match — or choose "Custom" to tick workers by hand and save them as a preset on the spot. The dialog opens with the default work mode preselected; agents in a preset that are not installed or are disabled are skipped with a note and never block starting. The work mode popover in the session header offers presets too (only those led by the session's agent). Presets are stored on this computer only. The "Make this the project's default" checkbox in the start dialog is gone, and per-project defaults saved earlier no longer apply — set up your presets once in Settings after upgrading. Client only; no database migration.

### Changed

- **Lead + workers: the lead now actually delegates execution work.** The lead instructions state that the roles chosen in the session take precedence over "do it yourself" / "don't delegate" wording in the repository's `CLAUDE.md` / `AGENTS.md` (the lead mentions the conflict once in its first report and suggests updating the file); execution work — code, styling, matching design files, tests, checks — is delegated by default, and only a fix that takes minutes is done in place; every report says how the work was split, and a round with no delegation must say why; read-only reviews go through `suduo_review_request` rather than the agent's built-in subagents. The first message of a lead + workers session carries a one-line roles reminder, and when a round ends with the lead editing files itself without ever delegating, SuDuo nudges the agent once on your next message (agent-only, once per session). Client only; no database migration.
- **Members panel for lead sessions; subsessions fold into the session that started them**: delegation and review subsessions no longer pile up in the session list one by one. They fold into the row of the session that started them (with a summary such as "running · awaiting acceptance"; search still finds them). The session side panel has a new **Members** tab listing the lead and each worker with status, current and past tasks and context usage; click one to switch to that task's subsession.
- **Only ticked agents take part**: in a lead + workers session, the lead can only delegate to or ask a read-only review from the workers ticked in the roles; in a solo session, the agent can't bring in other agents on its own (it tells you how to tick one). Delegations and reviews you start yourself in the interface aren't affected.
- **Messages SuDuo sends on your behalf no longer look like yours**: delegation hand-backs, acceptance reminders and review results that SuDuo sends to the agent now show as a one-line event in the session (click it to jump to the card) rather than a whole message from you; task briefs and review instructions in subsessions are collapsed cards; the session list preview and the composer's up-arrow history skip them.
- Antigravity CLI permission cards are clearer, and the read-only constraints in collaboration prompts are stated more explicitly.

### Fixed

- For Claude Code sessions that follow the default model, the "default" marked in the model list now follows Claude Code's own settings (the one terminal `/model` changes) instead of always marking the account's recommended model.
- With several SuDuo tabs open, background tabs pause their live connection after 10 seconds and catch up when brought back, so they no longer use up the local connections and freeze the page.

### Upgrading

- Upgrade the server first: `sudo ./scripts/suduo-cloud.sh upgrade` backs up, then rebuilds and restarts. This release adds server database migrations `024_session_shares.sql` and `025_room_share_cards.sql` (applied automatically on start; the schema becomes `025_room_share_cards.sql`). Until the server is upgraded, the client hides the session sharing and share card entry points; everything else works as before.
- Then upgrade the clients:
  - Desktop app: 0.11.0 and later tell you about this version. On Windows, install it in the app. On macOS, download it from the Releases page, quit SuDuo from the menu bar, then replace SuDuo in Applications. Your data is kept.
  - Client run from source: `git fetch --tags && git checkout v0.19.0`, `pnpm install`, then `pnpm start`. The new local database migration `039` runs automatically on start.
- Per-project default roles saved in the start dialog no longer apply; set up your work mode presets once in **Settings → AI agents** after upgrading.

### Known limitations

- Remote access has been tested on macOS through a real Cloudflare tunnel (creating the tunnel, pairing, live updates not being buffered, coming back on after the local service restarts); the phone layout has been run through the main requirement, room, session and settings flows at iPhone size in automated tests. A full walkthrough on a real iPad and iPhone (keeping the cookie, paging through PDFs, the Home Screen app, opening a push from the lock screen, the on-screen keyboard) hasn't been done yet, and Android hasn't been tested. Remote access hasn't been verified on Windows.
- Remotely, sign-ins that need a browser on the Mac (Codex or Claude Code account sign-in and so on) aren't guaranteed to work — do them on the Mac. Files uploaded through Cloudflare are limited to about 100 MiB each (the Cloudflare free plan's request limit); upload larger ones on the Mac.
- The Windows installer hasn't been tested on a real machine for this release.
- The other known limitations of 0.18.0 still apply.

## 0.18.0 — 2026-11-27

This release adds Google **Antigravity CLI (`agy`)** and brings **`Claude + agy`** (as well as **`Claude + agy + Codex`** multi-worker setups and cross-reviews) to **lead + workers**. Personal sessions now accept common documents, code files, spreadsheets, patches and archives, and images in chat open in a full-size lightbox; discussion rooms, requirement attachments and comments also accept common engineering file formats with inline preview. When Claude Code, Codex or Antigravity CLI runs background subagents, session status, approvals, queued messages and delegation hand-backs wait until all background work wraps up. Upgrade both the server and the clients, starting with the server (neither side has new database migrations).

### Added

- **Google Antigravity CLI (`agy`) support**:
  - Once Antigravity CLI is installed and signed in on your computer (including the CLI bundled inside the macOS app), you can start sessions with it, ask it for read-only reviews, or tick it as a worker.
  - Runs with `--sandbox` by default (commands can write only inside the working folder and have no network access, asking when they need to leave the sandbox); Read-only starts the built-in read-only `research` agent with global customizations disabled. Supports the `off` thinking level, and **Settings → AI agents → Antigravity CLI** and **Execution & safety** spell out what all four modes allow for files, commands and network access.
- **Lead + workers with `Claude + agy` and multiple workers**:
  - Tick **Antigravity CLI** alone for **`Claude + agy`**, or tick **Codex** alongside it for **`Claude + agy + Codex`** parallel delegations and cross-reviews. When listing agents, the lead sees this session's chosen workers separately from other agents available for read-only review, together with each worker's cached model list.
  - Adapts `agy`'s commands, real exit codes and file paths so edits inside an isolated worktree or working folder run without prompts in “Ask when out of bounds”, and verification commands are checked against their real exit codes.
  - When a delegated child session spawns its own background subagents, the delegation stays running until those subagents and the follow-up summary turn finish before measuring changes and handing back; cancelling the delegation stops the child session's background tasks too.
- **Files and full-size images in personal sessions, plus broader engineering formats in rooms and requirements**:
  - Images sent in personal sessions show thumbnails and open in a lightbox on click. Drag or pick common office and engineering files in the composer (PDF, Word / Excel / CSV, Markdown, JSON / YAML / TOML / JSONL, source code, SQL, shell scripts, `.patch` / `.diff`, logs, archives and more, up to 300 MiB per file); text files are passed straight to the agent and can be previewed in the file panel.
  - Discussion rooms, requirement attachments and comments now accept the same engineering file formats, and documents or code files in rooms open in an inline preview.
- **Consistent background subagent tracking across Claude Code, Codex and Antigravity CLI**:
  - While background subagents or background commands are still running after a turn ends, the session stays **Running**, **Stop** ends the background work in one click, and queued messages wait until the background work and its summary turn finish. Permission prompts from Codex sub-threads appear in the current session's approval dock instead of hanging or mixing into the main timeline.

### Upgrading

- Upgrade the server first: `sudo ./scripts/suduo-cloud.sh upgrade` backs up, then rebuilds and restarts. There are no new server database migrations in this release (schema stays `023_project_playbook.sql`); until the server is upgraded, the newly added engineering file formats in rooms and requirements and the `Antigravity CLI` label in collaboration records won't take effect.
- Then upgrade the clients:
  - Desktop app: 0.11.0 and later tell you about this version. On Windows, install it in the app. On macOS, download it from the Releases page, quit SuDuo from the menu bar, then replace SuDuo in Applications. Your data is kept.
  - Client run from source: `git fetch --tags && git checkout v0.18.0`, `pnpm install`, then `pnpm start`. There are no new local database migrations (stays at `038`).

### Known limitations

- Antigravity CLI has been tested end to end on macOS (`agy 1.5.18`), not yet on Linux or Windows; multi-round rework and merge-conflict paths in `Claude Code + Antigravity CLI` are covered by automated tests.
- The Windows installer hasn't been tested on a real machine for this release.
- The other known limitations of 0.17.0 still apply.

## 0.17.0 — 2026-11-23

This release gives projects a **memory** and a **knowledge base**. Agents in sessions can save what later sessions will need, and the next session picks it up, whichever agent it uses. The documents in the project folder are its knowledge base: agents start each session knowing which documents there are and read just the part they need, and they can run a health check and help wrap up a requirement's documents when it's done. A project can be set to a **document-driven** way of working, and the team decides which Lark board columns count as ended. New **lead + workers**: one agent briefs, checks and judges another agent's work, the way it manages its own subagents. In “Ask when out of bounds”, Claude Code now runs commands in its sandbox instead of asking about each one. The way of working and the ended columns need the server upgraded too, so upgrade the server first; everything else changes only the client.

### Added

- **Way of working: make a project document-driven**: set how the team works once in the project, and every member's sessions follow it.
  - **Project settings › General › Way of working**: two levels. **Light** (the default, and exactly today's behavior: sessions start with project memory and the knowledge base listing, and the agent looks things up as needed) and **Document-driven** (on top of Light, sessions start with six working rules and get four workflow skills). Project admins can change it; the level is stored on the team server, so it is the same for everyone. The full rules can be read in settings but not edited there. Put your team's own additions in the project's AI rules; where the two conflict, AI rules win.
  - The six rules: size the work first (simple work is done directly, medium work gets a requirement document first, complex work also gets a technical design, and implementation starts only after a person confirms); don't treat a vague request as ready to implement; put documents where the knowledge base conventions say and name them accordingly; verify what was done and say what wasn't verified; ask before committing, merging or pushing; when a requirement is done, remind the person to wrap up.
  - The four built-in skills: write a requirement document, write a technical design, write a decision record, and wrap up. Each is a how-to plus the matching template, in Chinese and English, mounted in the session's language. They are enabled only in document-driven sessions and use the existing per-session mounting (the same for Codex, Claude and ACP agents). They live in the same folder as the skills you install yourself; SuDuo only rewrites the folders it created, so a skill of yours with the same name, or one that differs only in letter case, is never touched (in that case that one built-in skill isn't mounted).
  - A session follows the project's level as of the moment it was created; if an admin changes the level later, sessions that are already open don't change. **Session info › Project knowledge given at the start** shows which level the session started with; if the project's level couldn't be read at the time (for example the team server wasn't reachable), it says so and the session runs as Light.
  - Delegated sessions, review sessions and parallel trials don't get these rules or skills: sizing the work and confirming it stay with the session that started them (otherwise a delegated session would stop to wait for a confirmation that never comes, and every trial would write a document first). Sessions started with **Hand off to another agent** keep them.
  - The team server has to be upgraded to a version with this setting. Until then the setting is read-only with a note, and sessions run as Light. Older clients don't know the setting and behave as before.
- **Create document structure**: **Project settings › Knowledge base › Create document structure** sets up a skeleton for projects that don't have a docs folder yet. You see the folders and files that would be created first, and nothing is written until you confirm. It only creates and never overwrites: existing files are left alone. The core is a project overview, requirements, plans, decision records and an archive; architecture, module specs, API docs and lessons are optional. Each folder gets a template (file names start with `_template_`, and the inventory doesn't count them as current documents). If the knowledge base already has a folder of the same kind (number prefixes are ignored, and Chinese and English names are both recognized), that folder is used instead of creating another one next to it; new folders are numbered after the existing ones, and stay unnumbered when the existing ones are. Anything that can't be created as things stand (a file with the same name is in the way, or the location actually points outside the project) is marked in the preview. Comes in Chinese and English, following the current interface language.
- **Lark board: the team decides which columns count as ended**: under **Project settings › External board › Which columns count as ended**, set each column to Not ended, Done or Dropped. Until it is set, columns are judged by name (the previous behavior). The health check, the wrap-up reminder in the session side panel and the knowledge base card on the Overview page all follow what the team set. Project admins can change it; the team server has to be upgraded, and until then columns are still judged by name. Columns are set by name: if one is later renamed in Lark, the settings and the health check say that a column set by the team can no longer be found in the table instead of quietly treating its rows as not ended; if the column field or the table changes, what was set is cleared and you are told.
- **See what the agent started with, plus a few knowledge base signals**:
  - **Session info › Project knowledge given at the start**: the knowledge base documents and project memories listed to the agent when the session started, with counts and the full lists one click away. When an agent gets something wrong, check what it was given first. The list is as of the moment the session was created; sessions created before this feature have no record, and the panel says so.
  - **Knowledge base card on the Overview page**: how many documents there are, how far the knowledge base is from the remote, and which requirements have ended on the board while their documents aren't wrapped up. Anything uncertain (never checked against the remote, board not fully read) is said as such. **Open knowledge base** jumps to the Knowledge base tab in project settings.
  - When the health check compares Lark rows, rows missing from the board's view (views often filter out finished rows) are now read one by one instead of being reported as not compared.
- **A requirement's status comes from its board, Lark rows included**: the board tracks requirements and documents hold knowledge, so where a requirement stands is whatever the board that manages it says; the status written in a document is only a label.
  - The **health check**'s status mismatches now cover requirement documents of Lark rows too: a row sitting in a column that counts as ended while its document isn't marked as ended (or the other way round) is listed. Which columns count as ended is judged by name for now (Done, Closed, Released, 已上线, 已完成 and the like; in-between stages such as “Dev done” don't count), and the recognized columns are shown. When the Lark table can't be read, no column can be recognized as ended, or the row isn't in the board's view, it says so instead of reporting nothing.
  - In the **session side panel**, a Lark row that has reached a column meaning done (Done, Released and the like; cancelled or archived columns don't count) while its documents aren't wrapped up now gets the wrap-up reminder as well.
  - The side rail of the **requirement page** and the **Lark row page** has a new **Related documents** list: this requirement's documents in the knowledge base, with a click to preview.
- **Knowledge base sync status**: teammates and their agents can read your knowledge base only when it lives in a git repository the team shares. You can now see how far your copy is from the remote.
  - **Project settings › Knowledge base › Sync**: files with uncommitted changes, commits not pushed and commits behind the remote (all counted within the knowledge base folder only), plus the current branch, the remote branch it tracks and when it was last checked against the remote. **Check remote** goes online once to get the remote's latest state; SuDuo never commits, pulls or pushes, and doesn't touch your files. What can't be compared is said as such (no remote branch to compare with, the folder or some of its documents ignored by `.gitignore`, git isn't installed, the last check more than 7 days old) instead of being shown as in sync, and a failed check doesn't count as checked. Checking never pops up a password prompt and stops after 30 seconds.
  - An agent running a knowledge base health check learns this too (for example “3 commits behind the remote; what you read may not be the latest”). At the end of a wrap-up the agent lists the files it changed and reminds you to commit and push; it doesn't commit or push itself.
- **Knowledge base health check and wrap-up**: a knowledge base goes stale. You can now see where, and wrap up a requirement's documents when it's done.
  - **Project settings › Knowledge base › Health check**: it runs only when you click, and it only checks; no document is changed. Three kinds of findings: **status mismatches** (the status written in a requirement document disagrees with the board, such as Completed on the board while the document still says in progress), **evergreen documents that may be stale** (requirements have ended since an overview or architecture document was last updated, and some of their documents link to it), and **broken relative links** (the target file is gone). Click a document's name to preview it. When the board can't be read, that check says it wasn't run instead of reporting no problems; requirement documents of Lark rows aren't compared (it isn't known which column means ended).
  - Agents in sessions have a new read-only tool, **Check the knowledge base**, so you can simply say “run a knowledge base health check and list what can be fixed”.
  - **Session side panel › Requirement › Related documents** has a new **Wrap up** button: one click sends a prepared request to this session's agent, asking it to mark the requirement's documents as delivered, update the evergreen documents it affected, write down decisions worth keeping as decision records, and tidy this requirement's memories and conclusion notes. It lists what it plans to do first and waits for you to confirm each item. When the requirement is Completed on the board but its documents aren't wrapped up yet, you get a hint here. SuDuo itself doesn't change documents and never sends this on its own when a requirement is completed.
- **Import Claude Code's memories**: the memories Claude Code saved for this project can now be brought into SuDuo, where other agents can read them too.
  - **Project settings › Memory › Import from Claude Code…**: nothing is read until you open it, and it only reads; Claude Code's files aren't changed. You first get a preview: each memory's name, type and size, with a suggested destination and the reason. General practices and pointers go to **project memory**; progress on a requirement (when a requirement number such as LK-12 is recognized) goes to that requirement's **conclusion notes**; memories longer than the memory limit (8,000 characters) with no recognizable requirement number, and files without front matter, are suggested to be **skipped**.
  - Change the destination and requirement number of any item, filter by destination, go back to the suggestions or skip everything in one click. Afterwards you get the result: how many were created, updated or unchanged, which notes files were appended to, and the reason for each one that failed. One failure doesn't affect the rest.
  - Importing again doesn't create duplicates: memories are updated by name (the old content goes to the history) and notes that were already appended aren't appended again (the previous notes are archived before appending, as usual). Imported memories are labeled **Imported from Claude Code's memory**. When SuDuo already has a memory with the same name but different content, the preview points it out (importing overwrites it, and the old content stays in its history); when you leave the requirement number empty, the requirement tag on an existing memory is kept. Memories are also found when the project folder is a subfolder of a git repository or a linked worktree. Claude Code keeps its own copy; the two exist side by side.
- **Project knowledge base (step two: opening directory and search)**: agents in sessions now know which documents the project has, and can read just the part they need instead of whole documents.
  - A new session starts with a **project knowledge base** section: the entry document (read first), a directory of evergreen knowledge (up to 40 documents), and the documents of this requirement (in sessions started from a requirement or a Lark row). Documents are knowledge, not instructions; where they disagree with the code, the code wins.
  - Three read-only tools, available to Codex, Claude Code and the other connected agents: **Search the knowledge base** (by keyword, returning per section which document and section, its starting line and the matching lines; ended requirements and archived documents aren't searched by default, and the current requirement's documents come first), **View a document's outline** (each section's number, level and size), and **Read a document** (one section by number or heading; when it's too long, only that section's own content is returned with its subsections listed, and if even that doesn't fit, it's returned up to a given line so the agent can continue from that line). When the knowledge base is too large to take stock of completely or some documents can't be read, the search result says so instead of reporting an incomplete search as no match.
  - Search is keyword matching, not semantic search: it needs no model and the documents never leave your computer. Case and layout whitespace don't matter.
  - **Project settings › Knowledge base** has a new switch, **Use the knowledge base in this project's sessions** (on by default). When off, new sessions start without the section and without these tools; the agent can still read files in the working directory directly. Projects without a knowledge base folder don't get them either.
  - The timeline shows steps like **Search the knowledge base · ‹keywords›**, **View a document's outline · ‹file›** and **Read a document · ‹file› §‹section›**. Delegated sub-sessions, review sessions and parallel trial versions have the three tools too; agents in discussions don't. This applies to sessions started after upgrading.
- **Project knowledge base (step one: taking stock and linking)**: the documents in the project's local folder are its knowledge base. SuDuo reads them to take stock and never changes a file.
  - **Project settings › Knowledge base**: the knowledge base location (`docs` under the project folder by default; change it to any other relative path); how many documents and characters there are in each of three kinds: evergreen knowledge (overview, architecture, module specs, API docs, lessons, decisions), process documents (requirements, technical designs, reports, split into in progress and ended), and archived or other; browse **By type** or **By requirement**, and click a document for a read-only preview. **Worth a look** lists documents with no type, no status or no linked requirement, plus the largest ones.
  - The type comes from `doc_type` in the document's front matter, or is inferred from the folder name when it's missing. The linked requirement comes from `requirement_id` in the front matter (or a requirement document's own `id`), or from a requirement number at the start of the file name (such as `LK-12-….md`). A process document counts as ended when its requirement document does.
  - You're told when the knowledge base folder isn't inside any git repository (no version history, teammates can't get it). It's only a notice; nothing is blocked.
  - **The Requirement tab beside a session now has Related documents**: in a session started from a requirement or a Lark row, it lists the knowledge base documents linked to that requirement (the requirement document, technical designs and so on); click one to preview it on the right.
  - **Memories can carry a requirement tag**: a memory that only concerns one requirement can be tagged with its number (the agent can set it when saving, and you can change it in settings). The memory index at the start of a session lists the current requirement's memories first and other requirements' memories last.
  - The upgrade runs one more local database migration (034).
- **Project memory**: agents in sessions can now save things that later sessions will also need, and the next session picks them up, whichever agent it uses (Codex, Claude Code and the other connected agents share the same memory).
  - What gets saved: environment and commands, pitfalls and why they happen, practices and preferences you've decided, ongoing work and constraints, where external resources live. One memory per fact, with a name, a one-line description, a type (About me / How to work / Project context / Reference) and a body.
  - How it works: a new session starts with the names and descriptions of the project's memories (up to 50, most recently updated first), and the agent reads one in full when it needs it. It saves a memory when something worth keeping comes up or when you say “remember this”; saving under an existing name updates that memory and keeps the old version in its history. The timeline shows steps like **Save a memory · ‹name›** and **Read a memory · ‹name›**.
  - Memories are stored on your computer only, per project. They aren't tracked by git or sent to the team server, your teammates don't see them, and agents mentioned in discussions can't read them.
  - **Project settings › Memory**: see which agent saved each memory in which session (click through to the session), add, edit and delete (with Undo); restore or permanently delete from **Deleted**; while editing, look through earlier versions and bring one back. You're told when the content looks like it contains a password or key.
  - Two switches: **Use memory in this project's sessions** (when off, new sessions start without memory and agents can't read or save it) and **Let the agent save memories on its own** (when off, it saves only when you explicitly say “remember this”). Both are on by default.
  - Delegated sub-sessions, review sessions and parallel trial versions can read memories but not save them. This applies to sessions started after upgrading. The upgrade runs one more local database migration (033); after installing this version you can't go back to an earlier installer.
- **Lead + workers: let one agent brief, check and judge another agent's work, the way it manages its own subagents**:
  - When you start a session, pick the **Roles**: **Work alone**, or **Lead + workers** — this session's agent owns the plan and the verdict, and hands execution work to the other agents you tick. You can make it the project's default, and change it from the session header at any time (it takes effect next turn).
  - Whether to delegate, to whom, with which model, how many at once, whether to accept, rework or stop — the lead decides all of it without asking you. You're asked only when the lead's or a worker's own action needs your confirmation under the session's permission level; set the lead session to **Auto** or **Full access** to be asked less.
  - A delegation now carries a **brief** (task type, what it may change, what not to do, acceptance criteria, verification commands), and the worker **submits** an answer to each criterion when it's done. SuDuo measures the **facts** itself: which files actually changed, anything out of scope, changes to dependency manifests, whether the verification commands ran and with what exit code, and whether the worker's account matches what was seen. The lead gets the facts first, the worker's own account after.
  - The lead gives a **verdict** on every delegation: adopt, rework (the issue list goes back to the same child session), discard, or take over. If it ends its turn without one, SuDuo asks it once more. You can open the delegation card at any time and give your own verdict from **Review changes**; yours overrides the lead's.
  - **Delegations that change files run in an isolated folder** (when the project is a git repository): SuDuo makes a copy of the project folder as it is now, the worker changes things there, and nothing reaches your folder by itself. The changes are merged in only on adopt or take over — uncommitted, the same as if the lead had edited the files — and a discard simply leaves them out. If the merge doesn't apply cleanly the project folder isn't touched and the lead sorts it out. After a merge you can **Undo merge** on the delegation card; it undoes only that merge.
  - After the verdict, the changes in the isolated folder are saved to a branch SuDuo created (`suduo/…`) and the folder is removed; anything that wasn't merged stays on those branches. See and delete them under **Branches left by delegations** at the bottom of **Settings → AI agents**.
  - The delegation card is a single line (agent, task, size of the change, status) and doesn't expand by itself; anything that needs a look just adds a marker. Open it for the brief, the facts, the submission, the issues and the actions. After a discard or a failure you can **Re-delegate**.
  - **Settings → AI agents → an agent → Profile**: what you know about each model — how to delegate each task type (don't delegate / close / standard / hands-off), standing instructions (attached automatically when it gets a task), observations, and a record of every delegation (leave one out of the profile, or add an issue later). Numbers are computed from the records; everything stays on your computer.
  - **Profiles keep themselves up to date**: when a piece of work is done, the lead agent looks back at its delegations and records what will matter the next time it delegates, and SuDuo reminds it right when it gives a verdict on a delegation that went through rework, had issues, or was discarded or taken over (every entry cites delegations as evidence; changes keep a history you can browse and restore from **History** on the profile page). Entries you wrote or pinned can't be changed by it — it leaves a **suggestion** under that entry, which applies only when you **Accept**. When the issue a standing instruction or a “don't delegate” / “close” level is about hasn't shown up for 5 delegations in a row, the entry is marked **may no longer hold** (it still applies; retiring it is up to you or the lead agent).
  - **Profiles carry over to a new model**: the first time an agent uses a new model, the previous model's entries are carried over and marked **unverified** (“hands-off” is not carried over and falls back to standard); they become active when the issue shows up again on the new model. The old model's profile stays as it was.
  - On a “don't delegate” level or an unverified entry you can click **Try it once**: the next time such a task comes up, the lead agent sends one extra delegation (in an isolated folder) while doing the main work itself; it only serves to update the profile.
  - The lead agent can ask another agent for a **read-only review of one delegation** (its brief and its changes); the review comes back to the lead automatically, which then gives its verdict. The delegation card shows a line with the review status.
  - An isolated folder is a clean checkout without ignored folders such as `node_modules`: a worker that needs to run tests installs the dependencies itself, or the lead asks for the shared folder when delegating. Git-ignored files the worker produces in the isolated folder are not merged back; SuDuo lists them for the lead, which copies what it needs before giving its verdict. If the worker created a nested git repository in there (a scaffolding tool that ran `git init`, for example), the files inside it are not merged back either; the working folder is then kept and only removed after you confirm in Settings. Verification commands show only what the worker ran itself — SuDuo doesn't run them. Delegations you start yourself by mentioning an agent, and delegations in a session that works alone, still run in the shared folder.
- **Claude Code no longer asks about every command in “Ask when out of bounds”**: in this mode Claude Code's commands now run in its built-in sandbox, and sandboxed commands just run — tests and builds don't need a click from you. Commands can write only inside the session's folder; when one needs the network you're asked once per address (you can allow it for the session); when one needs to leave the sandbox (a global install, `git commit`) you're asked as before. SuDuo's secrets folder can't be read from inside the sandbox. Sandboxed commands can read files outside the project folder without asking (as Codex does in this mode) — use “Ask every step” if you don't want that. The sandbox is built in on macOS and needs bubblewrap on Linux; where it isn't available, behaviour is unchanged. “Ask every step”, “Full access” and “Read-only” are unchanged.

### Upgrading

- Upgrade the server first: `sudo ./scripts/suduo-cloud.sh upgrade` backs up, then runs the new migration `023_project_playbook` (a project's way of working). It only adds a column to projects, defaulting to “Light”, so existing projects behave as before. Until the server is upgraded, the way of working and the ended columns can't be changed in settings, sessions use Light, and the Lark board keeps going by column names; everything else works.
- Then upgrade the clients:
  - Desktop app: 0.11.0 and later tell you about this version. On Windows, install it in the app. On macOS, download it from the Releases page, quit SuDuo from the menu bar, then replace SuDuo in Applications. Your data is kept.
  - Client run from source: `git fetch --tags && git checkout v0.17.0`, `pnpm install`, then `pnpm start`.
- The local database gets six new migrations, which run automatically on start and only add tables and columns: `033_project_memories` (project memory), `034_project_knowledge` (knowledge base settings), `035_session_opening` (the project knowledge a session started with), `036_delegation_acceptance` (briefs, hand-backs, verdicts and agent profiles), `037_delegation_workspaces` (separate folders for delegations) and `038_agent_profile_updates` (profile history and suggested changes). Once upgraded, the data folder can't be used with earlier versions.
- What memory, the knowledge base and the way of working add to a session's opening, their tools, and lead + workers apply to sessions started after the upgrade.
- On Linux, Claude Code's “Ask when out of bounds” needs bubblewrap (for example `sudo apt install bubblewrap` on Ubuntu). Where the sandbox can't be used, it behaves as before.

### Known limitations

- Project memory is stored only on your computer; it doesn't move with you to another computer or data folder.
- Comparing status with the Lark board and the ended columns have been checked only against simulated Lark data, not on a real table.
- The knowledge base's **Check remote** has been tested only against a git repository on the same computer.
- The four built-in skills of the document-driven way of working haven't been tried on their own with Claude Code or ACP agents.
- In lead + workers, rework, discarding, taking over, merge-back conflicts, undoing a merge-back, suggested changes, “Let it try once” and carrying a profile to a new model are covered only by automated tests, not yet tried with real agents.
- Claude Code running commands in its sandbox hasn't been tried on Linux yet.
- The Windows installer hasn't been tested on a real machine for this release.
- The other known limitations of 0.16.0 still apply.

## 0.16.0 — 2026-11-13

In the session list you can now mark sessions and requirement groups as **Blocked**, **Parked** or **Ended** and write a note that shows up when you hover over the name; ended ones move to their own **Ended** view, and general sessions that haven't been touched in a while can be ended in one go. Files generated in answers, paths outside the project and folders are all clickable. In a session started from a requirement or a Lark row, the **Requirement** tab beside it shows the whole requirement. Only the client changed.

### Added

- **Status and notes in the session list**:
  - Mark a session or a requirement group as **Blocked**, **Parked** or **Ended**, and write a note (why it stopped, what it's waiting for, where to pick up). Status and notes are stored on your computer only: your team doesn't see them, and they don't change the requirement's status on the board.
  - A new **Ended** status filter: sessions marked ended (and every session in a group marked ended) move there from **All**, still grouped by general sessions and by requirement, most recently ended first. **Running** and **Needs me** still include them, and **Ended** shows a status dot when a session in there needs your confirmation. Use **Mark as ended** / **Reopen** in the … menu of a row or requirement group header, or **Mark inactive ones as ended…** in the General group's ⋯ menu to end every general session with no activity for 7 or 30 days in one go (blocked, parked, pinned and ones that need you are left alone), with Undo. Searching in **All** tells you when Ended has matches too. Reopening puts the item back where it was. Sending a message in it, or starting a new session under that requirement, reopens it automatically (with Undo); Blocked and Parked never change on their own.
  - Hover over the name of a session or group that has a status or note for about half a second to see a card with the status, note, run state and last message; a requirement group's card also counts its sessions and shows its status on the board. Change the status or edit the note right in the card (⌘ / Ctrl + Enter saves; unsaved drafts stay in your browser). For anything else, use **Notes and status…** in the … menu. Search also looks in notes.
  - If two windows edit the same note, the last save wins, and you're told about the version it replaced so you can restore it.
- **Generated files, paths outside the project and folders in answers are clickable**:
  - Agents now put files they generate for you to look at (mockups, screenshots, exports, reports) in `.suduo/out/` inside the project and list them by relative path; click one to preview it in the file panel. The folder isn't tracked by git and doesn't show up in Changes or the file tree. This applies to sessions started after upgrading.
  - Files outside the project (such as `/tmp/…/a.png` or `~/Downloads/a.pdf`) become links once SuDuo confirms they exist: click to preview read-only in the file panel, ⌘ / Ctrl-click to show in your file manager. The panel doesn't offer opening them in the default app or your editor, so clicking can't run a program or script.
  - Folders, inside or outside the project (such as `src/views/` or `/tmp/…/out/`), open in your file manager when clicked; folders whose names have an extension (like `.app` bundles) are only shown in their location, not opened.
- **The Requirement tab beside a session shows everything**: in a session started from a requirement or a Lark row, the **Requirement** tab now shows the whole requirement or row, so you can read it while you chat instead of switching to the requirement page.
  - SuDuo requirements: the full description, assignee, priority, created and updated, attachments, and the same activity timeline as the requirement page (filter to comments or changes). Change the status, assignee or priority right there; edit the description and post comments on the requirement page.
  - Lark rows: the mapped fields, every text section in full (long ones fold and expand), links such as the PRD, all Lark comments and the SuDuo activity.
  - It updates when someone changes the requirement on the board or an agent writes to the row with the Lark tools; for edits made directly in Lark, click ↻ in the tab's header to reload. The buttons next to it open the requirement page or row detail, and open the row in Lark.
  - The side panel remembers the tab you picked, across sessions; project sessions have no linked requirement, so they open on **Changes**.

### Upgrading

- No server upgrade needed: this release changes only the client. The server's version number moves to 0.16.0, but its code is the same as 0.15.0.
- Desktop app: 0.11.0 and later tell you about this version. On Windows, install it in the app. On macOS, download it from the Releases page, quit SuDuo from the menu bar, then replace SuDuo in Applications. Your data is kept.
- Client run from source: `git fetch --tags && git checkout v0.16.0`, `pnpm install`, then `pnpm start`. The local database gets one new migration (`032_session_list_marks`, for status and notes in the session list), which runs automatically on start and only adds a table. Once upgraded, the data folder can't be used with earlier versions.
- Putting generated files in `.suduo/out/` applies to sessions started after the upgrade.

### Known limitations

- Status and notes are stored only on your computer; they don't move with you to another computer or data folder.
- Paths with spaces inside inline code in answers aren't recognized yet, so they aren't clickable.
- Showing a file in the file manager and opening folders haven't been tested on a real Windows or Linux machine yet.
- The full Lark row in the **Requirement** tab has been checked only against a simulated Lark API, not on a real table.
- In English, at the narrowest session list width, the row of status filters gets clipped slightly at both ends.
- The Windows installer hasn't been tested on a real machine for this release.
- The other known limitations of 0.15.0 still apply.

## 0.15.0 — 2026-10-26

Projects now have **members and roles**: a project is visible only to its members, admins handle renaming and archiving, external boards, members and ops accounts, and everyday work stays the same for everyone. Admins can assign the team's **MySQL and SSH accounts** to members; agents in sessions use them without seeing the passwords, and every write in production asks first. Agents mentioned in discussions can no longer read SuDuo's data folder or any agent's configuration folder, and the local service now requires a key. The session list is grouped by source, with pinning and drag-to-reorder; Lark rows show their comments; there's no longer a limit on how many agents run at once; and Claude Code sessions no longer get cut off while background work is running. Both the client and the server need upgrading; upgrade the server first.

### Added

- **Lark row comments**:
  - A Lark row's preview, detail page and the **Requirement** tab beside a session now show the row's comments: unresolved ones oldest first, resolved ones folded at the end, replies indented, and @mentions shown by name. They're read-only here; click **Comment in Lark** to write in Lark.
  - Sessions get two more Lark tools: **read comments** (no confirmation), and **post a comment / reply** (as your Lark identity, with a confirmation card first that shows the row, who you're replying to and the text; **Allow all** covers it). Agents in discussions can only read the comments of the row the discussion belongs to. Parallel tries and review sessions don't get the posting tool. In a session started from a Lark row, reading requirement comments without a number reads this row's Lark comments.
  - The new tools apply to sessions started after upgrading.
- **Project members and roles**:
  - A project is visible only to its members: people who aren't in it can't see the project, or the requirements, discussions and activity in it. There are two roles, **Admin** and **Member**. Whoever creates a project is its admin, and a project can have several admins.
  - **Project settings** now has tabs: **General / Members / Ops accounts / External board / AI rules**. The **Members** tab lists everyone (display name, login name, role, when they joined and who added them) and the history of member changes. Admins search registered users by display name or login name to add them, change roles and remove people; anyone can leave a project. The last admin can't leave, become a member or be removed; make someone else an admin first.
  - Admins handle these: renaming, archiving and restoring the project; connecting, editing and disconnecting the external (Lark) board; members; and ops accounts. Members see these controls grayed out, with "Only project admins can change this". The same goes for agents in sessions: they reach the team server as the person who started the session, so they never get more rights than that person.
  - Day-to-day work is unchanged: every member can work on requirements, comments, attachments, discussions, AI rules, shared agents and change proposals, with no new restrictions. Anyone can create a project and becomes its admin.
  - When someone is removed from a project, it disappears for them at once with a "You're no longer in “X”" notice. Agents they shared into the project's discussions stop being shared, and ops accounts assigned to them are unassigned. Their local sessions stay, but SuDuo's tools in those sessions say they're no longer in the project, and the Sessions page gets a **Projects you've left · N sessions** entry that lists those sessions together. Requirements assigned to them keep their assignee, marked "No longer in project".
  - Choosing an assignee and adding people to a discussion list only project members; anyone you add who isn't in the project is skipped, and SuDuo tells you. A project's default discussion now includes the project's members instead of every user.
  - If you haven't joined any project yet, My work says "You haven't joined any projects yet": ask a project admin to add you, or create a new project.
- **Team ops accounts**:
  - Admins register MySQL and SSH accounts under **Project settings → Ops accounts**: a name, a note (for members and agents, to pick the right account), an environment (Dev / Test / Production) and the connection details. Then they assign each account to project members (themselves included). What an account can really do is decided by the database's or server's own permissions.
    - MySQL: optionally **Read-only**. **Encrypted connection** has two settings: **Not required** tries encryption first and falls back to plain text if the server doesn't support it, and **Required** only uses encryption; neither checks the certificate. You can also pin the **server certificate fingerprint**, and tick **No password** for an account without one.
    - SSH: a password, or a private key with an optional passphrase (a pasted key is masked); a host key fingerprint is required.
    - Passwords are write-only: they're never shown back, and leaving the field empty when editing keeps the current one. Password fields can't be filled in until SuDuo has confirmed the server uses HTTPS. Without HTTPS the tab says ops accounts are unavailable, and if the deployment explicitly allows HTTP, a plain-HTTP warning stays on screen.
  - **Test connection** connects once from the admin's own computer: MySQL signs in and runs `SELECT 1`, and over an encrypted connection brings back the server's certificate fingerprint and fills it in. For an SSH account without a host key fingerprint yet, it only fetches the fingerprint without signing in; check it, save, and the next test signs in. If a fingerprint differs from the registered one, SuDuo doesn't replace it: the form keeps the registered fingerprint and warns that the server may be an impostor or was reinstalled (or its certificate replaced); click **Use the new fingerprint** once you're sure. Test results are for your information and don't block saving.
  - Agents in sessions use these accounts through 4 SuDuo tools: **list ops accounts**, **MySQL query**, **MySQL execute** and **SSH exec**. The agent only says which account to use and what to run, and never sees the password: when it runs, SuDuo fetches the password from the team server, connects from your computer and discards the password afterwards, without writing it to any file on your computer. The tools are added only when you have accounts assigned to you in that project; review sessions and parallel tries get only the list and query tools. Session info shows "Ops accounts: N available".
  - Confirmation: queries on non-production accounts run right away. A production account asks once, the first time it's used in a session; after that, queries in that session don't ask. Writes (MySQL execute; SSH commands always count as writes) ask before they run, and **Approve all** covers them outside production. **Writes in production ask every time**, and their card has no **Approve all**. The card shows the account, environment, host, database or user, the note, and the full statement or command. Invisible characters in it (control, zero-width or text-direction characters) are marked as ⟨U+…⟩, and a very long statement shows only its beginning and end, with how many characters are left out in between (the full statement is what runs if you approve).
  - A MySQL account marked read-only can't run writes: SuDuo refuses straight away, without a card. Queries always run in a read-only transaction. A query returns at most 200 rows by default (up to 1,000) and 64 KB in total, and SSH output is capped at 64 KB each for standard output and errors; anything cut off is marked. If a write or a command times out, SuDuo says it stopped waiting, the result is unknown and it may already have taken effect, so check before retrying.
  - Protection against impostor servers: SSH accounts must have a pinned host key fingerprint, and SuDuo doesn't connect without one or when it doesn't match. MySQL accounts can pin the server's certificate fingerprint: once set, SuDuo uses only encrypted connections and checks the certificate before sending any authentication data, and doesn't connect on a mismatch. SuDuo never sends a MySQL password in clear text over an unencrypted connection (the same default as the official MySQL client).
  - Assigned members and admins can **View password** (shown for 30 seconds, with a copy button) so they can connect with their own client in an emergency. Every view is recorded.
  - **Usage log**: every run (including failed, refused and declined ones), password view and connection test is recorded on the team server: who, when, which session, which account, what ran (the statement, shortened), the result, how long it took, and the row count or exit code. Query results and command output are never recorded. Admins see everything and can filter by account and member; members see their own.
  - When you unassign an account, remove a member or delete an account, SuDuo tells you how many times the person viewed or used the password and suggests changing it: unassigning can't take back a password that has already reached their computer. Deleting an account erases the password stored on the team server right away.
  - Agents mentioned in discussions don't get the ops tools.

### Changed

- **Sessions are grouped by source**: general sessions in one group, and one group for each Lark row and each SuDuo requirement. Groups collapse (remembered per project in your browser). A group header shows `REQ-n` / `LK-n` and the requirement title; on hover you can start a session for that requirement or open it. A group shows its 5 latest sessions first; click **N more** for the rest. When a group is collapsed, its header shows if a session in it needs your confirmation, failed its last turn or is running.
- The switch under the status filters is now **All | General | Lark board | SuDuo board**. It defaults to **All**, lives in the URL, and no longer follows the board in use on the Requirements page (the room list is unchanged).
- **Pinning**: pin a general session on its own; pinning a requirement's session pins the whole requirement. Pinned items sit at the top of the list, most recently pinned first. Archiving or deleting a session unpins it, and once every session under a requirement is archived or deleted, the requirement is unpinned too (undoing the archive pins it back). Pins are stored on your computer only.
- Each row now shows just the title, time, agent name (Codex included now) and the last message; the requirement ID moved to the group header.
- The status dot for **Needs your confirmation** now blinks, and the second line says how many items wait for you; the running dot breathes more slowly and softly. Nothing moves when your system asks to reduce motion.
- **Reorder the session list by dragging**: groups, pinned items and the sessions in a group can each be dragged within their own section (continued and delegated sessions move with their parent); dropping anywhere else puts the item back. Once you've reordered a section it keeps your order instead of jumping with activity, and anything new shows up at the top; the **General** view stops splitting by Today / Yesterday / Earlier once you've reordered it. Without a mouse, use **Move** (Move to top / Move up / Move down) in the … menu of a row or group header. **Restore default order in this group** is in a group's ⋯ menu, and **Restore default order everywhere** is under the **Sort** button at the top of the list. You can't drag while a status filter or search is on. The order is stored per project on your computer only.

- **No more limit on how many agents run at once**: there used to be at most 2 turns per agent and 4 in total, with the rest queued. That limit is gone (as in the official Claude Code and Codex CLI), and so is the **Running at the same time** setting. A session still runs one turn at a time. The run panel still lists what's running. Tasks that people @ your shared agent with in rooms no longer run one by one either: different threads run at the same time, while the same thread still waits for the previous task. Room tasks are started by other people's @ mentions but run on your computer with your usage: if several threads @ your agent at once, several run at once. Stop them in the run panel, or stop sharing, if needed.

- **Open SuDuo's local pages from its launcher**: the local service now needs a key, so other programs on your computer can't call it even if they can reach its port.
  - The desktop app opens as before, with nothing to notice; **Open in browser** in its menu handles it too.
  - When you run from source, open SuDuo with `pnpm start`: it opens your browser with a one-time launch link, and if SuDuo is already running it only opens the browser without restarting the service. Opening a bookmark, typing the address, or reloading after the local service restarted shows "Open SuDuo from its launcher"; run `pnpm start` again. If your bookmark uses `localhost`, change it to `127.0.0.1`.
  - Scripts of your own that call the local service directly need `Authorization: Bearer <key>`; the key is in `secrets/local-api.key` in the data folder and changes every time the service starts. `/healthz` doesn't need it.
- **Agents in discussions can't read SuDuo's data folders or the agents' whole configuration folders**: a shared agent that someone @ mentions, running on your computer, can't read SuDuo's data folders (your team server sign-in, agent keys, Lark sign-in and so on), Codex's whole `CODEX_HOME`, or Claude Code's whole configuration folder (`~/.claude`) and `~/.claude.json`. Other files on your computer are readable as before. This also means Skills you keep in those folders aren't available in discussions. Two of 0.14.0's known limitations no longer apply: discussion tasks reading the owner's Lark sign-in file, and people in a discussion using a shared agent to read the agent keys and Lark sign-in SuDuo stores, or to call local endpoints without going through the interface.
- **OpenCode can no longer be shared into discussions**: it can't block a symlink inside the project that points to the data folder. Only Codex and Claude Code can be shared into discussions now. An OpenCode share that was on before the upgrade shows as offline in the discussion and @ mentions don't run it; the share panel explains why, and you can turn it off.
- **The project settings dialog has tabs** (see **Project members and roles** above). Opening project settings from the Lark board page goes straight to **External board**.

### Fixed

- **Claude Code sessions no longer get cut off while background work is running**: SuDuo used to close Claude Code's process 10 minutes after a turn ended, killing any background commands or background subagents it had started (it would later say they "were interrupted with the previous session"). Now the process stays up while background tasks run (up to 6 hours). If its process ends anyway (for example after switching to or from read-only or full access, changing Skills or access, or if it exits), the timeline says how many background tasks were stopped. A session whose turn has ended but whose background tasks are still running now counts as running, so the desktop app asks before quitting or installing an update.
- **When Claude Code continues on its own** after a background task reports back, that work now shows up as its own turn, marked "The agent continued on its own", with a running state, a Stop button and a proper end, instead of an unattached block that spins forever.
- **Replies no longer land outside their turn**: after Claude Code was restarted, the turn for your next message could end at once ("Done · 10 s", with nothing in it) and the real reply showed up below as "Incomplete record". SuDuo now matches each reply to the message it answers.
- **Turns no longer look like they run forever after SuDuo restarts** (including in-app updates): turns that were running when SuDuo quit are marked as stopped on the next start, with a note in the timeline. Older unattached blocks that were followed by later messages stop spinning too.
- **Drop-down menus in dialogs work again**: menus inside dialogs, such as status and priority when creating a requirement, couldn't be opened from the keyboard and ignored the arrow keys, and pressing Esc closed the dialog too and left the whole page unclickable. The interface components (Radix) now use a single set of versions, so this no longer happens.

### Upgrading

- Lark row comments need three more user-identity permissions: view comments (`docs:document.comment:read`), add comments (`docs:document.comment:create`) and basic user info (`contact:user.basic_profile:readonly`, for commenters' names). Ask your admin to turn them on in the Lark developer console and publish a version, then each person signs in again under **Settings → Lark**. They're optional: without them signing in still works (SuDuo then asks only for the original permissions; if Lark's authorization page says the app lacks some permissions, click **Sign in with basic permissions only** in the sign-in dialog), you just can't see or post comments, or commenters show as "Lark user".
- The local database gets a new migration, `030_session_list_pins` (pins in the session list), which runs automatically on start and only adds a table. After upgrading, the data folder can't be used by earlier versions.
- It also gets `031_session_list_order` (the order in the session list), which likewise only adds a table; anything you haven't reordered looks the same as before.
- **Project members and roles and team ops accounts need both the client and the server upgraded.** Upgrade the server first (`sudo ./scripts/suduo-cloud.sh upgrade` backs up first), then the client.
  - The server gets two new migrations: `021_project_members` (project members) and `022_ops_accounts` (ops accounts, assignments and the usage log). During the upgrade, everyone already registered becomes a member of every existing project, and each project's creator becomes its admin, so everyone sees the same as before. People who register later aren't in any project until an admin adds them.
  - An older client with the new server keeps working but only shows the projects you're in; when a member tries an admin action, the server refuses it and the older client shows "The requirements service is temporarily unavailable".
  - **Before assigning an ops account to someone, make sure they've upgraded their client.** Older clients don't have the read restrictions for discussion tasks: an agent they share into a discussion could read their server sign-in token, and a teammate could use it to fetch the passwords of the ops accounts assigned to them. The assign dialog shows the same reminder.
  - A new client with an older server: the **Members** tab says "The server is on an older version. Upgrade it to manage members and roles", the **Ops accounts** tab asks for a server upgrade too, and admin controls aren't grayed out.
- The server's `server/.env` has two new settings:
  - `REQUIREMENTS_OPS_SECRET_KEY`: the encryption key for ops account passwords. `install` generates it on new installs. `upgrade` doesn't change `.env`, and existing servers work without it: the key is then derived from the sign-in secret `REQUIREMENTS_AUTH_SECRET`, so **changing the sign-in secret later makes every stored ops password unreadable** until an admin enters it again. We recommend adding a dedicated key (`openssl rand -base64 32`). The key lives only in `.env`, and backups don't include `.env`, so keep a copy of it.
  - `REQUIREMENTS_OPS_ALLOW_HTTP`: ops accounts work only over HTTPS by default, even when connecting to `127.0.0.1` on the same machine. A reverse proxy that terminates HTTPS must send `X-Forwarded-Proto` (the Nginx example in the deployment guide already does, and Caddy does by default). If your network can only use HTTP, or for local trials, set it to `true` to allow HTTP explicitly; the client then keeps showing a warning that ops accounts travel over plain HTTP. See [Deployment guide · Ops accounts](cloud/DEPLOYMENT.md#ops-accounts).
- The local data folder now has `secrets/local-api.key`: the local service's key, generated again on every start. You don't need to do anything with it.

### Known limitations

- Ops accounts run from each member's own computer, so it needs to reach the database or server (for example, from the office network or over a VPN).
- Query results and command output are passed to the agent and the model service. In production, prefer read-only accounts with the least access they need.
- Unassigning doesn't take anything back: whoever viewed or used a password still knows it. To revoke access for good, change the password on the database or server.
- Accounts assigned after a session has started can be used only in a new session.
- In your own session, an agent with full access can read the local key and call the local service to get an ops password, without a confirmation card. In other modes this needs you to approve the command, or each agent's sandbox blocks it.
- Statements such as `LOAD_FILE()` or user-defined functions count as reads and go through the query tool, and a read-only transaction can't stop their side effects; the database's own permissions decide what they can do.
- Passwords in errors and results are removed on a best-effort basis; encoded copies (base64, URL encoding and so on) aren't caught.
- Ops accounts support only MySQL and SSH for now, with no SSH jump hosts, file transfer or interactive commands.
- There are still no invitations and no way to turn off registration: anyone who can reach the server can register (they start out in no project and can't see any). There's no guest (read-only) role yet either.
- Reading Lark comments per row has been checked only against Lark's documentation, not on a real table.
- The session list's pins and order are stored only on your computer.
- If Claude Code starts working on its own within milliseconds of a message you send, what it does shows up in your message's turn (the turn still ends at the right time).
- The Windows installer and the read restrictions for discussion tasks on Windows haven't been tested on a real machine for this release.
- The other known limitations of 0.14.0 still apply.

## 0.14.0 — 2026-10-18

The Requirements page can now connect a **Lark Base table**. In one project the SuDuo board and the Lark board sit side by side: each person switches between them, and their data stays separate. You sign in with your own Lark account, and SuDuo reads the table live as you. You can start sessions and discussions from a Lark row. Agents in sessions ask you before they change Lark; agents in discussions only make **change proposals**, which people in the discussion confirm with their own Lark identity. Agents in sessions can also list and create requirements on the SuDuo board, and sessions now name themselves. Both the client and the server need upgrading.

### Added

- **Lark board** (read-only):
  - **Project settings → Lark board**: paste a link to a Base table (a Base inside a wiki works too) and click **Recognize**. SuDuo guesses the field mapping (title, board column, priority, owner, module / tags, links, text sections; you can change any of them), previews the first 3 rows, and you click **Connect**. One project connects one table. You can later edit the field mapping, change tables or disconnect; discussions and sessions on Lark rows are kept.
  - The Requirements page gets a **SuDuo board | Lark board** switch. The choice is remembered per project on your computer, so teammates each see the board they picked.
  - The Lark board has board and list views, search and filters (column, priority, module / tags, Lark view), a row preview and a detail page. Its content is read live as you, refreshed every 60 seconds while the page is open, and you can refresh by hand.
  - Column names, priorities and module / tags use the option colors from Lark. A people field shows as avatars and names; a text field used for the assignee shows its text as is. Dates follow the format set on the field in Lark.
  - SuDuo doesn't edit Lark content: to edit, drag or add rows, click **Open in Lark** and do it there.
- **Sign in with your own Lark account** (**Settings → Capabilities → Lark**):
  - Enter your team's custom Lark app (region: Lark international or Feishu, App ID and App Secret), and save — sign-in starts right away: open Lark's authorization page in your browser, check the code, authorize, and come back: you're signed in (device code sign-in). You don't need to register a redirect URL in the developer console.
  - The sign-in renews automatically. You can switch accounts, and signing out revokes the authorization. Missing permissions are listed but don't block you.
  - The App Secret and your sign-in stay in `secrets/` in SuDuo's data folder on your computer and never go to the team server.
- **Start a session from a Lark row**: click **Start** in the row preview or on its detail page. The session header shows **LK-n Title · Lark**. LK-n is a short code SuDuo gives the row the first time it's used in SuDuo; it doesn't use up a `REQ-n` number. The agent's requirement card comes from the row: its mapped fields, text sections and links. You can start without signing in to Lark; the card then has only the title and link, and once you sign in during the session the Lark tools work without starting over. The session list and My work show LK-n for these sessions too.
- **Seven Lark tools in sessions**: read a row, search rows, list fields, read a Lark doc (docx or wiki link), and update a row (text fields can be appended to), create a row, delete a row.
  - They work only on the table connected to the project. Sessions started after the board is connected get them (sessions opened earlier don't); parallel trial and review sessions don't get the three write tools.
  - Before a write, a confirmation card shows each field's **current → new** value and which Lark account it writes as. **Deleting a row always asks**, even after **Approve all**.
  - Each write is recorded in the row's **SuDuo activity**: who, which Lark account and which fields; where the write came from (a session or a change proposal) is kept on the team server.
- **Discussions on Lark rows**: create one from the row preview or detail page. An agent mentioned there runs read-only on its owner's computer and reads the row, and the Lark docs the row links to, as its owner in Lark; the run card says "Requirement content from X's Lark access". What it reads shows up in the discussion, so members without Lark access can see it too. The room and session lists follow the current board, with an **All** option; the unread count in the sidebar includes both boards.
- **Change proposals**: agents in discussions don't write to Lark. They call `suduo_change_propose` to propose which row, which field and what value, and the proposal card appears under their answer.
  - Anyone in the discussion can **See current Lark content**, then **Write it** as their own Lark identity, or choose **Not needed**. Deleting a row asks for a second confirmation.
  - After a write, the discussion gets a system message "X wrote to Lark · fields", and the row's SuDuo activity records it.
  - People who aren't signed in to Lark see **Sign in to Lark to write** and can sign in on the spot.
  - Decisions are only ever added, never locked: if two people both click **Write it**, it's written twice, and you can fix it in Lark.
- **List and create requirements from a session**: agents in requirement sessions, project sessions and sessions started from a Lark row get two new tools.
  - **List requirements** (read-only): the project's requirements on the SuDuo board, filtered by keyword (or `REQ-n`), status, priority and owner. Delegated, review and trial sessions get it too.
  - **Create a requirement**: title, description, status, priority and owner, in the session's project and as you. Before it runs, SuDuo shows a confirmation card with what will be created and any requirement in the project with the same title (for your information only). **Approve all** covers it; in read-only mode it never runs. Agents create requirements only when you ask, and check for existing ones first.
  - Sessions opened before upgrading don't get the new tools; start a new session.

### Fixed

- **Sessions name themselves**: a session started without a title (for example with **New** on the Sessions page) no longer stays "New session". As soon as you send the first message, its first 30 characters become the name; when the first turn finishes, it's replaced by a short name from the agent. Claude Code's own session name is read (no extra cost); for Codex, SuDuo makes one small extra call with your Codex setup (read-only, without SuDuo's tools or your MCP servers); other agents' names are used when they send one. A name you set yourself is never changed, and the automatic name is set only once. Existing "New session" sessions get their first message as a name after upgrading, and Claude Code sessions get the name Claude Code already gave them. Continuing a session copies its name unless it's still "New session".
- Renaming a session from the Sessions page no longer fails while a session is open.

### Upgrading

- Upgrade the server first: `sudo ./scripts/suduo-cloud.sh upgrade` backs up, then runs the new migrations `018_external_boards`, `019_external_item_targets` and `020_change_proposals`. They only add tables and columns and relax constraints; no data is removed.
- Then upgrade the client. The local database gets two new migrations (`028_external_targets` and `029_session_title_source`), which run automatically on start. The client shows the Lark board only when the server is this version; older clients on the new server don't see discussions on Lark rows and keep working.
  - Desktop app: 0.11.x to 0.13.0 tell you about this version. On Windows, install it in the app. On macOS, download it from the Releases page, quit SuDuo from the menu bar, then replace SuDuo in Applications. Your data is kept.
  - Client run from source: `git fetch --tags && git checkout v0.14.0`, `pnpm install`, then `pnpm start`.
- To use the Lark board, ask your Lark admin to turn on these **user-identity** permissions for your team's custom app in the developer console and **publish a version** (this may need approval): `offline_access`, `bitable:app`, `docx:document:readonly`, `wiki:wiki:readonly`. No redirect URL is needed, and the app doesn't need to be added to the table as a collaborator: SuDuo uses each person's own access.

### Known limitations

- No Lark events: changes made in Lark show up with the 60-second refresh while the page is open, or when you refresh.
- A project can connect only one table.
- Whether a row deleted in Lark can be restored hasn't been verified. SuDuo treats deleting as permanent, which is why it always asks.
- Appending to text fields that contain links or mentions has been checked only against Lark's documentation, not on a real table.
- Lark requests support only HTTP or HTTPS proxies (from **Settings → Network proxy**, or from the environment when that's empty). With only a SOCKS proxy, SuDuo connects to Lark directly.
- No app identity: every Lark request uses the member's own sign-in.
- An agent in a discussion reads the docs linked from the row as its owner: anyone who can edit the table can put a doc link in the row, and the agent reads it if the owner has access. The read-only sandbox of discussion tasks can also read the owner's Lark sign-in file on that computer.
- An agent shared in a discussion runs on its owner's computer: even in read-only mode it can read files on that computer (including the agent keys and Lark sign-in SuDuo stores) and reach the local SuDuo service (which only checks request headers, so it can't tell a local program from the browser). In theory, someone in the discussion could use it to read that information or call local endpoints without going through the interface. For now SuDuo only shows a hover tip on the share switch and doesn't restrict it: share agents only in discussions you trust, and turn sharing off when you're done.
- When SuDuo asks Codex for a session name, Codex's own command and web search tools can't be turned off in this Codex version. The call runs read-only, without approvals, and is told to reply with the name only; Codex's global `AGENTS.md` still applies.
- The other known limitations of 0.13.0 still apply.

## 0.13.0 — 2026-10-13

This release adds **My capabilities**: give your MCP servers and Skills to SuDuo once, and every AI agent gets them in every session, without SuDuo writing to any agent's own configuration. Before an agent calls an MCP tool that writes, SuDuo asks you first: **Approve**, **Approve all** (no more questions for the rest of this session), or **Decline**. Only the client changed.

### Added

- **Settings → Capabilities → My capabilities**: one place for the MCP servers and Skills SuDuo keeps for you.
  - Each item shows where it came from, which projects use it, and how each agent supports it. MCP items also show their tools (how many are read-only and how many write) and their credentials, masked.
  - **Add MCP**: a command (stdio) or an HTTP address, with environment variables, headers and secret variables (referenced as `${NAME}` in arguments or the address). Secrets stay on your computer, in `secrets/access.json` in the data folder. They're never uploaded, logged or written into any agent's configuration, and the app shows only a mask. When you edit an item, leaving a secret empty keeps the saved value.
  - **Test** connects once and lists every tool, whether it's read-only or writes, and its parameters.
  - **Add Skill** from a local folder, a zip file or a git repository, then preview its instructions. If the folder has nested `SKILL.md` files, the Skill says they won't be loaded.
  - **Projects**: turn each capability on or off per project.
- **MCP for every agent**: your MCP servers reach Codex, Claude Code, OpenCode and the other ACP agents through SuDuo's local tool server. SuDuo starts or connects to each server once, shares it across sessions, and adds the credentials only when it calls the server.
- **Confirm before writing**:
  - Tools that declare themselves read-only run without asking. Every other tool counts as a write, and SuDuo shows a card before the call with the tool, its source and its arguments.
  - **Approve all** lets every later write in that session through, including posting comments. A new session asks again.
  - This works in every permission mode, including full access: when an agent doesn't ask first (for example Codex in full access), SuDuo holds the call and asks you itself.
  - In read-only mode writes are declined and never run, even after **Approve all**.
- **Skills for every agent**:
  - Codex and Claude Code load SuDuo's Skills natively.
  - OpenCode and the other ACP agents get a list of Skills at the start of the session and read one in full with SuDuo's `skill_list` / `skill_read` tools when they need it.
  - SuDuo doesn't write to `~/.codex`, `~/.claude` or your repository for this.
- **Session info**: a button in the session header shows the MCP servers and Skills mounted in that session and how the agent supports them, with a link to My capabilities when there are none.
- The timeline shows which of your MCP servers a tool call came from, and marks steps approved with **Approve all**.

### Changed

- The **Session info** button is always in the session header. Runtime notices, which had their own icon, are now in the same panel.
- **Skills** and **MCP servers** in settings are now named **Skills (Codex only)** and **MCP (Codex only)**. They still write to Codex's own configuration, and each page links to My capabilities.
- Discussion room sessions don't get your capabilities. Delegation, review and trial sessions do get your MCP servers, and writes are still confirmed.
- In read-only mode, posting a comment is declined right away instead of showing the comment card.
- In OpenCode and other ACP agents, posting a comment you already approved no longer asks a second time.

### Upgrading

- No server upgrade needed: this release changes only the client. The server's version number moves to 0.13.0, but its code is the same as 0.12.0.
- Desktop app: 0.11.x and 0.12.0 tell you about this version. On Windows, install it in the app. On macOS, download it from the Releases page, quit SuDuo from the menu bar, then replace SuDuo in Applications. Your data is kept.
- Client run from source: `git fetch --tags && git checkout v0.13.0`, `pnpm install`, then `pnpm start`. The local database gets one new migration (`027_capabilities`), which runs automatically on start.
- MCP servers and Skills you set up on the Codex-only pages stay where they are. To use them with every agent, add them again under My capabilities.

### Known limitations

- Remote MCP servers that need an OAuth sign-in aren't supported yet. Set them up in the agent's own command line instead.
- Values of secret variables used in command arguments are visible in this computer's process list. Use environment variables where the server supports them.
- Adding an MCP server, or turning one on or off for a project, reaches sessions that are already connected only after SuDuo reconnects them (for example after a restart). Skills follow such changes from the next message. **Session info** shows what each session actually has; if a server you just added isn't there, start a new session.
- In Claude Code's read-only mode, Skills are mounted but the model can't use them.
- In full access mode, commands that Claude Code runs can still change the Skills SuDuo keeps (its file tools can't).
- Turning off a Skill by name on the **Skills (Codex only)** page also turns off a Skill of the same name from My capabilities in Codex sessions.
- On Windows, Skill links for Claude Code haven't been tested on a real machine yet.
- The other known limitations of 0.12.0 still apply.

## 0.12.0 — 2026-10-12

This release organizes settings and starting work around your AI agents. Each agent has one page, and you connect it in one of two ways: with its own sign-in or configuration, or with your own key that SuDuo keeps on your computer. SuDuo no longer changes `~/.codex`. An agent that isn't ready no longer blocks you from starting, and model lists now come from each agent. Only the client changed.

### Added

- **Settings built around agents**:
  - **AI Agents** is the one entry point. Each agent has a page with its status and install, access, models, permissions and diagnostics.
  - The old **Codex** section is gone; **Model service** moved into AI Agents → Codex.
  - Execution and safety and the network proxy moved to the general section and say how they apply to each agent.
- **Two ways to connect**: Codex and Claude Code can use their own sign-in or configuration, or your own key that SuDuo keeps for you, optionally with an API address for an LLM gateway.
  - The key is kept on your computer (`secrets/access.json` in the data folder, readable only by you) and passed only to sessions SuDuo starts. It's never uploaded, logged or included in diagnostics, and the app shows only its last 4 characters.
  - **Check** fetches the model list once to test it, without sending a chat request or spending anything.
  - Each agent's page shows which source is in effect: subscription sign-in, the agent's own key or gateway, or the key kept by SuDuo.
- **Agents that aren't ready don't block you**:
  - When an agent needs sign-in or its check failed, a card appears in the start dialog and above the session's message box. It shows the reason, the one next step (sign in, use a key kept by SuDuo, copy the install command…), and **Start anyway**.
  - Only an agent that isn't installed, or whose version isn't supported, can't start.
  - After you start signing in to Claude Code or Codex, SuDuo checks again automatically for up to 3 minutes and refreshes when it's ready.
  - If the first turn fails to authenticate, the error card has **Go to access**.
- **New first-run setup**: connect to your team's server (and sign in) → choose your AI agents (SuDuo detects the ones installed; pick any number) → connect them right there (you can skip this) → link your project's code folder → done. The setup items in My work follow the current state instead of a snapshot.
- **Models**:
  - Model lists come from each agent: Codex's model list, the models Claude Code reports in a session, and the session options of OpenCode and other agents.
  - Each agent can have a default model and reasoning effort, in the **Models** section of its page (Codex too). Sessions that follow the default use them.
  - The session's model label shows the model actually in use.
  - OpenCode and other ACP agents can now switch models and reasoning effort within a session.
- **Diagnostics** show which access is in effect for each agent, without any credentials.
- Gemini CLI: if it doesn't trust your project folder yet, SuDuo tells you how to trust it (SuDuo doesn't do it for you).

### Changed

- **SuDuo no longer changes `~/.codex/config.toml` or `auth.json`.** With a key kept by SuDuo, Codex's provider and token are set per thread, only in sessions SuDuo starts. If SuDuo 0.11.0's **Model service** wrote to `~/.codex`, AI Agents → Codex says so and lets you keep it, or remove only the entries SuDuo wrote.
- The start dialog picks the default agent from your settings instead of the one you used last; choosing another agent there applies only to that session.
- After you change an agent's access, new Codex turns keep using the previous access while other Codex turns are still running, and the session says so. Once those turns finish, new messages use the new access.

### Fixed

- Diagnostics no longer freeze the local service. Before, other requests hung for the ten-plus seconds a self-check took; checks now run asynchronously and in parallel, and finish sooner.
- After signing in during first-run setup, **Choose your AI agents** no longer stays stuck loading.

### Upgrading

- No server upgrade needed: this release changes only the client (the server's version number moves to 0.12.0, but its code is the same as 0.11.1).
- Desktop app: 0.11.x tells you about this version. On Windows, install it in the app. On macOS, download it from the Releases page, quit SuDuo from the menu bar, then replace SuDuo in Applications. Your data is kept.
- Client run from source: `git fetch --tags && git checkout v0.12.0`, `pnpm install`, then `pnpm start`. There are no new database migrations.
- If you used **Model service** in 0.11.0: open AI Agents → Codex and follow the notice to keep things as they are, or switch to a key kept by SuDuo and remove the old entries.

### Known limitations

- In modes other than read-only, commands that Claude Code runs can see a key kept by SuDuo (and each agent's read-only sandbox can read the whole disk).
- If Codex relies only on the `OPENAI_API_KEY` environment variable without signing in, SuDuo shows a "needs sign-in" card (it doesn't block starting).
- OpenCode, Gemini CLI and other ACP agents refuse to start a session when they aren't signed in; after signing in, click **Check again**.
- **MCP servers** and **Skills** still apply only to Codex; the capability layer planned for 0.13.0 brings them to every agent.
- The other known limitations of 0.11.0 still apply (the desktop app is an unsigned trial; Codex can't post comments with files yet; the server has no admin or invite system).

## 0.11.1 — 2026-10-12

A bug-fix release for 0.11.0: read-only Claude Code sessions (reviews, room discussions) use the API key or LLM gateway you set up, Gemini CLI shared into a room can read requirements, and settings and error messages no longer talk only about Codex. Only the client changed.

### Fixed

- Read-only Claude Code sessions (reviews, room discussions) now use the API key or LLM gateway you set in `~/.claude/settings.json`. Before, read-only sessions didn't read that file and failed with "Not logged in". Read-only sessions still get only the built-in tools for reading files, searching, and looking things up online, so allow rules in your settings can't make them write files or run commands. They don't run hooks from your settings or load connectors from your claude.ai account.
- Gemini CLI shared into a room can read requirements now. It reports SuDuo's read tools as "other", which read-only sessions used to refuse. Only the SuDuo tools that session is allowed to use are let through; other tools are still refused.
- Settings → Model service no longer stays red just because no service URL is set: Codex signed in with ChatGPT counts as set up, and if Codex isn't your default agent, it only notes that you can set it up when you use it. Diagnostics and the section badges follow the same rule.
- When Claude Code can't find its own earlier record of a session it resumes (cleaned up, or the project folder moved), the timeline says this turn starts fresh instead of silently losing the context.
- When Claude Code isn't signed in, the timeline says so and points to Settings → AI agents instead of showing the raw error. The text for authentication failures (401) now says where to check for Codex and for other agents.
- The model menu in Claude Code and other non-Codex sessions no longer shows Codex's default reasoning effort, and its settings link goes to AI agents.
- When you change the network proxy, the "will interrupt" warning counts only Codex sessions (other agents use the new settings the next time they start).
- Kimi Code waits up to 10 minutes (was 60 seconds) for SuDuo tool calls, so write actions waiting for your approval no longer time out.

### Changed

- Execution and safety, network proxy, About, and other text no longer talk only about Codex: the permission table says it shows Codex and explains how other agents differ; the MCP and Skills pages note that they apply only to Codex for now.
- Settings search finds AI agents and the desktop app.
- SuDuo identifies itself as SuDuo when it runs Claude Code (the Claude Agent SDK client identifier).

### Upgrading

- No server upgrade needed: this release changes only the client (the server's version number moves to 0.11.1, but its code is the same as 0.11.0).
- Desktop app: 0.11.0 tells you about this version. On Windows, install it in the app. On macOS, download it from the Releases page, quit SuDuo from the menu bar, then replace SuDuo in Applications. Your data is kept.
- Client run from source: `git fetch --tags && git checkout v0.11.1`, `pnpm install`, then `pnpm start`. There are no new database migrations.

### Known limitations

- Kimi Code shared into a room may still be refused when it reads requirements: how it reports tools hasn't been tested.
- The other known limitations of 0.11.0 still apply (the desktop app is an unsigned trial; agents over ACP can't switch models yet; Codex can't post comments with files yet; the server has no admin or invite system).

## 0.11.0 — 2026-10-09

Works with more AI coding agents than Codex and lets them work together on a requirement. The desktop app learns to tell you about updates (and install them on Windows), sign in to ChatGPT, and open at login.

### Added

- More agents: alongside Codex (included), SuDuo runs Claude Code (through Anthropic's Claude Agent SDK) and agents that speak the Agent Client Protocol: OpenCode, Gemini CLI, Qwen Code, GitHub Copilot CLI, Cursor CLI and Kimi Code. They use your own installation and sign-in; SuDuo only runs their official CLIs and never reads their credentials. Settings → AI Agents shows each agent's status and version, how to install it and the command to sign in; pick the agent when you start a session. Codex, Claude Code and OpenCode have been tested end to end; Gemini CLI, Qwen Code and GitHub Copilot CLI have been tested up to sign-in; Cursor CLI and Kimi Code haven't been tested yet.
- Agents working together:
  - Reference a session with `@`: the agent reads its summary, recent rounds or changes, and the session shows what was read.
  - Continue a session with another agent.
  - Delegate: an agent (or you, with `@Agent` in the composer) hands a task to another agent and waits for the result. A local scheduler queues turns by per-agent limits; the run panel shows what's running and queued, and approvals from delegated work are labeled with where they came from.
  - Cross review: ask another agent for a read-only review, then hand the findings you pick back to the original agent.
  - Parallel trials: two or more agents try the same task in separate git worktrees; compare answers, changes and tests, adopt one (merge or keep its branch), and clean up after you confirm.
- Share to the requirement (needs a 0.11.0 server): handoffs, review reports and session snapshots. You preview the full content first; local paths are replaced and anything that looks like a secret is flagged. Members can retract what was shared. Project AI rules: versioned team rules every agent follows, without changing files in your repository. Collaboration records: who used which agent on a requirement and for what (status and branch name; no conversation or code), on by default and can be turned off per session.
- Discussion rooms can share agents of any kind, not only Codex (read-only; needs a 0.11.0 server).
- Reminders on delegation and review cards when they wait for your approval over 10 minutes or show no activity for 15 minutes; My work lists review findings you haven't handed back yet.
- Approval cards name the agent that's asking ("Claude Code wants to run a command"), and the setup wizard has a "Connect agents" step.
- Diagnostics are grouped by agent and say when an agent's version is outside what SuDuo has verified; a Git check gives install steps when Git is missing (SuDuo still starts).
- Desktop app: in-app updates. SuDuo checks at startup and once a day (Settings → Desktop app lets you turn this off or check now) and shows a bar at the top of the window; it never updates on its own. On Windows it downloads, asks first if sessions are in progress, then installs and reopens; the unsigned macOS trial opens the release page.
- Desktop app: sign in to Codex with your ChatGPT account under Settings → Model service (you authorize in your browser; Codex keeps the sign-in).
- Desktop app: open at login (off by default; starts in the background without a window), a Help menu on macOS, and a Settings → Desktop app group with the local address and the data and log folders. Clicking a system notification brings the window back, even when it was closed to the menu bar or notification area.

### Changed

- Agents call SuDuo's requirement and session tools through a local MCP service on 127.0.0.1 with a token for each session; new Codex sessions use it too.

### Removed

- The unreleased Windows installer under `client/scripts/dist-win` (replaced by the desktop app since 0.9.0).

### Fixed

- In a requirement's attachment list, the names of PDFs and other files that open in a new tab showed as blue underlined links. They now look like the other file names and are underlined only on hover.

### Upgrading

- Upgrade the server first, then each client. A 0.11.0 client hides sharing to the requirement, project AI rules, collaboration records and room sharing of non-Codex agents until the server supports them.
- Cloud: `git fetch --tags && git checkout v0.11.0`, then `sudo ./scripts/suduo-cloud.sh upgrade`. It backs up first; database migrations 016 (agent kinds in rooms) and 017 (shared items, AI rules, collaboration records) run when the service starts. See [cloud/DEPLOYMENT.md](cloud/DEPLOYMENT.md).
- Client from source: `git fetch --tags && git checkout v0.11.0`, `pnpm install`, then `pnpm start`. Local database migrations 019–026 run when the local service starts.
- Desktop app: install the 0.11.0 installer from this release over the old version once (on macOS, quit SuDuo from the menu bar first and replace it in Applications). Your data is kept. From the next version on, SuDuo tells you when an update is out.
- Other agents are optional: install them and sign in with their own commands, then check Settings → AI Agents. When you use Claude Code, its use is subject to Anthropic's terms.

### Known limitations

- The desktop app is a trial: it isn't signed yet (see the [client guide](client/README.md#desktop-app-trial) for opening it the first time). The Intel Mac and Windows packages, and installing an update in the app on Windows, haven't been tested on real hardware yet. Claude Code hasn't been tested inside the desktop app yet.
- ACP agents can't switch models from SuDuo yet, and their tool timeouts differ from agent to agent.
- The collaboration record that a session was opened is sent when the session starts, before you can turn records off for it.
- Codex can't post comments with files yet.
- The cloud has no administrator or invitation system: anyone who can reach it can register. Keep it on a private network or VPN, or behind a reverse proxy with access control.

## 0.10.0 — 2026-10-07

Adds requirement priorities and files in comments, makes attachments a plain list again, and keeps project folder links apart for each server.

### Added

- Requirement priority: urgent, high, medium, low or none (the default). Set it when creating a requirement, on the requirement page, on a board card or in the list. Board columns and the list sort by priority by default (then by last update); you can switch back to last updated, and filter by priority. It needs a server on 0.10.0 or later.
- Files in comments: attach files or paste screenshots in the comment box. They're uploaded when you send, belong to that comment, and can be saved as attachments of the requirement. A comment can be just files. It needs a server on 0.10.0 or later.

### Changed

- Attachments are one list again, newest first: the place for the final PRD, third-party material, screenshots and archives. When files overlap, the newer one wins. Publishing new confirmed versions has stopped; earlier confirmed versions stay readable under “Past confirmed versions”, and older clients can still publish to the server.
- The requirement tools Codex uses no longer publish confirmed versions; sessions that still call them get a reply saying the tool has been retired.
- Requirements accept the same file types as room files (archives, videos, logs and more), up to 100 attachments each.
- Project folder links are kept per server. Moving to another server no longer leaves your folders tied to the old server's projects, and you can unlink a folder without reaching the server.
- One folder can be linked to several projects. When you choose a folder that other projects already use, SuDuo tells you which ones instead of refusing.
- Project sessions remember which project they belong to (local database migration 018), so sessions and requirement context follow the project even when projects share a folder.

### Upgrading

- Upgrade the server first, then each client. Settings → About shows a hint while the two versions differ; a 0.10.0 client hides priorities and files in comments until the server supports them.
- Cloud: `git fetch --tags && git checkout v0.10.0`, then `sudo ./scripts/suduo-cloud.sh upgrade`. It backs up first; database migrations 014 (priority) and 015 (comment files) run when the service starts. If `server/.env` still has the attachment extension list or the limit of 20 attachments that earlier versions wrote there unchanged, the script comments them out so the new defaults apply; values you changed are kept. See [cloud/DEPLOYMENT.md](cloud/DEPLOYMENT.md).
- Client from source: `git fetch --tags && git checkout v0.10.0`, `pnpm install`, then `pnpm start`. Local database migration 018 runs when the local service starts; your existing folder links are kept and tied to the server you're connected to.
- Desktop app: install the 0.10.0 installer from this release over the old version (on macOS, quit SuDuo from the menu bar first and replace it in Applications). Your data is kept.

### Known limitations

- The desktop app is a trial: it isn't signed yet (see the [client guide](client/README.md#desktop-app-trial) for opening it the first time) and doesn't update itself. The Intel Mac and Windows packages haven't been tested on real hardware yet.
- Codex can't post comments with files yet.
- The cloud has no administrator or invitation system: anyone who can reach it can register. Keep it on a private network or VPN, or behind a reverse proxy with access control.

## 0.9.0 — 2026-10-07

Adds a desktop app for macOS and Windows, as a trial. Download it from this release and open it; you don't need Node.js, pnpm or git. Running from source still works.

### Added

- Desktop app (trial) for macOS 13.5+ (Apple silicon and Intel) and Windows 10 / 11 (x64). The installers are attached to this release; see the [client guide](client/README.md#desktop-app-trial).
  - It includes the local service, the Codex CLI version SuDuo is tested with (0.159.2) and Node.js. It uses your `~/.codex`, so an existing Codex sign-in or model setup works as it is.
  - Closing the window keeps SuDuo running in the menu bar (macOS) or the notification area (Windows), so sessions keep going and Agents you share in rooms keep responding. Quit from that icon or with ⌘Q; if sessions are in progress, SuDuo asks first.
  - If the local service stops unexpectedly, SuDuo restarts it. If it can't start, the window says why, shows where the log is and offers to run diagnostics.
  - Opened from Finder on macOS, it reads your login shell's environment, so commands Codex runs in your project find the same tools as in your terminal.
  - It keeps its own data (`~/Library/Application Support/SuDuo Desktop` on macOS, `%LOCALAPPDATA%\SuDuo Desktop` on Windows) and listens on port 8790, so it can run next to a source run.

### Changed

- Diagnostics accept any Node.js 24 from 24.10.0 on, matching what SuDuo requires. Before, any version other than 24.10.0 was reported as a failure.
- `pnpm start` says when its port is used by the SuDuo desktop app and leaves it alone.
- Commands that Codex runs no longer inherit the local service's own `SUDUO_*` settings (only `SUDUO_LOCALE` is passed on), so running SuDuo's scripts inside a Codex session doesn't pick up the running service's port or data folder.

### Fixed

- Image attachments in the requirement side panel couldn't be opened. They now open in a preview, and PDFs and other previewable files open in a new tab. Clicking a file's name works as well as the preview button, here and on the requirement page.

### Upgrading

- No database changes, on the server or on your computer.
- Cloud: `git fetch --tags && git checkout v0.9.0`, then `sudo ./scripts/suduo-cloud.sh upgrade`. The cloud has no functional changes in this release; upgrading keeps the version hint in Settings → About quiet.
- Client from source: `git fetch --tags && git checkout v0.9.0`, `pnpm install`, then `pnpm start`.
- Desktop app: install it from this release. It starts with its own data: connect to your team's server, sign in and choose your project folders again. Requirements and rooms are on the server, so they're all there; sessions from a source run stay in the source run.

### Known limitations

- The desktop app isn't signed yet.
  - macOS: the first time you open each version, macOS says it can't verify the developer. Click **Done**, then **Open Anyway** under **System Settings → Privacy & Security**.
  - Windows: SmartScreen may say “Windows protected your PC”; click **More info**, then **Run anyway**. Some antivirus programs may flag it.
- The desktop app doesn't update itself yet. Download the new version: on macOS quit SuDuo from the menu bar and replace it in Applications; on Windows run the new installer.
- The Intel Mac and Windows packages were built and tested automatically on GitHub's machines but haven't been tested on real hardware yet.
- There's no ChatGPT sign-in inside the app yet: use an existing Codex sign-in, an API key under Settings → Model service, or sign in with the bundled Codex from a terminal (see the client guide).
- The cloud has no administrator or invitation system: anyone who can reach it can register. Keep it on a private network or VPN, or behind a reverse proxy with access control.

## 0.8.0 — 2026-10-05

Adds an English interface. SuDuo's own text (the interface, what it tells Codex, command-line output) now comes in English and Chinese; what people write and Codex's answers are never translated.

### Added

- English interface. Switch it under Settings → Appearance → Language; by default SuDuo follows your system language. Only SuDuo's own text changes: what people write (requirements, comments, room messages, file names) and Codex's answers are shown as written, never translated.
- The instructions SuDuo gives Codex (requirement card, rules, tool descriptions and tool results) are written in the session's language, chosen when the session is created. SuDuo asks Codex to reply in the language you write in, whatever the interface language.
- Command-line output (`pnpm start`, `pnpm run doctor`, local service startup errors and `suduo-cloud.sh`) follows the system language. Set `SUDUO_LOCALE=zh-CN` or `SUDUO_LOCALE=en` to choose; with `sudo`, put it after `sudo`.

### Changed

- **If your browser's language isn't Chinese, the interface switches to English after you upgrade**, because the language follows your system by default. Choose 简体中文 under Settings → Appearance → Language to switch back. New sessions created while the interface is in English give Codex English instructions; existing sessions don't change.
- The requirement list view shows icons for the materials, comments and sessions column headers, so they fit in both languages.
- System text that other people see is stored as a type with parameters, so each person sees it in their own language: shared agent run reasons and progress (cloud database migration 013), @everyone mentions, the last message shown for a room, and runtime notices in a session.
- The last message shown in a requirement's room section now matches the room itself: an agent appears without its device name, and attachments read like “[Image]” or “[File] spec.pdf and 2 more”.
- The checkpoint name in the “Restore to before this turn?” dialog now matches the environment panel.
- Cloud error messages are in English; the client still shows its own message for each error code, in your language.
- Local sessions remember their language (local database migration 017); existing sessions stay Chinese.
- Dates older than yesterday in the session list, the overview timeline and the checkpoint list now read like the rest of the app (for example 9月27日, or 2025年9月27日 for earlier years, instead of 09-27).
- A publish note that happens to read exactly like the automatic "published version" comment is now shown as a note in the activity feed.
- Git checkpoints that SuDuo writes now end with a `SuDuo-Checkpoint:` line, so SuDuo recognises them whatever language their title is in. Older checkpoints are still recognised.
- Cloud: comments that SuDuo writes when a confirmed version is published without a note are now stored as a type with parameters (database migration 012), so every client can show them in its own language.

### Upgrading

- Upgrade the cloud first, then each client. Settings → About shows a hint while the two versions differ.
- Cloud: `git fetch --tags && git checkout v0.8.0`, then `sudo ./scripts/suduo-cloud.sh upgrade`. It backs up first; database migrations 012 and 013 run when the service starts. See [cloud/DEPLOYMENT.md](cloud/DEPLOYMENT.md).
- Client: `git fetch --tags && git checkout v0.8.0`, `pnpm install`, then `pnpm start`. It rebuilds, and local database migration 017 runs when the local service starts.

### Known limitations

- There is no installer yet; run the client from source.
- The cloud has no administrator or invitation system: anyone who can reach it can register. Keep it on a private network or VPN, or behind a reverse proxy with access control.

## 0.7.0 — 2026-10-02

The first public release. SuDuo is now source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE); companies can start right away and register within 30 days (see [COMMERCIAL.md](COMMERCIAL.md)).

### Cloud

- One-command self-hosting on Ubuntu / Linux with Docker: `cloud/scripts/suduo-cloud.sh install` builds from source, generates the secrets and starts PostgreSQL and the service.
- `upgrade` backs up first, `backup` / `restore` keep the database and the file volumes consistent, and `restore` backs up the current data first and starts the checked-out version, so rolling back is "check out the previous tag, then restore".
- `--mirror cn` builds with mirrors that are reachable in mainland China.
- The health check reports the product version.
- New deployment guide in English and Chinese: [cloud/DEPLOYMENT.md](cloud/DEPLOYMENT.md).

### Client

- `pnpm start` checks the environment, builds when needed, starts the local service and opens the browser on macOS (Apple silicon and Intel) and Windows 10 / 11. `Ctrl+C` stops it cleanly.
- Settings → About shows the cloud's version and a hint when it differs from the client.
- Settings → About shows the license and how to register commercial use.
- Default local data directory on macOS is now `~/Library/Application Support/SuDuo` (it was `~/.local/share/suduo`; SuDuo tells you if it finds data in the old place).

### Fixes

- Without `CODEX_HOME` set, the local service pointed Codex at a directory inside the repository that does not exist, so Codex could not start. It now uses `~/.codex` and creates it when missing.
- On Windows, Codex now starts even when the repository path contains spaces.
- Pressing `Ctrl+C` in a terminal no longer kills the local service before it finishes shutting down.
- The self-check no longer fails just because SuDuo itself is running.

### Known limitations

- The interface is in Chinese only; English is in progress.
- There is no installer yet; run the client from source.
- The cloud has no administrator or invitation system: anyone who can reach it can register. Keep it on a private network.
