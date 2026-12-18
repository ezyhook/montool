import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { test } from "node:test";
import { Bot } from "grammy";
import { parseProxy } from "../proxy.js";
import { createTelegramFetch } from "../telegram-fetch";

test("absent, blank and zero PROXY keep the default transport", () => {
  for (const value of [undefined, "", "  ", "0", " 0 "]) {
    assert.equal(createTelegramFetch(parseProxy(value)), fetch);
  }
});

test("proxy URLs support local addresses and encoded credentials", () => {
  assert.equal(parseProxy("127.0.0.1:8080"), "http://127.0.0.1:8080");
  for (const value of ["http://[::1]:80", "https://proxy.test:443", "socks5://u:p%23@host:1080", "socks5h://localhost:1080"]) {
    assert.equal(parseProxy(value), value);
  }
});

test("invalid proxy URLs fail without disclosing credentials", () => {
  for (const value of ["1", "ftp://host:80", "host:0", "host:65536", "host:80/path",
    "http://user:secret%xy@host:80", "user:secret@host", "host:123\nBOT_TOKEN=other"]) {
    assert.throws(() => parseProxy(value), (error: Error) =>
      error.message.includes("Invalid PROXY") && !error.message.includes("secret"));
  }
});

test("grammY and outbound requests use the same authenticated CONNECT proxy", async (t) => {
  const requests: string[] = [];
  const proxy = createServer();
  proxy.on("connect", (req, socket) => {
    requests.push(`${req.url} ${req.headers["proxy-authorization"]}`);
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => { proxy.close(); });
  const { port } = proxy.address() as AddressInfo;
  const transport = createTelegramFetch(parseProxy(`http://user:p%40ss%23@127.0.0.1:${port}`));
  const apiRoot = "https://telegram.invalid";
  const bot = new Bot("123:test", { client: { apiRoot, fetch: transport } });
  await assert.rejects(bot.api.getUpdates());
  await assert.rejects(transport(`${apiRoot}/bot123:test/sendMessage`, { method: "POST" }));
  const expected = "telegram.invalid:443 Basic " + Buffer.from("user:p@ss#").toString("base64");
  assert.deepEqual(requests, [expected, expected]);
});

test("SOCKS5 decodes credentials and stops if authentication fails", async (t) => {
  const proxy = createTcpServer();
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => { proxy.close(); });
  const { port } = proxy.address() as AddressInfo;
  const transport = createTelegramFetch(parseProxy(`socks5://u%40:p%23@127.0.0.1:${port}`));
  let auth: Buffer | undefined;
  proxy.on("connection", (socket) => {
    socket.once("data", () => {
      socket.write(Buffer.from([5, 2])); // Request username/password authentication.
      socket.once("data", (chunk) => {
        auth = chunk;
        socket.end(Buffer.from([1, 1])); // Reject the credentials.
      });
    });
  });
  await assert.rejects(transport("https://telegram.invalid", { method: "POST" }));
  assert.deepEqual(auth, Buffer.from([1, 2, 117, 64, 2, 112, 35]));
});
