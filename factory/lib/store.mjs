// Task store: one JSON file, written atomically, only ever touched by the orchestrator (children are blocked from it by PROTECTED_STATE).
import fs from "node:fs";
import path from "node:path";

export const ID = /^[a-z0-9][a-z0-9-]{0,13}$/;
export const SIZES = { S: { files: 6, lines: 150 }, M: { files: 15, lines: 500 }, L: { files: 40, lines: 1500 } };
export const TERMINAL = new Set(["shipped", "done", "abandoned"]);

export function validateTask(t, profiles) {
	const e = [];
	if (!ID.test(t.id || "")) e.push("id must be lowercase letters, digits, dashes (max 14)");
	if (!profiles[t.profile]) e.push(`unknown profile '${t.profile}' (known: ${Object.keys(profiles).join(", ")})`);
	if (!t.title || t.title.length < 3) e.push("title required");
	if (!t.intent || t.intent.length < 10) e.push("intent required (what and why, at least a sentence)");
	if (!Array.isArray(t.acceptance) || t.acceptance.length < 1 || t.acceptance.some((a) => typeof a !== "string" || a.length < 5)) e.push("acceptance: at least one checkable statement");
	if (t.size && !SIZES[t.size]) e.push("size must be S, M or L");
	if (t.profile === "research" || t.profile === "learning") if (!t.angles || t.angles.length < 1) e.push(`${t.profile} tasks need angles (the independent sub-questions, 1 to 5)`);
	if ((t.angles || []).length > 5) e.push("at most 5 angles");
	return e;
}

export function openStore(dir) {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = path.join(dir, "tasks.json");
	const load = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { version: 1, tasks: [] });
	const save = (data) => { const tmp = `${file}.tmp.${process.pid}`; fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 }); fs.renameSync(tmp, file); };
	const lockDir = path.join(dir, "lock");
	const lock = () => {
		for (let i = 0; i < 2; i++) {
			try { fs.mkdirSync(lockDir); fs.writeFileSync(path.join(lockDir, "pid"), String(process.pid)); return true; } catch (e) {
				if (e.code !== "EEXIST") throw e;
				let pid = 0; try { pid = Number(fs.readFileSync(path.join(lockDir, "pid"), "utf8")); } catch { /* partial */ }
				let alive = false; if (pid) { try { process.kill(pid, 0); alive = true; } catch (err) { alive = err.code === "EPERM"; } }
				if (alive) return false;
				fs.rmSync(lockDir, { recursive: true, force: true });
			}
		}
		return false;
	};
	const unlock = () => fs.rmSync(lockDir, { recursive: true, force: true });
	return { dir, file, load, save, lock, unlock };
}

export const find = (data, id) => data.tasks.find((t) => t.id === id);
export function note(t, msg, now = new Date()) { (t.history ||= []).push({ ts: now.toISOString(), state: t.state, msg }); }
export const depsMet = (data, t) => (t.depends_on || []).every((d) => find(data, d)?.passes);
