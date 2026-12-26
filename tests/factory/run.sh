#!/usr/bin/env bash
# Factory core: judge, citation check, engine state machine with a real temp git repo and a fake agent runner. No LLM, no network.
cd "$(dirname "$0")/../.."
export PI_APPROVAL_LEDGER=$(mktemp) PI_MATRIX_APPROVAL_SOCK=/nonexistent/approvals.sock FACTORY_LEDGER=$(mktemp)
TMO=$(command -v tmo || echo "$HOME/.local/bin/tmo")
"$TMO" 100 node --test tests/factory/factory.test.mjs 2>&1 | tail -45
exit "${PIPESTATUS[0]}"
