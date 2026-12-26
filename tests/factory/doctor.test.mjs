import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exitCode, formatDoctor, runDoctor } from "../../factory/lib/doctor.mjs";

// Fake exec: `missing` lists binaries absent from PATH / files absent; `remote` is origin's URL or null.
function fake({ remote = "git@github.com:o/r.git", missing = [], ghAuth = 0, hooks = ".githooks", ignored = true, unreadable = false } = {}) {
	const calls = [];
	const exec = (cmd, args) => {
		calls.push([cmd, ...args]);
		const r = (code, stdout = "") => ({ code, out: stdout, stdout });
		const key = [cmd, ...args].join(" ");
		if (cmd === "bash" && args[0] === "-c") return r(missing.includes(args[3]) ? 1 : 0);
		if (key.startsWith("git check-ignore")) return r(ignored ? 0 : 1);
		if (cmd === "test" && args[0] === "-r" && unreadable) return r(1);
		if (cmd === "test") return r(missing.some((m) => args[1].endsWith(m)) ? 1 : 0);
		if (key.startsWith("git config --get core.hooksPath")) return hooks ? r(0, hooks + "\n") : r(1);
		if (key.startsWith("git remote get-url")) return remote ? r(0, remote + "\n") : r(2);
		if (cmd === "gh") return r(ghAuth);
		return r(0);
	};
	return { exec, calls };
}
const byName = (cs, n) => cs.find((c) => c.name === n);

test("doctor: all ok on a healthy github repo", () => {
	const cs = runDoctor({ exec: fake().exec, top: "/repo", home: "/h" });
	assert.deepEqual(cs.filter((c) => c.status !== "ok"), []);
	assert.equal(exitCode(cs), 0);
	const text = formatDoctor(cs);
	assert.ok(text.split("\n").slice(0, -1).every((l) => /^(ok|FAIL|warn) /.test(l)));
	assert.match(text.split("\n").at(-1), /0 FAIL/);
});

test("doctor: missing verify.sh fails", () => {
	const cs = runDoctor({ exec: fake({ missing: ["verify.sh"] }).exec, top: "/repo", home: "/h" });
	assert.equal(byName(cs, "scripts/verify.sh").status, "fail");
	assert.equal(exitCode(cs), 1);
	assert.match(formatDoctor(cs), /^FAIL scripts\/verify.sh/m);
});

test("doctor: no remote is warn, not fail", () => {
	const cs = runDoctor({ exec: fake({ remote: null }).exec, top: "/repo", home: "/h" });
	assert.equal(byName(cs, "remote").status, "warn");
	assert.equal(exitCode(cs), 0);
});

test("doctor: gh missing for a github remote fails", () => {
	const cs = runDoctor({ exec: fake({ missing: ["gh"] }).exec, top: "/repo", home: "/h" });
	assert.equal(byName(cs, "gh").status, "fail");
	assert.equal(exitCode(cs), 1);
});

test("doctor: gh auth failure is only a warn", () => {
	const cs = runDoctor({ exec: fake({ ghAuth: 1 }).exec, top: "/repo", home: "/h" });
	assert.equal(byName(cs, "gh auth").status, "warn");
	assert.equal(exitCode(cs), 0);
});

test("doctor: bitbucket needs bb.sh; auth reports env var names only, never values", () => {
	const mk = (missing) => fake({ remote: "git@bitbucket.org:o/r.git", missing }).exec;
	assert.equal(byName(runDoctor({ exec: mk(["bb.sh"]), top: "/repo", home: "/h" }), "bb.sh").status, "fail");
	const cs = runDoctor({ exec: mk([]), top: "/repo", home: "/h", env: { BITBUCKET_TOKEN: "s3cret-value" } });
	assert.equal(byName(cs, "bb.sh").status, "ok");
	assert.equal(byName(cs, "bitbucket auth").status, "ok");
	assert.ok(!JSON.stringify(cs).includes("s3cret-value"));
	assert.equal(byName(runDoctor({ exec: mk([]), top: "/repo", home: "/h", env: {} }), "bitbucket auth").status, "warn");
});

test("doctor: missing hook, tools and gitignore fail", () => {
	const { exec } = fake({ hooks: "", missing: ["tmo", "herdr-subagent"] });
	const cs = runDoctor({ exec, top: "/repo", home: "/h" });
	for (const n of ["pre-push hook", "tmo", "herdr-subagent"]) assert.equal(byName(cs, n).status, "fail", n);
});

test("doctor: --json shape is {name,status,detail}", () => {
	const cs = JSON.parse(JSON.stringify(runDoctor({ exec: fake().exec, top: "/repo", home: "/h" })));
	assert.ok(Array.isArray(cs) && cs.length > 5);
	for (const c of cs) {
		assert.deepEqual(Object.keys(c).sort(), ["detail", "name", "status"]);
		assert.ok(["ok", "warn", "fail"].includes(c.status));
		assert.equal(typeof c.detail, "string");
	}
});

test("doctor: verify.sh needs only to be readable (run as 'bash scripts/verify.sh')", () => {
	const ok = runDoctor({ exec: fake().exec, top: "/repo", home: "/h" });
	assert.match(byName(ok, "scripts/verify.sh").detail, /readable/);
	const { exec, calls } = fake();
	runDoctor({ exec, top: "/repo", home: "/h" });
	assert.ok(!calls.some((c) => c[0] === "test" && c[1] === "-x"), "must not test the executable bit");
	const bad = runDoctor({ exec: fake({ unreadable: true }).exec, top: "/repo", home: "/h" });
	assert.equal(byName(bad, "scripts/verify.sh").status, "fail");
});

test("doctor: .factory not gitignored fails", () => {
	const cs = runDoctor({ exec: fake({ ignored: false }).exec, top: "/repo", home: "/h" });
	assert.equal(byName(cs, ".factory gitignored").status, "fail");
	assert.equal(exitCode(cs), 1);
});

test("doctor: real CLI --json in a temp repo, and help lists doctor", () => {
	const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../factory/factory.mjs");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-"));
	try {
		spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
		const r = spawnSync("node", [cli, "doctor", "--json"], { cwd: dir, encoding: "utf8", timeout: 30000 });
		const cs = JSON.parse(r.stdout);
		assert.ok(Array.isArray(cs) && cs.length > 5);
		for (const c of cs) assert.deepEqual(Object.keys(c).sort(), ["detail", "name", "status"]);
		assert.equal(byName(cs, "scripts/verify.sh").status, "fail");
		assert.equal(byName(cs, "remote").status, "warn");
		assert.equal(r.status, 1, "exit 1 because a check is fail");
		const h = spawnSync("node", [cli, "help"], { cwd: dir, encoding: "utf8", timeout: 30000 });
		assert.match(h.stdout, /^\s*doctor\b/m);
	} finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
