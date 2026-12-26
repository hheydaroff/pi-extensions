// Agent runners. The engine only talks to this interface: spawn / poll / stop / cost.
//   poll(name) -> { state: 'working'|'done'|'blocked'|'failed'|'missing', reply? }
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
