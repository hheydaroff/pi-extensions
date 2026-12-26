// The factory engine: a resumable state machine. Every tick advances what can advance without blocking; nothing here waits on an agent.
// States: ready -> building -> reviewing -> ship_ready -> shipped|done ; any -> needs_human | abandoned
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkFile } from "./cite.mjs";
import { commitLeftovers, createWorktree, diffInfo, git, PROTECTED_BRANCH, remoteInfo, removeWorktree, sh } from "./git.mjs";
import { judge, parseReview } from "./judge.mjs";
import { depsMet, find, note, SIZES, TERMINAL, validateTask } from "./store.mjs";

const TAGS = { code: "cod", security: "sec", privacy: "pri", docs: "doc", "test-quality": "tst", "fact-checker": "fac", "gap-finder": "gap", quiz: "qui" };
const PATCH_MAX = 300_000;
/** CLI each provider needs to open a PR/MR (bitbucket goes through bb.sh, no PATH tool). */
const PR_TOOL = { github: "gh", gitlab: "glab", forgejo: "tea", bitbucket: null };
const TEA_BODY_MAX = 100_000;
/** Forgejo is push-only by default (tea cannot sign with a hardware key and no token is stored); FACTORY_FORGEJO_TEA=1 opts in to tea. */
const teaOptIn = () => process.env.FACTORY_FORGEJO_TEA === "1";
const prTool = (provider) => (provider === "forgejo" && !teaOptIn() ? null : PR_TOOL[provider]);
const compareLink = (r, base, branch) => (r.host ? `https://${r.host}/${r.owner}/${r.repo}/compare/${base}...${branch}` : null);
/** Open a draft PR/MR for the remote's provider. Returns the exec result, or null for an unsupported provider (never falls through to another host's helper). */
export function createReview(exec, remote, { title, bodyFile, base, branch, cwd }) {
	if (remote.provider === "github") return exec("gh", ["pr", "create", "--draft", "--base", base, "--head", branch, "--title", title, "--body-file", bodyFile], { cwd });
	if (remote.provider === "gitlab") return exec("glab", ["mr", "create", "--draft", "--target-branch", base, "--source-branch", branch, "--title", title, "--description-file", bodyFile, "--yes"], { cwd });
	if (remote.provider === "bitbucket") return exec("bash", [path.join(os.homedir(), ".agents/skills/pr-create/scripts/bb.sh"), "create", remote.owner, remote.repo, "--title", title, "--body-file", bodyFile, "--source", branch, "--dest", base, "--draft"], { cwd });
	if (remote.provider === "forgejo") return exec("tea", ["pr", "create", "--base", base, "--head", branch, "--title", `Draft: ${title}`, "--description", teaBody(bodyFile)], { cwd });
	return null;
}
function teaBody(bodyFile) {
	const b = fs.readFileSync(bodyFile, "utf8");
	return b.length > TEA_BODY_MAX ? `${b.slice(0, TEA_BODY_MAX)}\n\n[body truncated at ${TEA_BODY_MAX} characters; full text in ${bodyFile}]\n` : b;
}
export const render = (tpl, v) => tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => (v[k] ?? ""));
const bullets = (a) => (a || []).map((x) => `- ${x}`).join("\n");
const OWNER_CAP = 4000;
/** Append an owner note; keep the newest notes within OWNER_CAP chars in total. */
export function addOwnerNote(t, text) {
	const n = String(text || "").trim().slice(0, OWNER_CAP);
	if (!n) return;
	const notes = [...(t.ownerNotes || []), n];
	while (notes.length > 1 && notes.join("").length > OWNER_CAP) notes.shift();
	t.ownerNotes = notes;
}
const ownerBlock = (t) => (t.ownerNotes?.length ? `\n## Owner decisions (accepted scope, do not flag as scope creep)\n${bullets(t.ownerNotes)}\nEarlier owner decisions stay in force even if reviewers warn about scope: do not remove or undo that work. Real bugs inside it still need fixing.\n` : "");
const tail = (s, n = 40) => s.split("\n").slice(-n).join("\n");

export function createEngine({ store, runner, profiles, top, promptsDir, workRoot, ledger, now = () => new Date(), exec = sh, verifyRun }) {
	const P = (n) => fs.readFileSync(path.join(promptsDir, n), "utf8");
	const runDir = (t) => { const d = path.join(store.dir, "runs", t.id); fs.mkdirSync(d, { recursive: true, mode: 0o700 }); return d; };
	const workDir = (t) => { const d = path.join(workRoot, t.id); fs.mkdirSync(d, { recursive: true }); return d; };
	const agentName = (t, tag) => `f${t.id}-${tag}`;
	const prof = (t) => profiles[t.profile];
	const events = [];
	const log = (t, msg) => { note(t, msg, now()); events.push(`${t.id}: ${msg}`); };
	const record = (t, outcome, extra = {}) => {
		if (!ledger) return;
		try {
			const all = Object.values(t.reviews || {});
			const row = { ts: now().toISOString(), type: "task", task: t.id, profile: t.profile, repo: path.basename(top), outcome, rounds: (t.round || 0) + 1, verify_pass: !!t.verify?.pass, findings_block: (t.judge?.blocking || []).length, findings_dropped: (t.judge?.dropped || []).length, flags: t.judge?.flags || [], reviewers: Object.keys(t.reviews || {}), cost: t.costKnown || t.cost > 0 ? Math.round((t.cost || 0) * 1000) / 1000 : null, created: t.created, ...extra };
			void all;
			fs.mkdirSync(path.dirname(ledger), { recursive: true });
			fs.appendFileSync(ledger, `${JSON.stringify(row)}\n`, { mode: 0o600 });
		} catch { /* the ledger never changes a verdict */ }
	};
	const addCost = (t, name) => { const c = runner.cost(name); if (c != null) { t.cost = (t.cost || 0) + c; t.costKnown = true; } };

	// ---------- intake ----------
	function add(input) {
		const data = store.load();
		const t = { size: "M", depends_on: [], files_hint: [], ...input, state: "ready", round: 0, passes: false, cost: 0, created: now().toISOString(), history: [] };
		const errs = validateTask(t, profiles);
		if (find(data, t.id)) errs.push(`task ${t.id} already exists`);
		for (const d of t.depends_on) if (!find(data, d)) errs.push(`depends_on ${d}: no such task`);
		if (errs.length) return { ok: false, errors: errs };
		note(t, "added", now());
		data.tasks.push(t);
		store.save(data);
		return { ok: true, task: t };
	}

	// ---------- build ----------
	function startBuild(t, previous = "") {
		const p = prof(t);
		t.agents = [];
		t.state = "building";
		if (p.kind === "code") {
			if (!t.worktree) {
				const w = createWorktree(top, t.id, p.baseBranch);
				if (!w.ok) { t.state = "needs_human"; t.reason = `worktree: ${w.error}`; return log(t, t.reason); }
				t.worktree = w.wt; t.branch = w.branch;
				fs.writeFileSync(path.join(w.wt, "LANE.md"), `# Lane ${t.id}\nBranch ${w.branch}. Own only the files the task names. Commit here; never push or merge.\nShared resources: \`resource-lock run <name> -- <cmd>\`. Hangable commands: \`tmo <secs> <cmd>\`.\n`);
			}
			const budget = SIZES[t.size];
			const rev = reviewerPlan(t, null);
			const prev = previous || t.ownerNotes?.length ? render(P("rework.md"), { round: t.round, findings: previous || "(none: the owner restarted this task)", owner: ownerBlock(t) }) : "";
			const brief = render(P("worker-code.md"), { id: t.id, title: t.title, intent: t.intent, acceptance: bullets(t.acceptance), size: t.size, max_files: budget.files, max_lines: budget.lines, files_hint: (t.files_hint || []).join(", ") || "decide, keep it minimal", protected: p.protectedPaths.join(", "), branch: t.branch, verify: p.verify, reviewers: rev.join(", "), previous: prev });
			fs.writeFileSync(path.join(t.worktree, "TASK.md"), `${brief}\n`);
			const name = agentName(t, `b${t.round + 1}`);
			const r = runner.spawn({ name, role: "build", cwd: t.worktree, prompt: brief });
			if (!r.ok) { t.state = "needs_human"; t.reason = `spawn failed: ${r.error}`; return log(t, t.reason); }
			t.agents = [{ name, kind: "worker" }];
			return log(t, `round ${t.round + 1}: worker ${name} started in ${t.worktree}`);
		}
		// research / learning
		const wd = workDir(t);
		t.workDir = wd;
		if (previous && t.phase === "synth") return startSynth(t, previous);
		t.phase = "scouts";
		const angles = t.angles;
		t.agents = angles.map((angle, i) => {
			const out = path.join(wd, `angle-${i + 1}.md`);
			const name = agentName(t, `s${i + 1}`);
			const prompt = render(P("scout.md"), { n: i + 1, total: angles.length, id: t.id, title: t.title, intent: t.intent, angle, out });
			const r = runner.spawn({ name, role: "scout", cwd: wd, prompt });
			return { name, kind: "scout", out, ok: r.ok, error: r.error };
		});
		const bad = t.agents.find((a) => !a.ok);
		if (bad) { t.state = "needs_human"; t.reason = `spawn failed: ${bad.error}`; return log(t, t.reason); }
		log(t, `${angles.length} scouts started`);
	}
	function startSynth(t, previous = "") {
		const wd = t.workDir, p = prof(t);
		t.phase = "synth";
		t.noteOut = path.join(wd, "note.md");
		t.quizOut = p.quiz ? path.join(wd, "quiz.md") : null;
		const inputs = fs.readdirSync(wd).filter((f) => /^angle-\d+\.md$/.test(f)).map((f) => path.join(wd, f)).join(", ");
		const prev = previous ? render(P("rework.md"), { round: t.round, findings: previous }) : "";
		const prompt = render(P("synth.md"), { id: t.id, title: t.title, intent: t.intent, acceptance: bullets(t.acceptance), inputs, out: t.noteOut, date: now().toISOString().slice(0, 10), quiz: t.quizOut ? render(P("quiz.md"), { quizout: t.quizOut }) : "", previous: prev });
		const name = agentName(t, `y${t.round + 1}`);
		const r = runner.spawn({ name, role: "build", cwd: wd, prompt });
		if (!r.ok) { t.state = "needs_human"; t.reason = `spawn failed: ${r.error}`; return log(t, t.reason); }
		t.agents = [{ name, kind: "synth" }];
		log(t, `synthesizer ${name} started`);
	}

	function pollAgents(t) {
		let working = false, blocked = null, failed = null;
		for (const a of t.agents || []) {
			if (a.done) continue;
			const s = runner.poll(a.name);
			if (s.state === "working") working = true;
			else if (s.state === "blocked") { blocked = a; a.blocked = true; working = true; }
			else if (s.state === "done") { a.done = true; a.reply = s.reply; a.blocked = false; addCost(t, a.name); runner.stop(a.name); }
			else { failed = a; a.done = true; a.failed = true; a.reply = s.reply; }
		}
		return { working, blocked, failed };
	}

	function verifyCode(t) {
		const p = prof(t);
		commitLeftovers(t.worktree, `factory: uncommitted changes from ${t.id} worker`);
		const r = (verifyRun || ((wt, cmd) => { const x = sh("bash", ["-lc", cmd], { cwd: wt, timeout: 900000 }); return { pass: x.code === 0, log: x.out }; }))(t.worktree, p.verify);
		fs.writeFileSync(path.join(runDir(t), `round-${t.round + 1}-verify.log`), r.log);
		t.verify = { pass: r.pass, round: t.round + 1 };
		return r;
	}

	function advanceBuilding(t) {
		const p = prof(t), s = pollAgents(t);
		if (s.blocked) { t.reason = `${s.blocked.name} is waiting for your answer (approval dialog)`; return; }
		if (s.working) return;
		if (s.failed) {
			const dead = /is not running/.test(s.failed.reply || "") && !t.restarted;
			if (dead && p.kind === "code") { t.restarted = true; log(t, `agent ${s.failed.name} died; restarting the round once`); return startBuild(t, "The previous worker process died. Its committed work is in this worktree; check git log and continue."); }
			t.state = "needs_human"; t.reason = `agent ${s.failed.name} failed: ${(s.failed.reply || "").slice(0, 200)}`; return log(t, t.reason);
		}
		t.reason = "";
		if (p.kind === "code") {
			const said = (t.agents.at(-1)?.reply || "").replace(/\s+/g, " ").slice(0, 400);
			commitLeftovers(t.worktree, `factory: uncommitted changes from ${t.id} worker`);
			if (!diffInfo(t.worktree, p.baseBranch).files.length) {
				log(t, `worker made no changes (round ${t.round + 1})`);
				return decide(t, judge({ verify: { pass: false }, reviews: {}, required: [], round: t.round + 1, maxRounds: p.maxRounds }), `you made no changes, so nothing can be verified or reviewed. Your last words were: ${said || "(none)"}. Make the change, commit it, and report.`);
			}
			const v = verifyCode(t);
			log(t, `verify ${v.pass ? "passed" : "FAILED"} (round ${t.round + 1})`);
			if (!v.pass) return decide(t, judge({ verify: { pass: false }, reviews: {}, required: [], round: t.round + 1, maxRounds: p.maxRounds }), `verify failed. Last lines of the log:\n${tail(v.log)}`);
			return startReview(t);
		}
		if (t.phase === "scouts") {
			const missing = t.agents.filter((a) => !fs.existsSync(a.out));
			if (missing.length === t.agents.length) { t.state = "needs_human"; t.reason = "no scout wrote its findings file"; return log(t, t.reason); }
			if (missing.length) log(t, `${missing.length} scout(s) wrote nothing; continuing with the rest`);
			return startSynth(t);
		}
		// synth finished
		const c = checkFile(t.noteOut, { kind: t.profile });
		t.verify = { pass: c.pass, round: t.round + 1, stats: c.stats };
		fs.writeFileSync(path.join(runDir(t), `round-${t.round + 1}-verify.log`), c.pass ? "citation check passed\n" : c.problems.join("\n"));
		log(t, `citation check ${c.pass ? "passed" : "FAILED"}: ${JSON.stringify(c.stats)}`);
		if (!c.pass) return decide(t, judge({ verify: { pass: false }, reviews: {}, required: [], round: t.round + 1, maxRounds: p.maxRounds }), `citation check failed:\n${c.problems.join("\n")}`);
		startReview(t);
	}

	// ---------- review ----------
	function reviewerPlan(t, diff) {
		const p = prof(t), set = new Set([...p.reviewers.always, ...(t.reviewers || [])]);
		if (diff && p.kind === "code") {
			if (diff.files.some((f) => /\.md$/i.test(f.path) || /readme|agents\.md|skill\.md/i.test(f.path))) set.add("docs");
			if (diff.files.some((f) => /(^|\/)(tests?|__tests__)\//.test(f.path) || /\.(test|spec)\./.test(f.path))) set.add("test-quality");
			const added = diff.patch.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).join("\n");
			if (/\b(e-?mail|token|password|secret|personal|credential|ledger|session[_ ]?id|user[_ ]?(name|id))\b/i.test(added)) set.add("privacy");
		}
		return [...set].filter((c) => p.reviewers.available.includes(c));
	}
	function startReview(t) {
		const p = prof(t), cwd = p.kind === "code" ? t.worktree : t.workDir;
		const fr = path.join(cwd, ".fr");
		fs.rmSync(fr, { recursive: true, force: true });
		fs.mkdirSync(fr, { recursive: true });
		const taskMd = `# ${t.title}\n\n## Intent\n${t.intent}\n\n## Acceptance\n${bullets(t.acceptance)}\n${t.angles ? `\n## Angles\n${bullets(t.angles)}\n` : ""}${ownerBlock(t)}`;
		fs.writeFileSync(path.join(fr, "TASK.md"), taskMd);
		let inputs, diff = null;
		if (p.kind === "code") {
			diff = diffInfo(t.worktree, p.baseBranch);
			t.diff = { files: diff.files, lines: diff.lines };
			fs.writeFileSync(path.join(fr, "diff.patch"), diff.patch.slice(0, PATCH_MAX));
			fs.copyFileSync(path.join(runDir(t), `round-${t.round + 1}-verify.log`), path.join(fr, "verify.log"));
			inputs = "diff.patch (the change, three-dot diff against main), verify.log";
			t.corpus = [diff.patch.slice(0, PATCH_MAX), fs.readFileSync(path.join(fr, "verify.log"), "utf8"), ...diff.files.filter((f) => f.status !== "D").map((f) => { try { return fs.readFileSync(path.join(t.worktree, f.path), "utf8").slice(0, 200_000); } catch { return ""; } })];
		} else {
			fs.copyFileSync(t.noteOut, path.join(fr, "note.md"));
			inputs = "note.md (the note under review)";
			if (t.quizOut && fs.existsSync(t.quizOut)) { fs.writeFileSync(path.join(fr, "quiz.md"), fs.readFileSync(t.quizOut, "utf8").split("\n").filter((l) => !/^\s*(\*\*)?answer/i.test(l)).join("\n")); inputs += ", quiz.md (questions only)"; }
			t.corpus = [fs.readFileSync(t.noteOut, "utf8")];
		}
		t.inputs = inputs;
		t.reviews = {};
		for (const c of reviewerPlan(t, diff)) t.reviews[c] = { state: "queued" };
		t.state = "reviewing";
		log(t, `review round ${t.round + 1}: ${Object.keys(t.reviews).join(", ")}`);
		startQueuedReviews(t);
	}
	function startQueuedReviews(t) {
		const p = prof(t), cwd = p.kind === "code" ? t.worktree : t.workDir;
		let running = Object.values(t.reviews).filter((r) => r.state === "running").length;
		for (const [c, r] of Object.entries(t.reviews)) {
			if (r.state !== "queued" || running >= p.reviewCap) continue;
			const text = fs.readFileSync(path.join(promptsDir, "reviewers", `${c}.md`), "utf8");
			const prompt = render(P("review-wrapper.md"), { id: t.id, concern: c, concern_text: text.trim(), inputs: t.inputs });
			const name = agentName(t, `r${t.round + 1}${TAGS[c] || c.slice(0, 3)}`);
			const sp = runner.spawn({ name, role: "review", cwd, tools: c === "fact-checker" ? undefined : "read,grep,find,ls", prompt });
			if (!sp.ok) { r.state = "done"; r.ok = false; r.error = `spawn failed: ${sp.error}`; continue; }
			r.state = "running"; r.name = name; running++;
		}
	}
	function advanceReviewing(t) {
		const p = prof(t);
		let blocked = null;
		for (const [c, r] of Object.entries(t.reviews)) {
			if (r.state !== "running") continue;
			const s = runner.poll(r.name);
			if (s.state === "blocked") { blocked = r.name; continue; }
			if (s.state === "working") continue;
			addCost(t, r.name); runner.stop(r.name);
			r.state = "done";
			if (s.state !== "done") { r.ok = false; r.error = `reviewer ${c} ${s.state}: ${(s.reply || "").slice(0, 150)}`; continue; }
			Object.assign(r, parseReview(s.reply));
		}
		t.reason = blocked ? `${blocked} is waiting for your answer (approval dialog)` : "";
		startQueuedReviews(t);
		if (Object.values(t.reviews).some((r) => r.state !== "done")) return;
		const reviews = Object.fromEntries(Object.entries(t.reviews).map(([c, r]) => [c, { ok: r.ok, error: r.error, verdict: r.verdict, findings: r.findings || [] }]));
		const d = judge({ verify: t.verify, reviews, required: Object.keys(t.reviews), corpus: t.corpus || [], ownerNotes: t.ownerNotes || [], diff: t.diff || null, size: t.size, protectedPaths: p.protectedPaths, sizes: SIZES, round: t.round + 1, maxRounds: p.maxRounds, evidence: p.kind === "code" ? "found" : "present" });
		t.judge = d;
		const lines = d.blocking.map((f) => `- [${f.concern}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : ""}${f.claim} (evidence: ${f.evidence})`).join("\n");
		decide(t, d, lines);
	}

	function decide(t, d, feedback) {
		t.lastDecision = d;
		if (d.action === "ship") { t.passes = true; t.state = "ship_ready"; t.reason = ""; return log(t, `judge: ship_ready (${d.flags.length ? `flags: ${d.flags.join("; ")}` : "no flags"}${d.dropped.length ? `, ${d.dropped.length} unsupported finding(s) dropped` : ""})`); }
		if (d.action === "rework") { t.round += 1; log(t, `judge: rework (${d.reasons[0]}); starting round ${t.round + 1}`); return startBuild(t, feedback); }
		t.state = "needs_human"; t.reason = d.reasons[0];
		log(t, `judge: needs_human (${t.reason})`);
		record(t, "needs_human", { reason: t.reason });
	}

	// ---------- tick ----------
	function tick() {
		events.length = 0;
		const data = store.load();
		const cap = (n) => data.tasks.filter((t) => t.state === "building" && prof(t)?.kind === n).length;
		for (const t of data.tasks) {
			if (TERMINAL.has(t.state) || t.state === "needs_human" || t.state === "ship_ready") continue;
			if (t.state === "building") advanceBuilding(t);
			else if (t.state === "reviewing") advanceReviewing(t);
			else if (t.state === "ready" && depsMet(data, t) && cap(prof(t).kind) < prof(t).maxWorkers) startBuild(t);
		}
		store.save(data);
		return { events: [...events], summary: summarize(data) };
	}
	function summarize(data) {
		const by = (s) => data.tasks.filter((t) => t.state === s).map((t) => t.id);
		return { ready: by("ready"), building: by("building"), reviewing: by("reviewing"), ship_ready: by("ship_ready"), needs_human: by("needs_human"), done: data.tasks.filter((t) => ["shipped", "done"].includes(t.state)).map((t) => t.id), blocked: data.tasks.filter((t) => t.reason && /waiting for your answer/.test(t.reason)).map((t) => `${t.id}: ${t.reason}`) };
	}

	// ---------- ship ----------
	function ship(id, { noPush = false, noPr = false, out } = {}) {
		const data = store.load(), t = find(data, id);
		if (!t) return { ok: false, error: `no task ${id}` };
		if (t.state !== "ship_ready" || !t.passes) return { ok: false, error: `task ${id} is ${t.state}; only ship_ready tasks ship` };
		const p = prof(t);
		if (p.kind !== "code") {
			const dest = out || t.out;
			if (!dest) return { ok: false, error: "research tasks need a destination: factory ship <id> --out <path.md>" };
			if (fs.existsSync(dest)) return { ok: false, error: `${dest} already exists; pick another path` };
			fs.mkdirSync(path.dirname(dest), { recursive: true });
			fs.copyFileSync(t.noteOut, dest);
			t.state = "done"; t.shipped = dest;
			log(t, `note written to ${dest}`); record(t, "done", { dest });
			store.save(data);
			return { ok: true, dest };
		}
		if (PROTECTED_BRANCH.test(t.branch)) return { ok: false, error: `refusing to push protected branch ${t.branch}` };
		commitLeftovers(t.worktree, `factory: uncommitted changes from ${t.id}`);
		const before = git(t.worktree, "rev-parse", "HEAD").stdout.trim();
		const rb = git(t.worktree, "rebase", p.baseBranch);
		if (rb.code !== 0) { git(t.worktree, "rebase", "--abort"); t.state = "needs_human"; t.reason = "rebase onto main conflicts: resolve in the worktree"; log(t, t.reason); store.save(data); return { ok: false, error: t.reason }; }
		if (git(t.worktree, "rev-parse", "HEAD").stdout.trim() !== before) {
			const v = verifyCode(t);
			if (!v.pass) { t.state = "needs_human"; t.reason = "verify failed after rebase"; log(t, t.reason); store.save(data); return { ok: false, error: t.reason }; }
			log(t, "rebased and re-verified");
		}
		const remote = remoteInfo(top);
		const body = prBody(t);
		fs.writeFileSync(path.join(runDir(t), "pr-body.md"), body);
		const result = { ok: true, branch: t.branch, provider: remote.provider };
		if (remote.provider === "none" || remote.provider === "unknown") { t.state = "shipped"; t.pr = null; log(t, `no usable remote (${remote.provider}): branch ${t.branch} is ready locally`); record(t, "shipped_local"); store.save(data); return { ...result, note: "no remote; branch ready locally", body: path.join(runDir(t), "pr-body.md") }; }
		if (noPush) { store.save(data); return { ...result, note: "stopped before push (--no-push)", body: path.join(runDir(t), "pr-body.md") }; }
		if (!noPr) {
			if (!Object.hasOwn(PR_TOOL, remote.provider)) { store.save(data); return { ok: false, error: `no PR support for provider ${remote.provider}: nothing was pushed` }; }
			const tool = prTool(remote.provider);
			if (tool && exec(tool, ["--version"], { cwd: t.worktree }).code !== 0) { store.save(data); return { ok: false, error: `the ${tool} CLI is not on PATH (needed for ${remote.provider} remotes${tool === "tea" ? ": install tea and run 'tea login add' for this host" : ""}): nothing was pushed` }; }
		}
		const push = exec("git", ["push", "origin", `${t.branch}:${t.branch}`], { cwd: t.worktree });
		if (push.code !== 0) { store.save(data); return { ok: false, error: `push failed: ${push.out.trim().slice(0, 300)}` }; }
		let url = null, compare = null;
		const pushOnly = remote.provider === "forgejo" && !teaOptIn();
		if (pushOnly && !noPr) {
			compare = compareLink(remote, p.baseBranch, t.branch);
			t.state = "shipped"; t.pr = null;
			log(t, `pushed ${t.branch}; open the PR manually: ${compare}`); record(t, "pushed", { pr: null, compare });
			store.save(data);
			return { ...result, pr: null, compare, body: path.join(runDir(t), "pr-body.md"), note: "pushed; no PR tool for forgejo (set FACTORY_FORGEJO_TEA=1 to use tea)" };
		}
		if (!noPr) {
			const title = `${t.title} [factory ${t.id}]`;
			const bodyFile = path.join(runDir(t), "pr-body.md");
			const r = createReview(exec, remote, { title, bodyFile, base: p.baseBranch, branch: t.branch, cwd: t.worktree });
			if (!r) { store.save(data); return { ok: false, error: `pushed ${t.branch}, but no PR support for provider ${remote.provider}` }; }
			if (r.code !== 0) { store.save(data); return { ok: false, error: `pushed ${t.branch}, but PR creation failed: ${r.out.trim().slice(0, 300)}` }; }
			url = (r.out.match(/https?:\/\/\S+/) || [null])[0];
		}
		t.state = "shipped"; t.pr = url;
		log(t, url ? `draft PR: ${url}` : `pushed ${t.branch}`); record(t, "draft_pr", { pr: url });
		store.save(data);
		return { ...result, pr: url };
	}
	function prBody(t) {
		const rev = Object.entries(t.reviews || {}).map(([c, r]) => `- ${c}: ${r.verdict} (${(r.findings || []).length} finding(s))`).join("\n");
		const flags = (t.judge?.flags || []).map((f) => `- ${f}`).join("\n") || "- none";
		const warns = Object.entries(t.reviews || {}).flatMap(([c, r]) => (r.findings || []).filter((f) => f.severity !== "block").map((f) => `- [${c}/${f.severity}] ${f.file}${f.line ? `:${f.line}` : ""} ${f.claim}`)).join("\n") || "- none";
		return `## ${t.title}\n\n${t.intent}\n\n### Acceptance\n${(t.acceptance || []).map((a) => `- [x] ${a}`).join("\n")}\n\n### Evidence\n- verify: ${t.verify?.pass ? "passed" : "not run"} (run by the orchestrator in the worktree, round ${t.verify?.round})\n- diff: ${t.diff?.files.length} file(s), ${t.diff?.lines} changed line(s), size budget ${t.size}\n- rounds: ${t.round + 1}, cost: ${t.costKnown || t.cost > 0 ? `$${t.cost.toFixed(2)}` : "n/a"}\n\n### Reviews (fresh context, read-only)\n${rev}\n\n### Flags for the human\n${flags}\n\n### Non-blocking findings\n${warns}\n\n_Opened as a draft by the factory (task ${t.id}). A human merges._\n`;
	}

	// ---------- manual controls ----------
	function mutate(id, fn) { const data = store.load(), t = find(data, id); if (!t) return { ok: false, error: `no task ${id}` }; const r = fn(t, data); store.save(data); return { ok: true, ...r }; }
	const retry = (id, noteText = "") => mutate(id, (t) => { if (!["needs_human", "ship_ready"].includes(t.state)) return { error: `task is ${t.state}` }; t.round = 0; t.reason = ""; addOwnerNote(t, noteText); startBuild(t, noteText ? `- (from the owner) ${noteText}` : ""); return {}; });
	const abandon = (id, { removeWt = false } = {}) => mutate(id, (t) => { for (const a of t.agents || []) runner.stop(a.name); for (const r of Object.values(t.reviews || {})) if (r.name) runner.stop(r.name); t.state = "abandoned"; log(t, "abandoned by owner"); record(t, "abandoned"); if (removeWt && t.worktree) removeWorktree(top, t.worktree, t.branch, { deleteBranch: true }); return {}; });
	const humanResult = (id, result) => mutate(id, (t) => { t.human_result = result; log(t, `human result: ${result}`); record(t, "human_result", { human_result: result }); return {}; });

	return { add, tick, ship, retry, abandon, humanResult, summarize, reviewerPlan, store, top };
}
