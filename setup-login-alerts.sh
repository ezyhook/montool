#!/usr/bin/env bash
# Install a journal reader independent of montool, SSH and PAM.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_FILE="$(realpath -m "${CONFIG_FILE:-/etc/telegram-auth.conf}")"
UNIT=telegram-auth-fail.service
SERVICE_FILE="/etc/systemd/system/$UNIT"
ALERT_DIR=/usr/local/lib/montool-login-alerts

# Only remove the exact rule installed by the old setup script.
remove_old_hook() {
  local file rule='session optional pam_exec.so /usr/local/bin/telegram_login_notify.sh'
  for file in /etc/pam.d/sshd /etc/pam.d/login; do
    if [[ -f "$file" ]] && grep -Fxq "$rule" "$file"; then
      cp -pL "$file" "$file.montool-backup-$(date +%s)"
      sed -i --follow-symlinks '\|^session optional pam_exec\.so /usr/local/bin/telegram_login_notify\.sh$|d' "$file"
      echo "[+] Removed legacy montool hook from $file (backup saved)"
    fi
  done
}

case "${1:-}" in
  --remove)
    remove_old_hook
    systemctl disable --now "$UNIT" || true
    rm -f "$SERVICE_FILE" "$ALERT_DIR"/{login-alerts.js,config-file.js,proxy.js,telegram-curl.sh,package.json}
    rmdir "$ALERT_DIR" 2>/dev/null || true
    systemctl daemon-reload
    echo "[+] Login alerts removed."
    exit 0 ;;
  --test|"") ;;
  *) echo "Usage: $0 [--test|--remove]" >&2; exit 1 ;;
esac

for cmd in curl journalctl; do
  command -v "$cmd" >/dev/null || { echo "Missing $cmd" >&2; exit 1; }
done
JS_BIN="$(command -v node || command -v bun || true)"
if [[ -z "$JS_BIN" && -x "${BUN_BIN:-$HOME/.bun/bin/bun}" ]]; then JS_BIN="${BUN_BIN:-$HOME/.bun/bin/bun}"; fi
[[ -x "$JS_BIN" ]] || { echo "Node.js or Bun required" >&2; exit 1; }
export CONFIG_FILE
if [[ "${1:-}" == --test ]]; then
  exec "$JS_BIN" "$SCRIPT_DIR/login-alerts.js" --test
fi
"$JS_BIN" "$SCRIPT_DIR/login-alerts.js" --check

install -d -m 755 "$ALERT_DIR"
install -m 644 "$SCRIPT_DIR"/{login-alerts.js,config-file.js,proxy.js,telegram-curl.sh} "$ALERT_DIR/"
printf '%s\n' '{"type":"module"}' > "$ALERT_DIR/package.json"
remove_old_hook

cat > "$SERVICE_FILE" <<UNIT
[Unit]
Description=Montool Telegram login alerts from the system journal
After=network-online.target ssh-socks-proxy.service

[Service]
Environment="CONFIG_FILE=${CONFIG_FILE//%/%%}"
ExecStart="${JS_BIN//%/%%}" "$ALERT_DIR/login-alerts.js"
Restart=always
RestartSec=5
NoNewPrivileges=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable "$UNIT"
systemctl restart "$UNIT"
echo "[+] Login alerts installed. Check delivery with ./setup-login-alerts.sh --test"
