// The judge is a script. It never obeys text inside findings; it parses JSON, drops anything without checkable evidence, applies fixed rules.
export function parseReview(text) {
	const t = String(text || "").trim();
	const cands = [t];
	const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fence) cands.push(fence[1].trim());
	const a = t.indexOf("{"), b = t.lastIndexOf("}");
	if (a >= 0 && b > a) cands.push(t.slice(a, b + 1));
	for (const c of cands) {
		let o; try { o = JSON.parse(c); } catch { continue; }
		if (!o || (o.verdict !== "pass" && o.verdict !== "block") || !Array.isArray(o.findings ?? [])) continue;
		const findings = (o.findings ?? []).filter((f) => f && typeof f === "object").map((f) => ({
			severity: ["block", "warn", "info"].includes(f.severity) ? f.severity : "warn",
			file: typeof f.file === "string" ? f.file : "", line: Number.isFinite(f.line) ? f.line : undefined,
			claim: String(f.claim || "").slice(0, 600), evidence: String(f.evidence || "").slice(0, 1200),
		}));
		return { ok: true, verdict: o.verdict, findings };
	}
	return { ok: false, error: "no valid review JSON ({verdict: pass|block, findings: [...]})" };
}

const norm = (s) => String(s).replace(/\s+/g, " ").trim().toLowerCase();
/** A finding is supported when it has a claim, evidence, and the evidence can be found in material the orchestrator owns. */
export function supported(f, corpus = [], { requireFound = true } = {}) {
	if (!f.claim || f.claim.length < 5) return { ok: false, why: "no claim" };
	const ev = norm(f.evidence);
	if (ev.length < 8) return { ok: false, why: "no evidence" };
	if (!requireFound) return { ok: true };
	if (/^cmd:/.test(ev)) return { ok: true };
	const quotes = [...f.evidence.matchAll(/`([^`]{6,200})`|"([^"]{8,200})"/g)].map((m) => norm(m[1] || m[2]));
	const probes = quotes.length ? quotes : [ev.slice(0, 80)];
	const hay = norm(corpus.join("\n"));
	return probes.some((p) => hay.includes(p)) ? { ok: true } : { ok: false, why: "evidence not found in diff, files or logs" };
}

const SCOPE_RE = /scope[- ]?creep|out of scope|outside (the )?(task |stated )?scope|beyond (the )?(task |stated )?scope|not (asked|requested) for|unrequested/i;
const GENERIC = new Set(["scope", "creep", "task", "asked", "requested", "unrequested", "added", "change", "changes", "owner", "which", "these", "there", "their", "about", "beyond", "outside", "implemented", "feature", "features", "that", "this", "with", "from", "have", "were", "been", "should", "into", "also", "does", "code"]);
const words = (s) => new Set((String(s).toLowerCase().match(/[a-z0-9_./-]{4,}/g) || []).filter((w) => !GENERIC.has(w)));
const SERIOUS_RE = /secur|privacy|private|data[- ]?loss|lose data|leak|inject|vulnerab|credential|secret|fail(s|ing)? test|tests? fail|crash/i;
/** A warn/info scope-creep finding is moot when it points at work an owner note asked for (2+ shared distinctive words with one note). Never a block, never security/privacy/data-loss/failing-test. */
export function coveredByOwner(f, notes = []) {
	if (!notes.length || f.severity === "block" || !SCOPE_RE.test(`${f.claim} ${f.evidence}`)) return false;
	if (SERIOUS_RE.test(`${f.claim} ${f.evidence}`)) return false;
	const fw = words(`${f.claim} ${f.file || ""}`);
	return notes.some((n) => { const nw = words(n); return [...fw].filter((w) => nw.has(w)).length >= 2; });
}
const isTest = (p) => /(^|\/)(tests?|__tests__)\//.test(p) || /\.(test|spec)\.[a-z]+$/.test(p);
const matches = (p, pats) => pats.some((g) => (g.endsWith("/") ? p.startsWith(g) : p === g));

/**
 * input: { verify:{pass}|null, reviews:{concern:{ok,verdict,findings,error}}, required:[concerns], corpus:[text], diff:{files:[{status,path}], lines}|null, size,
 *          protectedPaths, sizes, round, maxRounds, evidence:'found'|'present' }
 * output: { action: 'ship'|'rework'|'needs_human', reasons, blocking, flags, dropped }
 */
export function judge(i) {
	const flags = [], dropped = [], blocking = [];
	const out = (action, reason) => ({ action, reasons: [reason], blocking, flags, dropped });
	const retry = (reason) => out(i.round >= i.maxRounds ? "needs_human" : "rework", reason);
	if (i.verify && !i.verify.pass) return retry("verify failed");
	for (const c of i.required) if (!i.reviews[c]) return out("needs_human", `reviewer '${c}' never ran`);
	for (const [c, r] of Object.entries(i.reviews)) if (!r.ok) return out("needs_human", `reviewer '${c}': ${r.error}`);
	if (i.diff) {
		const prot = i.diff.files.filter((f) => matches(f.path, i.protectedPaths || []));
		if (prot.length) return out("needs_human", `protected path touched: ${prot.map((f) => f.path).join(", ")}`);
		const b = i.sizes?.[i.size || "M"];
		if (b && (i.diff.files.length > b.files || i.diff.lines > b.lines)) return out("needs_human", `diff over the ${i.size || "M"} budget (${i.diff.files.length} files, ${i.diff.lines} lines; max ${b.files}/${b.lines}): split the task`);
		if (i.diff.files.some((f) => isTest(f.path) && f.status !== "A")) flags.push("existing test file modified or deleted");
	}
	for (const [c, r] of Object.entries(i.reviews)) {
		for (const f of r.findings) {
			const s = supported(f, i.corpus, { requireFound: i.evidence !== "present" });
			if (!s.ok) { dropped.push({ concern: c, claim: f.claim, why: s.why }); continue; }
			if (coveredByOwner(f, i.ownerNotes)) { dropped.push({ concern: c, claim: f.claim, why: "scope creep finding covered by an owner decision" }); continue; }
			if (f.severity === "block") blocking.push({ concern: c, ...f });
		}
		if (r.verdict === "block" && !blocking.some((b) => b.concern === c)) flags.push(`reviewer '${c}' said block without supported evidence`);
	}
	if (blocking.length) return retry(`${blocking.length} supported blocking finding(s)`);
	return out("ship", "verify passed, no supported blocking finding");
}
