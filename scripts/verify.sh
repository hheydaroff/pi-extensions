#!/usr/bin/env bash
# Fail-closed verify gate: exit 0 only if every check ran and passed. The factory runs this in the lane worktree; never the worker's word.
set -uo pipefail
cd "$(dirname "$0")/.."
fail() { echo "VERIFY FAIL: $*" >&2; exit 1; }
command -v node >/dev/null || fail "node not found"
# time limit: tmo (process-group kill), else timeout/gtimeout, else none (warned). Never a reason to skip the tests.
TMO=$(command -v tmo || true); [ -x "$TMO" ] || TMO="$HOME/.local/bin/tmo"
if [ ! -x "$TMO" ]; then
  T=$(command -v timeout || command -v gtimeout || true)
  if [ -n "$T" ]; then TMO="$T"; else echo "WARN: no tmo/timeout/gtimeout; running without a time limit" >&2; TMO=nolimit; fi
fi
[ -f tests/run-all.sh ] || fail "tests/run-all.sh missing"
echo "== syntax (.mjs)"
n=0
while IFS= read -r f; do node --check "$f" || fail "syntax error in $f"; n=$((n + 1)); done < <(git ls-files '*.mjs')
[ "$n" -gt 0 ] || fail "no .mjs files found"
echo "checked $n files"
echo "== tests"
if [ "$TMO" = nolimit ]; then bash tests/run-all.sh; else "$TMO" 600 bash tests/run-all.sh; fi || fail "tests failed or timed out"
echo "VERIFY OK"
