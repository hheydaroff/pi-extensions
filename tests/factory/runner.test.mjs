import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runDoctor } from "../../factory/lib/doctor.mjs";
import { createRunner, selectRunner } from "../../factory/lib/runner.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error("timeout"); await sleep(50); } }
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// The "agent" is a tiny shell script: reads the prompt on stdin and acts on its first word.
function setup() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-test-"));
	const agent = path.join(dir, "agent.sh");
	fs.writeFileSync(agent, `#!/bin/sh
read first
case "$first" in
  ok) echo "reply from $1 in $2 role $3 tools '$4'"; cat ;;
  fail) echo oops >&2; exit 7 ;;
  hang) sleep 300 & echo $! > "$2/child.pid"; wait ;;
esac
`, { mode: 0o755 });
	const runner = createRunner("command", { command: `${agent} {name} {cwd} {role} {tools}`, stateDir: path.join(dir, "state") });
	return { dir, runner };
}
const call = (dir, name, prompt, extra = {}) => ({ name, role: "build", cwd: dir, tools: "read", prompt, ...extra });

test("command runner: done returns stdout, placeholders filled, prompt on stdin, files written", async () => {
	const { dir, runner } = setup();
	assert.equal(runner.spawn(call(dir, "a1", "ok\nmore text")).ok, true);
	const s = await until(() => { const p = runner.poll("a1"); return p.state === "working" ? null : p; });
	assert.equal(s.state, "done");
	assert.equal(s.reply, `reply from a1 in ${dir} role build tools 'read'\nmore text`);
	for (const e of ["out", "pid", "exit"]) assert.ok(fs.existsSync(path.join(dir, "state", `a1.${e}`)), e);
	assert.equal(fs.readFileSync(path.join(dir, "state", "a1.exit"), "utf8").trim(), "0");
	assert.equal(runner.cost("a1"), null);
});

test("command runner: nonzero exit is failed", async () => {
	const { dir, runner } = setup();
	runner.spawn(call(dir, "f1", "fail"));
	const s = await until(() => { const p = runner.poll("f1"); return p.state === "working" ? null : p; });
	assert.equal(s.state, "failed");
	assert.match(s.reply, /exit 7.*oops/);
});

test("command runner: working while alive, stop kills the whole process tree, then failed", async () => {
	const { dir, runner } = setup();
	runner.spawn(call(dir, "h1", "hang"));
	assert.equal(runner.poll("h1").state, "working");
	const child = Number(await until(() => { try { return fs.readFileSync(path.join(dir, "child.pid"), "utf8").trim(); } catch { return null; } }));
	assert.ok(alive(child));
	runner.stop("h1");
	await until(() => !alive(child));
	const s = await until(() => { const p = runner.poll("h1"); return p.state === "working" ? null : p; });
	assert.equal(s.state, "failed");
});

test("command runner: missing when nothing recorded, bad names rejected", () => {
	const { dir, runner } = setup();
	assert.equal(runner.poll("nope").state, "missing");
	assert.equal(runner.poll("../x").state, "missing");
	assert.equal(runner.spawn(call(dir, "../evil", "ok")).ok, false);
	runner.stop("nope"); // must not throw
});

test("command runner: shell metacharacters in placeholders are quoted, not executed", async () => {
	const { dir, runner } = setup();
	const marker = path.join(dir, "pwned");
	runner.spawn(call(dir, "q1", "ok", { tools: `x'; touch ${marker}; '` }));
	await until(() => runner.poll("q1").state === "done");
	assert.equal(fs.existsSync(marker), false);
});

test("command runner: requires and hint", () => {
	const { runner } = setup();
	assert.deepEqual(runner.requires.map((b) => path.basename(b)), ["agent.sh"]);
	assert.match(runner.hint("x1"), /x1\.out/);
	assert.throws(() => createRunner("command", {}), /command template/);
});

test("herdr runner: shape", () => {
	const r = createRunner("herdr");
	for (const m of ["spawn", "poll", "stop", "cost"]) assert.equal(typeof r[m], "function");
	assert.deepEqual(r.requires, ["herdr-subagent"]);
	assert.equal(r.hint("p1"), "herdr-subagent peek sa-p1");
});

test("runner selection: env beats profile beats default; unknown name lists valid ones", () => {
	const profiles = { code: { runner: { name: "command", command: "cat" } } };
	assert.deepEqual(selectRunner({}, {}).runner.requires, ["herdr-subagent"]);
	assert.equal(selectRunner({}, {}).name, "herdr");
	assert.equal(selectRunner(profiles, {}).name, "command");
	assert.equal(selectRunner({ code: { runner: "command" } }, { FACTORY_RUNNER_COMMAND: "cat" }).name, "command");
	assert.equal(selectRunner(profiles, { FACTORY_RUNNER: "herdr" }).name, "herdr");
	assert.throws(() => selectRunner(profiles, { FACTORY_RUNNER: "bogus" }), /unknown runner 'bogus'.*herdr, command/);
});

test("doctor: only the runner's binaries fail; tmo/resource-lock and missing guard only warn", () => {
	const mk = (present) => (cmd, args) => {
		if (cmd === "bash" && args[0] === "-c") return { code: present.includes(args[3]) ? 0 : 1, stdout: "" };
		if (cmd === "git" && args[0] === "remote") return { code: 2, stdout: "" };
		if (cmd === "git" && args[0] === "check-ignore") return { code: 0, stdout: "" };
		if (cmd === "git" && args[0] === "config") return { code: 0, stdout: ".githooks\n" };
		return { code: 0, stdout: "" };
	};
	const st = (cs, n) => cs.find((x) => x.name === n)?.status;
	const h = runDoctor({ exec: mk([]), top: "/r", name: "herdr", runner: createRunner("herdr") });
	assert.equal(st(h, "herdr-subagent"), "fail");
	assert.equal(st(h, "tmo"), "warn");
	assert.equal(st(h, "resource-lock"), "warn");
	assert.ok(!h.some((x) => /no approval or spend guard/.test(x.detail)));
	const c = runDoctor({ exec: mk(["mybot"]), top: "/r", name: "command", runner: createRunner("command", { command: "mybot {name}" }) });
	assert.ok(!c.some((x) => x.status === "fail"));
	assert.ok(c.some((x) => x.status === "warn" && x.detail === "no approval or spend guard for this runner"));
	assert.equal(st(c, "herdr-subagent"), undefined);
});

test("command runner: state dir 0700, prompt/out/err 0600", async () => {
	const { dir, runner } = setup();
	runner.spawn(call(dir, "p1", "ok\nsecret"));
	await until(() => runner.poll("p1").state === "done");
	const mode = (p) => fs.statSync(p).mode & 0o777;
	assert.equal(mode(runner.dir), 0o700);
	for (const e of ["prompt", "out", "err", "pid"]) assert.equal(mode(path.join(runner.dir, `p1.${e}`)), 0o600, e);
});

test("command runner: state dir is scoped per store path", () => {
	const env = { FACTORY_RUNNER_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "rd-")) };
	const prof = { code: { runner: { name: "command", command: "true" } } };
	const a = selectRunner(prof, env, "/x/a/.factory").runner.dir, b = selectRunner(prof, env, "/x/b/.factory").runner.dir;
	assert.notEqual(a, b);
	assert.equal(a, selectRunner(prof, env, "/x/a/.factory").runner.dir);
});

test("command runner: stop does nothing when the recorded start token does not match (recycled pid)", async () => {
	const { runner } = setup();
	const victim = (await import("node:child_process")).spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
	victim.unref();
	try {
		fs.mkdirSync(runner.dir, { recursive: true });
		fs.writeFileSync(path.join(runner.dir, "v1.pid"), `${victim.pid} Thu Jan  1 00:00:00 1970`);
		runner.stop("v1");
		await sleep(200);
		assert.ok(alive(victim.pid), "unrelated process must survive stop");
		assert.equal(runner.poll("v1").state, "failed", "mismatched token is not 'working'");
	} finally { try { process.kill(-victim.pid, "SIGKILL"); } catch { /* gone */ } }
});

test("cost null shows n/a in status and report, never 0 or summed", async () => {
	const { execFileSync } = await import("node:child_process");
	const store = fs.mkdtempSync(path.join(os.tmpdir(), "fs-"));
	const task = (id, extra) => ({ id, title: id, profile: "code", state: "ready", round: 0, cost: 0, ...extra });
	fs.writeFileSync(path.join(store, "tasks.json"), JSON.stringify({ version: 1, tasks: [task("unknown-cost", {}), task("known-cost", { cost: 1.5, costKnown: true })] }));
	const ledger = path.join(store, "ledger.jsonl");
	const row = (cost) => JSON.stringify({ ts: new Date().toISOString(), type: "task", outcome: "done", cost });
	fs.writeFileSync(ledger, [row(null), row(null)].join("\n") + "\n");
	const env = { ...process.env, FACTORY_DIR: store, FACTORY_LEDGER: ledger };
	const cli = path.join(path.dirname(new URL(import.meta.url).pathname), "../../factory/factory.mjs");
	const status = execFileSync("node", [cli, "status"], { env, encoding: "utf8", cwd: store });
	assert.match(status, /unknown-cost.*n\/a/);
	assert.doesNotMatch(status.split("\n").find((l) => l.includes("unknown-cost")), /\$0/);
	assert.match(status, /known-cost.*\$1\.50/);
	const rep = execFileSync("node", [cli, "report"], { env, encoding: "utf8", cwd: store });
	assert.match(rep, /median cost: n\/a/);
	assert.doesNotMatch(rep, /\$0\.00/);
});
