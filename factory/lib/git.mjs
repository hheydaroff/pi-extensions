import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function sh(cmd, args, { cwd, input, timeout = 120000, vars } = {}) {
	const r = spawnSync(cmd, args, { cwd, input, encoding: "utf8", timeout, env: { ...process.env, ...vars }, maxBuffer: 64 * 1024 * 1024 });
	return { code: r.status ?? (r.error ? 127 : 1), out: (r.stdout || "") + (r.stderr || ""), stdout: r.stdout || "" };
}
export const git = (cwd, ...args) => sh("git", args, { cwd });
export function mainTop(cwd) {
	const c = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
	if (c.code !== 0) return null;
	const gd = c.stdout.trim();
	return path.basename(gd) === ".git" ? path.dirname(gd) : gd;
}
export const PROTECTED_BRANCH = /^(main|master|develop|dev|trunk|staging|production|release\/.*|hotfix\/.*)$/;

export function createWorktree(top, id, base) {
	const wt = path.join(path.dirname(top), `${path.basename(top)}-wt-${id}`);
	const branch = `lane/${id}`;
	if (fs.existsSync(wt)) return { ok: false, error: `worktree exists: ${wt}` };
	const r = git(top, "worktree", "add", "-q", "-b", branch, wt, base);
	if (r.code !== 0) return { ok: false, error: r.out.trim() };
	const ex = git(wt, "rev-parse", "--git-path", "info/exclude").stdout.trim();
	const exPath = path.isAbsolute(ex) ? ex : path.join(wt, ex);
	fs.mkdirSync(path.dirname(exPath), { recursive: true });
	fs.appendFileSync(exPath, "\nTASK.md\nLANE.md\n.fr/\n");
	return { ok: true, wt, branch };
}
export function commitLeftovers(wt, msg) {
	const s = git(wt, "status", "--porcelain").stdout.trim();
	if (!s) return false;
	git(wt, "add", "-A");
	return git(wt, "-c", "user.name=factory", "-c", "user.email=factory@localhost", "commit", "-q", "-m", msg).code === 0;
}
export function diffInfo(wt, base) {
	const ns = git(wt, "diff", "--name-status", `${base}...HEAD`).stdout.trim().split("\n").filter(Boolean).map((l) => { const [s, ...p] = l.split("\t"); return { status: s[0], path: p[p.length - 1] }; });
	const nu = git(wt, "diff", "--numstat", `${base}...HEAD`).stdout.trim().split("\n").filter(Boolean);
	const lines = nu.reduce((n, l) => { const [a, d] = l.split("\t"); return n + (Number(a) || 0) + (Number(d) || 0); }, 0);
	const patch = git(wt, "diff", `${base}...HEAD`).stdout;
	return { files: ns, lines, patch };
}
export function removeWorktree(top, wt, branch, { deleteBranch = false } = {}) {
	git(top, "worktree", "remove", "--force", wt);
	if (deleteBranch) git(top, "branch", "-D", branch);
}
export function remoteInfo(top) {
	const u = git(top, "remote", "get-url", "origin");
	if (u.code !== 0) return { provider: "none" };
	const url = u.stdout.trim();
	let m = url.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
	if (m) return { provider: "github", owner: m[1], repo: m[2], url };
	m = url.match(/bitbucket\.org[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
	if (m) return { provider: "bitbucket", owner: m[1], repo: m[2], url };
	m = url.match(/^(?:[a-z+]+:\/\/(?:[^@/]+@)?|[^@/\s]+@)gitlab\.[^/:\s]+(?::\d+)?[:/](.+?)\/([^/]+?)(?:\.git)?\/?$/);
	if (m) return { provider: "gitlab", owner: m[1], repo: m[2], url };
	return { provider: "unknown", url };
}
