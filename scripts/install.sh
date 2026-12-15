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
BIN_DIR="${WEBACP_BIN_DIR:-$HOME/.local/bin}"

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
case "$os/$arch" in
	Linux/x86_64 | Linux/amd64) target=x86_64-unknown-linux-musl ;;
	Linux/aarch64 | Linux/arm64) target=aarch64-unknown-linux-musl ;;
	Darwin/arm64) target=aarch64-apple-darwin ;;
	Darwin/x86_64) target=x86_64-apple-darwin ;;
	*) fail "there is no prebuilt webacp for $os/$arch" ;;
esac

command -v tar >/dev/null 2>&1 || fail "tar is required"
if command -v curl >/dev/null 2>&1; then
	fetch() { curl -fsSL "$1" -o "$2"; }
elif command -v wget >/dev/null 2>&1; then
	fetch() { wget -qO "$2" "$1"; }
else
	fail "curl or wget is required"
fi
if command -v sha256sum >/dev/null 2>&1; then
	sha256() { sha256sum "$1" | cut -d' ' -f1; }
else
	sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM
archive="webacp-$target.tar.gz"

say "Downloading webacp ($target)…"
fetch "$BASE/$archive" "$tmp/$archive" || fail "download failed: $BASE/$archive"
fetch "$BASE/$archive.sha256" "$tmp/$archive.sha256" || fail "download failed: $BASE/$archive.sha256"
expected=$(cut -d' ' -f1 <"$tmp/$archive.sha256")
[ "$expected" = "$(sha256 "$tmp/$archive")" ] || fail "the download does not match its checksum"

tar -xzf "$tmp/$archive" -C "$tmp"
mkdir -p "$BIN_DIR"
cp "$tmp/webacp" "$BIN_DIR/webacp.new"
chmod 755 "$BIN_DIR/webacp.new"
mv -f "$BIN_DIR/webacp.new" "$BIN_DIR/webacp"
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
	say "Next: run 'webacp pair <code>' with the code the web app shows you."
	exit 0
fi

set -- pair "$PAIR"
[ -n "$RELAY" ] && set -- "$@" --relay "$RELAY"
# This script arrives on stdin; the questions need the terminal.
if (exec </dev/tty) 2>/dev/null; then
	exec "$BIN_DIR/webacp" "$@" </dev/tty
fi
exec "$BIN_DIR/webacp" "$@"
