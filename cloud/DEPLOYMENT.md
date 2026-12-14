# Deploying the SuDuo cloud

[中文](DEPLOYMENT.zh-CN.md)

The SuDuo cloud is the server your team shares. It stores projects, requirements, comments, attachments and discussion rooms in PostgreSQL and two file volumes. Code, repositories and Codex sessions never reach it: they stay on each person's computer, where the SuDuo client runs.

This guide installs the cloud on a Linux server with Docker, from source, with one script.

## Requirements

| | |
|---|---|
| Operating system | **Ubuntu 22.04 or 24.04 (x86_64): supported.** Other Linux distributions with Docker, including arm64 servers: best effort. |
| Hardware | At least 2 CPU cores, 4 GB RAM and 20 GB disk. Building the image needs most of the memory; with less, the build may fail. |
| Software | Docker Engine with the Compose plugin (`docker compose`), and git |
| Network | Outbound access to Docker Hub and npm while building, or mirrors you can reach (see [Mirrors](#mirrors)). Team members must be able to reach the service port (4100 by default). |

## 1. Install Docker

On Ubuntu, either use Ubuntu's own packages:

```bash
sudo apt update
sudo apt install -y docker.io docker-compose-v2 docker-buildx git
```

or Docker's official packages: <https://docs.docker.com/engine/install/ubuntu/>. To run `docker` without `sudo`, add yourself to the `docker` group (`sudo usermod -aG docker $USER`) and log in again. Otherwise run the script below with `sudo`.

## 2. Get the code

```bash
git clone https://github.com/wukong988/suduo-workbench.git
cd suduo-workbench
git checkout "$(git describe --tags --abbrev=0)"   # the latest release tag
cd cloud
```

If the repository has no release tag yet, stay on `main`.

Use a release tag rather than `main`. Clients and the cloud should run the same version; the client shows a hint when they differ.

## 3. Install

```bash
sudo ./scripts/suduo-cloud.sh install
```

Options:

- `--port 4100`: the port the service listens on (default 4100).
- `--mirror cn`: build with mirrors in mainland China (see [Mirrors](#mirrors)).

The script's messages are in English, or in Chinese when the server's locale is Chinese (see [Script language](#script-language)).

The script:

1. checks Docker, Compose and the port;
2. creates `server/.env` with a random database password, signing secret and ops account encryption key. **Keep this file safe.** If it already exists, it is kept as is and never overwritten;
3. builds the image from source and starts PostgreSQL and the service. The first build takes about 3–8 minutes;
4. waits until `/v2/health` reports ready, then prints the address.

```text
  ✓ SuDuo cloud is ready (version x.y.z, database schema 013_agent_run_text_codes.sql)

  Address: http://10.0.0.12:4100
  Next: enter this address in the SuDuo client settings. Anyone can then register and start.
```

The containers restart automatically with Docker, including after a server reboot.

## 4. Connect the clients

Each team member runs the SuDuo client on their own computer, opens **Settings → Requirements service**, enters the address and registers an account. See the [client guide](../client/README.md).

## Security

- **Anyone who can reach the service can register an account.** New accounts start out in no project and see a project only after a project admin adds them, but this version has no invitations and no way to turn off registration. Keep the service on a private network or VPN, or put it behind a reverse proxy with access control.
- Limit who can reach the port with your cloud provider's security group or network firewall. **ufw does not help here**: Docker publishes container ports through its own iptables rules, which take effect before ufw's.
- Use HTTPS when the service is reachable beyond a trusted network (see below).
- `server/.env` contains the database password, the signing secret and the ops account encryption key. It is created with mode 600; keep it that way.

### HTTPS with a reverse proxy

The service speaks plain HTTP. Put a reverse proxy in front of it for HTTPS. Two things matter:

- **Uploads**: attachments and room files can be up to **300 MiB**. Raise the proxy's body size limit.
- **Live updates** use Server-Sent Events: turn off response buffering and allow long-lived connections.

Nginx:

```nginx
server {
    listen 443 ssl;
    server_name suduo.example.com;
    ssl_certificate     /etc/ssl/suduo/fullchain.pem;
    ssl_certificate_key /etc/ssl/suduo/privkey.pem;

    client_max_body_size 310m;

    location / {
        proxy_pass http://127.0.0.1:4100;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_read_timeout 1h;
    }
}
```

Caddy (gets a certificate automatically for a public domain):

```caddy
suduo.example.com {
    request_body {
        max_size 310MiB
    }
    reverse_proxy 127.0.0.1:4100 {
        flush_interval -1
    }
}
```

With a proxy on the same server, publish the service port on the loopback address only, so the proxy is the only way in. Create `server/compose.override.yaml` (it stays out of git, and the script picks it up automatically; it needs Docker Compose 2.24.4 or later):

```yaml
services:
  requirements-service:
    ports: !override
      - "127.0.0.1:${REQUIREMENTS_PORT:-4100}:${REQUIREMENTS_PORT:-4100}"
```

Then apply it with `sudo ./scripts/suduo-cloud.sh stop && sudo ./scripts/suduo-cloud.sh start`.

When running behind a reverse proxy, also set `REQUIREMENTS_TRUST_PROXY` in `server/.env` (default `false`) so login and registration rate limiting uses each client's real IP from `X-Forwarded-For` instead of treating every user as the proxy's address. Set it to `true` (or `1`) for a single reverse proxy so only the closest hop is trusted and clients cannot spoof leftmost `X-Forwarded-For` entries; if traffic passes through multiple proxies (for example a CDN in front of Nginx), set it to the number of proxy hops (such as `2`). Only enable this when the service port is reachable exclusively through your reverse proxy.

### Ops accounts

Project admins can register MySQL, SSH and similar ops accounts in SuDuo and assign them to members. Their passwords and private keys are stored in the cloud database, so keep three things in mind when you deploy.

**The encryption key.** Passwords are encrypted with `REQUIREMENTS_OPS_SECRET_KEY` in `server/.env` (32 random bytes in base64) before they go into the database. A fresh `install` generates it for you.

- The key exists only in `.env`. It is not in the database, and backups don't include `.env`. Keep a safe copy of `.env`: when you restore a backup on a new server, bring the same `.env`, or none of the stored ops passwords can be read.
- Don't change or remove the key once it is set. After a change, passwords encrypted with the old key can't be read, and an admin has to enter each of them again.
- Without this key (for example after upgrading an older deployment, since `upgrade` doesn't touch `.env`), a key derived from `REQUIREMENTS_AUTH_SECRET` is used instead. In that case, **changing `REQUIREMENTS_AUTH_SECRET` makes every stored ops password unreadable**, and admins have to enter them again. We recommend adding a dedicated key: run `openssl rand -base64 32`, put the result after `REQUIREMENTS_OPS_SECRET_KEY=` in `.env`, and restart the service. Old passwords stay readable after that, and each account is re-encrypted with the new key the next time it is edited or used; the service log says at startup how many accounts still use the old key. Don't change `REQUIREMENTS_AUTH_SECRET` until all of them have been re-encrypted.

**HTTPS only.** Creating or editing an account with a password, viewing a password, and fetching it to run something only work over HTTPS. Otherwise the server returns `OPS_INSECURE_TRANSPORT` and the client says the server isn't using HTTPS. These count as HTTPS:

- A reverse proxy terminates HTTPS and sends `X-Forwarded-Proto: https`. The Nginx example above already has `proxy_set_header X-Forwarded-Proto $scheme;`; add it if you write your own configuration. Caddy sends it by default.
- If your internal network can only use HTTP, or you are developing or trying it out on one machine, set `REQUIREMENTS_OPS_ALLOW_HTTP=true` in `.env` to allow it explicitly. Passwords then travel in plain text, and the client keeps showing a warning that ops accounts are sent over plain HTTP.

A direct connection to `127.0.0.1` on the server itself doesn't count as HTTPS either. To the service, a plain-text relay on the same machine (a reverse proxy without `X-Forwarded-Proto`, frp, socat, `ssh -R` and so on) looks exactly like a local connection, so the two can't be told apart.

**Unassigning doesn't take a password back.** Members can view the passwords of accounts assigned to them (so they can step in by hand in an emergency), and every view is recorded. After you unassign someone, remove them from the project or delete the account, anyone who viewed the password still knows it. The admin screens show who viewed it and who used it (fetching a password to run something also puts it on that person's computer). To revoke access for good, change the password on the database or server.

## Operations

All commands run in the `cloud/` directory.

| Command | What it does |
|---|---|
| `sudo ./scripts/suduo-cloud.sh status` | Containers, version, database schema, data size and the latest backup |
| `sudo ./scripts/suduo-cloud.sh logs` | Follow the service logs (`--db` for PostgreSQL) |
| `sudo ./scripts/suduo-cloud.sh stop` / `start` | Stop / start without touching data |
| `sudo ./scripts/suduo-cloud.sh backup` | Back up (see below) |
| `sudo ./scripts/suduo-cloud.sh restore <dir>` | Back up the current data, then restore a backup and start the checked-out version (see below) |
| `sudo ./scripts/suduo-cloud.sh upgrade` | Back up, then upgrade to the checked-out version (see below) |
| `sudo ./scripts/suduo-cloud.sh uninstall` | Remove containers and the image; data and `server/.env` stay |
| `sudo ./scripts/suduo-cloud.sh uninstall --purge` | Also delete all data. Asks you to type `purge`. Cannot be undone |

### Script language

`suduo-cloud.sh` prints its messages in Chinese when the system locale is Chinese and in English otherwise. It reads `LC_ALL`, `LC_MESSAGES` and `LANG`, and the first one that is set decides; when none is set, it uses English. Ubuntu servers often default to `C.UTF-8`, which gives English.

To choose a language, set `SUDUO_LOCALE` to `en` or `zh-CN`. `sudo` does not pass `SUDUO_LOCALE` on to the script, so put it after `sudo`:

```bash
sudo SUDUO_LOCALE=zh-CN ./scripts/suduo-cloud.sh status   # Chinese
sudo SUDUO_LOCALE=en ./scripts/suduo-cloud.sh status      # English
```

Setting it before `sudo` (`SUDUO_LOCALE=en sudo …`) or with `export` has no effect. `sudo` does keep `LANG` and `LC_*` by default, so if your own shell has a Chinese locale (SSH often forwards it from your computer), the script follows it.

### Upgrade

```bash
git fetch --tags
git checkout v0.19.0           # the release you want
sudo ./scripts/suduo-cloud.sh upgrade
```

`upgrade` doesn't change `server/.env`. If you are upgrading from a version without ops accounts, see the advice on the encryption key under [Ops accounts](#ops-accounts).

The script backs up first (to `/var/backups/suduo/<timestamp>-pre-upgrade`, or `--backup-to <dir>`). If the backup fails, it stops and does not upgrade; you can fix the problem and retry, or add `--no-backup` if you already have another way back, such as a server snapshot. Then it rebuilds, starts, and the service migrates the database on start. Database migrations only go forward.

**To roll back**, check out the previous tag and restore the backup the upgrade made. `restore` starts whatever version is checked out, so this brings back the old version together with its data:

```bash
git checkout v0.7.0
sudo ./scripts/suduo-cloud.sh restore /var/backups/suduo/<timestamp>-pre-upgrade
```

### Backup

```bash
sudo ./scripts/suduo-cloud.sh backup              # to /var/backups/suduo/<timestamp>
sudo ./scripts/suduo-cloud.sh backup --to /data/backups
```

A backup is a directory with `database.pgdump` (PostgreSQL), `files.tar.gz` (attachments and room files) and `manifest.txt` (version, schema and checksums). Only you (root) can read it. The script pauses the service while it copies, so the database and the files match; the pause grows with the amount of data, and the service comes back even if the backup fails or is interrupted. A failed backup leaves nothing behind.

**Do not combine an online `pg_dump` with a separate online copy of the file volumes.** Attachment and room file metadata live in PostgreSQL, the files live in the volumes; uploads between the two copies leave them out of step after a restore. Either let the script stop the service, or use a storage snapshot that covers the database and both volumes at the same instant.

Daily backup with cron (as root), keeping 14 days:

```cron
30 3 * * * cd /path/to/suduo-workbench/cloud && ./scripts/suduo-cloud.sh backup >> /var/log/suduo-backup.log 2>&1 && find /var/backups/suduo -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} +
```

cron runs the script as root, so the checkout must be owned by root and not writable by other users: anyone who can change the script could otherwise run commands as root.

Copy backups to another machine as well.

### Restore

```bash
sudo ./scripts/suduo-cloud.sh restore /var/backups/suduo/<timestamp>
```

Restoring **replaces all current data** with the backup. The script:

1. checks the backup's checksums and that the database dump and the file archive can be read; a damaged backup is refused before anything changes;
2. asks you to type `restore`;
3. backs up the current data to `/var/backups/suduo/<timestamp>-pre-restore`, so the restore itself can be undone (`--no-pre-backup` skips this);
4. stops the service, recreates the database and imports the backup in one transaction, then replaces the attachments and room files;
5. rebuilds and starts **the version that is checked out**. If that version is newer than the backup, the database is migrated forward; to return to the backup's version, check that version out first.

If a step fails, the script says how far it got. The service stays stopped, and you can run `restore` again with the same backup. Afterwards, download a few attachments to check them.

You can restore on a new server too: install SuDuo there first (`install`), copy the backup directory over, then run `restore`.

For scripted use without a terminal, `sudo SUDUO_ASSUME_YES=1 ./scripts/suduo-cloud.sh restore <dir>` skips the typed confirmation (the same works for `uninstall --purge`).

## Mirrors

In mainland China, Docker Hub and npm are often slow or unreachable. `--mirror cn` writes these settings into `server/.env`:

```dotenv
SUDUO_IMAGE_REGISTRY=docker.m.daocloud.io/library
SUDUO_NPM_REGISTRY=https://registry.npmmirror.com
```

Only the registry is stored; the Node.js and PostgreSQL versions stay in `server/compose.yaml` and change with the code when you upgrade. These are third-party mirrors and their availability changes. If a build fails while pulling, point these lines at a mirror you can reach (any registry that serves the Docker Hub official images under the same names, and any npm registry), then run `install` again.

## Configuration

`server/.env` holds all settings; [`server/.env.example`](server/.env.example) documents every key. After editing it, apply the change with `sudo ./scripts/suduo-cloud.sh stop && sudo ./scripts/suduo-cloud.sh start`. The data lives in three Docker volumes: `requirements_postgres_data`, `requirements_attachments` and `requirements_room_files` (prefixed with `suduo-requirements-service_`).

- `REQUIREMENTS_TRUST_PROXY` (default `false`): accepts `false`, `true`, or a positive integer. Set to `true` (equivalent to `1`) when behind a single reverse proxy (such as Nginx or Caddy) that sets `X-Forwarded-For`; set to the hop count (for example `2`) when behind multiple proxy layers (such as CDN + Nginx). Without it, login and registration rate limiting sees the proxy's address for every client and counts all users together. Leave it `false` when clients connect directly so forged `X-Forwarded-For` headers are ignored.

### Without the script

The script only wraps Docker Compose. To run the same steps by hand:

```bash
cp server/.env.example server/.env    # then replace the password and the secret, and fill in REQUIREMENTS_OPS_SECRET_KEY with openssl rand -base64 32
docker compose --env-file server/.env -f server/compose.yaml up --build -d
curl --fail http://127.0.0.1:4100/v2/health
```

`/v2/health` queries PostgreSQL and returns HTTP 503 when the database is unreachable, so it checks more than whether the process is alive.

## Troubleshooting

| Symptom | What to do |
|---|---|
| `permission denied while trying to connect to the docker API` | Run the script with `sudo`, or add your user to the `docker` group and log in again |
| The build fails while pulling images or installing packages | Network: use `--mirror cn` or other mirrors (see [Mirrors](#mirrors)) |
| The build stops with no clear error, or the server becomes unresponsive | Usually not enough memory. Use at least 4 GB, or add swap |
| Not ready within 180 seconds | `sudo ./scripts/suduo-cloud.sh logs` and `logs --db` |
| Port already in use | `install --port <another port>` |
| Clients cannot connect | Check the firewall and that the address in the client settings is reachable from that computer |

## License

SuDuo is source-available under the [PolyForm Noncommercial License 1.0.0](../LICENSE). **Use by a company is commercial use: start right away and register within 30 days of first use.** Registration is currently free; see [COMMERCIAL.md](../COMMERCIAL.md).
