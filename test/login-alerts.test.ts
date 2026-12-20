import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

function fixture(t: TestContext, settings: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "montool-alerts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env, PATH: dir + ":" + process.env.PATH,
    CONFIG_FILE: join(dir, "config"), EVENTS: join(dir, "journal"), CALLS: join(dir, "calls"),
  };
  writeFileSync(env.CONFIG_FILE, [
    'BOT_TOKEN="123:fake"', 'CHAT_ID=-100', 'THREAD_ID=18144',
    "PROXY='socks5://127.0.0.1:1080'", 'SKIP_LIST=("127.0.0.1" "::1")',
    "lable=$(exit 1)", ...settings,
  ].join("\n"));
  writeFileSync(join(dir, "journalctl"), '#!/bin/sh\ncat "$EVENTS"\n', { mode: 0o755 });
  const run = (...args: string[]) => spawnSync(process.execPath, ["login-alerts.js", ...args],
    { env, encoding: "utf8", timeout: 5000 });
  return { dir, env, run };
}

test("the journal listener routes SSH and console events via SOCKS5 without executing config", (t) => {
  const { dir, env, run } = fixture(t);
  writeFileSync(join(dir, "curl"), `#!/bin/bash
[[ "$https_proxy" == socks5h://127.0.0.1:1080 && "$*" == *"message_thread_id=18144"* ]] || exit 7
[[ "$*" != *"123:fake"* ]] || exit 8
grep -q 'bot123:fake/sendMessage' || exit 9
echo "$*" >> "$CALLS"
printf '{"ok":true}\\n200'
`, { mode: 0o755 });
  const messages = [
    "Accepted publickey for alice from 192.0.2.5 port 5555 ssh2",
    "pam_unix(sshd:session): session opened for user alice(uid=1001)",
    "Disconnected from user alice 192.0.2.5 port 5555",
    "pam_unix(sshd:session): session closed for user alice",
    "Failed password for invalid user bob from 2001:db8::1 port 4567 ssh2",
    "Failed password for root from 127.0.0.1 port 4567 ssh2",
    "pam_unix(login:session): session opened for user root(uid=0)",
  ];
  writeFileSync(env.EVENTS, messages.map(MESSAGE => JSON.stringify({
    MESSAGE, _PID: "34", SYSLOG_IDENTIFIER: MESSAGE.includes("(login:") ? "login" : "sshd-session",
  })).join("\n"));
  const result = run();
  assert.match(result.stderr, /Journal stream ended/);
  const check = run("--test");
  assert.equal(check.status, 0, check.stderr);
  const calls = readFileSync(env.CALLS, "utf8");
  assert.equal(calls.match(/chat_id=-100/g)?.length, 5);
  assert.match(calls, /ВХОД НА.*\nПользователь: alice/);
  assert.match(calls, /ВЫХОД НА.*\nПользователь: alice/);
  assert.match(calls, /НЕУДАЧНАЯ ПОПЫТКА ВХОДА.*\nПользователь: bob\nIP: 2001:db8::1/);
  assert.match(calls, /IP: локально/);
  assert.match(calls, /Проверка уведомлений/);
});

test("geolocation timeout still delivers the alert and transient errors retry through the proxy", (t) => {
  const { dir, env, run } = fixture(t, [
    "LOGIN_GEO=1", "LOGIN_GEO_TIMEOUT=3", "LOGIN_TG_CONNECT_TIMEOUT=2",
    "LOGIN_TG_TIMEOUT=7", "LOGIN_TG_RETRY_INTERVAL=0",
  ]);
  writeFileSync(env.EVENTS, JSON.stringify({
    MESSAGE: "Accepted password for alice from 192.0.2.5 port 5555 ssh2", _PID: "1",
  }));
  writeFileSync(join(dir, "curl"), `#!/bin/bash
if [[ "$*" == *"ip-api.com"* ]]; then
  echo "geo $*" >> "$CALLS"
  exit 28
fi
echo "tg $https_proxy $*" | tr '\\n' ' ' >> "$CALLS"
echo >> "$CALLS"
case $(grep -c '^tg ' "$CALLS") in
  1) exit 7 ;;
  2) printf 'Bad gateway\\n502' ;;
  3) printf '{"ok":false,"error_code":429,"parameters":{"retry_after":1}}\\n429' ;;
  4) printf '{"ok":true}\\n200' ;;
esac
`, { mode: 0o755 });
  const result = run();
  assert.match(result.stderr, /retry 3\/3 in 1s/);
  assert.doesNotMatch(result.stderr, /delivery failed/);
  const [geo, ...attempts] = readFileSync(env.CALLS, "utf8").trim().split("\n");
  assert.match(geo, /--max-time 3 /);
  assert.equal(attempts.length, 4);
  for (const attempt of attempts) {
    assert.match(attempt, /^tg socks5h:\/\/127.0.0.1:1080 .*--connect-timeout 2 --max-time 7 /);
    assert.match(attempt, /Пользователь: alice/);
  }
});

test("test delivery respects the retry budget and rejects permanent API errors immediately", (t) => {
  const { dir, env, run } = fixture(t, ["LOGIN_TG_RETRIES=1", "LOGIN_TG_RETRY_INTERVAL=0"]);
  writeFileSync(join(dir, "curl"), `#!/bin/bash
echo "$*" | tr '\\n' ' ' >> "$CALLS"
echo >> "$CALLS"
exit 28
`, { mode: 0o755 });
  const result = run("--test");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /retry 1\/1/);
  assert.match(result.stderr, /delivery failed/);
  const calls = readFileSync(env.CALLS, "utf8");
  assert.equal(calls.match(/--connect-timeout 4 --max-time 10/g)?.length, 2);

  writeFileSync(join(dir, "curl"), `#!/bin/bash
printf '{"ok":false,"error_code":401}\\n401'
`, { mode: 0o755 });
  const auth = run("--test");
  assert.equal(auth.status, 1);
  assert.match(auth.stderr, /API error 401/);
  assert.doesNotMatch(auth.stderr, /retry/);
});

test("zero disables retries and invalid timeouts fail during setup", (t) => {
  const { dir, env, run } = fixture(t, ["LOGIN_TG_RETRIES=0"]);
  writeFileSync(join(dir, "curl"), '#!/bin/sh\nexit 7\n', { mode: 0o755 });
  const result = run("--test");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /curl exit 7/);
  assert.doesNotMatch(result.stderr, /retry/);
  writeFileSync(env.CONFIG_FILE, "\nLOGIN_TG_TIMEOUT=0\n", { flag: "a" });
  const check = run("--check");
  assert.equal(check.status, 1);
  assert.match(check.stderr, /LOGIN_TG_TIMEOUT must be an integer/);
});
