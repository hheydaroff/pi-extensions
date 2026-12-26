#!/usr/bin/env bash
# Unit tests for lane-guard (lane.ts decisions, spend.ts caps) against a real throwaway git repo + linked worktree.
set -euo pipefail
cd "$(dirname "$0")"
# tests must never write to the real approval ledger
export PI_APPROVAL_LEDGER="$(mktemp -t ledger.XXXXXX)"
npx --no-install esbuild ../../lane-guard/lane.ts --format=cjs --bundle --platform=node --outfile=lane.cjs --log-level=error
npx --no-install esbuild ../../lane-guard/spend.ts --format=cjs --bundle --platform=node --outfile=spend.cjs --log-level=error
perl -e 'alarm 60; exec @ARGV' node test.cjs
node report.test.mjs
node turn.test.mjs
bash bin.test.sh
rm -f lane.cjs spend.cjs
