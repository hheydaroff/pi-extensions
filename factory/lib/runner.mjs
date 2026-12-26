// Agent runners. The engine only talks to this interface: spawn / poll / stop / cost.
//   poll(name) -> { state: 'working'|'done'|'blocked'|'failed'|'missing', reply? }
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { sh } from "./git.mjs";

export function herdrRunner(bin = "herdr-subagent") {
	const statePath = (n) => path.join(os.homedir(), ".local", "state", "herdr-subagent", `sa-${n}.json`);
	return {
		spawn({ name, role, cwd, tools, prompt }) {
			const args = ["spawn", "--name", name, "--role", role, "--cwd", cwd];
			if (tools) args.push("--tools", tools);
			args.push("-");
			const r = sh(bin, args, { input: prompt, timeout: 60000 });
			if (r.code !== 0) return { ok: false, error: r.out.trim().slice(0, 400) };
			return { ok: true, pane: (r.out.match(/Pane:\s*(\S+)/) || [])[1] };
		},
		poll(name) {
			const r = sh(bin, ["wait", `sa-${name}`, "--timeout", "1"], { timeout: 30000 });
			if (r.code === 0) return { state: "done", reply: r.stdout.trim() };
			if (r.code === 124) return { state: "working" };
			if (r.code === 3) return { state: "blocked" };
			if (/unknown|no such/i.test(r.out)) return { state: "missing" };
			return { state: "failed", reply: r.out.trim().slice(0, 300) };
		},
		stop(name) { sh(bin, ["stop", `sa-${name}`]); },
		cost(name) {
			try {
				const idx = JSON.parse(fs.readFileSync(statePath(name), "utf8"));
				let total = 0;
				for (const l of fs.readFileSync(idx.sessionFile, "utf8").split("\n")) { if (!l.includes('"cost"')) continue; try { total += JSON.parse(l)?.message?.usage?.cost?.total || 0; } catch { /* skip */ } }
				return Math.round(total * 1000) / 1000;
			} catch { return null; }
		},
	};
}

/** Test double: `script(call)` runs on spawn (it may edit files in call.cwd) and returns the reply the agent will give. */
export function fakeRunner(script) {
	const agents = new Map();
	return {
		calls: [],
		agents,
		spawn(call) { this.calls.push(call); const reply = script(call, this); agents.set(call.name, { state: reply === "__block__" ? "blocked" : reply === "__fail__" ? "failed" : "done", reply }); return { ok: true, pane: `fake:${call.name}` }; },
		poll(name) { return agents.get(name) || { state: "missing" }; },
		stop(name) { agents.delete(name); },
		cost() { return 0.01; },
	};
}

const shq = (s) => `'${String(s ?? "").replace(/'/g, `'\\''`)}'`;
const SAFE_NAME = /^[A-Za-z0-9][\w.-]*$/;

/** Generic runner: starts a user command template as a detached process. Files per agent in stateDir: <name>.out/.err/.pid/.exit/.prompt. */
export function commandRunner({ command, stateDir, storeKey } = {}) {
	if (!command || typeof command !== "string") throw new Error("runner 'command' needs a command template (env FACTORY_RUNNER_COMMAND or profile runner.command)");
	const dir = stateDir || path.join(process["env"].FACTORY_RUNNER_DIR || path.join(os.homedir(), ".local", "state", "factory-runner"), storeKey || "shared");
	const f = (n, ext) => path.join(dir, `${n}.${ext}`);
	// pid file: "<pid> <start token>"; the token is the process start time, so a recycled pid is never mistaken for our agent.
	const startOf = (pid) => { const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 }); return r.status === 0 ? r.stdout.trim().replace(/\s+/g, " ") : ""; };
	const readPid = (n) => { try { const [a, ...rest] = fs.readFileSync(f(n, "pid"), "utf8").trim().split(" "); const p = Number(a); return Number.isInteger(p) && p > 1 ? { pid: p, start: rest.join(" ") } : null; } catch { return null; } };
	const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
	const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } };
	return {
		dir,
		requires: [command.trim().split(/\s+/)[0]].filter((b) => b && !b.includes("{")),
		hint: (name) => `tail -f ${f(name, "out")}   (stderr: ${f(name, "err")})`,
		spawn({ name, role, cwd, tools, prompt }) {
			if (!SAFE_NAME.test(name)) return { ok: false, error: `bad agent name: ${name}` };
			try {
				fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
				fs.chmodSync(dir, 0o700);
				for (const e of ["out", "err", "pid", "exit", "prompt"]) fs.rmSync(f(name, e), { force: true });
				fs.writeFileSync(f(name, "prompt"), prompt ?? "", { mode: 0o600 });
				const cmd = command.replace(/\{(name|cwd|role|tools)\}/g, (_, k) => shq({ name, cwd, role, tools }[k]));
				const script = `( ${cmd} ) < ${shq(f(name, "prompt"))} 2>> ${shq(f(name, "err"))}; echo $? > ${shq(f(name, "exit") + ".tmp")}; mv ${shq(f(name, "exit") + ".tmp")} ${shq(f(name, "exit"))}`;
				const out = fs.openSync(f(name, "out"), "w", 0o600);
				fs.closeSync(fs.openSync(f(name, "err"), "w", 0o600));
				const child = spawn("sh", ["-c", script], { cwd, detached: true, stdio: ["ignore", out, "ignore"] });
				fs.closeSync(out);
				child.on("error", () => {});
				if (!child.pid) return { ok: false, error: "could not start process" };
				fs.writeFileSync(f(name, "pid"), `${child.pid} ${startOf(child.pid)}`, { mode: 0o600 });
				child.unref();
				return { ok: true, pane: `pid:${child.pid}` };
			} catch (e) { return { ok: false, error: String(e.message).slice(0, 400) }; }
		},
		poll(name) {
			if (!SAFE_NAME.test(name)) return { state: "missing" };
			const rec = readPid(name), pid = rec?.pid;
			if (pid && alive(pid) && (!rec.start || startOf(pid) === rec.start)) return { state: "working" };
			const ex = read(f(name, "exit"));
			if (ex !== null) {
				if (ex.trim() === "0") return { state: "done", reply: (read(f(name, "out")) || "").trim() };
				return { state: "failed", reply: `exit ${ex.trim()}: ${(read(f(name, "err")) || read(f(name, "out")) || "").trim().slice(-300)}` };
			}
			if (pid) return { state: "failed", reply: "process ended without an exit code (killed?)" };
			return { state: "missing" };
		},
		stop(name) {
			const rec = SAFE_NAME.test(name) ? readPid(name) : null;
			if (!rec || !alive(rec.pid) || !rec.start || startOf(rec.pid) !== rec.start) return;
			try { process.kill(-rec.pid, "SIGKILL"); } catch { /* already gone */ }
		},
		cost() { return null; },
	};
}

export const RUNNER_NAMES = ["herdr", "command"];

/** createRunner(name, opts): opts.command / opts.stateDir for 'command'; opts.bin for 'herdr'. */
export function createRunner(name, opts = {}) {
	if (name === "herdr") { const r = herdrRunner(opts.bin); return { ...r, requires: ["herdr-subagent"], hint: (n) => `herdr-subagent peek sa-${n}` }; }
	if (name === "command") return commandRunner(opts);
	throw new Error(`unknown runner '${name}'. Valid runners: ${RUNNER_NAMES.join(", ")}`);
}

/** Pick the runner: env FACTORY_RUNNER, else profile `runner` ("name" or {name, command}), else herdr. */
export function selectRunner(profiles = {}, env = process["env"], storeDir = "") {
	const p = Object.values(profiles).map((x) => x.runner).find(Boolean);
	const cfg = typeof p === "string" ? { name: p } : p || {};
	const name = env.FACTORY_RUNNER || cfg.name || "herdr";
	return { name, runner: createRunner(name, { command: env.FACTORY_RUNNER_COMMAND || cfg.command, storeKey: storeDir ? createHash("sha1").update(path.resolve(storeDir)).digest("hex").slice(0, 10) : undefined }) };
}
