# Contributing to webacp

webacp lets web apps use the ACP agents on a person's own computer (Claude Code, Codex, goose and others) over an end-to-end encrypted WebSocket relay. It has three parts: a small program on the computer (`webacp`), a relay on Cloudflare, and a protocol that any web page can implement.

Questions and ideas are welcome in [Discussions](https://github.com/atshelchin/webacp/discussions). Bugs go in [Issues](https://github.com/atshelchin/webacp/issues). **Security problems go through [SECURITY.md](SECURITY.md), never in a public issue.**

## Layout

| Path | What |
|---|---|
| `crates/webacp-cli` | the `webacp` command: device client, thin ACP proxy, local MCP endpoint for page tools |
| `crates/webacp-relay` | the relay (Rust, workers-rs): pairing, signed connections, routing |
| `crates/webacp-proto` | frame format, signed texts and pairing codes shared by the CLI and the relay |
| `crates/webacp-speech` | the speech program (recognition and voices on ONNX Runtime), its model catalog and the models' licenses |
| `clients/ts/` | the browser side of the protocol (keys, pairing, QR invitations, encryption, the connection, the sub3 wallet sign-in), shared by `web/` and `genui/` by path: one copy, no package |
| `web/` | the webacp.dev site (SvelteKit): the demo, console and file viewer; it also serves `/install.sh` and `/install.ps1` (and imports a few pure helpers from `genui/src/`: `jsqr-patch.ts`, `qr-detect.ts`, `markdown-text.ts`, `widget-base.css`) |
| `preview/` | preview.webacp.dev, the other origin for what agents, files and 3D models make: widgets (`/w/`), the person's web pages script-free (`/p/`, sharing `web/src/lib/files/sw-core.ts`), and the sandboxed Forma-3D runner (`/forma/`) |
| `genui/` | GenUI, a page runtime built on the protocol (TypeScript, Bun), with its own toolchain and tests |
| `examples/minimal/` | the smallest runnable page that uses the protocol |
| `scripts/` | the installers that the site and the relay serve (`install.sh`, `install.ps1`) |
| `tests/e2e/` | end-to-end tests against a local relay and real agents |
| `docs/` | `PROTOCOL.md` (the protocol, in Chinese; `PROTOCOL.en.md` in English), `DESIGN.md` (design and decisions), `USAGE.md` (running webacp), `SELF-HOSTING.md` (your own relay) |

## Set up

You need Rust (stable), Node 22, Bun 1.4.5 (for `genui/` only) and `worker-build` 0.9:

```sh
cargo install worker-build --version 0.9.0 --locked
```

To run everything locally:

```sh
# 1. the relay, on ws://127.0.0.1:8787
cd crates/webacp-relay && npm install && npm run dev

# 2. the site and demo, on http://localhost:5280 (click "Connect your computer")
cd web && npm install && npm run dev

# 3. pair with the code the page shows, then share a folder
cargo run -p webacp-cli -- pair <code> --relay ws://127.0.0.1:8787
```

If the relay build cannot run a downloaded wasm-bindgen binary, set `WASM_BINDGEN_BIN` to a working executable matching the version of `wasm-bindgen` in `Cargo.lock`. You can also set `WASM_OPT_BIN` and `ESBUILD_BIN` to local executables.

`RUST_LOG=webacp=debug` reports agent stderr byte counts and voice activity without logging raw lines or transcripts. `WEBACP_HOME=<dir>` gives a separate identity, which helps when testing several devices on one machine.

## Checks

A root `Makefile` wraps the common developer commands: run `make check` for the full local verification suite, `make fmt` to check Rust formatting, or `make help` to list individual targets (`check-rust`, `check-speech`, `check-relay`, `check-clients`, `check-web`, `check-genui`, `check-installers`, `build-preview`, `dev-relay`, `dev-web`, `dev-preview`).

CI runs these on every pull request. Run the ones for the parts you changed before you open one:

```sh
cargo fmt --all -- --check
cargo clippy --all-targets --locked -- -D warnings && cargo test --locked     # CLI and protocol (Linux, macOS, Windows in CI)
cargo clippy -p webacp-speech --all-targets --locked -- -D warnings && cargo test -p webacp-speech --locked
cargo clippy -p webacp-relay --target wasm32-unknown-unknown --locked -- -D warnings
(cd crates/webacp-relay && worker-build --release)
(cd web && npm ci && npm run check && npm test && npm run build)
(cd genui && bun install --frozen-lockfile && bun run typecheck && bun test)
(cd genui && bun run test:browser chat-ui && bun run test:browser csp && bun run test:browser widget && bun tests/voice-run.ts)  # system Chrome
node preview/build.mjs                                                          # preview.webacp.dev (bundled with web's esbuild: after web's install)
genui/node_modules/.bin/tsc -p clients/ts && bun test clients/ts                # the shared browser client (after genui's install)
shellcheck -s sh scripts/install.sh tests/install/unix.sh tests/bench-history.sh
sh tests/install/unix.sh
```

See the [regression index](docs/REGRESSIONS.md) for the behaviors these tests protect, counterexamples to stronger assumptions, and known coverage gaps. Run `sh tests/bench-history.sh` with the baseline commit available locally to compare the same history workloads and verify replay output. Run `sh tests/bench-history.sh --open` with the GenUI dependencies and Chrome installed to measure opening a transcript through layout. Use `python3 tests/count-source.py` for the repository and production line counts. Run `sh tests/install/unix.sh` or `./tests/install/windows.ps1` (Windows PowerShell 5.1) for the offline installer checks.

The tests under `tests/e2e/` that use real agents spend agent quota and stay outside CI. The minimal browser smoke test uses a fake agent and runs in the relay job. See [tests/e2e/README.md](tests/e2e/README.md). If you change pairing, connections, encryption or sessions, run the matching test and say in the pull request that you ran it.

## Changing the protocol

The protocol is the product: there is **no SDK package, by design**. Anyone who wants to connect a web app follows the document, and `examples/minimal/` is the runnable reference.

- `docs/PROTOCOL.md` is the source of truth. Change it in the same pull request as the code.
- Keep `docs/PROTOCOL.en.md` in step: the same change, in the same pull request.
- Mark anything that has not been released as unreleased, and say from which version a method exists.
- Do not break existing pages. Add methods or fields rather than changing what existing ones mean. Pages find new abilities through `_webacp/info` (`features`).
- If the change affects the minimal example, update `examples/minimal/` and check that it still runs against a local relay.
- A change to what a page does goes in `clients/ts/`, which both `web/` and `genui/` import: check both apps (above), not one.

## Commit messages

Look at `git log` for examples. The subject is a plain sentence that says what is true after the change, not what you did. It may start with the area it touches (`speech:`, `relay:`, `site:`, `console:`, `genui:`, `ci:`). For example:

```
A login started from the console opens no browser on the computer
ci: test helpers of Unix-only tests are not dead code on Windows
```

The body says why and how it was checked (which test, which agent, which platform). A release commit is `webacp X.Y.Z: <what this release is about>`.

## Releases

- Changes are batched. There is at most one release a week, except for a security fix.
- Each pull request that changes behavior adds a line to `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md).
- To release: move the Unreleased lines under a new `## [X.Y.Z] - YYYY-MM-DD` heading, bump the versions, commit as `webacp X.Y.Z: …`, and push the tag `vX.Y.Z`. `.github/workflows/release.yml` builds every target, attests the archives' provenance and publishes the GitHub release, using that CHANGELOG section as its notes. Installed copies update themselves from the latest release, and the relay's installers download from the latest release of `GITHUB_REPO` (`crates/webacp-relay/wrangler.toml`).
- The relay (`relay.webacp.dev`: `cd crates/webacp-relay && npx wrangler deploy`) and the site (`webacp.dev` and `preview.webacp.dev`: `cd web && npm run deploy`) are deployed separately.

## Local browser regression

Install system Chrome. For GenUI outside macOS, set `CHROME` to the Chrome executable (for example `export CHROME=google-chrome` on Linux). From the repository root, build the demo and run its first-load test with a simulated relay, clipboard and camera.

```sh
(cd web && npm ci && npm run build && node tests/e2e/first-load.mjs)
```

The test reports the JavaScript size before pairing and checks mobile layout, delayed camera permission, copy fallback, settings and navigation. For the remaining tests, start the local relay on port 8787 and run the following commands from the repository root.

```sh
cargo build --locked -p webacp-cli
node web/tests/e2e/minimal.mjs target/debug/webacp
```

The smoke test uses a temporary device home and a fake agent. It checks a long encrypted prompt, Forget and revocation by a separate CLI process while the relay notification fails. The full demo test also checks permission shortcuts, edits during proposal review, two computers, transcript restoration and background upkeep. Start the site in a separate terminal with `cd web && npm run dev -- --host 127.0.0.1` and run the following from the repository root.

```sh
project=$(mktemp -d)
DEMO_URL=http://127.0.0.1:5280/demo RELAY=ws://127.0.0.1:8787 \
  node web/tests/e2e/demo.mjs "$PWD/target/debug/webacp" "$project" "$PWD/tests/e2e/fake-agent.mjs"
rmdir "$project"
```

For the file viewer, keep the local relay and site running. Start the preview origin in another terminal with `cd preview && node build.mjs --dev && ../web/node_modules/.bin/wrangler dev --local --port 5282 --ip 127.0.0.1`. From the repository root, run the following commands. The demo warms up the test agent in a temporary device home.

```sh
project=$(mktemp -d)
SITE=http://127.0.0.1:5280 node web/tests/e2e/files.mjs "$PWD/target/debug/webacp" "$project"
rmdir "$project"
```

For the context inspector, keep the local relay and site running. The first command uses a fake agent and spends nothing. With `CLAUDE_ACP` set to the Claude Code adapter's command it also holds one short turn with Claude Code (a little quota) and checks the account read from Claude Code's own record.

```sh
project=$(mktemp -d)
RELAY=ws://127.0.0.1:8787 node web/tests/e2e/context.mjs "$PWD/target/debug/webacp" "$project"
CLAUDE_ACP=claude-agent-acp RELAY=ws://127.0.0.1:8787 node web/tests/e2e/context.mjs "$PWD/target/debug/webacp" "$project"
rmdir "$project"
```

To test production headers, start the built site with `cd web && npx wrangler dev --local --port 5281 --ip 127.0.0.1` and use port 5281 in `DEMO_URL`.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
