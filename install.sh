#!/usr/bin/env bash
# montool installer — builds from this checkout and installs a systemd service.
#
# First run (no config yet) needs at minimum a Telegram bot token and chat id.
# Provide them via environment or you will be prompted interactively:
#
#   BOT_TOKEN=123:abc CHAT_ID=-100123 ./install.sh
#
# Useful overrides (all optional):
#   CONFIG_FILE   target config path            (default: /etc/telegram-auth.conf)
#   INSTALL_DIR   where the app is installed/run (default: this script's directory)
#   RUN_USER      systemd service user           (default: root)
#   SERVICE_NAME  systemd unit name              (default: montool.service)
#   RUNTIME       node | bun                     (default: auto-detect, prefers node)
#   BUN_BIN       path to the bun binary         (default: $HOME/.bun/bin/bun)
#   ROLE          master | slave                 (default: slave; prompted)
#   LABEL         host label for messages/topic  (default: hostname; prompted)
#   AGENT_SECRET  shared x-auth secret           (prompted; same on master+agents)
#   PROXY         Telegram proxy URL or 0 for direct access (default: 0)
#   LOGIN_ALERTS  1 = install journal-based Telegram login alerts (default: 0)
#   THREAD_ID     use this forum topic instead of creating one
#   CREATE_TOPIC  1 = auto-create "<label>-<ip>" topic (default), 0 = skip
#
# Uninstall with:  ./install.sh --remove
set -euo pipefail
# Keep proxy credentials out of unrelated child processes.
export -n PROXY

CONFIG_FILE="${CONFIG_FILE:-/etc/telegram-auth.conf}"
SERVICE_NAME="${SERVICE_NAME:-montool.service}"
SERVICE_PATH="/etc/systemd/system/${SERVICE_NAME}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${INSTALL_DIR:-$SCRIPT_DIR}"
RUN_USER="${RUN_USER:-root}"
BUN_BIN="${BUN_BIN:-$HOME/.bun/bin/bun}"

# Runtime: default to Node, fall back to Bun only if Node is absent.
RUNTIME="${RUNTIME:-}"
if [[ -z "$RUNTIME" ]]; then
  if command -v node >/dev/null 2>&1; then RUNTIME=node
  elif command -v bun >/dev/null 2>&1 || [[ -x "$BUN_BIN" ]]; then RUNTIME=bun
  else RUNTIME=node; fi
fi

log() { echo "[+] $*"; }
err() { echo "[!] $*" >&2; }

remove() {
  log "Removing service ${SERVICE_NAME}..."
  systemctl stop "$SERVICE_NAME" 2>/dev/null || true
  systemctl disable "$SERVICE_NAME" 2>/dev/null || true
  rm -f "$SERVICE_PATH"
  systemctl daemon-reload
  systemctl reset-failed 2>/dev/null || true
  log "Removed. Config at ${CONFIG_FILE} was left in place."
}

[[ "${1:-}" == "--remove" ]] && { remove; exit 0; }

# ── Dependencies (best effort; needs apt-based distro for auto-install) ────────
ensure_pkg() {
  local pkg="$1" check="$2"
  eval "$check" >/dev/null 2>&1 && return 0
  err "${pkg} not found, trying to install..."
  if command -v apt-get >/dev/null 2>&1; then
    apt-get install -y "$pkg" >/dev/null 2>&1 && log "${pkg} installed." || err "could not install ${pkg} (install it manually)"
  else
    err "no apt-get; please install ${pkg} manually"
  fi
}

if [[ "$RUNTIME" == "bun" ]]; then
  [[ -x "$BUN_BIN" ]] || { log "Installing Bun..."; curl -fsSL https://bun.sh/install | bash; }
else
  command -v node >/dev/null 2>&1 || { err "Node.js not found — install Node >= 20 first"; exit 1; }
  command -v npm  >/dev/null 2>&1 || { err "npm not found — install npm first"; exit 1; }
fi
log "Runtime: ${RUNTIME}"

ensure_pkg conntrack        "command -v conntrack"
ensure_pkg fontconfig       "dpkg -l fontconfig        2>/dev/null | grep -q '^ii'"
ensure_pkg fonts-dejavu-core "dpkg -l fonts-dejavu-core 2>/dev/null | grep -q '^ii'"

# ── First-run configuration ───────────────────────────────────────────────────
if [[ ! -f "$CONFIG_FILE" ]]; then
  log "No config at ${CONFIG_FILE} — creating one."

  BOT_TOKEN="${BOT_TOKEN:-}"
  CHAT_ID="${CHAT_ID:-}"

  if [[ -z "$BOT_TOKEN" ]]; then
    if [[ -t 0 ]]; then read -rp "Telegram BOT_TOKEN: " BOT_TOKEN
    else err "BOT_TOKEN is required (set it via env or run interactively)"; exit 1; fi
  fi
  if [[ -z "$CHAT_ID" ]]; then
    if [[ -t 0 ]]; then read -rp "Telegram CHAT_ID: " CHAT_ID
    else err "CHAT_ID is required (set it via env or run interactively)"; exit 1; fi
  fi
  [[ -z "$BOT_TOKEN" || -z "$CHAT_ID" ]] && { err "BOT_TOKEN and CHAT_ID must not be empty"; exit 1; }

  # Role: master = leader (polls Telegram, routes to agents); slave = agent (HTTP).
  # Default is slave — a deployment has many agents and exactly one master.
  ROLE="${ROLE:-}"
  if [[ -z "$ROLE" && -n "${ENABLE_POLLING:-}" ]]; then
    [[ "$ENABLE_POLLING" == "1" ]] && ROLE=master || ROLE=slave
  fi
  if [[ -z "$ROLE" ]]; then
    if [[ -t 0 ]]; then read -rp "Host role [master/slave] (master = leader/polling) [slave]: " ROLE
    else ROLE=slave; fi
  fi
  case "${ROLE,,}" in
    slave|agent|s|"") ROLE=slave;  ENABLE_POLLING=0 ;;
    master|leader|m)  ROLE=master; ENABLE_POLLING=1 ;;
    *) err "unknown role '${ROLE}' (use master or slave)"; exit 1 ;;
  esac
  log "Role: ${ROLE} (ENABLE_POLLING=${ENABLE_POLLING})"

  # Host label — shown in messages and used in the topic name "<label>-<ip>".
  HOST_LABEL="${LABEL:-}"
  if [[ -z "$HOST_LABEL" ]]; then
    if [[ -t 0 ]]; then
      read -rp "Host label [$(hostname)]: " HOST_LABEL
      HOST_LABEL="${HOST_LABEL:-$(hostname)}"
    else
      HOST_LABEL="$(hostname)"
    fi
  fi
  DETECTED_IP="$(ip route get 8.8.8.8 2>/dev/null | sed -n '/src/{s/.*src *\([^ ]*\).*/\1/p;q}')"
  AGENT_BIND="${AGENT_BIND:-0.0.0.0:9797}"

  # Shared secret — MUST be identical on the master and every agent (the master
  # sends it as the x-auth header; the agent compares it). Entered by hand so the
  # same value is set on every host. (tip: generate one with: openssl rand -hex 24)
  if [[ -z "${AGENT_SECRET:-}" ]]; then
    if [[ -t 0 ]]; then
      while [[ -z "${AGENT_SECRET:-}" ]]; do
        read -rp "AGENT_SECRET (same value on master + all agents): " AGENT_SECRET
      done
    else
      err "AGENT_SECRET is required (set it via env or run interactively)"; exit 1
    fi
  fi

  if [[ -z "${PROXY:-}" && -t 0 ]]; then
    read -rsp "Telegram PROXY (e.g. http://127.0.0.1:8080 or socks5://user:password@host:1080, hidden) [0]: " PROXY
    echo
  fi
  PROXY="${PROXY:-0}"
  if [[ "$PROXY" != 0 ]]; then
    JS_BIN=node
    [[ "$RUNTIME" == "bun" ]] && JS_BIN="$BUN_BIN"
    PROXY="$(cd "$SCRIPT_DIR" && PROXY="$PROXY" "$JS_BIN" --input-type=module -e '
      import { parseProxy } from "./proxy.js";
      try { console.log(parseProxy(process.env.PROXY) ?? "0"); }
      catch (err) { console.error(err.message); process.exit(1); }
    ')"
  fi

  # Forum topic — one per host, named "<label>-<ip>", so each host posts to its
  # own thread. Needs a forum supergroup where the bot is an admin that can
  # manage topics. Skip with CREATE_TOPIC=0 or by passing THREAD_ID.
  THREAD_ID="${THREAD_ID:-}"
  if [[ -z "$THREAD_ID" && "${CREATE_TOPIC:-1}" == "1" ]]; then
    TOPIC_NAME="${HOST_LABEL}-${DETECTED_IP}"
    log "Creating forum topic '${TOPIC_NAME}'..."
    source "$SCRIPT_DIR/telegram-curl.sh"
    topic_resp="$(telegram_curl -fsS -X POST "https://api.telegram.org/bot${BOT_TOKEN}/createForumTopic" \
        --data-urlencode "chat_id=${CHAT_ID}" \
        --data-urlencode "name=${TOPIC_NAME}" 2>/dev/null || true)"
    THREAD_ID="$(printf '%s' "$topic_resp" | grep -oE '"message_thread_id":[0-9]+' | head -1 | grep -oE '[0-9]+' || true)"
    if [[ -n "$THREAD_ID" ]]; then
      log "Topic created, THREAD_ID=${THREAD_ID}"
    else
      err "Could not create topic (is the chat a forum supergroup and the bot an admin with 'Manage topics'?)."
      err "Response: ${topic_resp:-<empty>}"
      err "Continuing without a topic; messages go to the group's General thread. Set THREAD_ID later if needed."
      THREAD_ID=""
    fi
  fi

  # The master handles commands typed in its own topic locally.
  LEADER_THREAD_ID=""
  [[ "$ROLE" == "master" ]] && LEADER_THREAD_ID="$THREAD_ID"

  umask 077
  cat > "$CONFIG_FILE" <<EOF
# Generated by install.sh on $(date -u '+%Y-%m-%d %H:%M:%S UTC')  (role: ${ROLE})
BOT_TOKEN=${BOT_TOKEN}
CHAT_ID=${CHAT_ID}
PROXY='${PROXY}'
THREAD_ID=${THREAD_ID}
SKIP_LIST=("127.0.0.1" "::1")
LOGIN_GEO=0
# Timeouts and retry interval in seconds. Retries are additional attempts.
LOGIN_GEO_TIMEOUT=2
LOGIN_TG_CONNECT_TIMEOUT=4
LOGIN_TG_TIMEOUT=10
LOGIN_TG_RETRIES=3
LOGIN_TG_RETRY_INTERVAL=5

lable=${HOST_LABEL}
ip4=${DETECTED_IP}

ENABLE_POLLING=${ENABLE_POLLING}
SEND_WELCOME=0
LEADER_THREAD_ID=${LEADER_THREAD_ID}
DISPATCH_MAP={}
AGENT_SECRET=${AGENT_SECRET}
AGENT_BIND=${AGENT_BIND:-0.0.0.0:9797}

NET_IFACE=

DDOS_ENABLED=1
DDOS_IFACE=
DDOS_INTERVAL=5
DDOS_PPS=100000
DDOS_BPS=104857600
DDOS_CT=0.80
DDOS_TOPN=1000
DDOS_SYN=500
DDOS_COOLDOWN=60

ALERT_CPU=1
ALERT_DISK=1
ALERT_SWAP=1
ALERT_RAM=1

CPU_LIMIT=
DISK_LIMIT=
RAM_LIMIT=
SWAP_LIMIT=

HEALTH_INTERVAL_SEC=30
DOWN_ALERT_REPEAT_MIN=0
HEALTH_TIMEOUT=5
EOF
  chmod 600 "$CONFIG_FILE"
  log "Config written to ${CONFIG_FILE}"
else
  log "Using existing config at ${CONFIG_FILE}"
fi

if [[ -z "${LOGIN_ALERTS:-}" && -t 0 ]]; then
  read -rp "Send login, logout and failed SSH password alerts to Telegram? [y/N]: " LOGIN_ALERTS
fi
LOGIN_ALERTS="${LOGIN_ALERTS:-0}"
case "${LOGIN_ALERTS,,}" in
  y|yes|1) CONFIG_FILE="$CONFIG_FILE" BUN_BIN="$BUN_BIN" "$SCRIPT_DIR/setup-login-alerts.sh" ;;
  n|no|0|"") ;;
  *) err "Use LOGIN_ALERTS=1 or 0"; exit 1 ;;
esac

# ── Install dependencies & resolve the start command ──────────────────────────
cd "$INSTALL_DIR"
if [[ "$RUNTIME" == "bun" ]]; then
  log "Installing dependencies (bun)..."
  "$BUN_BIN" install
  EXEC_START="${BUN_BIN} ${INSTALL_DIR}/index.ts"
else
  log "Installing dependencies (npm)..."
  # Use `npm install` (not `npm ci`): it re-resolves platform-specific optional
  # deps (sharp's prebuilt binary) for THIS host's os/arch/libc. `npm ci` can
  # skip them when the committed lockfile was generated on another platform.
  npm install
  log "Building bundle (esbuild)..."
  npm run build
  [[ -f dist/index.js ]] || { err "build failed: dist/index.js not created"; exit 1; }
  log "Pruning dev dependencies..."
  npm prune --omit=dev
  NODE_BIN="$(command -v node)"
  # Run the precompiled bundle: fastest startup, lowest memory (no tsx/esbuild).
  EXEC_START="${NODE_BIN} ${INSTALL_DIR}/dist/index.js"
fi
log "Start command: ${EXEC_START}"

# ── systemd service ──────────────────────────────────────────────────────────
log "Installing ${SERVICE_NAME}..."
cat > "$SERVICE_PATH" <<EOF
[Unit]
Description=montool — Telegram server monitor
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${EXEC_START}
User=${RUN_USER}
WorkingDirectory=${INSTALL_DIR}
Environment=CONFIG_FILE=${CONFIG_FILE}
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=multi-user.target
EOF
chmod 644 "$SERVICE_PATH"

systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || true
systemctl restart "$SERVICE_NAME"
log "Done. Status:"
systemctl --no-pager --lines=5 status "$SERVICE_NAME" || true

# ── Next steps: ready-to-paste agent registration line ────────────────────────
conf_get() { grep -m1 "^$1=" "$CONFIG_FILE" 2>/dev/null | cut -d= -f2- | sed -E "s/^[\"']//; s/[\"']$//"; }
CFG_THREAD="$(conf_get THREAD_ID)"
CFG_IP="$(conf_get ip4)"
CFG_BIND="$(conf_get AGENT_BIND)"
CFG_POLL="$(conf_get ENABLE_POLLING)"
CFG_PORT="${CFG_BIND##*:}"; [[ -z "$CFG_PORT" ]] && CFG_PORT=9797
[[ -z "$CFG_IP" ]]     && CFG_IP="<this-host-ip>"
[[ -z "$CFG_THREAD" ]] && CFG_THREAD="<thread_id>"

echo
echo "────────────────────────────────────────────────────────────"
if [[ "$CFG_POLL" == "0" ]]; then
  echo "This host is an AGENT. Register it on the MASTER by running there:"
  echo
  echo "    ./add-agent.sh ${CFG_THREAD} http://${CFG_IP}:${CFG_PORT}"
else
  echo "This host is the MASTER. Add each agent (run here) with:"
  echo
  echo "    ./add-agent.sh ${CFG_THREAD} http://${CFG_IP}:${CFG_PORT}"
  echo "    (replace THREAD_ID and host:port with the agent's own values)"
fi
echo "────────────────────────────────────────────────────────────"
