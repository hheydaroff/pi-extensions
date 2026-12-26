# lane-guard

Context-aware approvals and spend caps for herdr-subagent children, used by `security.ts`.

- `lane.ts`: auto-approves only what is provably inside a child's lane (rm inside its linked worktree, push of its own non-protected branch) or a read-only request to a host on `~/.pi/agent/network-allowlist.json`. Anything doubtful returns null and asks the owner as before.
- `spend.ts`: per-child and per-session caps (`~/.pi/agent/spend-caps.json`, defaults $10 / $50, extend +$5 / +$25). State in `~/.local/state/herdr-subagent/spend/<parent session>/`.
- `approval-report.mjs`: weekly retro over `~/.pi/agent/approval-ledger.jsonl`; `promote` / `demote` edit the allowlist (owner only, refused in a child).
- Tests: `tests/lane-guard/run.sh` (units), `tests/security-boundary/child.cjs` (real security.ts as a child).
