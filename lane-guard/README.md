# lane-guard

Context-aware approvals and spend caps for herdr-subagent children, used by `security.ts`.

- `lane.ts`: auto-approves only what is provably inside a child's lane (rm inside its linked worktree, push of its own non-protected branch) or a read-only request to a host on `~/.pi/agent/network-allowlist.json`. Anything doubtful returns null and asks the owner as before.
- `spend.ts`: per-child and per-session caps (`~/.pi/agent/spend-caps.json`, defaults $10 / $50, extend +$5 / +$25). State in `~/.local/state/herdr-subagent/spend/<parent session>/`.
- `approval-report.mjs`: weekly retro over `~/.pi/agent/approval-ledger.jsonl`; `promote` / `demote` edit the allowlist (owner only, refused in a child); `push [--days 7]` sends a digest of at most 1500 chars (counts, rule names, hosts; no commands or paths) to the phone through the pi-matrix approval socket (`PI_MATRIX_APPROVAL_SOCK`). Exit 0 ok, 1 bridge error, 3 no bridge, 4 no ack within 5 s.
  - `push --via <ssh-host>` (or env `PI_MATRIX_VIA`), e.g. `approval-report push --via rhomelab`: relays the same digest through ssh to a bridge on another machine (socat, else `nc -U`, to `$HOME/.config/pi-matrix/approvals.sock`; override with `PI_MATRIX_REMOTE_SOCK`). ssh stays interactive, so a YubiKey key costs one PIN/touch per push. Ack wait 90 s (`PI_PUSH_ACK_MS`). Exit 3 also for ssh failure (255) or no socat/nc on the remote (127).
- Tests: `tests/lane-guard/run.sh` (units), `tests/security-boundary/child.cjs` (real security.ts as a child).

## Tools (lane-guard/bin, symlinked into ~/.local/bin)
- `tmo <secs> <cmd>`: timeout with process-tree kill, exit 124.
- `resource-lock acquire|release|status|run <name>`: exclusive named lock with TTL (browser, dev ports). `acquire` is governed by TTL and owner (`HERDR_PANE_ID`); `run` also frees on process death.
- `herdr-lane <name> "<prompt>"`: linked worktree `lane/<name>` plus a child, so the lane auto tier applies.
- `turn-watch.ts` (extension): notifies at 800 turns, then every 100 from 1000 (set `PI_TURN_WARN` / `PI_TURN_HARD`).
