# End-to-end tests

Real relay, real `webacp`, and (for `sessions.mjs`) a real Claude Code: they spend a little agent quota and take a few minutes. Not run in CI.

```sh
# a local relay on ws://127.0.0.1:8787 (the installer check expects this repository name)
(cd crates/webacp-relay && npm run dev -- --var GITHUB_REPO:local/webacp)

cargo build
mkdir -p /tmp/webacp-e2e/project

# pairing, signed connections, refusals, impersonation, revocation, installers
node tests/e2e/pairing.mjs target/debug/webacp /tmp/webacp-e2e

# end-to-end encryption, resume, agent limit, page tool cancel, status,
# several devices, program pairing, require_e2e (needs Claude Code)
node --experimental-strip-types tests/e2e/sessions.mjs target/debug/webacp /tmp/webacp-e2e web/src/lib/e2e.ts
```

```sh
# app folders: rules told to the agent, conversation records, Codex picking up
# what Claude Code made, export and import (needs Claude Code and Codex)
node --experimental-strip-types tests/e2e/workspaces.mjs target/debug/webacp /tmp/webacp-e2e $PWD/web/src/lib/e2e.ts
```

```sh
# the goal loop: a goal split between agent and person, a self-report kept as
# one, a rule change waiting for approval, then applied (needs Claude Code)
node --experimental-strip-types tests/e2e/loop.mjs target/debug/webacp /tmp/webacp-e2e $PWD/web/src/lib/e2e.ts
```

```sh
# problem profiles: two goals of different kinds profiled (kind, feedback,
# gates, field), and one noisy week not taken as a verdict (needs Claude Code)
node --experimental-strip-types tests/e2e/problems.mjs target/debug/webacp /tmp/webacp-e2e $PWD/web/src/lib/e2e.ts
```

```sh
# an app's data lands in its own folder even when the session works in a
# project folder (Claude Code, Codex, CodeBuddy Code)
node --experimental-strip-types tests/e2e/app-data.mjs target/debug/webacp /tmp/webacp-e2e $PWD/web/src/lib/e2e.ts claude codex codebuddy
```

```sh
# an app's own setup: its rules in place of the built-in goal loop, what the
# upkeep may change, listing its folder (a fake agent: no quota)
node tests/e2e/app-setup.mjs target/debug/webacp /tmp/webacp-e2e
```

```sh
# accounts (DESIGN.md §14): sign in on the computer, a page signed in with the
# same wallet connects without pairing, refusals, revoking, the free week and
# membership (a stand-in sub3 and the fake agent; Foundry's `cast` signs).
# Needs a relay that trusts the stand-in sub3:
(cd crates/webacp-relay && npm run dev -- --var GITHUB_REPO:local/webacp --var SUB3:http://127.0.0.1:8799 \
   --var SUB3_PRODUCT:webacp/test --var TRIAL_MS:25000 --var ACCESS_TTL_MS:500)
node --experimental-strip-types tests/e2e/account.mjs target/debug/webacp /tmp/webacp-e2e $PWD/web/src/lib/e2e.ts
```

```sh
# managing the computer from a page (DESIGN.md §16): install, sign in with a
# link, a code and a pasted code, API keys, refusals (a fake agent and login)
node --experimental-strip-types tests/e2e/manage.mjs target/debug/webacp /tmp/webacp-e2e $PWD/web/src/lib/e2e.ts
```

Each test makes its own `WEBACP_HOME` folders and removes them; `sessions.mjs` imports the demo's own `e2e.ts`, so it checks the page code that ships.
