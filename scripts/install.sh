#!/bin/sh
# webacp installer for Linux and macOS.
#
#   curl -fsSL "https://webacp.dev/install.sh?pair=<code>" | sh
#
# webacp.dev (or a self-hosted relay) serves this file with the values below
# filled in: the GitHub repository the binaries come from, the relay's
# address, and the pairing code from the web page. Without a code it only
# installs.
# Installs into ~/.local/bin; no sudo.
set -eu

REPO="${WEBACP_REPO:-__WEBACP_REPO__}"
RELAY="${WEBACP_RELAY:-__WEBACP_RELAY__}"
PAIR="${WEBACP_PAIR:-__WEBACP_PAIR__}"
HOME_DIR="${HOME:-}"
[ -n "$HOME_DIR" ] || { printf '%s\n' "webacp: HOME is not set" >&2; exit 1; }
BIN_DIR="${WEBACP_BIN_DIR:-$HOME_DIR/.local/bin}"

say() { printf '%s\n' "$*" >&2; }
fail() { say "webacp: $*"; exit 1; }

# Values the relay did not fill in.
case "$REPO" in __*) REPO="" ;; esac
case "$RELAY" in __*) RELAY="" ;; esac
case "$PAIR" in __*) PAIR="" ;; esac

if [ -n "${WEBACP_DOWNLOAD_BASE:-}" ]; then
	BASE="$WEBACP_DOWNLOAD_BASE"
elif [ -n "$REPO" ]; then
	BASE="https://github.com/$REPO/releases/latest/download"
else
	fail "this relay does not say where to download webacp from (GITHUB_REPO is not set)"
fi

os=$(uname -s)
arch=$(uname -m)
if [ "$os" = "Darwin" ] && [ "$arch" = "x86_64" ] && [ "$(sysctl -in sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then
	arch=arm64
fi
case "$os/$arch" in
	Linux/x86_64 | Linux/amd64) target=x86_64-unknown-linux-musl ;;
	Linux/aarch64 | Linux/arm64) target=aarch64-unknown-linux-musl ;;
	Darwin/arm64) target=aarch64-apple-darwin ;;
	Darwin/x86_64) target=x86_64-apple-darwin ;;
	*) fail "there is no prebuilt webacp for $os/$arch" ;;
esac

command -v tar >/dev/null 2>&1 || fail "tar is required"
if command -v curl >/dev/null 2>&1; then
	fetch() {
		case "$1" in
			https://*) curl -fsSL --proto '=https' --tlsv1.2 "$1" -o "$2" ;;
			*) curl -fsSL "$1" -o "$2" ;;
		esac
	}
elif command -v wget >/dev/null 2>&1; then
	fetch() {
		case "$1" in
			https://*) wget --https-only -qO "$2" "$1" ;;
			*) wget -qO "$2" "$1" ;;
		esac
	}
else
	fail "curl or wget is required"
fi
if command -v sha256sum >/dev/null 2>&1; then
	sha256() { sha256sum "$1" | awk '{print tolower($1)}'; }
elif command -v shasum >/dev/null 2>&1; then
	sha256() { shasum -a 256 "$1" | awk '{print tolower($1)}'; }
else
	fail "sha256sum or shasum is required"
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM
archive="webacp-$target.tar.gz"

say "Downloading webacp ($target)…"
fetch "$BASE/$archive" "$tmp/$archive" || fail "download failed: $BASE/$archive"
fetch "$BASE/$archive.sha256" "$tmp/$archive.sha256" || fail "download failed: $BASE/$archive.sha256"
expected=$(awk 'NR==1 { gsub(/\r/, "", $1); print tolower($1) }' <"$tmp/$archive.sha256")
case "$expected" in
	*[!0-9a-f]* | "") fail "the download does not match its checksum" ;;
esac
[ "${#expected}" -eq 64 ] || fail "the download does not match its checksum"
actual=$(sha256 "$tmp/$archive")
[ "$expected" = "$actual" ] || fail "the download does not match its checksum"

tar -xzf "$tmp/$archive" -C "$tmp"
mkdir -p "$BIN_DIR"
staged="$BIN_DIR/.webacp.new.$$"
trap 'rm -rf "$tmp" "$staged"' EXIT INT TERM
cp "$tmp/webacp" "$staged"
chmod 755 "$staged"
mv -f "$staged" "$BIN_DIR/webacp"
# A successful exec into 'pair' below skips the shell's EXIT trap.
rm -rf "$tmp"
trap - EXIT INT TERM
say "Installed $("$BIN_DIR/webacp" --version) to $BIN_DIR/webacp"
# Speech (recognition and voices) in this computer's language, downloaded in
# the background when webacp first runs (docs/DESIGN.md §18.6).
"$BIN_DIR/webacp" speech auto >/dev/null 2>&1 || true

# An update: restart the background service on the new version (only one
# that runs this very binary).
for unit in "$HOME/Library/LaunchAgents/dev.webacp.up.plist" "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/webacp.service"; do
	if [ -f "$unit" ] && grep -Fq "$BIN_DIR/webacp" "$unit"; then
		"$BIN_DIR/webacp" service install >/dev/null 2>&1 && say "Restarted the background service."
	fi
done

case ":$PATH:" in
	*":$BIN_DIR:"*) ;;
	*) say "Note: $BIN_DIR is not on your PATH. Add it with: export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac

if [ -z "$PAIR" ]; then
	say "Next: open https://webacp.dev/app (click Add a computer) or run 'webacp pair <code>'."
	exit 0
fi

set -- pair "$PAIR"
[ -n "$RELAY" ] && set -- "$@" --relay "$RELAY"
# This script arrives on stdin; the questions need the terminal.
if (exec </dev/tty) 2>/dev/null; then
	exec "$BIN_DIR/webacp" "$@" </dev/tty
fi
exec "$BIN_DIR/webacp" "$@"
