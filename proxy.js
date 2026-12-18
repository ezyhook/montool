// Shared with install.sh, which runs before TypeScript dependencies are installed.
export function parseProxy(value) {
  const raw = value?.trim();
  if (!raw || raw === "0") return null;

  const uri = raw.includes("://") ? raw : `http://${raw}`;
  // Require an explicit port so curl and the bot always use the same endpoint.
  const format = /^(?:https?|socks5h?):\/\/(?:[^\s:/@?#]+:[^\s/@?#]+@)?(?:[\w.-]+|\[[\da-fA-F:]+\]):\d{1,5}\/?$/;
  try {
    if (format.test(uri) && !/['"\\]/.test(uri)) {
      const url = new URL(uri);
      decodeURIComponent(url.username);
      decodeURIComponent(url.password);
      if (url.port !== "0") return uri;
    }
  } catch {
    // URL errors can contain the full credentials.
  }
  throw new Error("Invalid PROXY. Use 0 or http(s)://[user:password@]host:port or socks5[h]://[user:password@]host:port");
}
