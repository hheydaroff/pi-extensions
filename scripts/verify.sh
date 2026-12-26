#!/usr/bin/env bash
# Fail-closed verify gate: exit 0 only if every check ran and passed. The factory runs this in the lane worktree; never the worker's word.
set -uo pipefail
cd "$(dirname "$0")/.."
fail() { echo "VERIFY FAIL: $*" >&2; exit 1; }
command -v node >/dev/null || fail "node not found"
TMO=$(command -v tmo || true); [ -x "$TMO" ] || TMO="$HOME/.local/bin/tmo"; [ -x "$TMO" ] || fail "tmo not found (lane-guard/bin/tmo)"
[ -f tests/run-all.sh ] || fail "tests/run-all.sh missing"
echo "== syntax (.mjs)"
n=0
while IFS= read -r f; do node --check "$f" || fail "syntax error in $f"; n=$((n + 1)); done < <(git ls-files '*.mjs')
[ "$n" -gt 0 ] || fail "no .mjs files found"
echo "checked $n files"
echo "== tests"
"$TMO" 600 bash tests/run-all.sh || fail "tests failed or timed out"
echo "VERIFY OK"
