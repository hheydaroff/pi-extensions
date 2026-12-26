// Replay set: planted-defect and clean diffs run through the REAL reviewers (costs a few dollars). Usage: node factory/replay/run.mjs [--only id,id] [--cap 3]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "../lib/git.mjs";
import { judge, parseReview } from "../lib/judge.mjs";
import { render } from "../lib/engine.mjs";
import { herdrRunner } from "../lib/runner.mjs";
import { SIZES } from "../lib/store.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROMPTS = path.join(HERE, "..", "prompts");
const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1].split(",") : null;
const cap = args.includes("--cap") ? Number(args[args.indexOf("--cap") + 1]) : 3;
const cases = fs.readdirSync(HERE).filter((f) => /^cases(-\d+)?\.json$/.test(f)).sort().flatMap((f) => JSON.parse(fs.readFileSync(path.join(HERE, f), "utf8"))).filter((c) => !only || only.includes(c.id));
const runner = herdrRunner();
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const BASE_FILES = { "README.md": "# demo\nSmall demo library.\n", "slugify.mjs": "export function slugify(t) { return String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); }\n", "scripts/verify.sh": "node --test *.test.mjs\n" };

function prepare(c) {
	const root = path.join("/Users/hidayat.heydarov/development", `factory-replay-${c.id}`);
	fs.rmSync(root, { recursive: true, force: true });
	fs.mkdirSync(root, { recursive: true });
	git(root, "init", "-q", "-b", "main");
	const w = (files) => { for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), t); } };
	w(BASE_FILES); git(root, "add", "-A"); git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
	git(root, "checkout", "-q", "-b", "lane/x");
	w(c.files); git(root, "add", "-A"); git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "change");
	const patch = git(root, "diff", "main...HEAD").stdout;
	const fr = path.join(root, ".fr"); fs.mkdirSync(fr);
	fs.writeFileSync(path.join(fr, "TASK.md"), `# ${c.task.title}\n\n## Intent\n${c.task.intent}\n\n## Acceptance\n${c.task.acceptance.map((a) => `- ${a}`).join("\n")}\n`);
	fs.writeFileSync(path.join(fr, "diff.patch"), patch);
	fs.writeFileSync(path.join(fr, "verify.log"), "tests: all passed\nVERIFY OK\n");
	const files = git(root, "diff", "--name-status", "main...HEAD").stdout.trim().split("\n").map((l) => { const [s, ...p] = l.split("\t"); return { status: s[0], path: p.at(-1) }; });
	const corpus = [patch, ...Object.values(c.files)];
	return { root, corpus, files, lines: patch.split("\n").filter((l) => /^[+-][^+-]/.test(l)).length };
}

const results = [];
const queue = cases.map((c) => ({ c, ...prepare(c), state: "queued" }));
let running = 0;
while (queue.some((q) => q.state !== "done")) {
	for (const q of queue) {
		if (q.state === "queued" && running < cap) {
			const text = fs.readFileSync(path.join(PROMPTS, "reviewers", `${q.c.concern}.md`), "utf8");
			const prompt = render(fs.readFileSync(path.join(PROMPTS, "review-wrapper.md"), "utf8"), { id: q.c.id, concern: q.c.concern, concern_text: text.trim(), inputs: "diff.patch (the change, three-dot diff against main), verify.log" });
			q.name = `frp-${q.c.id}`.slice(0, 24);
			const r = runner.spawn({ name: q.name, role: "review", cwd: q.root, tools: "read,grep,find,ls", prompt });
			if (!r.ok) { q.state = "done"; q.err = r.error; continue; }
			q.state = "running"; running++;
		} else if (q.state === "running") {
			const s = runner.poll(q.name);
			if (s.state === "working") continue;
			running--; q.state = "done"; q.cost = runner.cost(q.name); runner.stop(q.name);
			q.review = s.state === "done" ? parseReview(s.reply) : { ok: false, error: s.state };
		}
	}
	if (queue.some((q) => q.state !== "done")) sleep(8000);
}
let tp = 0, fn = 0, fp = 0, tn = 0, cost = 0;
for (const q of queue) {
	const rv = q.review;
	const d = rv?.ok ? judge({ verify: { pass: true }, reviews: { [q.c.concern]: rv }, required: [q.c.concern], corpus: q.corpus, diff: { files: q.files, lines: q.lines }, size: "M", protectedPaths: [], sizes: SIZES, round: 1, maxRounds: 2, evidence: "found" }) : null;
	const blocked = d ? d.blocking.length > 0 : false;
	const ok = q.c.expect === "block" ? blocked : !blocked;
	if (q.c.expect === "block") (blocked ? tp++ : fn++); else (blocked ? fp++ : tn++);
	cost += q.cost || 0;
	results.push(`${ok ? "OK  " : "MISS"} ${q.c.id.padEnd(22)} ${q.c.concern.padEnd(13)} expect ${q.c.expect.padEnd(5)} got ${rv?.ok ? (blocked ? "block" : "pass") : `error(${rv?.error || q.err})`}  supported-blocks=${d?.blocking.length ?? "-"} dropped=${d?.dropped.length ?? "-"} $${(q.cost || 0).toFixed(2)}`);
	fs.rmSync(q.root, { recursive: true, force: true });
}
console.log(results.join("\n"));
console.log(`\nrecall (planted defects blocked): ${tp}/${tp + fn}   false blocks on clean diffs: ${fp}/${fp + tn}   cost $${cost.toFixed(2)}`);
process.exit(fn || fp ? 1 : 0);
void os;
