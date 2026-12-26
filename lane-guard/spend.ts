/**
 * lane-guard/spend.ts — per-child and per-session spend caps for herdr-subagent runs.
 *
 * Every pi process (the parent and each child) records its own cost in
 * <dir>/<group>/<pane>.json; a group is one parent session and its children. A cap is reached when
 * a child's own cost passes `child` (+ its extensions) or the group's sum passes `session` (+ extra).
 * The checks are pure; security.ts asks the owner and calls `extend`. Only the owner's answer extends a cap.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface SpendCfg {
	child: number; session: number; warnAt: number; maxExtensions: number; extendChild: number; extendSession: number;
}
export const DEFAULT_CFG: SpendCfg = { child: 10, session: 50, warnAt: 0.8, maxExtensions: 2, extendChild: 5, extendSession: 25 };

export const spendDir = () => process.env.PI_SPEND_DIR || path.join(os.homedir(), ".local", "state", "herdr-subagent", "spend");
const cfgPath = () => process.env.PI_SPEND_CONFIG || path.join(os.homedir(), ".pi", "agent", "spend-caps.json");

export function loadCfg(): SpendCfg {
	try {
		const j = JSON.parse(fs.readFileSync(cfgPath(), "utf8"));
		const out = { ...DEFAULT_CFG };
		for (const k of Object.keys(DEFAULT_CFG) as (keyof SpendCfg)[]) if (typeof j[k] === "number" && j[k] > 0) out[k] = j[k];
		return out;
	} catch {
		return { ...DEFAULT_CFG };
	}
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "x";
const groupDir = (g: string) => path.join(spendDir(), safe(g));
const readJson = (f: string): any => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const writeJson = (f: string, o: unknown) => {
	fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
	const tmp = `${f}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(o), { mode: 0o600 });
	fs.renameSync(tmp, f); // atomic: readers never see a torn file
};

/** Cost already recorded for this pane in this group (a resumed session continues from it, not from 0). */
export const recorded = (group: string, pane: string): number => readJson(path.join(groupDir(group), `${safe(pane)}.json`))?.cost ?? 0;

export function record(group: string, pane: string, child: boolean, cost: number, role = ""): void {
	try {
		const f = path.join(groupDir(group), `${safe(pane)}.json`);
		const old = readJson(f) ?? {};
		writeJson(f, { pane, child, role: role || old.role || "", cost, ts: Date.now(), extra: old.extra ?? 0, extensions: old.extensions ?? 0 });
	} catch { /* a failed write must not break a session */ }
}

export const groupTotal = (group: string): number => {
	try {
		return fs.readdirSync(groupDir(group)).filter((n) => n.endsWith(".json") && !n.startsWith("_"))
			.reduce((s, n) => s + (readJson(path.join(groupDir(group), n))?.cost ?? 0), 0);
	} catch { return 0; }
};
const sessionExtra = (group: string): number => readJson(path.join(groupDir(group), "_session.json"))?.extra ?? 0;

/** The owner declined a session extension: every process in the group stops without asking again. */
export function stopSession(group: string): void {
	try { const f = path.join(groupDir(group), "_session.json"); writeJson(f, { ...(readJson(f) ?? {}), stopped: true, ts: Date.now() }); } catch { /* best effort */ }
}
const sessionStopped = (group: string): boolean => !!readJson(path.join(groupDir(group), "_session.json"))?.stopped;

export type SpendStatus =
	| { kind: "ok" }
	| { kind: "warn"; scope: "child" | "session"; spent: number; cap: number }
	| { kind: "cap"; scope: "child" | "session"; spent: number; cap: number; extensions: number; stopped?: boolean };

export function check(group: string, pane: string, child: boolean, cfg = loadCfg()): SpendStatus {
	const me = readJson(path.join(groupDir(group), `${safe(pane)}.json`)) ?? { cost: 0, extra: 0, extensions: 0 };
	const sessCap = cfg.session + sessionExtra(group);
	const sess = groupTotal(group);
	if (sess >= sessCap) return { kind: "cap", scope: "session", spent: sess, cap: sessCap, extensions: Math.round(sessionExtra(group) / cfg.extendSession), stopped: sessionStopped(group) };
	if (child) {
		const cap = cfg.child + (me.extra ?? 0);
		if (me.cost >= cap) return { kind: "cap", scope: "child", spent: me.cost, cap, extensions: me.extensions ?? 0 };
		if (me.cost >= cap * cfg.warnAt) return { kind: "warn", scope: "child", spent: me.cost, cap };
	}
	if (sess >= sessCap * cfg.warnAt) return { kind: "warn", scope: "session", spent: sess, cap: sessCap };
	return { kind: "ok" };
}

/** True when this child already used its allowed extensions; the owner then raises the cap in spend-caps.json instead. */
export const extensionsExhausted = (extensions: number, cfg = loadCfg()): boolean => extensions >= cfg.maxExtensions;

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };
/**
 * Run `fn` while holding the group's ask lock, so when several children hit the session cap together only one
 * prompts the owner; the rest wait here and re-check afterwards (the answer is already on disk). A lock whose
 * holder process died is taken over. `fn` gets no timeout: the owner may take as long as they need.
 */
export async function withAskLock<T>(group: string, fn: () => Promise<T>, pollMs = 300): Promise<T> {
	const d = path.join(groupDir(group), "_ask.lock");
	fs.mkdirSync(groupDir(group), { recursive: true, mode: 0o700 });
	for (;;) {
		try { fs.mkdirSync(d); fs.writeFileSync(path.join(d, "pid"), String(process.pid)); break; }
		catch (e: any) {
			if (e?.code !== "EEXIST") throw e;
			const pid = Number(fs.readFileSync(path.join(d, "pid"), "utf8").trim() || 0);
			if (!pid || !alive(pid)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* raced */ } continue; }
			await new Promise((r) => setTimeout(r, pollMs));
		}
	}
	try { return await fn(); } finally { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
}

/** Owner said yes. Only security.ts calls this, after a human (rule-free) approval. */
export function extend(group: string, pane: string, scope: "child" | "session", cfg = loadCfg()): number {
	if (scope === "session") {
		const f = path.join(groupDir(group), "_session.json");
		const extra = (readJson(f)?.extra ?? 0) + cfg.extendSession;
		writeJson(f, { extra, stopped: false, ts: Date.now() });
		return cfg.session + extra;
	}
	const f = path.join(groupDir(group), `${safe(pane)}.json`);
	const me = readJson(f) ?? { pane, child: true, cost: 0, ts: Date.now(), extra: 0, extensions: 0 };
	me.extra = (me.extra ?? 0) + cfg.extendChild;
	me.extensions = (me.extensions ?? 0) + 1;
	writeJson(f, me);
	return cfg.child + me.extra;
}

/** Strings that only the owner may touch; a child's tool input mentioning one is blocked. */
export const PROTECTED_STATE = /herdr-subagent\/spend|approval-report(?![.\w-])|spend-caps\.json|approval-ledger|network-allowlist|\.factory(\/|\b)|factory-ledger/;
