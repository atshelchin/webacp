#!/bin/sh
# Compare the 4b4d4d1 snapshot with the working tree, without checking out
# another revision or writing to a real device's history.
set -eu
cd "$(dirname "$0")/.."
base=$(mktemp -d)
trap 'rm -rf "$base"' EXIT
git archive --format=tar 4b4d4d1 | tar -xf - -C "$base"
case ${1:-} in
--open|--save|--save-browser|--voice)
  [ -d genui/node_modules ] || { echo "Install the GenUI dependencies first" >&2; exit 1; }
  ln -s "$PWD/genui/node_modules" "$base/genui/node_modules"
  cp genui/tests/perf-open*.ts genui/tests/perf-save.ts genui/tests/perf-voice.ts genui/tests/browser-app.ts genui/tests/chat-browser-runner.ts genui/tests/views-browser.ts "$base/genui/tests/"
  expected=4
  if [ "$1" = --open ]; then expected=6; fi
  ;;
'')
  expected=5
  test_file=crates/webacp-cli/src/workspace/record/tests.rs
  {
    printf '\n#[test]\n'
    sed -n '/^fn conversation_list_scaling()/,/^}/p' "$test_file"
  } >> "$base/$test_file"
  cp genui/tests/perf-record.ts "$base/genui/tests/"
  export WEBACP_BENCH=1 CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
  # Cargo can otherwise reuse the baseline test executable when both
  # checkouts have the same package version and different source mtimes.
  target="${CARGO_TARGET_DIR:-$PWD/target/bench-history}"
  ;;
*) echo "Usage: $0 [--open|--save|--save-browser|--voice]" >&2; exit 2 ;;
esac
for tree in "$base" "$PWD"; do
  printf '\nTesting %s\n' "$tree"
  if [ "$tree" = "$base" ]; then variant=baseline; else variant=worktree; fi
  if [ "${1:-}" = --voice ]; then
    bun "$tree/genui/tests/perf-voice.ts" > "$base/$variant.log"
  elif [ "${1:-}" = --save-browser ]; then
    bun "$tree/genui/tests/perf-save.ts" --browser > "$base/$variant.log" || { cat "$base/$variant.log"; exit 1; }
  elif [ "${1:-}" = --save ]; then
    bun "$tree/genui/tests/perf-save.ts" > "$base/$variant.log"
  elif [ "${1:-}" = --open ]; then
    bun "$tree/genui/tests/perf-open.ts" > "$base/$variant.log"
    bun "$tree/genui/tests/perf-open-run.ts" >> "$base/$variant.log" || { cat "$base/$variant.log"; exit 1; }
  else
    (cd "$tree" && CARGO_TARGET_DIR="$target/$variant" cargo test --locked --release -p webacp-cli conversation_list_scaling -- --nocapture)
    node --experimental-strip-types web/tests/perf/turns.mjs "$tree" > "$base/$variant.log"
    bun "$tree/genui/tests/perf-record.ts" >> "$base/$variant.log"
  fi
  cat "$base/$variant.log"
  grep 'digest:' "$base/$variant.log" > "$base/$variant.sha"
  test "$(wc -l < "$base/$variant.sha")" -eq "$expected"
done
diff -u "$base/baseline.sha" "$base/worktree.sha"
