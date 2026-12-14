# Running the SuDuo client

[中文](README.zh-CN.md) · [Back to the main README](../README.md)

The SuDuo client runs on each person's computer: a local service on `127.0.0.1` and the web interface it serves, plus the Codex CLI. You can install the [desktop app](#desktop-app-trial) (a trial, from 0.9.0) or [run it from source](#requirements). This guide covers both, plus updating, where your data is kept, and troubleshooting.

Your team also needs a SuDuo server; see the [deployment guide](../cloud/DEPLOYMENT.md).

## Desktop app (trial)

The desktop app includes everything the client needs, so you don't need Node.js or pnpm (git is only used for checkpoints and branch status). It's a trial: it isn't signed yet.

1. Download the installer for your computer from the [latest release](https://github.com/wukong988/suduo-workbench/releases/latest). `SHA256SUMS.txt` in the same release lists the checksums.

   | Computer | File |
   |---|---|
   | macOS 13.5+, Apple silicon | `SuDuo-<version>-mac-arm64.dmg` |
   | macOS 13.5+, Intel | `SuDuo-<version>-mac-x64.dmg` |
   | Windows 10 / 11 (x64) | `SuDuo-Setup-<version>-x64.exe` |

2. Install it.
   - **macOS**: open the `.dmg` and drag SuDuo to Applications. The first time you open it, macOS says it can't verify the developer. Click **Done**, open **System Settings → Privacy & Security**, click **Open Anyway** next to SuDuo, enter your password and click **Open**. You do this once for each new version.
   - **Windows**: run the installer. If SmartScreen says "Windows protected your PC", click **More info**, then **Run anyway**. It installs for you only, without administrator rights, and adds Start menu and desktop shortcuts.
3. SuDuo opens its own window and walks you through connecting to your team's server, Codex and your project folders.

Good to know:

- **Closing the window doesn't quit SuDuo.** It keeps running in the menu bar (macOS) or the notification area (Windows), so sessions keep going and Agents you share in rooms keep responding. Quit from that icon, or with ⌘Q on macOS. If sessions are in progress, SuDuo asks first.
- **AI agents.** The app includes the Codex CLI version SuDuo is tested with and uses your `~/.codex`, so an existing Codex sign-in or setup works as it is; SuDuo doesn't change that folder. The first-run setup lets you pick the agents you use and connect each one: with its own sign-in (for Codex, click **Sign in with ChatGPT** there: you authorize in your browser, and Codex keeps the sign-in itself), or with your own API key that SuDuo keeps on this computer. You can change this later under **Settings → AI Agents**.
- **Using SuDuo in a browser**: choose **Open in browser** from the app's menu, which adds a one-time launch link. Typing the address into a browser shows "Open SuDuo from its launcher"; see [Opening SuDuo](#opening-suduo).
- **Open at login** and the data and log folders are under **Settings → Desktop app**. Open at login is off by default; when it's on, SuDuo starts in the background without a window. On macOS you may also need to allow SuDuo under **System Settings → General → Login Items**.
- **Your data** is kept in `~/Library/Application Support/SuDuo Desktop` (macOS) or `%LOCALAPPDATA%\SuDuo Desktop` (Windows). It is separate from a source run, and the app listens on port 8790 instead of 8787, so you can use both. Requirements and rooms are on your team's server either way; sessions you had in a source run stay there.
- **Updating**: SuDuo checks for a new version when it starts and once a day (you can turn this off or check now under **Settings → Desktop app**; **Check for Updates…** is also in the Help menu on macOS and in the tray menu), and shows a bar at the top of the window. It never updates on its own, and your data is kept. There are two kinds of update:
  - **Most updates only replace SuDuo's own code**, with nothing to reinstall: click **Update**, SuDuo downloads a few MB, verifies them, and restarts the local service for a few seconds. If sessions are in progress it asks first: **Update now** (interrupts them), **Update on next start**, or **Cancel**.
  - **A few updates need the full installer** (when the app shell or the bundled Node or Codex changes). On Windows, click **Update**: SuDuo downloads the new version, asks first if sessions are in progress, then quits, installs and reopens. On macOS (the unsigned trial can't replace itself), **Download** opens the release page: quit SuDuo from the menu bar, then replace it in Applications.
  - **Update channel** (Settings → Desktop app): **Stable**, the default, only gets released versions. **Preview** follows the latest builds from the main branch, checks hourly, updates more often and may be unstable; when a preview build needs a new installer, SuDuo tells you to wait, and once that installer is out with a stable release you're offered it as usual. Switching channels doesn't change your current version or downgrade.
  - **If a new version can't start**, SuDuo goes back to the last version that worked, tells you, and stops offering that build. To go back yourself, use **Use Built-in Version…** (Help menu on macOS, tray menu on Windows, and on the startup failure page). The local database can't be downgraded: if the new version already upgraded it, the older version may not start — click **Check for updates** on the failure page to get the fixed build.
  - The version line under **Settings → Desktop app** shows the current version and build time; after a hot update it also shows the installer's version.
- **Uninstalling**: on macOS, quit SuDuo and move it from Applications to the Trash; the data folder above stays until you delete it. On Windows, use **Settings → Apps → SuDuo → Uninstall**; it asks whether to delete your local data too (kept by default).
- If SuDuo can't start, its window says why and shows where the log is (`logs` in the data folder), with a button to run diagnostics.

## Requirements

- **macOS 13.5 or later** (Apple silicon or Intel), or **Windows 10 / 11** (x64)
- **Node.js 24 LTS** (24.10 or later in the 24.x line): from <https://nodejs.org/>, or with a version manager such as mise, nvm or fnm. Newer major versions are not tested, and from Node 25 on `corepack` is no longer included
- **pnpm 10.25**: `corepack enable pnpm` (run it as administrator on Windows, or with `sudo` on macOS when Node is installed system-wide), or `npm install -g pnpm@10.25.0`
- **git**

## Install and start

macOS (Terminal) or Windows (PowerShell):

```bash
git clone https://github.com/wukong988/suduo-workbench.git
cd suduo-workbench
git checkout "$(git describe --tags --abbrev=0)"   # the latest release
cd client
pnpm install
pnpm start
```

Use the same release as your team's server. SuDuo shows a hint in **Settings → About** when the versions differ.

`pnpm start` checks your environment, builds SuDuo the first time (about 1–2 minutes), starts the local service on `http://127.0.0.1:8787` and opens your browser. If SuDuo is already running, it just opens the browser. Press `Ctrl+C` to stop it.

| Option | |
|---|---|
| `pnpm start --port 18787` | Use another port |
| `pnpm start --no-open` | Do not open the browser |
| `pnpm start --rebuild` | Rebuild before starting |

### Opening SuDuo

SuDuo's local pages have to be opened from its launcher, so that other programs on your computer (including an agent someone @ mentions in a discussion) can't use SuDuo as you even if they can reach its port.

- When you run from source, open SuDuo with `pnpm start` every time: it gets a one-time launch link from the local service (valid for 60 seconds, usable once) and opens your browser with it. If SuDuo is already running, it only opens the browser and doesn't restart the service. If you started it with `--no-open`, run `pnpm start` again in another terminal to open it (with the same `--port` if you changed it).
- Typing `http://127.0.0.1:8787`, opening a bookmark, or reloading after the local service restarted shows "Open SuDuo from its launcher": run `pnpm start` again.
- If your bookmark or address bar uses `localhost`, change it to `127.0.0.1`: the sign-in from the launcher only works on `127.0.0.1`.
- Scripts of your own that call the local service directly need `Authorization: Bearer <key>`. The key is in `secrets/local-api.key` in the data folder (readable only by you), and the local service generates a new one every time it starts. `/healthz` doesn't need it.

## Connect your AI agents

SuDuo runs the Codex CLI version pinned in `client/` with your own Codex configuration in `~/.codex`, the same directory your own Codex CLI uses. SuDuo doesn't write to it. Under **Settings → AI Agents → Codex → Access**, choose one:

- **Codex's own sign-in or configuration**: click **Sign in with ChatGPT** there, or sign in from the `client/` directory with `pnpm exec codex login`. A model provider you set up in `~/.codex` works as it is.
- **A key kept by SuDuo**: enter your own API key and, if you use an LLM gateway, its API address. SuDuo keeps the key on this computer (`secrets/access.json` in its data folder, readable only by you), shows only its last 4 characters, and passes it only to sessions SuDuo starts. Your own Codex CLI is not affected. **Check** fetches the model list once to test it, without sending a chat request.

Claude Code works the same way: its own sign-in (`claude auth login`, or its own settings), or a key kept by SuDuo. Other agents use their own sign-in. Each agent's page shows which source is in effect. SuDuo never reads agents' credential files and sends nothing to SuDuo's authors; keys never go to the team server.

If you set a model service under **Settings → Model service** in SuDuo 0.11.0 (which wrote to `~/.codex`), Codex's **Access** section shows what was written and lets you keep it, or remove only the entries SuDuo wrote.

## Your MCP servers and Skills

Under **Settings → Capabilities → My capabilities**, give SuDuo your MCP servers and Skills once. Every agent gets them in each session, and SuDuo doesn't write them into any agent's own configuration.

- **MCP servers**: a command (stdio) or an HTTP address, with environment variables, headers and secret variables (referenced as `${NAME}` in arguments or the address). Secrets are kept on this computer in `secrets/access.json` in the data folder, are never uploaded or logged, and show only as a mask. **Test** connects once and lists each tool and whether it's read-only or writes.
- **Skills**: from a local folder, a zip file or a git repository. SuDuo keeps a copy in `capabilities/skills/` in its data folder. Codex and Claude Code load them natively; other agents get a list at the start of the session and read a Skill in full when they need it.
- **Projects**: turn each one on or off per project. Discussion room sessions don't get them.
- **Confirm before writing**: tools that declare themselves read-only run without asking. Before any other tool runs, SuDuo shows a card: **Approve**, **Approve all** (no more questions for the rest of that session) or **Decline**. In read-only mode writes never run.

**Settings → Capabilities → Skills (Codex only)** and **MCP (Codex only)** still edit Codex's own configuration and apply only to Codex. The session info button in a session's header shows what that session has mounted.

## Connect to your team

1. **Settings → Requirements service**: enter your team's server address, then register or sign in.
2. A newly registered account isn't in any project: ask a project admin to add you, or create a project yourself (see [Project members](#project-members)).
3. For each project, choose the folder on your computer where its code lives.
4. Open a requirement and start a session.

## Project members

Projects on the team server are visible only to their members; people who aren't in a project can't see it. There are two roles:

| | Admin | Member |
|---|---|---|
| Requirements, comments, attachments, discussions, AI rules, shared agents, change proposals | ✓ | ✓ |
| See the member list, leave the project | ✓ | ✓ |
| Rename, archive and restore the project | ✓ | |
| Connect, edit and disconnect the external (Lark) board | ✓ | |
| Add members, change roles, remove members | ✓ | |
| Register and assign ops accounts, see everyone's usage log | ✓ | |

- Whoever creates a project is its admin, and a project can have several admins. The last admin can't leave, become a member or be removed; make someone else an admin first.
- The member list and the history of member changes are under the project switcher → **Manage project** → **Members**. Admins click **Add member**, search registered users by display name or login name, pick a role and add them; the menu at the end of each row changes roles or removes people. Only registered accounts can be added; there are no invitation links.
- Members see admin controls grayed out, with "Only project admins can change this".
- Agents in sessions reach the team server as you, so they can't do what you can't. For example, if a member asks an agent to rename the project, it gets back that only project admins can do that.
- If you're removed from a project, it disappears from your list at once. Agents you shared into its discussions stop being shared, and ops accounts assigned to you are unassigned. Your local sessions and folder links stay, but SuDuo's tools in those sessions say you're no longer in the project; the **Projects you've left** entry on the Sessions page lists those sessions together.
- If your team's server is on an older version, the **Members** tab asks you to upgrade it, and admin controls aren't grayed out.

## Ops accounts

Admins can register the team's database and server accounts in a project and assign them to members. Agents in those members' sessions then use them to query databases and run commands when needed, without seeing the passwords. MySQL and SSH are supported for now. The team server needs HTTPS (see the [deployment guide](../cloud/DEPLOYMENT.md#ops-accounts)); otherwise this tab says ops accounts are unavailable. If the deployment explicitly allows HTTP, the tab keeps showing a warning that ops accounts travel over plain HTTP.

**Admins: registering and assigning** (project switcher → **Manage project** → **Ops accounts** → **New account**)

- Fill in the type (MySQL or SSH; it can't be changed later), a name, a note, the environment (Dev / Test / Production) and the connection details. Members and agents see the name and note exactly as written and use them to pick an account, so say what it's for, such as "Orders DB - read-only" or "Logs only, don't restart services". What an account can really do is decided by the database's or server's own permissions.
  - **MySQL**: host, port, user name, password, default database (optional), encrypted connection (not required / required), server certificate fingerprint (optional) and read-only. For **Encrypted connection**, **Not required** tries encryption first and falls back to plain text if the server doesn't support it; **Required** only uses encryption. Neither checks the certificate: to guard against an impostor server, pin the **Server certificate fingerprint**. Once it's set, only encrypted connections are used and the certificate is checked before any authentication data is sent; on a mismatch SuDuo doesn't connect. For an account without a password, tick **No password** (saving sets the password to empty). An account marked **Read-only** can only run queries; an agent trying to run a write is refused straight away.
  - **SSH**: host, port, user name, authentication (a password, or a private key with an optional passphrase; a pasted key is masked) and the host key fingerprint (you can paste the `SHA256:…` that `ssh-keygen -lf` prints). SuDuo doesn't connect to a server without a fingerprint.
- You can leave the password empty and add it later; when editing, leaving it empty keeps the current one. When the tab opens, SuDuo first checks whether the team server uses HTTPS, and password fields can't be filled in until that's confirmed; if it can't be confirmed, the tab offers **Retry**.
- **Test connection** connects once from your computer. MySQL signs in and runs `SELECT 1`, and over an encrypted connection brings back the server's certificate fingerprint and fills it in: check it with the database admin before saving. For SSH without a fingerprint yet, it only fetches the fingerprint without signing in: check it with the server's admin and save, then test again to sign in.
- **When a fingerprint changes**: if a test finds an SSH host key fingerprint or a MySQL certificate fingerprint that differs from the registered one, SuDuo doesn't replace it. The form keeps the registered fingerprint and warns that someone may be impersonating the server, or that it was reinstalled or its certificate replaced. Once you're sure it's the latter, click **Use the new fingerprint** and save.
- **Assign to members**: tick project members, yourself included if you like.

**Members: viewing a password.** The **Ops accounts** tab lists the accounts assigned to you. **View password** shows it for 30 seconds, then hides it, with a copy button, so you can connect with Navicat or a terminal yourself in an emergency. Every view is recorded.

**Using them in sessions**

- When you have accounts assigned to you in a project, new sessions there get 4 tools: list ops accounts, MySQL query, MySQL execute and SSH exec; session info shows "Ops accounts: N available". Review sessions and parallel tries get only the list and query tools, and agents in discussions get none. Accounts assigned after a session started need a new session.
- Just tell the agent what data to look up or which logs to check: it lists the accounts first and picks one by name and note.
- When SuDuo asks you:

  | | Dev / Test | Production |
  |---|---|---|
  | MySQL query | Runs right away | Asks once, the first time the account is used in a session |
  | MySQL execute, SSH command | Asks before it runs; **Approve all** covers it | Asks every time, no **Approve all** |

  SSH commands always count as writes. The card shows the account, environment, host, database or user, the note and the full statement or command. Invisible characters in the statement (control, zero-width or text-direction characters) are marked as ⟨U+…⟩, because they can make what's shown differ from what runs. If a statement is very long, the card shows its beginning and end and says how many characters are left out in between; the full statement is what runs if you approve. In read-only sessions only queries run.
- Queries run in a read-only transaction and return at most 200 rows by default (up to 1,000) and 64 KB in total, and stop after 30 seconds. A write statement can run for up to 60 seconds. SSH commands run for 60 seconds by default and up to 600, with standard output and errors capped at 64 KB each. If a write or a command times out, the agent says SuDuo stopped waiting, the result is unknown and it may already have taken effect: check before deciding whether to retry.

**Usage log** (**Ops accounts** tab → **Usage log**): every run (including failed, refused and declined ones), password view and connection test is recorded: who, when, which session, which account, what ran (the statement, shortened), the result, how long it took, and the row count or exit code. Query results and command output aren't recorded; they stay in your session on your computer. Admins see everything and can filter by account and member; members see only their own.

**Limits to know**

- Everything runs from your computer, so it needs to reach the database or server (for example, from the office network or over a VPN). When it can't, the agent says your computer can't reach the host and that you may need the internal network or a VPN.
- Query results and command output are passed to the agent and the model service. In production, use read-only accounts with the least access they need.
- Unassigning doesn't take anything back: the password has been on the member's computer. When you unassign an account, remove a member or delete an account, SuDuo lists who viewed or used the password and how often; to revoke access for good, change the password on the database or server. Deleting an account erases the password stored on the team server right away, so using it again means registering it again.
- Passwords are fetched from the team server only to run something or to view them, discarded afterwards, and never written to files or logs on your computer. An agent with full access in your own session can still get one, though: it can already do whatever you can.

## Agents shared into discussions

When you share your agent into a discussion, teammates can @ it, and it runs read-only on your computer (with network access) and replies in the thread.

- Codex and Claude Code can be shared. OpenCode can't, because it can't block a symlink inside the project that points to the data folder; an OpenCode share that was on before the upgrade shows as offline, @ mentions don't run it, and you can turn it off in the share panel.
- It can't read SuDuo's data folder (your team server sign-in, agent keys, Lark sign-in and so on), Codex's whole `CODEX_HOME`, or Claude Code's whole configuration folder (`~/.claude`) and `~/.claude.json`, and it can't call the local service. It can still read other files on your computer: share only in discussions you trust, and turn sharing off when you're done.
- Agents in discussions don't get the ops tools, or your MCP servers and Skills.

## Lark board

A project can connect a table in Lark Base. The Requirements page then gets a **SuDuo board | Lark board** switch: the Lark board shows that table, read live with your own Lark account. Its content stays in Lark and is separate from the SuDuo board. Your team's server needs to be on this release too; otherwise the Lark board doesn't appear.

**What you need from your Lark admin**

- A custom app in the Lark (or Feishu) developer console, and its **App ID** and **App Secret**.
- These **user-identity** permissions turned on for the app, and then a **published version** (an admin may need to approve it):

  | Permission | What it's for |
  |---|---|
  | `offline_access` | Staying signed in (without it you sign in again after about 2 hours) |
  | `bitable:app` | Reading the table, and writing to it when you confirm |
  | `docx:document:readonly` | Reading the Lark docs a row links to |
  | `wiki:wiki:readonly` | Reading docs in the wiki |

  **Settings → Capabilities → Lark** lists them with a **Copy list** button you can send to your admin.
- No redirect URL is needed, and the app doesn't need to be added to the table as a collaborator: SuDuo works as each person, with their own Lark access.

**Sign in.** Under **Settings → Capabilities → Lark**, choose the region (Lark international or Feishu; it must match the app), enter the App ID and App Secret, and save. Sign-in starts right away: click **Open Lark authorization page**, check that the page shows the same code, authorize, and come back to SuDuo. Only authorize a sign-in you just started yourself. The App Secret and your sign-in are kept in `secrets/` in SuDuo's data folder on this computer and never go to the team server. The sign-in renews automatically while you use SuDuo; **Sign out** also revokes the authorization in Lark.

**Connect a board** (once per project, by a project admin). Open the project switcher → **Manage project** → **External board** → **Connect a Lark board**. Paste a link to the table or a view (a Base inside a wiki works too), click **Recognize**, check the field mapping SuDuo guessed (title and board column are required) and the preview, then click **Connect**. The table address and field mapping are stored on the team server. You can later edit the field mapping, change tables or disconnect; discussions and sessions on Lark rows are kept.

**What SuDuo does with it**

- Shows the table as a board or a list, with search, filters, a row preview and a detail page. It refreshes every 60 seconds while the page is open, and you can refresh by hand.
- **Start** a session from a row. The session is labeled **LK-n** (a short code SuDuo gives the row; it doesn't use a `REQ-n` number), and the agent gets the row's fields, text and links. Sessions started after the board is connected have seven (sessions opened earlier don't; parallel trial and review sessions don't get the write tools) Lark tools: read a row, search rows, list fields, read a Lark doc, and update, create or delete a row. They work only on the connected table. Every write shows a card with the current and new values before it runs, and deleting a row always asks.
- Discussions on a row. An agent mentioned there reads the row and its linked docs as its owner, and proposes changes instead of writing them. Anyone in the discussion can **Write it**, as themselves in Lark.
- Every write is recorded in the row's **SuDuo activity**.

**What it doesn't do**

- Edit Lark from SuDuo's interface: edit, drag and add rows in Lark (**Open in Lark**).
- Get Lark events: changes made in Lark appear with the next refresh.
- Connect more than one table per project, or use an app identity: everything uses each person's own sign-in.

**Troubleshooting**

| What you see | What to do |
|---|---|
| **Not set up** | Enter the app under **Settings → Capabilities → Lark** |
| **Signed out**, or "Sign in with Lark to show this table" | Sign in under **Settings → Capabilities → Lark**, or with the button where you are |
| "Your Lark sign-in has expired" | **Sign in again**. The reason is shown: it wasn't used for more than 7 days, or the authorization is a year old; it was revoked in Lark, or the app's permissions changed; or the renewal was already used elsewhere |
| **App problem** | Wrong App ID or App Secret, or Lark can't find the app: click **Change** and check them, and the region. The app is disabled, you're not in its availability scope, or refreshing sign-ins isn't turned on: ask your admin to fix it in the developer console, then sign in again |
| Permissions marked **Missing** | Ask your admin to turn them on and publish a version, then sign in again to get them. Everything else keeps working meanwhile |
| "You don't have access to this table in Lark" (or this row) | SuDuo reads as you: request access in Lark (**Open in Lark**). If the table uses advanced permissions, rows you can't see don't show up |
| "Your Lark app can't open this table" | The table is in the other region (Lark international or Feishu). Switch to an app for that region in **Settings → Capabilities → Lark** |
| Lark can't be reached behind a proxy | Lark requests use the HTTP or HTTPS proxy in **Settings → Network proxy** (or the proxy environment variables when that's empty). SOCKS proxies aren't supported for Lark; with only a SOCKS proxy, SuDuo connects directly |

## Language

**Interface.** SuDuo follows your system language by default (as your browser reports it). To pick English or Simplified Chinese yourself, go to **Settings → Appearance → Language**. The choice is saved in this browser.

**Terminal output.** `pnpm start`, `pnpm run doctor` and the local service's startup errors follow the system locale: Chinese when it is Chinese, English otherwise. SuDuo reads `LC_ALL`, `LC_MESSAGES` and `LANG`, and the first one that is set decides; on Windows, where these are usually not set, it uses the Windows region settings. To choose a language, set `SUDUO_LOCALE` to `zh-CN` or `en`:

```bash
SUDUO_LOCALE=en pnpm start                # macOS
```

```powershell
$env:SUDUO_LOCALE = "en"; pnpm start      # Windows PowerShell (applies to this window)
```

`SUDUO_LOCALE` only changes terminal output; the interface keeps its own setting. The diagnostics page at `http://127.0.0.1:8787/doctor` (open it in a browser where you've opened SuDuo from its launcher) uses the language you last used in the interface; add `?lang=en` or `?lang=zh-CN` to choose.

## Updating

Stop SuDuo first (`Ctrl+C` in the window running `pnpm start`; on Windows `pnpm install` fails while SuDuo still has its files open), then in the `client/` directory:

```bash
git fetch --tags
git checkout v0.19.0    # the release your team uses
pnpm install
pnpm start              # rebuilds automatically
```

Your local data is migrated on start. Going back to an older version is not supported for the local database: back up the data directory first if you might need to.

## Where things are

| | macOS | Windows |
|---|---|---|
| Local data (sessions, settings) | `~/Library/Application Support/SuDuo` (before 0.7: `~/.local/share/suduo`) | `%LOCALAPPDATA%\SuDuo` |
| Logs | `<data directory>/logs/suduo.log` | `<data directory>\logs\suduo.log` |
| Codex configuration | `~/.codex` | `%USERPROFILE%\.codex` |
| Local service key | `<data directory>/secrets/local-api.key` | `<data directory>\secrets\local-api.key` |

Set `SUDUO_DATA_DIR` to use another data directory, and `SUDUO_CODEX_HOME` (or `CODEX_HOME`) to use another Codex directory. [`server/.env.example`](server/.env.example) lists all settings.

## Troubleshooting

| Problem | What to do |
|---|---|
| Something is wrong and you don't know what | `pnpm run doctor` in `client/`, or **Settings → Diagnostics**, or open `http://127.0.0.1:8787/doctor` |
| The page says "Open SuDuo from its launcher" | From source: run `pnpm start` again, and change a `localhost` bookmark to `127.0.0.1`. Desktop app: click **Open again** on that page |
| `pnpm install` fails on `better-sqlite3` | It downloads a prebuilt binary; behind a firewall it falls back to compiling. Install build tools: `xcode-select --install` on macOS, or Visual Studio Build Tools with "Desktop development with C++" on Windows. Then run `pnpm install` again |
| Downloads from npm are slow or fail (for example in mainland China) | `pnpm config set registry https://registry.npmmirror.com`, then `pnpm install` |
| You are behind a company proxy | Set `HTTPS_PROXY` for `pnpm install`. For Codex, set the proxy in **Settings → Network proxy** |
| Port 8787 is in use | `pnpm start --port 18787` |
| Codex keeps warning about `preferred_auth_method` | Delete that line from `~/.codex/config.toml`; current Codex versions do not use it |

## What is in this directory

```text
web/             the interface (React)
server/          the local service (Fastify + SQLite); runs Codex sessions
contracts/       types shared by web and server
codex-protocol/  the pinned Codex protocol schema and drift checks
scripts/         pnpm start, doctor and development scripts
```

Linux is not a supported client platform, but the client runs there for development and testing; see [CONTRIBUTING.md](../CONTRIBUTING.md).
