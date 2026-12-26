#!/usr/bin/env bash
# Boundary-extraction regression test for security.ts.
#
# Bundles the real extension, drives it with a fake pi API against a fixture
# rules file (harness.cjs points at tests/security-boundary/fixture/rules.json),
# and asserts which commands would prompt for outside-workspace access.
# Nothing is executed; only the guard runs.
#
# Add a case to harness.cjs whenever the guard prompts for something that is
# not a path, or fails to prompt for something that is.
set -euo pipefail
cd "$(dirname "$0")"
# never talk to the owner's real phone bridge from a test
export PI_MATRIX_APPROVAL_SOCK=/nonexistent/approvals.sock

rm -rf node_modules sec-ext.cjs
cp -R stubs node_modules

npx --no-install esbuild ../../security.ts \
  --format=cjs --bundle --platform=node \
  --external:@sinclair/typebox \
  --external:@earendil-works/pi-coding-agent \
  --external:@earendil-works/pi-ai \
  --outfile=sec-ext.cjs

# hard cap: a deadlocked fake-timer test must not hang the session (macOS has no `timeout`)
export PI_APPROVAL_LEDGER="$(mktemp -t ledger.XXXXXX)"
perl -e 'alarm 120; exec @ARGV' node harness.cjs

# herdr child behaviour: lane tier, no-fuse prompts, circuit breaker, spend caps, protected state
npx --no-install esbuild ../../lane-guard/spend.ts --format=cjs --bundle --platform=node --outfile=spend.cjs --log-level=error
perl -e 'alarm 120; exec @ARGV' node child.cjs
rm -f spend.cjs

# ledger: log-only, one valid JSON line per decision, no verdict change
n=$(wc -l < "$PI_APPROVAL_LEDGER" | tr -d ' ')
[[ "$n" -gt 0 ]] || { echo "LEDGER EMPTY"; exit 1; }
node -e '
const L=require("fs").readFileSync(process.env.PI_APPROVAL_LEDGER,"utf8").trim().split("\n").map(JSON.parse);
for(const r of L){for(const k of ["ts","category","rule","action","decided_by","cwd"]) if(r[k]===undefined){console.error("missing "+k,r);process.exit(1)}}
console.log("ledger ok: "+L.length+" records, decided_by="+[...new Set(L.map(r=>r.decided_by))].join(","));
'
rm -f "$PI_APPROVAL_LEDGER"
