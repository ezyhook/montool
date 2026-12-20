# montool — Telegram Server Monitor (Node or Bun + grammy)

A full port of a Python server-monitoring script to **TypeScript** + **grammy**.
Runs on **Node.js** (via [tsx](https://tsx.is), no build step) or **Bun**.

## Requirements

- [Node.js](https://nodejs.org) ≥ 20 **or** [Bun](https://bun.sh) ≥ 1.1
- Linux (reads `/proc/stat`, `/proc/meminfo`, `/proc/net/dev`, etc.)
- `/etc/telegram-auth.conf` — config file (see below)

## Quick start

On Node:

```bash
git clone https://github.com/ezyhook/montool.git
cd montool
npm install
# minimal config: Telegram bot token + chat id
CONFIG_FILE=./telegram-auth.conf npm start   # builds dist/index.js, then runs it
```

`npm start` compiles a single-file bundle (`dist/index.js`) with esbuild and runs
it on plain Node — fastest startup and lowest memory. For iterating, use
`npm run dev` (tsx watch, no build step). On a server the installer builds once
and the service runs `node dist/index.js` directly.

On Bun:

```bash
bun install
CONFIG_FILE=./telegram-auth.conf bun run index.ts
```

For a server, use the installer — it auto-detects the runtime (prefers Node),
installs dependencies, creates the config on first run, and installs a systemd
service:

```bash
# interactive (prompts for token, chat id and role)
sudo ./install.sh

# or non-interactive
sudo BOT_TOKEN=123:abc CHAT_ID=-1001234567890 ROLE=master \
  AGENT_SECRET="$AGENT_SECRET" PROXY=0 ./install.sh
```

On first run the installer prompts for a **host label** (default: hostname) and
the **host role** (default: **slave**):

- **slave** — agent: no polling, serves commands over HTTP (`ENABLE_POLLING=0`).
  This is the default. After install, register it on the master:
  `./add-agent.sh <THREAD_ID> http://<slave-ip>:9797`
- **master** — leader: polls Telegram and routes commands to agents
  (`ENABLE_POLLING=1`). Run exactly one master per bot token.

It also **creates a forum topic** named `<label>-<ip>` in the group and uses it
as this host's `THREAD_ID`, so every host posts to its own thread. This needs a
forum supergroup where the bot is an admin with "Manage topics". Disable with
`CREATE_TOPIC=0`, or pass your own `THREAD_ID=...` to skip creation.

## First run (no config yet)

Only `BOT_TOKEN` and `CHAT_ID` are required to start; everything else has
sensible defaults. There are three ways to provide a config:

1. `./install.sh` generates `/etc/telegram-auth.conf` for you (prompts or env,
   including role and topic creation).
2. Copy `config.example.conf` to `/etc/telegram-auth.conf` and edit it.
3. Point the app at any file with `CONFIG_FILE=/path/to.conf` (env vars also
   work as a fallback for individual keys).

If both `BOT_TOKEN` and `CHAT_ID` are missing the app exits with a clear error.

## Telegram proxy

On a fresh install, enter the proxy URL at the hidden `PROXY` prompt or supply
`PROXY` through the environment. Press Enter or use `0` for direct access.
Existing configs are preserved. To change the setting, edit
`/etc/telegram-auth.conf` on each host and restart with `sudo systemctl restart montool`.
Choose one line:

```ini
PROXY=0
PROXY='http://127.0.0.1:8080'
PROXY='https://user:p%40ss@proxy.example.com:8443'
PROXY='socks5://user:password@proxy.example.com:1080'
```

Include the port. A bare `host:port` defaults to HTTP. Both `socks5://` and
`socks5h://` resolve Telegram's hostname on the proxy. Percent-encode special
characters in the username and password (e.g. `@` → `%40`, `#` → `%23`, `%` → `%25`).
Use HTTPS for public proxies to encrypt proxy credentials in transit.
Keep the config private (`chmod 600`).

The setting covers forum topic creation, polling, button callbacks, messages
and graphs on leaders and agents. An invalid proxy stops startup. A proxy
failure does not trigger a direct retry. Agent routing and health checks
are unaffected.

## Login alerts

Choose `y` at the login alerts prompt or use `LOGIN_ALERTS=1` during installation.
The default leaves existing settings alone. For an existing host, run the
following as root from this checkout, with Node or Bun on PATH.

```bash
./setup-login-alerts.sh --test   # send one test message without changing the system
./setup-login-alerts.sh          # install or upgrade the journal listener
journalctl -u telegram-auth-fail.service -f
```

The service reads new OpenSSH and local login events from the systemd journal.
It reports accepted logins, failed authentication and session ends in Russian.
SSH logouts are matched to logins seen since the watcher started.
The installer backs up the PAM files if they contain montool's old hook and
removes only that exact rule. It never installs a PAM hook or restarts SSH.

The watcher uses `BOT_TOKEN`, `CHAT_ID`, `THREAD_ID` and `PROXY` from the host
config. For an SSH dynamic forward, use `PROXY='socks5h://127.0.0.1:1080'`.
Use `SKIP_LIST=("127.0.0.1" "::1")` for exact IP exclusions. Optional
`LOGIN_GEO=1` sends remote IPv4 addresses to ip-api.com over HTTP for location
details. It is off by default. A failed lookup still sends the alert without
the location.

The following defaults also apply to existing configs. Times are in seconds.

| Setting | Default | Meaning |
|---|---:|---|
| `LOGIN_GEO_TIMEOUT` | 2 | Maximum wait for a location lookup |
| `LOGIN_TG_CONNECT_TIMEOUT` | 4 | Maximum time to establish the connection |
| `LOGIN_TG_TIMEOUT` | 10 | Total per attempt, including the connection |
| `LOGIN_TG_RETRIES` | 3 | Extra attempts after the first send, 0 disables retries |
| `LOGIN_TG_RETRY_INTERVAL` | 5 | Minimum delay between attempts |

Timeouts accept integers from 1 to 300, retries from 0 to 10 and the delay
from 0 to 3600. The watcher and `--test` retry transient network failures,
HTTP 408, 429 and 5xx. They respect Telegram's `retry_after` and keep using
the same proxy. A timeout after Telegram accepted the message may cause a
duplicate. Retries delay subsequent alerts but never block SSH. The watcher
logs failures and does not replay missed events after a restart.

After upgrading the checkout, rerun `./setup-login-alerts.sh` to replace the
installed listener. For config-only changes, restart `telegram-auth-fail.service`.

Run `./setup-login-alerts.sh --remove` to uninstall this independent service.

## Scripts

| Script | Purpose |
|---|---|
| `install.sh` | Build from the checkout, create config on first run, install the systemd service (`install.sh --remove` to uninstall) |
| `update.sh` | Rebuild from the checkout and restart the service (run after `git pull`) |
| `add-agent.sh` | Register an agent in the leader's `DISPATCH_MAP`: `add-agent.sh THREAD_ID URL` |
| `setup-login-alerts.sh` | Optional Telegram login alerts via the systemd journal (`--remove` to uninstall) |

## /etc/telegram-auth.conf

```ini
BOT_TOKEN=1234567890:AAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
CHAT_ID=-1001234567890
THREAD_ID=42
PROXY=0

# Host label and public IP (used in messages)
lable=my-server
ip4=1.2.3.4

# Role: 1 = leader (polling), 0 = agent (HTTP)
ENABLE_POLLING=1
SEND_WELCOME=0

# Agent map: { "thread_id": "http://agent-host:9797" }
DISPATCH_MAP={"123": "http://10.0.0.2:9797"}

# Authentication between leader and agents
AGENT_SECRET=changeme
AGENT_BIND=0.0.0.0:9797

# Traffic interface (empty = autodetect)
NET_IFACE=eth0

# DDoS detector
DDOS_ENABLED=1
DDOS_IFACE=eth0
DDOS_INTERVAL=5
DDOS_PPS=100000
DDOS_BPS=104857600
DDOS_CT=0.80
DDOS_TOPN=1000
DDOS_SYN=500
DDOS_COOLDOWN=60

# Agent healthcheck
HEALTH_INTERVAL_SEC=30
DOWN_ALERT_REPEAT_MIN=0
HEALTH_TIMEOUT=5
```

## Dependencies

| Package | Purpose |
|---|---|
| `grammy` | Telegram Bot API |
| `undici`, `socks` | Telegram HTTP(S) and SOCKS5 proxy support |
| `classic-level` | LevelDB (metrics and traffic storage) |
| `sharp` | SVG → PNG rendering (graphs are built as plain SVG, no native deps) |

## File layout

```
index.ts        — entry point, grammy bot, HTTP agent
config.ts       — loads /etc/telegram-auth.conf
db.ts           — LevelDB wrappers
telegram.ts     — send_text / send_image / keyboards
quota.ts        — monthly traffic counter, quota_set/reset
graphs.ts       — PNG graph rendering
monitor.ts      — CPU/RAM/DISK/SWAP/OOM/miners
net.ts          — per-interface traffic collection
ddos.ts         — DDoS detector
healthcheck.ts  — HTTP agent polling
handler.ts      — handles all /commands
```

## Modes

**Leader** (`ENABLE_POLLING=1`): receives updates via grammy long-polling and
routes commands to agents through `DISPATCH_MAP`.

**Agent** (`ENABLE_POLLING=0`): starts an HTTP server on `AGENT_BIND` and
listens on `/handle` and `/health`.

> Note: an agent/leader must run on a host whose `/proc` reflects the machine
> you want to monitor. Running under Docker monitors the container unless you
> pass `--pid=host --network=host` and mount the host `/proc`.

## Docker

```bash
docker run -d \
  --name montool \
  -v /etc/telegram-auth.conf:/etc/telegram-auth.conf:ro \
  -v $(pwd)/net_total.ldb:/app/net_total.ldb \
  -v $(pwd)/sysmetrics.ldb:/app/sysmetrics.ldb \
  --read-only \
  --tmpfs /tmp \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  montool
```

```yaml
services:
  app:
    build: .
    container_name: montool
    volumes:
      - /etc/telegram-auth.conf:/etc/telegram-auth.conf:ro
      - ./net_total.ldb:/app/net_total.ldb
      - ./sysmetrics.ldb:/app/sysmetrics.ldb
    read_only: true
    tmpfs:
      - /tmp
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
```

## Troubleshooting

**`sharp` fails to load / "require v2 microarchitecture"** — some VPS expose a
baseline `x86-64-v1` CPU. montool pins `sharp@0.32`, whose prebuilt binaries run
on generic x86-64, specifically to support such hosts. If you still hit a
`sharp` load error on an unusual CPU/arch, build it against the system libvips:

```bash
sudo apt-get install -y build-essential libvips-dev pkg-config
cd montool && rm -rf node_modules
SHARP_FORCE_GLOBAL_LIBVIPS=1 npm install
sudo systemctl restart montool
```
