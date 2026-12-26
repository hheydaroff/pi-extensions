---
name: herdr-subagent
description: Delegate work to a separate pi agent running in a visible Herdr pane, via the herdr-subagent CLI. Use when the user asks for a subagent/worker/scout/reviewer to run in parallel or in isolation, or to do a long task while you continue. Requires running inside Herdr (HERDR_ENV=1).
---

# herdr-subagent

Spawns a full pi agent in its own pane inside a dedicated `subagents` tab (created on demand, closed when the last child stops; the user's focus never moves). You control it with bash.

```bash
herdr-subagent spawn [--name n] [--tools read,grep,find,ls] [--cwd dir] "<self-contained prompt>"   # --here: beside you instead of the subagents tab
herdr-subagent wait <name> [--timeout 1800]   # blocks, prints the child's last reply
herdr-subagent watch [name...] [--max 540]    # several children: returns when ANY stops working; one table out
herdr-subagent send <name> "<message>"        # idle: new turn; working: steers (arrives after current tool call)
herdr-subagent send <name> --follow-up "..."  # working: queued until the run finishes
herdr-subagent list | status <name> | result <name> | peek <name> | stop <name>
```

Rules:
- The child shares no context with you. Put everything it needs in the prompt (paths, goal, output format).
- Read-only investigation: `--tools read,grep,find,ls`. Implementation: omit `--tools`.
- A read-only child cannot write files. Do not tell it to write a report to `/tmp/...`; ask for the answer as its final message and collect it with `result <name>`.
- Put the safety rules in the FIRST prompt: "never delete recursively; write outputs into fresh directories". A child that runs a recursive delete stops at an approval dialog (exit 3) and stalls, and a later `send` that merely quotes the command is blocked by the same security rule (five children stalled this way in one session).
- Provider, model and thinking level are inherited automatically. Do not pass PI_* variables.
- Do not pipe `wait` output through anything that hides the exit code. Exit codes: 0 reply printed, 1 child failed/was interrupted (message on stderr), 3 BLOCKED, 124 timeout (child keeps running).
- Exit 3 = the child is stopped at a security/approval dialog. Run `peek <name>`, tell the user immediately what it wants to do and that they must answer in the `subagents` tab. Never answer it yourself and never `send` (refused: its Enter would approve the dialog). `wait` only reports BLOCKED after the dialog survived 12 s (pi's AI review can clear some by itself). Unanswered dialogs expire after about 30 s and the child continues with a denial, so `wait` again afterwards; the user can also approve with Enter in the child's pane.
- Prompts starting with `/`, `!` or `-` are prefixed with "Task: " so they can never run as pi commands or bash. A message that begins with `--` needs a `--` separator: `send <name> -- "--flag looking text"`.
- Children run in the folder you give (`--cwd`, default: yours). Unless that folder is already trusted in pi, the child starts with `--no-approve` (project-local `.pi` files are ignored) so no trust dialog can appear.
- Several `spawn` calls in a row are fine, but wait for each pane to start (the CLI does) rather than launching in the same instant.
Waiting (do this, not `sleep N; herdr-subagent list`):
- A foreground tool call dies at 900 s, and a long `wait` dies with it. Use `watch` with `--max` at least 60 s below the tool call's own `timeout` (it clamps to 840). A polling turn re-reads the whole conversation, so poll turns are the costliest way to wait: in one 5-day orchestrator session 187 poll turns were 28% of the bill.
- `watch` exits 0 = at least one child finished (read it with `result`), 3 = blocked (see the exit-3 rule), 124 = nothing finished within `--max` (call it again; do not narrate each round to the user).
- `quiet=Ns` is the time since the child's transcript last grew; `QUIET` appears after `--quiet` seconds (default 600). A long tool call looks quiet too, so `peek` before judging; never stop a child on `QUIET` alone, and not before its report file exists.
- Approvals for children: a child waits for the owner at an approval dialog instead of auto-denying (it shows as blocked; the owner gets the herdr toast and the phone prompt). Inside its own linked worktree a child may delete and push its own lane branch without asking; pushes to main/develop/release, deploys, sudo and anything outside the worktree always ask. After 3 denials in a row the child pauses until the owner says go on.
- Spend caps: $10 per child, $50 per parent session (`~/.pi/agent/spend-caps.json`). At 80% the owner is notified; at 100% the next tool call is held and the owner chooses extend or stop. On stop the child must write `HANDOFF-<name>.md` and end its turn; `result <name>` then returns the handoff note. A child cannot read or change caps, the ledger or the network allowlist.
- Stop children you are done with (`stop`). The transcript is kept; `result` still works afterwards.
- A child cannot spawn children.
- Never use `herdr pane send-text` or `send-keys` on a child; use `send`.

## Spawn defaults (every spawn)
- A safety preamble is prepended to every prompt (stay in cwd, `tmo` for anything that can hang, `resource-lock` for shared things, never retry a blocked command, handoff on spend cap, evidence-based final report). `--no-preamble` skips it.
- `--role scout|build|review|explore|...` labels the child in the approval ledger and spend files, so `approval-report` can suggest per-role caps after 5+ children per role.
- `tmo <secs> <cmd>`: hard timeout with process-tree kill (exit 124). Use it for osascript, network, browsers, servers.
- `resource-lock run <name> --ttl 900 -- <cmd>` (or `acquire` / `release` / `status`): one holder at a time for the browser, dev ports 3710/3711/5173; TTL expiry frees a crashed holder.
- `herdr-lane <name> "<prompt>" [--base main] [--role build]`: new worktree `<repo>-wt-<name>` on branch `lane/<name>` plus a child in it. The lane auto tier (delete inside the worktree, push the own branch) only works in such linked worktrees.

## Recipes (pick one; default is one agent)
| Recipe | Use when | Shape | Cap |
|---|---|---|---|
| Explore | N design options or approaches | 3-5 children, same BRIEF.md, one option each, cheap first pass, then refine 1-2 favourites. Brief must say the final medium and exclusions. | 5 |
| Scout | research or reading, no edits | 3-7 read-only children (`--tools read,grep,find,ls --role scout`), line caps on the report, one synthesiser (you) afterwards. Web research stays in the parent: children have no web tools. | 7 |
| Build | independent tasks with disjoint files | one `herdr-lane` per task, disjoint file ownership written in the brief, tests required, the lead commits and merges, hot files go to one lane at a time. Lanes under ~1.5 h; persist HANDOFF before a long run ends. | 3-6 |
| Review | before merge | fresh-context reviewer (ideally another model) returns verdict + evidence; a second pass verifies the findings. Reviewers never edit. | 2 |
Rules for all: poll with `watch --max`, never a sleep loop; "done" needs proof (command output, test result), not a claim; if two children need the same file, serialise them.
