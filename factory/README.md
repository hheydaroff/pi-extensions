# factory

A resumable multi-agent pipeline on top of pi, an agent runner (herdr by default) and git. You write a task with checkable acceptance; agents build and review it; **you** merge.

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

## Runners
The engine talks to one runner interface (`spawn`, `poll`, `stop`, `cost`). Pick it with env `FACTORY_RUNNER`, else a `runner` key in a profile json (`"command"` or `{"name": "command", "command": "..."}`), else `herdr`. An unknown name lists the valid ones. `factory doctor` checks only the chosen runner's binaries.
- `herdr`: today's behaviour, needs `herdr-subagent` (and Herdr). Cost is read from the agent's session file.
- `command`: runs your own agent CLI as a detached background process, so it works in any terminal. Template from env `FACTORY_RUNNER_COMMAND` or profile `runner.command`. Placeholders `{name} {cwd} {role} {tools}` are shell-quoted; the prompt arrives on stdin; stdout is the reply. Exit 0 = done, anything else = failed. State lives in `$FACTORY_RUNNER_DIR` (default `~/.local/state/factory-runner`) in a per-store subdirectory (mode 0700; files 0600): `<name>.out`, `.err`, `.pid` (pid plus start time, checked before `stop` kills anything), `.exit`. `stop` kills the whole process group. Cost is unknown and shown as `n/a` (never 0, never summed). Inspect a running agent with `tail -f <dir>/<name>.out`. Example: `FACTORY_RUNNER=command FACTORY_RUNNER_COMMAND='claude -p --allowedTools {tools}' factory run`.
- **Warning:** the `command` runner has no read-only enforcement, no approval prompts and no spend cap. `{tools}` and `{role}` are only passed to your command; whether it honours them is up to it. Reviewers and the planner are not sandboxed. Use a throwaway checkout or a sandboxed agent.

Example (the agent must print only its final answer on stdout):
```
FACTORY_RUNNER=command FACTORY_RUNNER_COMMAND='cd {cwd} && claude -p --allowedTools {tools}' factory run
```
Caveat: only `herdr` has approval and spend guards. `factory doctor` warns about this for other runners; the `command` agent runs with whatever rights you give it. `{tools}` is empty when the factory does not restrict tools, and the `command` runner does not enforce read-only roles itself, so make the template do it.

## Tests
`bash tests/factory/run.sh` (no LLM; real temp git repos plus a fake agent runner). `node factory/replay/run.mjs` runs planted-defect diffs through the real reviewers (about $1.60); run it after any change to a reviewer prompt or the judge.
