#!/bin/sh
# Exercise the real installer against a file:// archive and a recording CLI.
set -eu
installer=$(dirname "$0")/../../scripts/install.sh
root=$(mktemp -d /tmp/webacp-install.XXXXXXXX)
trap 'rm -rf "$root"' EXIT
bin="$root/app [1]/bin"
unit="$root/config/systemd/user/webacp.service"
plist="$root/home/Library/LaunchAgents/dev.webacp.up.plist"
mkdir -p "$root/dist" "$root/tmp" "$root/stubs" "$(dirname "$unit")" "$(dirname "$plist")"

cat >"$root/stubs/uname" <<'EOF'
#!/bin/sh
case "$1" in
	-s) echo Linux ;;
	-m) echo x86_64 ;;
esac
EOF
# macOS mktemp without a template can ignore TMPDIR.
cat >"$root/stubs/mktemp" <<'EOF'
#!/bin/sh
exec /usr/bin/mktemp -d "$TMPDIR/installer.XXXXXXXX"
EOF
cat >"$root/webacp" <<'EOF'
#!/bin/sh
echo "$*" >>"$TRACE"
# Optional speech setup may fail before service detection and pairing.
if [ "$1" = speech ]; then exit 7; fi
if [ "$1" = --version ]; then echo 'test'; fi
EOF
chmod +x "$root/stubs/uname" "$root/stubs/mktemp" "$root/webacp"
archive="$root/dist/webacp-x86_64-unknown-linux-musl.tar.gz"
tar -czf "$archive" -C "$root" webacp
if command -v sha256sum >/dev/null 2>&1; then
	sha256sum "$archive" >"$archive.sha256"
else
	shasum -a 256 "$archive" >"$archive.sha256"
fi

run_installer() {
	: >"$root/calls"
	env -i PATH="$root/stubs:/bin:/usr/bin:/sbin" HOME="$root/home" XDG_CONFIG_HOME="$root/config" \
		TMPDIR="$root/tmp" TRACE="$root/calls" WEBACP_DOWNLOAD_BASE="file://$root/dist" \
		WEBACP_BIN_DIR="$bin" WEBACP_PAIR="$1" WEBACP_RELAY="$2" sh "$installer"
}

check_calls() {
	printf '%s\n' --version 'speech auto' "$@" >"$root/expected"
	diff -u "$root/expected" "$root/calls"
}

run_installer K7QM-2XPD wss://relay.example
check_calls 'pair K7QM-2XPD --relay wss://relay.example'
test -z "$(ls -A "$root/tmp")" || { echo 'installer left temporary files after pairing' >&2; exit 1; }
echo 'PASS  no service, failed speech setup, custom relay and cleanup'

printf 'ExecStart="%s/webacp" up\n' "$bin" >"$unit"
run_installer K7QM-2XPD ''
check_calls 'service install' 'pair K7QM-2XPD'
printf 'ExecStart="%s/app 1/bin/webacp" up\n' "$root" >"$unit"
run_installer '' ''
check_calls
printf '<string>%s/webacp</string>\n' "$bin" >"$plist"
run_installer '' ''
check_calls 'service install'
echo 'PASS  literal service paths, a different installation and no pairing code'

printf 'previous version\n' >"$bin/webacp"
printf 'invalid\n' >"$archive.sha256"
if run_installer K7QM-2XPD '' >"$root/output" 2>&1; then
	echo 'expected a checksum failure' >&2
	exit 1
fi
grep -q 'does not match its checksum' "$root/output"
test "$(cat "$bin/webacp")" = 'previous version'
test ! -s "$root/calls"
test -z "$(ls -A "$root/tmp")"
echo 'PASS  a bad checksum leaves the previous installation untouched'
