// Loads the DEPLOYED security.ts through pi's real extension loader (jiti, real typebox/virtual
// modules) and fires tool_call events at it. Complements harness.cjs (esbuild bundle of the source).
// Run: node tests/aws-guard/live.mjs   (after deploy.sh)
import os from "node:os";
import path from "node:path";

const PI = "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/";
const { loadExtensions, createExtensionRuntime } = await import(PI + "loader.js");
const SEC = path.join(os.homedir(), ".pi/agent/extensions/security.ts");
const CWD = process.cwd();

const bus = { emit() {}, on() { return () => {}; } };
const runtime = createExtensionRuntime();
for (const k of Object.keys(runtime)) if (typeof runtime[k] === "function" && !/^(trackEventBusSubscription|dispose|clear)/.test(k)) runtime[k] = () => undefined;
const res = await loadExtensions([SEC], CWD, bus, runtime);
console.log("load errors:", JSON.stringify(res.errors));
const ext = res.extensions[0];
const handlers = ext?.handlers.get("tool_call") ?? [];
console.log("tool_call handlers:", handlers.length);
if (!handlers.length) process.exit(1);

const prompts = [];
let answer = false;
const ctx = {
	cwd: CWD, hasUI: true,
	sessionManager: { getSessionId: () => "live", getSessionFile: () => undefined, getBranch: () => [], getEntries: () => [] },
	modelRegistry: {}, isIdle: () => true, abort() {}, hasPendingMessages: () => false, shutdown() {},
	ui: {
		notify() {}, setStatus() {}, setWidget() {}, theme: {},
		confirm: async (_t, b) => { prompts.push(String(b).split("\n").slice(0, 8).join(" | ")); return answer; },
		select: async (t) => { prompts.push("select:" + t); return undefined; },
		input: async () => undefined, custom: async () => undefined,
	},
};
for (const h of ext.handlers.get("session_start") ?? []) { try { await h({ type: "session_start", reason: "startup" }, ctx); } catch (e) { console.log("session_start:", e.message); } }

async function fire(toolName, input) {
	prompts.length = 0;
	let r;
	for (const h of handlers) { r = await h({ type: "tool_call", toolCallId: "t" + Math.random(), toolName, input }, ctx); if (r?.block) break; }
	return { blocked: !!r?.block, prompted: prompts.length, why: (r?.reason ?? "").split("\n")[0].slice(0, 60), prompt: (prompts[0] ?? "").slice(0, 150) };
}

const run = (c, p = "eu-main-admin") => ({ code: c, aws_profile: p });
const B = (s, o, x = "") => `await call_boto3(service_name="${s}", operation_name="${o}"${x})`;
// want: [blocked, prompted]
const cases = [
	["read cli passes", "bash", { command: "aws sts get-caller-identity --profile eu-main-admin" }, [false, 0]],
	["delete cli prompts (deny)", "bash", { command: "aws s3 rm s3://b/k --profile eu-main-admin" }, [true, 1]],
	["secret cli hard-blocks, no prompt", "bash", { command: "aws secretsmanager get-secret-value --secret-id s" }, [true, 0]],
	["git-prefix cannot hide delete", "bash", { command: "git status; aws ec2 terminate-instances --instance-ids i-1" }, [true, 1]],
	["mcp read passes", "mcp__aws__aws___run_script", run(B("ec2", "DescribeInstances")), [false, 0]],
	["mcp delete prompts (deny)", "mcp__aws__aws___run_script", run(B("s3", "DeleteBucket")), [true, 1]],
	["mcp ssm decrypt hard-blocks", "mcp__aws__aws___run_script", run(B("ssm", "GetParameter", ', params={"Name":"x","WithDecryption":True}')), [true, 0]],
	["mcp docs passes", "mcp__aws__aws___search_documentation", { search_phrase: "x" }, [false, 0]],
];
let fail = 0;
for (const [name, tool, input, [wb, wp]] of cases) {
	const r = await fire(tool, input);
	const ok = r.blocked === wb && r.prompted === wp;
	if (!ok) fail++;
	console.log(`${ok ? "PASS" : "FAIL"} ${name}  blocked=${r.blocked} prompted=${r.prompted} ${r.why}`);
	if (!ok || r.prompted) console.log("     prompt:", r.prompt);
}
answer = true; // even if the human approves the outside-cwd boundary prompt, zero-access must still block
const tok = await fire("read", { path: path.join(os.homedir(), ".aws", "sso", "cache", "x.json") });
const tokOk = tok.blocked && /bearer|token|zero/i.test(tok.why + tok.prompt);
if (!tokOk) fail++;
console.log(`${tokOk ? "PASS" : "FAIL"} sso token cache read blocked even if boundary approved  blocked=${tok.blocked} ${tok.why}`);
const r = await fire("bash", { command: "aws s3 rm s3://b/k" });
const ok = !r.blocked && r.prompted === 1;
if (!ok) fail++;
console.log(`${ok ? "PASS" : "FAIL"} human says yes -> runs  blocked=${r.blocked} prompted=${r.prompted}`);
console.log(fail ? `\n${fail} FAILED` : "\nall live checks passed");
process.exit(fail ? 1 : 0);
