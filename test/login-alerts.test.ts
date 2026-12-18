import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("the journal listener routes SSH and console events via SOCKS5 without executing config", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "montool-alerts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env, PATH: dir + ":" + process.env.PATH,
    CONFIG_FILE: join(dir, "config"), EVENTS: join(dir, "journal"), CALLS: join(dir, "calls"),
  };
  writeFileSync(env.CONFIG_FILE, [
    'BOT_TOKEN="123:fake"', 'CHAT_ID=-100', 'THREAD_ID=18144',
    "PROXY='socks5://127.0.0.1:1080'", 'SKIP_LIST=("127.0.0.1" "::1")',
    "lable=$(exit 1)",
  ].join("\n"));
  writeFileSync(join(dir, "journalctl"), '#!/bin/sh\ncat "$EVENTS"\n', { mode: 0o755 });
  writeFileSync(join(dir, "curl"), `#!/bin/bash
[[ "$https_proxy" == socks5h://127.0.0.1:1080 && "$*" == *"message_thread_id=18144"* ]] || exit 7
[[ "$*" != *"123:fake"* ]] || exit 8
grep -q 'bot123:fake/sendMessage' || exit 9
echo "$*" >> "$CALLS"
echo '{"ok":true}'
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
  const run = (...args: string[]) => spawnSync(process.execPath, ["login-alerts.js", ...args],
    { env, encoding: "utf8", timeout: 5000 });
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
