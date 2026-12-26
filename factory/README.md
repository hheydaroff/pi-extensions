# factory

A resumable multi-agent pipeline on top of pi, herdr and git. You write a task with checkable acceptance; agents build and review it; **you** merge.

```
add/plan -> build (own worktree) -> verify (orchestrator runs it) -> review (fresh, read-only, per concern) -> judge (script) -> ship (draft PR) -> you merge
```

## Rules the code enforces
- "Done" is `scripts/verify.sh` exiting 0, run by the orchestrator in the worktree. A worker saying "all good" counts for nothing.
- Reviewers get the diff, the task and `verify.log`, never the worker's transcript. Findings need evidence (an exact quote the orchestrator can find in the diff, files or logs, or `cmd: ...`); unsupported findings are dropped and flagged. Review output is parsed as JSON only.
- Protected paths (`scripts/verify.sh`, `tests/run-all.sh`, `.githooks/`), a diff over its size budget, an unparsable reviewer, a failed rebase: all go to `needs_human`. Two rounds maximum; no silent retries.
- Ship pushes only `lane/<id>` (explicit refspec, never force, never a protected branch) and opens a **draft** PR on the repo's own remote (GitHub via `gh`, GitLab via `glab`, Bitbucket via `bb.sh`, Forgejo/Gitea/Codeberg push-only by default, see below). No remote: the branch stays local. It never merges.
- State lives in `<repo>/.factory/` (or `$FACTORY_DIR`); children are blocked from it and from `~/.pi/agent/factory-ledger.jsonl` by `PROTECTED_STATE`.

## Remote hosts
GitHub, Bitbucket, `gitlab.*` and `codeberg.org` are detected from the `origin` URL. Any other host is `unknown` (branch stays local, no PR tool is called) until you name its provider, one of `github`, `gitlab`, `bitbucket`, `forgejo`:
- env `FACTORY_HOSTS`, comma list `host=provider`: `FACTORY_HOSTS=git.homelab=forgejo`
- or per repo: `git config factory.provider forgejo`
The override wins over URL detection. Forgejo/Gitea/Codeberg is **push-only by default**: ship pushes `lane/<id>`, writes the PR body file and prints a compare link `https://<host>/<owner>/<repo>/compare/<base>...<branch>` (host only, no ssh port) plus the body path; you open the PR by hand and paste the body. Why: `tea` cannot sign with a hardware-key (YubiKey `sk`) SSH key, and factory stores no token. Opt in to `tea` with `FACTORY_FORGEJO_TEA=1` (needs `tea` on PATH and `tea login add` for the host; no draft flag, so the title gets a `Draft: ` prefix).

## Profiles (`factory/profiles/*.json`)
`code` (worktree, verify, up to 5 reviewers, draft PR) · `research` (one scout per angle, synthesizer, citation check, fact-checker + gap-finder, writes a note) · `learning` (research + a quiz the note must answer). Anything one agent can do in one sitting is not a factory task.

## Commands
See `factory help`. Typical: `factory plan "<goal>"`, `factory plan-accept`, `factory run`, `factory show <id>`, `factory ship <id>`, `factory result <id> merged`, `factory report`.
`factory run` is bounded (default 540 s) and safe to re-run; exit 0 settled, 3 a child waits on your approval, 124 time budget hit.

## Tests
`bash tests/factory/run.sh` (no LLM; real temp git repos plus a fake agent runner). `node factory/replay/run.mjs` runs planted-defect diffs through the real reviewers (about $1.60); run it after any change to a reviewer prompt or the judge.
