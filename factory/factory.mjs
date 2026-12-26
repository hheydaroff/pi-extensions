#!/usr/bin/env node
// factory: resumable multi-agent pipeline (build -> verify -> review -> judge -> ship). See factory/README.md.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createEngine } from "./lib/engine.mjs";
import { exitCode, formatDoctor, runDoctor } from "./lib/doctor.mjs";
import { git, mainTop, sh } from "./lib/git.mjs";
import { parseReview } from "./lib/judge.mjs";
import { selectRunner } from "./lib/runner.mjs";
import { find, openStore, TERMINAL, validateTask } from "./lib/store.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const ENV = process["env"];

function loadProfiles() {
	const dir = path.join(HERE, "profiles"), out = {};
	for (const f of fs.readdirSync(dir)) if (f.endsWith(".json")) out[f.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
	return out;
}
function parseArgs(argv) {
	const o = { _: [], accept: [] };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--accept") o.accept.push(argv[++i]);
		else if (a.startsWith("--")) { const k = a.slice(2); const v = argv[i + 1] === undefined || argv[i + 1].startsWith("--") ? true : argv[++i]; o[k] = v; } else o._.push(a);
	}
	return o;
}
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const list = (s) => (s ? String(s).split(",").map((x) => x.trim()).filter(Boolean) : []);

export function context(o) {
	const cwd = o.repo ? path.resolve(o.repo) : process.cwd();
	const top = mainTop(cwd);
	const storeDir = ENV.FACTORY_DIR || (top ? path.join(top, ".factory") : null);
	if (!storeDir) throw new Error("not in a git repo; set FACTORY_DIR or pass --repo");
	const store = openStore(storeDir);
	const key = crypto.createHash("sha1").update(storeDir).digest("hex").slice(0, 8);
	const ledger = ENV.FACTORY_LEDGER || path.join(HOME, ".pi", "agent", "factory-ledger.jsonl");
	const profiles = loadProfiles();
	const { name: runnerName, runner } = selectRunner(profiles, ENV, storeDir);
	const engine = createEngine({ store, runner, profiles, top: top || cwd, promptsDir: path.join(HERE, "prompts"), workRoot: path.join("/tmp", "factory", key), ledger });
	return { top, store, engine, profiles, runner, runnerName, ledger };
}

const costKnown = (t) => t.costKnown || t.cost > 0;
const costText = (t) => (costKnown(t) ? `$${t.cost.toFixed(2)}` : "n/a");
const ICON = { ready: "·", building: "▶", reviewing: "🔍", ship_ready: "✅", needs_human: "🛑", shipped: "📦", done: "📦", abandoned: "✖" };
function statusText(data) {
	if (!data.tasks.length) return "no tasks. Add one: factory add --id x --title ... --intent ... --accept \"...\" (or factory plan \"<goal>\")";
	return data.tasks.map((t) => `${ICON[t.state] || "?"} ${t.id.padEnd(15)} ${t.state.padEnd(11)} ${t.profile.padEnd(8)} r${(t.round || 0) + 1} ${costText(t)}${t.passes ? " passes" : ""}${t.reason ? `  — ${t.reason}` : ""}${t.pr ? `  ${t.pr}` : ""}`).join("\n");
}

async function main(argv) {
	const o = parseArgs(argv), cmd = o._[0];
	if (!cmd || cmd === "help") return console.log(HELP), 0;
	if (cmd === "doctor") {
		const top = mainTop(o.repo ? path.resolve(o.repo) : process.cwd()) || (o.repo ? path.resolve(o.repo) : process.cwd());
		const { name, runner } = selectRunner(loadProfiles());
		const checks = runDoctor({ exec: sh, top, env: ENV, home: HOME, name, runner });
		console.log(o.json ? JSON.stringify(checks, null, 2) : formatDoctor(checks));
		return exitCode(checks);
	}
	const c = context(o);
	const { engine, store } = c;
	const mutating = ["add", "tick", "run", "ship", "retry", "abandon", "result", "plan-accept", "import"].includes(cmd) || (cmd === "plan");
	if (mutating && !store.lock()) { console.error("another factory command holds the lock (is `factory run` active?)"); return 1; }
	try {
		switch (cmd) {
			case "add": {
				let input;
				if (o.json) input = JSON.parse(o.json === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(o.json, "utf8"));
				else input = { id: o.id, title: o.title, intent: o.intent, profile: o.profile || "code", acceptance: o.accept, size: o.size || "M", files_hint: list(o.files), depends_on: list(o.depends), reviewers: list(o.reviewers), angles: o.angles ? String(o.angles).split("|").map((s) => s.trim()).filter(Boolean) : undefined, out: o.out };
				const r = engine.add(input);
				if (!r.ok) { console.error(r.errors.map((e) => `✖ ${e}`).join("\n")); return 2; }
				console.log(`added ${r.task.id} (${r.task.profile}, size ${r.task.size})`); return 0;
			}
			case "import": { const arr = JSON.parse(fs.readFileSync(o._[1] === "-" ? 0 : o._[1], "utf8")); let bad = 0; for (const t of arr) { const r = engine.add(t); if (!r.ok) { bad++; console.error(`✖ ${t.id}: ${r.errors.join("; ")}`); } else console.log(`added ${t.id}`); } return bad ? 2 : 0; }
			case "status": { const d = store.load(); console.log(o.json ? JSON.stringify(engine.summarize(d), null, 2) : statusText(d)); return 0; }
			case "show": {
				const t = find(store.load(), o._[1]); if (!t) { console.error("no such task"); return 1; }
				console.log(`${t.id} [${t.state}] ${t.title}\n${t.intent}\nacceptance:\n${t.acceptance.map((a) => `  - ${a}`).join("\n")}\n${t.worktree ? `worktree: ${t.worktree} (${t.branch})\n` : ""}${t.workDir ? `workdir: ${t.workDir}\n` : ""}${t.reason ? `reason: ${t.reason}\n` : ""}`);
				for (const [k, r] of Object.entries(t.reviews || {})) { console.log(`review ${k}: ${r.verdict ?? r.error ?? r.state}`); for (const f of r.findings || []) console.log(`   [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ""} ${f.claim}`); }
				if (t.judge?.dropped?.length) console.log(`dropped (unsupported): ${t.judge.dropped.map((d) => `${d.concern}: ${d.claim} (${d.why})`).join("; ")}`);
				if (t.judge?.flags?.length) console.log(`flags: ${t.judge.flags.join("; ")}`);
				console.log("history:\n" + (t.history || []).map((h) => `  ${h.ts.slice(11, 19)} ${h.msg}`).join("\n"));
				return 0;
			}
			case "tick": { const r = engine.tick(); console.log([...r.events, JSON.stringify(r.summary)].join("\n")); return 0; }
			case "run": {
				const max = Number(o.max) || 540, every = Number(o.interval) || 15, t0 = Date.now();
				let code = 124;
				for (;;) {
					const r = engine.tick();
					for (const e of r.events) console.log(e);
					const s = r.summary;
					if (s.blocked.length) { console.log(`BLOCKED, needs you:\n  ${s.blocked.join("\n  ")}`); code = 3; break; }
					if (!s.building.length && !s.reviewing.length && !s.ready.length) { console.log(`settled: ${JSON.stringify(s)}`); code = 0; break; }
					if (!s.building.length && !s.reviewing.length && s.ready.length) { const d = store.load(); if (!d.tasks.some((t) => t.state === "ready" && (t.depends_on || []).every((x) => find(d, x)?.passes))) { console.log(`settled (remaining tasks wait on dependencies that did not pass): ${JSON.stringify(s)}`); code = 0; break; } }
					if (Date.now() - t0 >= max * 1000) { console.log(`time budget reached; still running: ${JSON.stringify(s)}. Run again to continue.`); break; }
					sleep(every * 1000);
				}
				return code;
			}
			case "ship": { const r = engine.ship(o._[1], { noPush: !!o["no-push"], noPr: !!o["no-pr"], out: o.out }); console.log(r.ok ? JSON.stringify(r, null, 2) : `✖ ${r.error}`); return r.ok ? 0 : 1; }
			case "retry": { const r = engine.retry(o._[1], typeof o.note === "string" ? o.note : ""); console.log(r.ok && !r.error ? "restarted" : `✖ ${r.error}`); return r.ok && !r.error ? 0 : 1; }
			case "abandon": { const r = engine.abandon(o._[1], { removeWt: !!o["remove-worktree"] }); console.log(r.ok ? "abandoned" : `✖ ${r.error}`); return r.ok ? 0 : 1; }
			case "result": { const r = engine.humanResult(o._[1], o._[2]); console.log(r.ok ? "recorded" : `✖ ${r.error}`); return r.ok ? 0 : 1; }
			case "plan": return plan(c, o);
			case "plan-accept": { const p = path.join(store.dir, "proposal.json"); if (!fs.existsSync(p)) { console.error("no proposal; run factory plan first"); return 1; } let bad = 0; for (const t of JSON.parse(fs.readFileSync(p, "utf8"))) { const r = engine.add(t); if (!r.ok) { bad++; console.error(`✖ ${t.id}: ${r.errors.join("; ")}`); } else console.log(`added ${t.id}`); } if (!bad) fs.renameSync(p, `${p}.accepted`); return bad ? 2 : 0; }
			case "report": return report(c, o);
			case "hook": return hook(c, o);
			case "verify": { const t = find(store.load(), o._[1]); if (!t?.worktree) { console.error("no worktree for that task"); return 1; } const r = (await import("./lib/git.mjs")).sh("bash", ["-lc", c.profiles[t.profile].verify], { cwd: t.worktree, timeout: 900000 }); console.log(r.out.split("\n").slice(-30).join("\n")); return r.code; }
			default: console.error(`unknown command: ${cmd}\n${HELP}`); return 2;
		}
	} finally { if (mutating) store.unlock(); }
}

function plan(c, o) {
	const goal = o._.slice(1).join(" ");
	if (!goal) { console.error('usage: factory plan "<goal>"'); return 2; }
	const prompt = fs.readFileSync(path.join(HERE, "prompts", "planner.md"), "utf8").replace("{{goal}}", goal);
	const name = `fplan-${Date.now().toString(36).slice(-5)}`;
	const r = c.runner.spawn({ name, role: "scout", cwd: c.top, tools: "read,grep,find,ls", prompt });
	if (!r.ok) { console.error(`✖ spawn failed: ${r.error}`); return 1; }
	console.log(`planner ${name} running (read-only)...`);
	const t0 = Date.now();
	for (;;) {
		const s = c.runner.poll(name);
		if (s.state === "done") {
			c.runner.stop(name);
			const text = s.reply, a = text.indexOf("["), b = text.lastIndexOf("]");
			let arr; try { arr = JSON.parse(text.slice(a, b + 1)); } catch { console.error("✖ planner did not return a JSON array:\n" + text.slice(0, 500)); return 1; }
			const errs = arr.flatMap((t) => validateTask({ profile: "code", size: "M", ...t }, c.profiles).map((e) => `${t.id}: ${e}`));
			fs.writeFileSync(path.join(c.store.dir, "proposal.json"), JSON.stringify(arr.map((t) => ({ profile: "code", size: "M", ...t })), null, 2));
			console.log(arr.map((t) => `- ${t.id} [${t.size || "M"}] ${t.title}${(t.depends_on || []).length ? ` (after ${t.depends_on.join(", ")})` : ""}\n    ${(t.acceptance || []).join("\n    ")}`).join("\n"));
			if (errs.length) console.log(`\nproposal has problems (fix with factory add, or re-plan):\n${errs.map((e) => `✖ ${e}`).join("\n")}`);
			console.log("\nReview it, then: factory plan-accept   (or edit .factory/proposal.json first)");
			return errs.length ? 2 : 0;
		}
		if (s.state === "blocked") { console.error(`planner is waiting for your answer: inspect it with: ${c.runner.hint(name)}`); return 3; }
		if (s.state !== "working") { console.error(`✖ planner ${s.state}: ${s.reply || ""}`); return 1; }
		if (Date.now() - t0 > 540000) { console.error(`planner still running after 9 min; rerun later; inspect with: ${c.runner.hint(name)}`); return 124; }
		sleep(10000);
	}
}

function report(c, o) {
	if (!fs.existsSync(c.ledger)) { console.log("no factory ledger yet"); return 0; }
	const days = Number(o.days) || 30, since = Date.now() - days * 864e5;
	const rows = fs.readFileSync(c.ledger, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && r.type === "task" && Date.parse(r.ts) >= since);
	const fin = rows.filter((r) => ["draft_pr", "shipped_local", "done", "needs_human", "abandoned"].includes(r.outcome));
	const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
	const by = {}; for (const r of fin) by[r.outcome] = (by[r.outcome] || 0) + 1;
	const shipped = fin.filter((r) => ["draft_pr", "shipped_local", "done"].includes(r.outcome));
	const hr = rows.filter((r) => r.outcome === "human_result");
	const merged = hr.filter((r) => r.human_result === "merged").length;
	const known = (a) => a.filter((r) => typeof r.cost === "number").map((r) => r.cost);
	const cost = (a, k = 1) => (known(a).length ? `$${(k * med(known(a))).toFixed(2)}` : "n/a");
	console.log(`Factory report, last ${days} days: ${fin.length} finished task(s)\n  outcomes: ${JSON.stringify(by)}\n  median cost: ${cost(fin)} (shipped only: ${cost(shipped)}); suggested role cap = 3x = ${cost(shipped, 3)}\n  reworked (rounds>1): ${fin.filter((r) => r.rounds > 1).length}/${fin.length}\n  needs-human rate: ${fin.length ? Math.round(100 * (by.needs_human || 0) / fin.length) : 0}%\n  reviewer findings blocking/dropped: ${fin.reduce((n, r) => n + (r.findings_block || 0), 0)}/${fin.reduce((n, r) => n + (r.findings_dropped || 0), 0)}\n  your verdicts: ${hr.length} (merged ${merged}, other ${hr.length - merged})${hr.length ? `, merge rate ${Math.round(100 * merged / hr.length)}%` : ""}`);
	return 0;
}

function hook(c, o) {
	if (o._[1] !== "install") { console.error("usage: factory hook install"); return 2; }
	const dir = path.join(c.top, ".githooks");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "pre-push"), `#!/usr/bin/env bash\n# factory: lane branches may only be pushed when scripts/verify.sh passes. Runs once per push, not once per branch.\nlane=0\nwhile read -r lref lsha rref rsha; do\n  case "$rref" in refs/heads/lane/*) lane=1 ;; esac\ndone\n[ "$lane" = 1 ] || exit 0\necho "pre-push: running scripts/verify.sh (about 30 s)..." >&2\nbash "$(git rev-parse --show-toplevel)/scripts/verify.sh" >/dev/null 2>&1 || { echo "pre-push: scripts/verify.sh failed; lane push refused" >&2; exit 1; }\necho "pre-push: verify ok" >&2\nexit 0\n`, { mode: 0o755 });
	git(c.top, "config", "core.hooksPath", ".githooks");
	console.log("installed .githooks/pre-push and set core.hooksPath=.githooks (commit .githooks/ to share it)");
	return 0;
}

const HELP = `factory <command>
  plan "<goal>"            read-only planner proposes tasks (.factory/proposal.json); then: plan-accept
  add --id x --title T --intent I --accept A [--accept A2] [--profile code|research|learning] [--size S|M|L]
      [--files a,b] [--depends x,y] [--reviewers privacy,docs,test-quality] [--angles "a|b|c"] [--out path.md] | --json file
  status | show <id>       where everything is | details, findings, history
  run [--max 540] [--interval 15]   tick until settled, blocked (exit 3) or time budget (exit 124); safe to re-run
  tick                     one non-blocking pass
  ship <id> [--no-push] [--no-pr] [--out path.md]   code: rebase, re-verify, push lane branch, DRAFT PR; research: write the note
  retry <id> [--note "..."]   restart a needs_human task    abandon <id> [--remove-worktree]
  result <id> merged|closed|changes_requested   record your verdict (feeds report)
  report [--days 30]       outcomes, cost, rework and needs-human rates
  hook install             pre-push hook: lane/* pushes need scripts/verify.sh green
  doctor [--json]          preflight: git, chosen runner (FACTORY_RUNNER, profile "runner", default herdr), tools, verify.sh, hook, remote CLI; exit 1 if any FAIL
  Store: <repo>/.factory (or $FACTORY_DIR). Never merges; never pushes anything but lane/<id>.`;

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).then((c) => process.exit(c ?? 0), (e) => { console.error(`✖ ${e.message}`); process.exit(1); });
}
void parseReview; void TERMINAL;
