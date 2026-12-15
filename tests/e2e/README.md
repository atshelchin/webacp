# End-to-end tests

The integration scripts run against a local relay and a real `webacp`. The sessions, workspaces and app-data suites also use installed agents and spend quota. CI checks syntax and runs `node --test tests/e2e/lib.test.mjs` without a relay or agent.

Set `WEBACP_E2E_RELAY` to change the default `ws://127.0.0.1:8787`. The independent JavaScript socket and pairing helpers live in `lib.mjs`. Protocol tests share `pages.mjs` and the real-agent tests use the TypeScript client via `agent-pages.mjs`. Each page encrypts except when testing refusal of plaintext. Run account and program-key against separate relay instances because their local identity providers use different signing keys.

```sh
# a local relay on ws://127.0.0.1:8787 (the installer check expects this repository name)
(cd crates/webacp-relay && npm run dev -- --var GITHUB_REPO:local/webacp)

cargo build
mkdir -p /tmp/webacp-e2e/project

# pairing with the check code (commit, then reveal), older pages and devices refused
# with a reason, signed and encrypted connections, refusals, impersonation,
# revocation, installers
node tests/e2e/pairing.mjs target/debug/webacp /tmp/webacp-e2e

# end-to-end encryption, resume, agent limit, page tool cancel, status,
# several devices, program pairing, plaintext refused by default (needs Claude Code)
node --experimental-strip-types tests/e2e/sessions.mjs target/debug/webacp /tmp/webacp-e2e $PWD/clients/ts/index.ts
```

```sh
# app folders: rules told to the agent, conversation records, Codex picking up
# what Claude Code made, export and import (needs Claude Code and Codex)
node --experimental-strip-types tests/e2e/workspaces.mjs target/debug/webacp /tmp/webacp-e2e $PWD/clients/ts/index.ts
```

```sh
# an app's data lands in its own folder even when the session works in a
# project folder (Claude Code, Codex, CodeBuddy Code)
node --experimental-strip-types tests/e2e/app-data.mjs target/debug/webacp /tmp/webacp-e2e $PWD/clients/ts/index.ts claude codex codebuddy
```

```sh
# an app's own setup: its rules, what the upkeep may change, listing its
# folder; an app without one gets no goal loop (a fake agent: no quota)
node tests/e2e/app-setup.mjs target/debug/webacp /tmp/webacp-e2e
```

```sh
# reading files: whole, in parts (what the file viewer seeks with), and the
# files never sent (outside the shared folders, or holding secrets); no agent
node tests/e2e/files.mjs target/debug/webacp /tmp/webacp-e2e
```

```sh
# accounts (DESIGN.md §14): sign in on the computer, a page signed in with the
# same wallet connects without pairing, refusals, revoking, the free week and
# membership (a stand-in sub3 and the fake agent; Foundry's `cast` signs).
# Needs a relay that trusts the stand-in sub3:
(cd crates/webacp-relay && npm run dev -- --var GITHUB_REPO:local/webacp --var SUB3:http://127.0.0.1:8799 \
   --var SUB3_PRODUCT:webacp/test --var TRIAL_MS:25000 --var ACCESS_TTL_MS:500)
node --experimental-strip-types tests/e2e/account.mjs target/debug/webacp /tmp/webacp-e2e $PWD/clients/ts/index.ts
```

```sh
# program keys (PROTOCOL.md §2.10, not released yet): a page signed in as the owner makes a key
# for a program; the program connects with it (no Origin, no token) as the page's app, never
# manages, and is cut off when the page, `webacp revoke` or `webacp logout` revokes it. The
# same relay and stand-in sub3 as account.mjs (any free membership settings); WEBACP_E2E_RELAY
# and WEBACP_E2E_SUB3_PORT move them off 8787 / 8799.
node --experimental-strip-types tests/e2e/program-key.mjs target/debug/webacp /tmp/webacp-e2e $PWD/clients/ts/index.ts
```

Each stand-in sub3 makes a new signing key under the same `kid`, and the relay asks sub3 for its keys at most once a
minute: between `account.mjs` and `program-key.mjs` (or two runs of either) on one relay, wait a minute.

```sh
# the relay's own limits (PROTOCOL.md §7): request bodies past 16 KiB, a malformed key on presence, bad sub3 tokens
# not downloading sub3's keys each time, 60 pairing codes per address in 10 minutes. No device. Needs a relay that
# trusts its stand-in sub3 (WEBACP_E2E_SUB3_PORT, default 8799); run it last: that address cannot make codes for
# 10 minutes after.
node tests/e2e/relay-limits.mjs
```

```sh
# managing the computer from a page (DESIGN.md §16): install, sign in with a
# link, a code and a pasted code, API keys, refusals (a fake agent and login)
node --experimental-strip-types tests/e2e/manage.mjs target/debug/webacp /tmp/webacp-e2e $PWD/clients/ts/index.ts
```

```sh
# scheduled tasks and push subscriptions over a real channel (docs/PROTOCOL.md §3.14, §3.15): put, run now, what the
# device refused, the record, another app's page, a task whose time comes (a fake agent: no quota; nothing is pushed)
node tests/e2e/tasks.mjs target/debug/webacp /tmp/webacp-e2e
```

```sh
# several pages on one agent (docs/PROTOCOL.md §3.13): attach, the queue on the device, what stays with the page that
# asked, stopping, an agent kept for its app (a fake agent: no quota)
node tests/e2e/terminals.mjs target/debug/webacp /tmp/webacp-e2e
```

```sh
# tasks beside several pages on one agent (§3.13, §3.14): who is told while a task runs and when it ends, nobody
# attaches to the task's own run, the conversations watcher hears of it, a page that left the agent is still told
node tests/e2e/tasks-terminals.mjs target/debug/webacp /tmp/webacp-e2e
```

Each test makes its own `WEBACP_HOME` folders and removes them; `sessions.mjs` imports the shared browser client (`clients/ts/`) the pages ship, so it checks that code.

The goal loop is the demo's since 0.8 (DESIGN.md §13): its tests are the demo's (`web/tests/e2e/demo.mjs`, and
`web/tests/unit/loop.test.mjs` for reading goals and proposals). The real-agent tests of the built-in loop
(`loop.mjs`, `problems.mjs`) went with it.

```sh
# a voice call (PROTOCOL.md §3.8.1): the page sends its microphone; the device
# hears the turn end, prompts the agent, reads the reply aloud; talking over it
# stops it. Needs the speech program, English and German installed, and two
# 16 kHz mono 16-bit WAV recordings of people talking (a few seconds each)
node tests/e2e/call.mjs target/debug/webacp /tmp/webacp-e2e ~/.local/share/webacp/speech/models english.wav german.wav
```
