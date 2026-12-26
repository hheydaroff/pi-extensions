#!/usr/bin/env bash
# Unit tests for aws-guard/classify.ts (bundled, no pi needed). Integration with the
# guard (prompt / block / audit) lives in tests/security-boundary/harness.cjs.
set -euo pipefail
cd "$(dirname "$0")"
# tests must never write to the real approval ledger
export PI_APPROVAL_LEDGER="$(mktemp -t ledger.XXXXXX)"
npx --no-install esbuild ../../aws-guard/classify.ts --format=cjs --bundle --platform=node --outfile=classify.cjs --log-level=warning
perl -e 'alarm 120; exec @ARGV' node test.cjs
