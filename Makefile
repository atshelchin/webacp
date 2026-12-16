.PHONY: help check fmt check-rust check-speech check-relay check-clients check-web check-genui check-installers build-preview dev-relay dev-web dev-preview

help:
	@echo "webacp developer tasks:"
	@echo "  make check            Run all local CI checks (Rust, Speech, Relay, clients/ts, Web, Preview, GenUI, Installers)"
	@echo "  make fmt              Check Rust formatting"
	@echo "  make check-rust       Clippy + tests for webacp-proto and webacp-cli"
	@echo "  make check-speech     Clippy + tests for webacp-speech"
	@echo "  make check-relay      Clippy (wasm32) + unit tests for webacp-relay"
	@echo "  make check-clients    Typecheck + tests for clients/ts"
	@echo "  make check-web        svelte-check + unit tests + production build for web/"
	@echo "  make check-genui      Typecheck + unit tests + memory example build for genui/"
	@echo "  make check-installers ShellCheck + offline Unix installer tests"
	@echo "  make build-preview    Build preview/dist (requires web/node_modules)"
	@echo "  make dev-relay        Run local Cloudflare relay on ws://127.0.0.1:8787"
	@echo "  make dev-web          Run local webacp.dev site on http://localhost:5280"
	@echo "  make dev-preview      Build and run local preview origin on http://127.0.0.1:5282"

check: check-rust check-speech check-relay check-clients check-web build-preview check-genui check-installers

fmt:
	cargo fmt --all -- --check

check-rust:
	cargo clippy --all-targets --locked -- -D warnings
	cargo test --locked

check-speech:
	cargo clippy -p webacp-speech --all-targets --locked -- -D warnings
	cargo test -p webacp-speech --locked

check-relay:
	cargo clippy -p webacp-relay --target wasm32-unknown-unknown --locked -- -D warnings
	cargo test -p webacp-relay --locked

check-clients:
	genui/node_modules/.bin/tsc -p clients/ts
	bun test clients/ts

check-web:
	cd web && npm run check && npm test && npm run build

check-genui:
	cd genui && bun run typecheck && bun test && bun run build examples/memory

check-installers:
	shellcheck -s sh scripts/install.sh tests/install/unix.sh tests/bench-history.sh
	sh tests/install/unix.sh

build-preview:
	node preview/build.mjs

dev-relay:
	cd crates/webacp-relay && npm run dev

dev-web:
	cd web && npm run dev

dev-preview:
	cd preview && node build.mjs --dev && ../web/node_modules/.bin/wrangler dev --local --port 5282 --ip 127.0.0.1
