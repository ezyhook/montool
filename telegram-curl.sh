# Used by the installer and embedded in the standalone login notification scripts.
telegram_curl() {
  local proxy="${PROXY:-0}"
  if [[ "$proxy" == 0 ]]; then
    curl --proxy "" "$@"
  else
    # Keep credentials out of argv and override NO_PROXY for Telegram only.
    [[ "$proxy" == *://* ]] || proxy="http://$proxy"
    https_proxy="${proxy/#socks5:\/\//socks5h://}" curl --noproxy "" "$@"
  fi
}
