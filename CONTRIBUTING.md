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
| `web/` | the webacp.dev site (SvelteKit): the demo, console and file viewer; it also serves `/install.sh` and `/install.ps1` |
| `preview/` | preview.webacp.dev, the other origin for what agents and files make: widgets (`/w/`) and the person's web pages, script-free (`/p/`); its service worker shares its core with the file viewer's (`web/src/lib/files/sw-core.ts`) |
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

`RUST_LOG=webacp=debug` shows each agent's stderr. `WEBACP_HOME=<dir>` gives a separate identity, which helps when testing several devices on one machine.

## Checks

CI runs these on every pull request. Run the ones for the parts you changed before you open one:

```sh
cargo clippy --all-targets --locked -- -D warnings && cargo test --locked     # CLI and protocol (Linux, macOS, Windows in CI)
cargo clippy -p webacp-speech --all-targets --locked -- -D warnings && cargo test -p webacp-speech --locked
cargo clippy -p webacp-relay --target wasm32-unknown-unknown --locked -- -D warnings
(cd crates/webacp-relay && worker-build --release)
(cd web && npm ci && npm run check && npm test && npm run build)
(cd genui && bun install --frozen-lockfile && bun run typecheck && bun test)
node preview/build.mjs                                                          # preview.webacp.dev (bundled with web's esbuild: after web's install)
genui/node_modules/.bin/tsc -p clients/ts && bun test clients/ts                # the shared browser client (after genui's install)
shellcheck -s sh scripts/install.sh
```

The end-to-end tests use a real relay, a real `webacp` and real agents (they spend a little agent quota), so they do not run in CI. See [tests/e2e/README.md](tests/e2e/README.md). If you change pairing, connections, encryption or sessions, run the matching test and say in the pull request that you ran it.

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

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
