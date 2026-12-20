// Standalone journal consumer. No PAM hooks and no Telegram polling.
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isIPv4 } from "node:net";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { createInterface } from "node:readline";
import { readConfigFile } from "./config-file.js";
import { parseProxy } from "./proxy.js";

const config = readConfigFile(process.env.CONFIG_FILE || "/etc/telegram-auth.conf");
const proxy = parseProxy(config.PROXY);
const skip = new Set((config.SKIP_LIST || "").split(/[\s()'",]+/).filter(Boolean));
if (!/^\d+:[\w-]+$/.test(config.BOT_TOKEN) || !/^-?\d+$/.test(config.CHAT_ID)) {
  throw new Error("Check BOT_TOKEN and CHAT_ID in the montool config");
}
if (config.THREAD_ID && !/^\d+$/.test(config.THREAD_ID)) throw new Error("Invalid THREAD_ID");

function integer(key, fallback, min, max) {
  const value = config[key];
  if (!value) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`${key} must be an integer from ${min} to ${max}`);
  }
  return Number(value);
}

const geoTimeout = integer("LOGIN_GEO_TIMEOUT", 2, 1, 300);
const connectTimeout = integer("LOGIN_TG_CONNECT_TIMEOUT", 4, 1, 300);
const requestTimeout = integer("LOGIN_TG_TIMEOUT", 10, 1, 300);
const retries = integer("LOGIN_TG_RETRIES", 3, 0, 10);
const retryInterval = integer("LOGIN_TG_RETRY_INTERVAL", 5, 0, 3600);

// DNS, connection, timeout, protocol and proxy errors. Don't retry local
// configuration failures or failed certificate verification.
const transientCurlErrors = new Set([5, 6, 7, 16, 18, 28, 35, 52, 55, 56, 92, 95, 97]);

// Use the installer's curl proxy handling. Keep the token out of argv and logs.
function sendOnce(fields) {
  const result = spawnSync("bash", [
    "telegram-curl.sh", "--silent", "--connect-timeout", String(connectTimeout),
    "--max-time", String(requestTimeout), "--write-out", "\n%{http_code}",
    "--config", "-", ...fields,
  ], {
    cwd: fileURLToPath(new URL(".", import.meta.url)),
    env: { ...process.env, PROXY: proxy || "0" },
    input: 'url = "https://api.telegram.org/bot' + config.BOT_TOKEN + '/sendMessage"\n',
    encoding: "utf8", timeout: (requestTimeout + 2) * 1000,
  });
  if (result.status !== 0) {
    const code = result.status ?? result.error?.code ?? "timeout";
    return {
      error: `curl exit ${code} ${proxy ? "(proxy)" : "(direct)"}`,
      retry: transientCurlErrors.has(code) || code === "ETIMEDOUT",
    };
  }

  // A gateway can send an HTML error page instead of Telegram's JSON.
  const split = result.stdout.lastIndexOf("\n");
  const status = Number(result.stdout.slice(split + 1));
  let response;
  try { response = JSON.parse(result.stdout.slice(0, split)); } catch {}
  if (response?.ok && status < 400) return null;
  const code = status >= 400 ? status : response?.error_code;
  return {
    error: `Telegram API error ${code ?? "invalid response"} ${response?.description || ""}`,
    retry: code === 408 || code === 429 || (code >= 500 && code < 600),
    retryAfter: response?.parameters?.retry_after,
  };
}

async function send(text) {
  const fields = ["--data-urlencode", "chat_id=" + config.CHAT_ID, "--data-urlencode", "text=" + text];
  if (Number(config.THREAD_ID)) fields.push("--data-urlencode", "message_thread_id=" + config.THREAD_ID);
  for (let attempt = 0; ; attempt++) {
    const failure = sendOnce(fields);
    if (!failure) return true;
    if (!failure.retry || attempt >= retries) {
      console.error("Telegram delivery failed:", failure.error);
      return false;
    }
    const wait = Math.max(retryInterval, Number(failure.retryAfter) || 0);
    console.warn(`${failure.error}, retry ${attempt + 1}/${retries} in ${wait}s`);
    await sleep(wait * 1000);
  }
}

// Keep third-party lookups optional. A failed lookup must not suppress the alert.
function location(ip) {
  if (config.LOGIN_GEO !== "1" || !isIPv4(ip) ||
      /^(0|10|127|169\.254|172\.(1[6-9]|2\d|3[01])|192\.168)\./.test(ip)) return "";
  const result = spawnSync("curl", ["-q", "-fs", "--max-time", String(geoTimeout),
    "http://ip-api.com/json/" + ip + "?fields=country,regionName,city,org,as"],
  { encoding: "utf8", timeout: (geoTimeout + 1) * 1000 });
  if (result.status !== 0) return "";
  try {
    const data = JSON.parse(result.stdout);
    return [data.country, data.regionName, data.city, data.org, data.as]
      .filter(Boolean).join(", ").replace(/[\r\n]/g, " ").slice(0, 300);
  } catch { return ""; }
}

const sessions = new Map();
function parseEvent({ MESSAGE: line, _PID: pid, SYSLOG_IDENTIFIER: source }) {
  if (typeof line !== "string") return;
  const auth = line.match(/^(Accepted|Failed) (?:password|publickey|keyboard-interactive(?:\/pam)?) for (?:invalid user )?(.+?) from ([\da-f.:]+) port \d+/i);
  if (auth) {
    const [, action, user, ip] = auth;
    if (action === "Failed") return { title: "🚫 НЕУДАЧНАЯ ПОПЫТКА ВХОДА", user, ip };
    if (sessions.size >= 4096) sessions.delete(sessions.keys().next().value);
    sessions.set(pid, { user, ip });
    return { title: "🔐 ВХОД", user, ip };
  }
  const session = line.match(/^pam_unix\((sshd|login):session\): session (opened|closed) for user ([^\s(]+)/);
  if (session?.[1] === "login" && source === "login") {
    return { title: session[2] === "opened" ? "🔐 ВХОД" : "🔓 ВЫХОД", user: session[3], ip: "локально" };
  }
  // OpenSSH can log both a disconnect and a PAM close for one connection.
  if (session?.[2] === "closed" || /^(Disconnected from|Connection closed by) user /.test(line)) {
    const active = sessions.get(pid);
    sessions.delete(pid);
    if (active) return { title: "🔓 ВЫХОД", ...active };
  }
}

async function watch() {
  const journal = spawn("journalctl", [
    "--follow", "--lines=0", "--output=json", "--no-pager",
    "-t", "sshd", "-t", "sshd-session", "-t", "sshd-auth", "-t", "login", "_UID=0",
  ], { stdio: ["ignore", "pipe", "inherit"] });
  console.log("Watching login events. Telegram", proxy ? "via proxy" : "direct");
  for await (const line of createInterface({ input: journal.stdout })) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const event = parseEvent(entry);
    if (!event || skip.has(event.ip)) continue;
    const date = new Date(Number(entry.__REALTIME_TIMESTAMP) / 1000 || Date.now());
    const geo = location(event.ip);
    await send([event.title + " НА " + hostname(), "Пользователь: " + event.user,
      "IP: " + event.ip, geo && "🌐 " + geo, "Дата: " + date.toLocaleString("ru-RU")].filter(Boolean).join("\n"));
  }
  console.error("Journal stream ended");
  process.exitCode = 1;
}

if (process.argv[2] === "--test") {
  if (!await send("✅ Проверка уведомлений о входе на " + hostname())) process.exitCode = 1;
  else console.log("Telegram OK", proxy ? "(proxy)" : "(direct)");
} else if (process.argv[2] !== "--check") {
  await watch();
}
