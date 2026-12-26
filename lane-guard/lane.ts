/**
 * lane-guard/lane.ts — context-aware auto-approval for herdr-subagent children.
 *
 * Pure decisions, no pi imports, so they can be tested without a session. security.ts calls
 * `autoDecision()` after an ask rule matched. A decision here can only REMOVE a prompt for a
 * command that is provably inside the child's own lane (worktree + own branch) or that only reads
 * from a host the owner put on the reviewed allowlist. It never blocks, never loosens a hard rule
 * (zeroAccess / readOnly / noDelete / prohibit / boundary run before it), and any doubt means
 * `null` = ask the owner exactly as before.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

export interface LaneCtx {
	child: boolean;
	/** Root of the child's LINKED git worktree; null when not a linked worktree (then no lane tier). */
	worktree: string | null;
	branch: string | null;
	group: string;
	pane: string;
}

export interface AutoDecision {
	kind: "lane-rm" | "lane-push" | "net-allowlist";
	why: string;
	/** Ask-rule descriptions this decision may stand in for. A match on any other ask rule keeps the prompt. */
	covers: RegExp;
}

export const PROTECTED_BRANCHES = /^(main|master|develop|development|dev|trunk|staging|stage|production|prod|release([/-].*)?|hotfix([/-].*)?)$/i;

const git = (cwd: string, args: string[]): string | null => {
	try {
		return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return null;
	}
};

/** Who am I: child or parent, which spend group, which pane. No git calls. */
export function identity(env: NodeJS.ProcessEnv = process.env): { child: boolean; group: string; pane: string; role: string } {
	const child = !!env.HERDR_SUBAGENT;
	const pane = env.HERDR_PANE_ID || `pid${process.pid}`;
	const group = (child ? env.HERDR_SUBAGENT_GROUP : env.PI_SESSION_ID) || pane || "nogroup";
	return { child, group, pane, role: env.HERDR_SUBAGENT_ROLE || (child ? "unknown" : "parent") };
}

export function laneContext(cwd: string, env: NodeJS.ProcessEnv = process.env): LaneCtx {
	const { child, group, pane } = identity(env);
	let worktree: string | null = null;
	let branch: string | null = null;
	if (child) {
		const top = git(cwd, ["rev-parse", "--show-toplevel"]);
		const gitDir = git(cwd, ["rev-parse", "--absolute-git-dir"]);
		const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
		// Linked worktree = its git dir is not the common dir. A plain checkout is NOT a lane.
		if (top && gitDir && common && path.resolve(gitDir) !== path.resolve(common)) {
			try { worktree = fs.realpathSync(top); } catch { worktree = null; }
			branch = git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]) || null;
		}
	}
	return { child, worktree, branch, group, pane };
}

// ── tiny shell tokenizer: one simple command or nothing ─────────────────────────

const COMPOUND = /[;&`\n<>]|\$\(|\|\|/;
/** Split a single simple command into words, honouring '...' and "..." (no expansion). null = not simple. */
export function words(cmd: string): string[] | null {
	const s = cmd.trim();
	if (!s || COMPOUND.test(s) || s.includes("|")) return null;
	const out: string[] = [];
	let cur = "", q: string | null = null, has = false;
	for (const ch of s) {
		if (q) { if (ch === q) q = null; else cur += ch; continue; }
		if (ch === "'" || ch === '"') { q = ch; has = true; continue; }
		if (/\s/.test(ch)) { if (cur || has) out.push(cur); cur = ""; has = false; continue; }
		cur += ch;
	}
	if (q) return null;
	if (cur || has) out.push(cur);
	return out;
}

// ── rm inside own worktree ────────────────────────────────────────────────────

function realpathLoose(p: string): string {
	// realpath of the deepest existing ancestor + the not-yet-existing tail (a symlink must not leave the lane)
	let head = p, tail = "";
	for (;;) {
		try { return path.join(fs.realpathSync(head), tail); } catch { /* not there */ }
		const parent = path.dirname(head);
		if (parent === head) return p;
		tail = path.join(path.basename(head), tail);
		head = parent;
	}
}

export function rmInsideWorktree(cmd: string, cwd: string, lane: LaneCtx): AutoDecision | null {
	if (!lane.child || !lane.worktree) return null;
	const w = words(cmd);
	if (!w || w[0] !== "rm") return null;
	const paths: string[] = [];
	let dashdash = false;
	for (const a of w.slice(1)) {
		if (!dashdash && a === "--") { dashdash = true; continue; }
		if (!dashdash && a.startsWith("-")) { if (a.startsWith("--no-preserve-root")) return null; continue; }
		paths.push(a);
	}
	if (!paths.length) return null;
	const root = lane.worktree;
	for (const p of paths) {
		if (/[$~]/.test(p) || p.startsWith("~")) return null; // expansion we cannot see
		const abs = path.resolve(cwd, p);
		const real = realpathLoose(abs);
		const rel = path.relative(root, real);
		if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null; // outside, or the root itself
		const relAbs = path.relative(root, path.resolve(abs));
		if (!relAbs || relAbs.startsWith("..")) return null;
		if (rel.split(path.sep)[0] === ".git" || relAbs.split(path.sep)[0] === ".git") return null;
		if (rel.split(path.sep).includes(".git")) return null;
	}
	return { kind: "lane-rm", why: `delete inside own worktree ${root}`, covers: /^recursive delete/i };
}

// ── git push to own lane branch ───────────────────────────────────────────────

export function pushOwnBranch(cmd: string, lane: LaneCtx): AutoDecision | null {
	if (!lane.child || !lane.worktree || !lane.branch) return null;
	if (PROTECTED_BRANCHES.test(lane.branch)) return null;
	const w = words(cmd);
	if (!w || w[0] !== "git" || w[1] !== "push") return null;
	const pos: string[] = [];
	for (const a of w.slice(2)) {
		if (a === "-u" || a === "--set-upstream" || a === "-q" || a === "--quiet" || a === "-v" || a === "--verbose") continue;
		if (a.startsWith("-")) return null; // --force, --delete, --mirror, --all, --tags, ...: the owner decides
		pos.push(a);
	}
	if (pos.length > 2) return null;
	if (pos.length < 2) {
		// Bare or remote-only `git push`: safe only when git itself can push nothing but the current branch to its own name.
		if (pos.length === 1 && !/^[A-Za-z0-9._-]+$/.test(pos[0])) return null;
		const def = git(lane.worktree, ["config", "--get", "push.default"]) ?? "";
		const remotePush = git(lane.worktree, ["config", "--get-regexp", "^remote\\..*\\.push$"]) ?? "";
		const pushRemote = git(lane.worktree, ["config", "--get", `branch.${lane.branch}.pushRemote`]) ?? "";
		if (!["", "simple", "current"].includes(def.trim()) || remotePush.trim() || pushRemote.trim()) return null;
		return { kind: "lane-push", why: `bare push of own lane branch ${lane.branch}`, covers: /git push/i };
	}
	const [remote, spec] = pos;
	if (!/^[A-Za-z0-9._-]+$/.test(remote)) return null;
	if (spec !== undefined) {
		if (spec.startsWith("+") || spec.includes("*")) return null;
		const [src, dst, extra] = spec.split(":");
		if (extra !== undefined) return null;
		const d = dst ?? src;
		const srcOk = src === "HEAD" || src === lane.branch;
		const dstOk = d === lane.branch || (d === "HEAD" && src === "HEAD");
		if (!srcOk || !dstOk || !src || PROTECTED_BRANCHES.test(d)) return null;
	}
	return { kind: "lane-push", why: `push to own lane branch ${lane.branch}`, covers: /git push/i };
}

// ── curl/wget to reviewed hosts ───────────────────────────────────────────────

export interface AllowEntry { host: string; reason: string; added: string; review: string }
export const allowlistPath = () => process.env.PI_NETWORK_ALLOWLIST || path.join(os.homedir(), ".pi", "agent", "network-allowlist.json");

export function loadAllowlist(now = Date.now()): AllowEntry[] {
	try {
		const j = JSON.parse(fs.readFileSync(allowlistPath(), "utf8"));
		return (Array.isArray(j.hosts) ? j.hosts : []).filter(
			(e: AllowEntry) => e && typeof e.host === "string" && e.review && Date.parse(e.review) > now, // expired review = ask again
		);
	} catch {
		return [];
	}
}

const SAFE_FILTERS = new Set(["head", "tail", "jq", "grep", "wc", "sort", "uniq", "cut", "tr"]);
const BAD_CURL_FLAG = /^(-[A-Za-z]*[dFTKuEbcxoO][A-Za-z]*|--(data.*|form.*|upload-file|json|user|proxy.*|cookie.*|cert.*|netrc.*|config|output.*|remote-name.*|unix-socket|request-target))$/;

export function networkAllowlisted(cmd: string, list: AllowEntry[] = loadAllowlist()): AutoDecision | null {
	if (!list.length) return null;
	const s = cmd.trim();
	if (/[;&`\n<>]|\$\(|\|\|/.test(s)) return null;
	const segs = s.split("|").map((x) => x.trim());
	if (segs.slice(1).some((x) => !SAFE_FILTERS.has(x.split(/\s+/)[0]))) return null;
	const w = words(segs[0]);
	if (!w || (w[0] !== "curl" && w[0] !== "wget")) return null;
	const hosts = new Set<string>();
	for (let i = 1; i < w.length; i++) {
		const a = w[i];
		if (a === "-X" || a === "--request") { if (!/^(GET|HEAD)$/i.test(w[i + 1] ?? "")) return null; i++; continue; }
		if (a === "-H" || a === "--header") {
			if (/auth|cookie|token|key|secret/i.test(w[i + 1] ?? "")) return null;
			i++; continue;
		}
		if (a.startsWith("-")) { if (BAD_CURL_FLAG.test(a) || a.startsWith("--post")) return null; continue; }
		if (a.startsWith("@")) return null;
		if (/^\d+$/.test(a)) continue; // numeric flag value (--max-time 10)
		const m = /^https?:\/\/([^/:?#\s]+)(?::\d+)?(?:[/?#]|$)/i.exec(a);
		if (!m) return null; // any argument that is not a flag, a header value or a plain http(s) URL
		if (/[$`]/.test(a)) return null;
		hosts.add(m[1].toLowerCase());
	}
	if (!hosts.size) return null;
	const byHost = new Map(list.map((e) => [e.host.toLowerCase(), e]));
	for (const h of hosts) if (!byHost.has(h)) return null;
	return { kind: "net-allowlist", why: `read-only request to reviewed host(s): ${[...hosts].join(", ")}`, covers: /curl|wget/i };
}

/** The one entry point security.ts uses. `matched` = descriptions of every ask rule that fired. */
export function autoDecision(cmd: string, cwd: string, lane: LaneCtx, matched: string[]): AutoDecision | null {
	const d = rmInsideWorktree(cmd, cwd, lane) ?? pushOwnBranch(cmd, lane) ?? networkAllowlisted(cmd);
	if (!d) return null;
	// Every ask rule that fired must be one this decision is allowed to stand in for.
	return matched.length && matched.every((m) => d.covers.test(m)) ? d : null;
}
