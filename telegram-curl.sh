# Shared by the installer and the journal notification service.
telegram_curl() {
  local proxy="${PROXY:-0}"
  if [[ "$proxy" == 0 ]]; then
    curl -q --proxy "" "$@"
  else
    # Keep credentials out of argv and override NO_PROXY for Telegram only.
    [[ "$proxy" == *://* ]] || proxy="http://$proxy"
    https_proxy="${proxy/#socks5:\/\//socks5h://}" curl -q --noproxy "" "$@"
  fi
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  telegram_curl "$@"
fi
