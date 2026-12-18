// The explicit entry point avoids Bun's built-in undici shim, which ignores dispatchers.
import { Agent, ProxyAgent, buildConnector, fetch as undiciFetch, type RequestInit as UndiciInit } from "undici/index.js";
import { SocksClient } from "socks";

function createDispatcher(uri: string) {
  const url = new URL(uri);
  if (!url.protocol.startsWith("socks5")) return new ProxyAgent(uri);

  const proxy = {
    type: 5 as const,
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(url.port),
    userId: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
  const connectTLS = buildConnector({});
  return new Agent({
    connect(options, callback) {
      // Let the proxy resolve Telegram's hostname, then verify TLS end-to-end.
      SocksClient.createConnection({
        proxy,
        command: "connect",
        destination: { host: options.hostname, port: Number(options.port || 443) },
        timeout: 10_000,
      }).then(({ socket }) => {
        connectTLS({ ...options, httpSocket: socket }, callback);
      }).catch((error) => callback(error, null));
    },
  });
}

export function createTelegramFetch(proxy: string | null) {
  if (!proxy) return fetch;

  // Bun's native proxy option also supports HTTPS proxies addressed by IP.
  // Its node:tls rejects the IP as an SNI name when using ProxyAgent.
  if (process.versions.bun && proxy.startsWith("http")) {
    return (url: string | URL, options: RequestInit) => {
      const init = { ...options, proxy };
      return fetch(url, init);
    };
  }

  const dispatcher = createDispatcher(proxy);
  return (url: string | URL, options: RequestInit) =>
    undiciFetch(url, { ...(options as UndiciInit), dispatcher });
}
