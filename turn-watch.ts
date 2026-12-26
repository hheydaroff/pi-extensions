/**
 * turn-watch — warns when one session runs long, because the costliest sessions in the retro were single contexts
 * with thousands of turns ($567 over 3,889 turns), not fan-outs.
 *
 * Counts assistant messages in this session (a resumed session continues its count). At PI_TURN_WARN (default 800)
 * it notifies once; from PI_TURN_HARD (default 1000) it notifies again every 100 turns:
 * "write a handoff (HANDOFF-<topic>.md: done, next step, open questions) and continue in a fresh session".
 * It never blocks or injects anything; the decision stays with the owner.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const num = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

export function turnNotice(turns: number, warn: number, hard: number): string | null {
	if (turns === warn) return `📏 ${turns} turns in this session. Long contexts are the main cost driver: plan a handoff (done, next step, open questions) and continue fresh around ${hard}.`;
	if (turns >= hard && (turns - hard) % 100 === 0) return `📏 ${turns} turns. Write HANDOFF-<topic>.md now and continue in a fresh session (/handoff or /new); this context is expensive and degrading.`;
	return null;
}

export default function (pi: ExtensionAPI) {
	let turns = 0;
	const warn = num(process.env.PI_TURN_WARN, 800), hard = num(process.env.PI_TURN_HARD, 1000);
	pi.on("session_start", async (_e, ctx) => {
		try {
			const entries = (ctx as any).sessionManager?.getBranch?.() ?? (ctx as any).sessionManager?.getEntries?.() ?? [];
			turns = entries.filter((e: any) => e?.type === "message" && e.message?.role === "assistant").length;
		} catch { turns = 0; }
	});
	pi.on("message_end", async (event, ctx) => {
		if ((event as any).message?.role !== "assistant") return;
		turns++;
		const n = turnNotice(turns, warn, hard);
		if (n) { try { (ctx as any).ui?.notify?.(n, "warning"); } catch { /* headless */ } }
	});
}
