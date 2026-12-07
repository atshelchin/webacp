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

Each test makes its own `WEBACP_HOME` folders and removes them; `sessions.mjs` imports the demo's own `e2e.ts`, so it checks the page code that ships.
