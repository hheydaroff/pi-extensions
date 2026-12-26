# factory

A resumable multi-agent pipeline on top of pi, herdr and git. You write a task with checkable acceptance; agents build and review it; **you** merge.

```
add/plan -> build (own worktree) -> verify (orchestrator runs it) -> review (fresh, read-only, per concern) -> judge (script) -> ship (draft PR) -> you merge
```

## Rules the code enforces
- "Done" is `scripts/verify.sh` exiting 0, run by the orchestrator in the worktree. A worker saying "all good" counts for nothing.
- Reviewers get the diff, the task and `verify.log`, never the worker's transcript. Findings need evidence (an exact quote the orchestrator can find in the diff, files or logs, or `cmd: ...`); unsupported findings are dropped and flagged. Review output is parsed as JSON only.
- Protected paths (`scripts/verify.sh`, `tests/run-all.sh`, `.githooks/`), a diff over its size budget, an unparsable reviewer, a failed rebase: all go to `needs_human`. Two rounds maximum; no silent retries.
- Ship pushes only `lane/<id>` (explicit refspec, never force, never a protected branch) and opens a **draft** PR on the repo's own remote (GitHub via `gh`, GitLab via `glab`, Bitbucket via `bb.sh`). No remote: the branch stays local. It never merges.
- State lives in `<repo>/.factory/` (or `$FACTORY_DIR`); children are blocked from it and from `~/.pi/agent/factory-ledger.jsonl` by `PROTECTED_STATE`.

## Profiles (`factory/profiles/*.json`)
`code` (worktree, verify, up to 5 reviewers, draft PR) · `research` (one scout per angle, synthesizer, citation check, fact-checker + gap-finder, writes a note) · `learning` (research + a quiz the note must answer). Anything one agent can do in one sitting is not a factory task.

## Commands
See `factory help`. Typical: `factory plan "<goal>"`, `factory plan-accept`, `factory run`, `factory show <id>`, `factory ship <id>`, `factory result <id> merged`, `factory report`.
`factory run` is bounded (default 540 s) and safe to re-run; exit 0 settled, 3 a child waits on your approval, 124 time budget hit.

## Tests
`bash tests/factory/run.sh` (no LLM; real temp git repos plus a fake agent runner). `node factory/replay/run.mjs` runs planted-defect diffs through the real reviewers (about $1.60); run it after any change to a reviewer prompt or the judge.
