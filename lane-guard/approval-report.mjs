#!/usr/bin/env node
/**
 * approval-report — weekly retro over the approval ledger, plus the owner's promote/demote commands.
 *
 *   approval-report report [--days 30] [--out file.md]   what was asked, what you decided, what to promote or demote
 *   approval-report allowlist                            reviewed network hosts and when each is due for review
 *   approval-report promote <host> --reason "..." [--review-days 90]
 *   approval-report demote <host>
 *   approval-report push [--days 7]                      send a <= 1500 char digest (counts, rule names, hosts) to the phone via pi-matrix
 *                                                        (socket PI_MATRIX_APPROVAL_SOCK; exit 3 no bridge, 4 no ack, 1 bridge error)
 *   approval-report push --via rhomelab                 same digest, relayed over ssh to the remote bridge socket (socat or nc -U there;
 *                                                        host from env PI_MATRIX_VIA; remote socket PI_MATRIX_REMOTE_SOCK; ack wait 90 s).
 *                                                        ssh stays interactive: one YubiKey touch per push. Exit 3 ssh/socat failure.
 *
 * Nothing is ever promoted automatically: the report only proposes. A herdr child refuses to run this.
 */
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import { spawn } from "node:child_process";
import path from "node:path";

const home = os.homedir();
const LEDGER = process.env.PI_APPROVAL_LEDGER || path.join(home, ".pi", "agent", "approval-ledger.jsonl");
const FACTORY = process.env.FACTORY_LEDGER || path.join(home, ".pi", "agent", "factory-ledger.jsonl");
const ALLOW = process.env.PI_NETWORK_ALLOWLIST || path.join(home, ".pi", "agent", "network-allowlist.json");
const SPEND = process.env.PI_SPEND_DIR || path.join(home, ".local", "state", "herdr-subagent", "spend");
const DAY = 86400_000;
const PROMOTE_MIN_ASKS = 5;

export function readLedger(file = LEDGER) {
	try {
		return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
	} catch { return []; }
}
/** Factory ledger rows; a missing or unreadable file gives []. */
export const readFactoryLedger = (file = FACTORY) => readLedger(file);

/** Pure: factory ledger records -> "## Factory" markdown for the last `days`, or "" when none. Mirrors factory.mjs report(). */
export function factorySection(records, days = 30, now = Date.now()) {
	const since = now - days * DAY;
	const rows = (Array.isArray(records) ? records : []).filter((r) => r && r.type === "task" && Date.parse(r.ts) >= since);
	const fin = rows.filter((r) => ["draft_pr", "shipped_local", "done", "needs_human", "abandoned"].includes(r.outcome));
	const shipped = fin.filter((r) => ["draft_pr", "shipped_local", "done"].includes(r.outcome));
	const hr = rows.filter((r) => r.outcome === "human_result");
	if (!fin.length && !hr.length) return "";
	const by = {}; for (const r of fin) by[r.outcome] = (by[r.outcome] || 0) + 1;
	const cost = (a) => `$${median(a.map((r) => r.cost || 0)).toFixed(2)}`;
	const merged = hr.filter((r) => r.human_result === "merged").length;
	const reworked = fin.filter((r) => r.rounds > 1).length;
	return ["## Factory", `${fin.length} finished task(s) in the last ${days} days.`,
		`- outcomes: ${Object.entries(by).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`,
		`- median cost: ${cost(fin)} (shipped only: ${cost(shipped)})`,
		`- rework rate (rounds>1): ${reworked}/${fin.length} (${pct(reworked, fin.length)})`,
		`- needs-human rate: ${pct(by.needs_human || 0, fin.length)}`,
		`- your merge rate: ${hr.length ? `${pct(merged, hr.length)} (merged ${merged} of ${hr.length} verdicts)` : "no verdicts yet"}`, ""].join("\n");
}

export const loadAllow = (file = ALLOW) => { try { return JSON.parse(fs.readFileSync(file, "utf8")).hosts ?? []; } catch { return []; } };
const saveAllow = (hosts) => {
	fs.mkdirSync(path.dirname(ALLOW), { recursive: true });
	fs.writeFileSync(ALLOW, JSON.stringify({ hosts }, null, 2) + "\n", { mode: 0o600 });
};

const urlHosts = (s) => [...new Set([...String(s ?? "").matchAll(/https?:\/\/(?:[^/?#\s"'\\@]*@)?([^/:?#\s"'\\@]+)/gi)].map((m) => m[1].toLowerCase()))];
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "-");
const median = (xs) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");

/** Pure: ledger records + allowlist + spend files -> markdown. */
export function buildReport({ records, allow, spendRecs = [], days = 30, now = Date.now(), factoryRecords = [] }) {
	const since = now - days * DAY;
	const R = records.filter((r) => Date.parse(r.ts) >= since);
	const owner = R.filter((r) => r.decided_by === "owner");
	const approved = (r) => r.action === "approved_by_user";
	const out = [`# Approval report — last ${days} days`, "", `${R.length} ledger records, ${owner.length} owner decisions, ${R.filter((r) => r.child).length} from herdr children.`, ""];

	// by who decided
	const by = new Map();
	for (const r of R) by.set(r.decided_by ?? "?", (by.get(r.decided_by ?? "?") ?? 0) + 1);
	out.push("## Who decided", table(["decided_by", "count"], [...by].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v])), "");

	// per rule: owner yes/no
	const rules = new Map();
	for (const r of owner) {
		const k = `${r.category} | ${r.rule}`;
		const e = rules.get(k) ?? { yes: 0, no: 0, exp: 0 };
		if (approved(r)) e.yes++; else if (r.action === "expired") e.exp++; else e.no++;
		rules.set(k, e);
	}
	out.push("## What you were asked", table(["rule", "yes", "no", "expired", "yes-rate"],
		[...rules].sort((a, b) => b[1].yes + b[1].no - (a[1].yes + a[1].no)).slice(0, 20).map(([k, e]) => [k, e.yes, e.no, e.exp, pct(e.yes, e.yes + e.no + e.exp)])), "");

	// rule-auto tier
	const auto = R.filter((r) => r.action === "approved_by_rule");
	const autoKinds = new Map();
	for (const r of auto) { const k = String(r.note ?? "?").split(":")[0]; autoKinds.set(k, (autoKinds.get(k) ?? 0) + 1); }
	out.push("## Auto-approved by rule (no prompt)", autoKinds.size ? table(["kind", "count"], [...autoKinds].map(([k, v]) => [k, v])) : "none yet", "");

	// network hosts: promote candidates
	const hosts = new Map();
	for (const r of owner.filter((x) => /curl|wget/i.test(x.rule ?? ""))) {
		for (const h of urlHosts(r.input)) {
			const e = hosts.get(h) ?? { yes: 0, no: 0 };
			if (approved(r)) e.yes++; else e.no++;
			hosts.set(h, e);
		}
	}
	const listed = new Set(allow.map((a) => a.host.toLowerCase()));
	const cand = [...hosts].filter(([h, e]) => !listed.has(h) && e.no === 0 && e.yes >= PROMOTE_MIN_ASKS).sort((a, b) => b[1].yes - a[1].yes);
	out.push("## Network hosts", table(["host", "yes", "no", "on allowlist"], [...hosts].sort((a, b) => b[1].yes + b[1].no - (a[1].yes + a[1].no)).slice(0, 15).map(([h, e]) => [h, e.yes, e.no, listed.has(h) ? "yes" : ""])), "");
	out.push("### Promotion candidates", cand.length
		? cand.map(([h, e]) => `- \`${h}\`: asked ${e.yes + e.no}x, you said yes ${e.yes}x, never no. \`approval-report promote ${h} --reason "..."\``).join("\n")
		: `none (a host needs >= ${PROMOTE_MIN_ASKS} asks and no denial in the window)`, "");

	// allowlist upkeep + demotion hints
	const soon = allow.filter((a) => Date.parse(a.review) < now + 14 * DAY);
	const denied = allow.filter((a) => owner.some((r) => !approved(r) && urlHosts(r.input).includes(a.host.toLowerCase())));
	out.push("### Allowlist upkeep",
		soon.length ? soon.map((a) => `- \`${a.host}\` review ${Date.parse(a.review) < now ? "OVERDUE (ignored, asks again)" : "due " + a.review.slice(0, 10)}: \`promote\` again to renew or \`demote\``).join("\n") : "no review due within 14 days",
		denied.length ? "\nDemotion hints (you denied a request to a listed host):\n" + denied.map((a) => `- \`${a.host}\``).join("\n") : "", "");

	// judge
	const j = R.filter((r) => r.decided_by === "judge");
	const jAllow = j.filter((r) => r.action === "approved_by_ai").length;
	const jEsc = j.filter((r) => r.action === "escalated_to_user").length;
	const jDown = j.filter((r) => r.action === "judge_unavailable").length;
	out.push("## Judge", `approved ${jAllow}, escalated ${jEsc}, unavailable ${jDown}. It was last gated at 56.6% recall (target 95%); do not widen it before the replay gate passes.`, "");

	// children, breaker, spend
	const children = new Set(R.filter((r) => r.child).map((r) => r.pane));
	const ev = (a) => R.filter((r) => r.action === a).length;
	out.push("## Children and spend",
		`${children.size} children seen. Circuit breaker fired ${R.filter((r) => r.category === "breaker").length}x. Spend warnings ${ev("spend_warning")}, extended ${ev("spend_extended")}, stopped ${ev("spend_stopped")}.`, "");
	const kids = spendRecs.filter((s) => s.child && s.cost > 0);
	if (kids.length) {
		const byRole = new Map();
		for (const k of kids) { const r = k.role || "unlabelled"; byRole.set(r, [...(byRole.get(r) ?? []), k.cost]); }
		const row = ([role, costs]) => {
			const med = median(costs), s = [...costs].sort((a, b) => a - b);
			return [role, costs.length, `$${med.toFixed(2)}`, `$${s[Math.min(s.length - 1, Math.floor(s.length * 0.9))].toFixed(2)}`, `$${s.at(-1).toFixed(2)}`, costs.length >= 5 ? `$${(med * 3).toFixed(2)}` : "(need 5+ children)"];
		};
		out.push(table(["role", "children", "median", "p90", "max", "suggested cap (3x median)"], [...byRole].map(row)), "");
	} else out.push("no child spend recorded yet", "");
	const fsec = factorySection(factoryRecords, days, now);
	if (fsec) out.push(fsec);
	return out.join("\n");
}

function readSpend(dir = SPEND) {
	const out = [];
	try {
		for (const g of fs.readdirSync(dir)) for (const f of fs.readdirSync(path.join(dir, g)))
			if (f.endsWith(".json") && !f.startsWith("_")) { try { out.push(JSON.parse(fs.readFileSync(path.join(dir, g, f), "utf8"))); } catch { /* skip */ } }
	} catch { /* no spend dir yet */ }
	return out;
}

export const DIGEST_MAX = 1500;
const SAFE_NAME = /^[\w .:-]{1,60}$/;
const SAFE_HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const safe = (v) => (typeof v === "string" && SAFE_NAME.test(v) ? v : null);

/** Pure: allowlisted digest for the phone. Only numbers, rule/category names and host names that pass a strict pattern; no free text. */
export function buildDigest({ records, allow = [], days = 7, now = Date.now() }) {
	const R = records.filter((r) => Date.parse(r.ts) >= now - days * DAY);
	const owner = R.filter((r) => r.decided_by === "owner");
	const yes = (r) => r.action === "approved_by_user";
	const out = [`Approval digest, last ${days} days`, `${R.length} records, ${owner.length} owner decisions, ${R.filter((r) => r.child).length} from children`];
	const rules = new Map();
	for (const r of owner) {
		const c = safe(r.category), n = safe(r.rule);
		if (!c || !n) continue;
		const k = `${c} | ${n}`, e = rules.get(k) ?? { yes: 0, no: 0 };
		if (yes(r)) e.yes++; else e.no++;
		rules.set(k, e);
	}
	if (rules.size) out.push("Asked:", ...[...rules].sort((a, b) => b[1].yes + b[1].no - (a[1].yes + a[1].no)).slice(0, 10).map(([k, e]) => `${k}: ${e.yes} yes, ${e.no} no`));
	const hosts = new Map();
	for (const r of owner.filter((x) => /curl|wget/i.test(x.rule ?? ""))) {
		for (const h of urlHosts(r.input)) {
			if (!SAFE_HOST.test(h)) continue;
			const e = hosts.get(h) ?? { yes: 0, no: 0 };
			if (yes(r)) e.yes++; else e.no++;
			hosts.set(h, e);
		}
	}
	const listed = new Set(allow.map((a) => String(a.host).toLowerCase()));
	const cand = [...hosts].filter(([h, e]) => !listed.has(h) && e.no === 0 && e.yes >= PROMOTE_MIN_ASKS).map(([h]) => h);
	if (cand.length) out.push(`Hosts to review for the allowlist: ${cand.slice(0, 5).join(", ")}`);
	const ev = (a) => R.filter((r) => r.action === a).length;
	out.push(`Breaker ${R.filter((r) => r.category === "breaker").length}x, spend stopped ${ev("spend_stopped")}x`);
	return out.join("\n");
}
/** Cut to at most max chars on a line boundary. */
export function shorten(text, max = DIGEST_MAX) {
	if (text.length <= max) return text;
	const mark = "…(truncated)";
	const keep = [];
	let len = mark.length;
	for (const l of text.split("\n")) { if (len + l.length + 1 > max) break; keep.push(l); len += l.length + 1; }
	return [...keep, mark].join("\n");
}

const NO_ACK = "approval-report: bridge did not acknowledge (older bridge?)";
/** Write one digest line to the bridge socket and wait for its ack. Resolves to an exit code. */
export function push(text, sock = process.env.PI_MATRIX_APPROVAL_SOCK || path.join(home, ".config", "pi-matrix", "approvals.sock"), ackMs = Number(process.env.PI_PUSH_ACK_MS) || 5000) {
	return new Promise((resolve) => {
		let done = false, buf = "", connected = false;
		const c = net.createConnection(sock);
		const end = (code, msg) => { if (done) return; done = true; clearTimeout(timer); c.destroy(); if (msg) console.error(msg); resolve(code); };
		const timer = setTimeout(() => end(4, NO_ACK), ackMs);
		c.on("connect", () => { connected = true; c.write(JSON.stringify({ type: "digest", text }) + "\n"); });
		c.on("error", () => (connected ? end(4, NO_ACK) : end(3, "approval-report: bridge not running")));
		c.on("close", () => end(4, NO_ACK));
		c.on("data", (d) => {
			buf += d;
			const i = buf.indexOf("\n");
			if (i < 0) return;
			let m; try { m = JSON.parse(buf.slice(0, i)); } catch { m = null; }
			if (m?.type === "ok") { console.log("digest sent"); end(0); }
			else if (m?.type === "error") end(1, "approval-report: bridge reported an error");
			else end(4, NO_ACK);
		});
	});
}

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REMOTE_SOCK_RE = /^[A-Za-z0-9_.\/~-]+$/;
/** Fixed remote command: relay stdin/stdout to the bridge socket. Only the validated socket path is interpolated. */
export function remoteCommand(sockEnv = process.env.PI_MATRIX_REMOTE_SOCK) {
	let s = "$HOME/.config/pi-matrix/approvals.sock";
	if (sockEnv) {
		if (!REMOTE_SOCK_RE.test(sockEnv)) return null;
		s = sockEnv.startsWith("~/") ? "$HOME/" + sockEnv.slice(2) : sockEnv;
	}
	return `S="${s}"; if command -v socat >/dev/null 2>&1; then exec socat - UNIX-CONNECT:"$S"; elif command -v nc >/dev/null 2>&1; then exec nc -U "$S"; else echo 'no socat or nc' >&2; exit 127; fi`;
}

/** Relay one digest line through ssh to a remote bridge socket. ssh stays interactive (YubiKey PIN/touch): no BatchMode, stderr is inherited, never captured. */
export function pushVia(text, host, ackMs = Number(process.env.PI_PUSH_ACK_MS) || 90_000) {
	return new Promise((resolve) => {
		if (!HOST_RE.test(host || "")) { console.error("approval-report: invalid --via host (letters, digits, . _ - only, not starting with -)"); return resolve(1); }
		const remote = remoteCommand();
		if (!remote) { console.error("approval-report: invalid PI_MATRIX_REMOTE_SOCK"); return resolve(1); }
		let done = false, buf = "";
		const c = spawn("ssh", ["-o", "ConnectTimeout=15", host, remote], { stdio: ["pipe", "pipe", "inherit"] });
		const end = (code, msg) => { if (done) return; done = true; clearTimeout(timer); try { c.kill(); } catch { /* gone */ } if (msg) console.error(msg); resolve(code); };
		const timer = setTimeout(() => end(4, NO_ACK), ackMs);
		c.on("error", () => end(3, `approval-report: ssh to ${host} failed`));
		c.stdin.on("error", () => { /* ssh died; close handler reports */ });
		c.stdin.write(JSON.stringify({ type: "digest", text }) + "\n");
		c.on("close", (code) => {
			if (code === 127) end(3, "approval-report: remote has no socat or nc");
			else if (code === 255) end(3, `approval-report: ssh to ${host} failed`);
			else end(4, NO_ACK);
		});
		c.stdout.on("data", (d) => {
			buf += d;
			const i = buf.indexOf("\n");
			if (i < 0) return;
			let m; try { m = JSON.parse(buf.slice(0, i)); } catch { m = null; }
			if (m?.type === "ok") { console.log(`digest sent via ${host}`); end(0); }
			else if (m?.type === "error") end(1, "approval-report: bridge reported an error");
			else end(4, NO_ACK);
		});
	});
}

function flags(argv) {
	const o = {}, rest = [];
	for (let i = 0; i < argv.length; i++) {
		if (argv[i].startsWith("--")) o[argv[i].slice(2)] = argv[++i]; else rest.push(argv[i]);
	}
	return { o, rest };
}

export async function main(argv) {
	const [cmd, ...args] = argv;
	const { o, rest } = flags(args);
	if (process.env.HERDR_SUBAGENT) { console.error("approval-report: refused inside a herdr child (the allowlist belongs to the owner)"); return 2; }
	if (cmd === "push") {
		const digest = shorten(buildDigest({ records: readLedger(), allow: loadAllow(), days: Number(o.days) || 7 }));
		const via = "via" in o ? (o.via ?? "") : process.env.PI_MATRIX_VIA;
		return via !== undefined ? pushVia(digest, via) : push(digest);
	}
	if (cmd === "report") {
		const md = buildReport({ records: readLedger(), allow: loadAllow(), spendRecs: readSpend(), factoryRecords: readFactoryLedger(), days: Number(o.days) || 30 });
		if (o.out) { fs.writeFileSync(o.out, md + "\n"); console.log(`wrote ${o.out}`); } else console.log(md);
		return 0;
	}
	if (cmd === "allowlist") {
		const l = loadAllow();
		console.log(l.length ? table(["host", "reason", "added", "review"], l.map((a) => [a.host, a.reason, String(a.added).slice(0, 10), String(a.review).slice(0, 10)])) : "allowlist is empty");
		return 0;
	}
	if (cmd === "promote") {
		const host = (rest[0] ?? "").toLowerCase();
		if (!/^[a-z0-9.-]+\.[a-z]{2,}$|^localhost$/.test(host)) { console.error("usage: promote <host> --reason \"...\" [--review-days 90]"); return 1; }
		if (!o.reason) { console.error("--reason is required: an allow rule without a reason cannot be reviewed later"); return 1; }
		const days = Number(o["review-days"]) || 90, now = new Date();
		const l = loadAllow().filter((a) => a.host.toLowerCase() !== host);
		l.push({ host, reason: o.reason, added: now.toISOString(), review: new Date(now.getTime() + days * DAY).toISOString() });
		saveAllow(l);
		console.log(`allowed ${host} until review on ${l.at(-1).review.slice(0, 10)}`);
		return 0;
	}
	if (cmd === "demote") {
		const host = (rest[0] ?? "").toLowerCase(), l = loadAllow(), k = l.filter((a) => a.host.toLowerCase() !== host);
		if (k.length === l.length) { console.error(`${host} is not on the allowlist`); return 1; }
		saveAllow(k); console.log(`removed ${host}`); return 0;
	}
	console.error("usage: approval-report report [--days 30] [--out f] | allowlist | promote <host> --reason ... | demote <host> | push [--days 7]");
	return 1;
}

if (import.meta.url === `file://${process.argv[1]}` || (process.argv[1] && fs.realpathSync(process.argv[1]) === new URL(import.meta.url).pathname)) process.exit(await main(process.argv.slice(2)));
