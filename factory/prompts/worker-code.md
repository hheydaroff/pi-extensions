# Task {{id}}: {{title}}

## Objective
{{intent}}

## Acceptance (every item must be true when you finish)
{{acceptance}}

## Boundaries
- Size budget: {{size}} (at most {{max_files}} files and {{max_lines}} changed lines). If the work needs more, stop and say so in your report; do not sprawl.
- Likely files: {{files_hint}}
- Never edit: {{protected}}. Do not weaken, skip or delete existing tests; add new ones.
- You are in your own worktree on branch {{branch}}. Commit with clear messages on this branch. Do not push, merge, or switch branches.
- Read the repo's AGENTS.md first and follow it.

## How you are verified
- The orchestrator runs `{{verify}}` in this worktree after you finish; it must exit 0. Run it yourself first.
- After that, fresh-context reviewers ({{reviewers}}) read your diff. They never see this conversation, so the diff and tests must stand on their own.

## Effort
- Size S: work alone, no subagents. Size M: at most one scout subagent for reading. Size L: ask in your report whether the task should be split.
{{previous}}
## Final report (at most 400 words)
What changed, how you verified it (commands and results), open risks. Nothing else.
