/**
 * AWS guard: decides whether an AWS call made by the agent may run.
 *
 *   allow  = the operation is a read AWS itself classifies as read (read-ops.json)
 *   block  = it would hand secrets / credentials to the agent (SECRET_OPS below)
 *   ask    = anything else: a change, or an operation AWS has not classified
 *
 * Pure functions, no pi imports, so tests can drive them directly. security.ts does
 * the prompting, auditing and blocking.
 *
 * Surfaces covered: `aws ...` in bash / spool_run, the AWS MCP server's run_script
 * (call_boto3 calls) and get_presigned_url. Unknown or dynamic input fails to "ask".
 */
import READ_OPS from "./read-ops.json";

export type AwsVerdict = "allow" | "ask" | "block";
export interface AwsDecision {
	verdict: AwsVerdict;
	/** Human-readable items that caused ask/block, e.g. "ec2 TerminateInstances". */
	items: string[];
	profile?: string;
}

const norm = (s: string) => s.toLowerCase().replace(/[_-]/g, "");
const RANK: Record<AwsVerdict, number> = { allow: 0, ask: 1, block: 2 };

// ── Read set ──────────────────────────────────────────────────────────────────

const readSets = new Map<string, Set<string>>();
function readSet(service: string): Set<string> | undefined {
	let s = readSets.get(service);
	if (!s) {
		const raw = (READ_OPS as { svc: Record<string, string> }).svc[service];
		if (!raw) return undefined;
		s = new Set(raw.split(" "));
		readSets.set(service, s);
	}
	return s;
}

/** CLI service name -> SDK (boto3) service name. Everything else is identical. */
const CLI_TO_SDK: Record<string, string> = { s3api: "s3" };

// ── Operations that must never reach the agent ───────────────────────────────
// AWS files many of these under "Read", so read-ops.json alone would allow them.
// Each key is `<sdk service>.<normalised operation>`.
const SECRET_OPS = new Set<string>([
	// stored secrets
	"secretsmanager.getsecretvalue", "secretsmanager.batchgetsecretvalue",
	// decrypt / key material
	"kms.decrypt", "kms.generatedatakey", "kms.generatedatakeypair", "kms.reencrypt",
	// credential / token issuance
	"sts.assumerole", "sts.assumerolewithsaml", "sts.assumerolewithwebidentity", "sts.assumeroot",
	"sts.getsessiontoken", "sts.getfederationtoken", "sts.getwebidentitytoken",
	"sso.getrolecredentials", "sso-oidc.createtoken", "sso-oidc.createtokenwithiam",
	"sso-oidc.registerclient", "sso-oidc.startdeviceauthorization",
	"cognito-identity.getcredentialsforidentity", "cognito-identity.getopenidtoken",
	"cognito-identity.getopenidtokenfordeveloperidentity",
	"ecr.getauthorizationtoken", "ecr-public.getauthorizationtoken", "codeartifact.getauthorizationtoken",
	"redshift.getclustercredentials", "redshift.getclustercredentialswithiam", "redshift-serverless.getcredentials",
	"lightsail.getinstanceaccessdetails", "lightsail.downloaddefaultkeypair", "lightsail.getkeypair",
	"mwaa.createclitoken", "mwaa.createweblogintoken",
	"ec2.getpassworddata", "ec2.createkeypair",
	// minting long-lived credentials
	"iam.createaccesskey", "iam.createloginprofile", "iam.updateloginprofile",
	"iam.createservicespecificcredential", "iam.resetservicespecificcredential",
	// CLI-only commands (not API operations)
	"eks.gettoken", "ecr.getloginpassword", "rds.generatedbauthtoken", "configure.exportcredentials",
]);

/** Secret only when a particular argument is set. Tested against normalised arg text. */
const SECRET_WITH_ARG: Array<{ key: string; cli: RegExp; script: RegExp }> = [
	{ key: "ssm.getparameter", cli: /^(?!.*nowithdecryption).*withdecryption/, script: /withdecryption\W{0,6}true/ },
	{ key: "ssm.getparameters", cli: /^(?!.*nowithdecryption).*withdecryption/, script: /withdecryption\W{0,6}true/ },
	{ key: "ssm.getparametersbypath", cli: /^(?!.*nowithdecryption).*withdecryption/, script: /withdecryption\W{0,6}true/ },
	{ key: "ssm.getparameterhistory", cli: /^(?!.*nowithdecryption).*withdecryption/, script: /withdecryption\W{0,6}true/ },
	{ key: "apigateway.getapikey", cli: /^(?!.*noincludevalue).*includevalue/, script: /includevalue\W{0,6}true/ },
	{ key: "apigateway.getapikeys", cli: /^(?!.*noincludevalue).*includevalue/, script: /includevalue\W{0,6}true/ },
];

export const SECRET_GUIDANCE =
	"This call would return a secret, credential, token or key to the agent, so it is blocked outright. " +
	"If it is a must-have, do NOT retry and do NOT route around it (another AWS service, boto3, run_script, python, curl). " +
	"Instead give the user the COMPLETE command (aws CLI form, with --profile and --region filled in), explain why it is needed, " +
	"and ask them to run it themselves in their own terminal. Then continue from what they tell you, " +
	"asking them not to paste the secret value itself unless it is unavoidable.";

export const ASK_DENIED_GUIDANCE =
	"The user did not approve this AWS operation. It changes AWS state or is not known to be read-only. " +
	"Do not retry it, and do not route around it through another tool (aws CLI, boto3, run_script, IaC). " +
	"Describe the exact change you wanted and why, and let the user decide or run it themselves.";

/** Decide one `<service> <operation>`; `argText` is normalised text of the call's arguments. */
function decideOp(sdkService: string, op: string, argText: string, mode: "cli" | "script"): AwsVerdict {
	const key = `${sdkService}.${op}`;
	if (SECRET_OPS.has(key)) return "block";
	for (const r of SECRET_WITH_ARG) {
		if (r.key === key && (mode === "cli" ? r.cli : r.script).test(argText)) return "block";
	}
	return readSet(sdkService)?.has(op) ? "allow" : "ask";
}

function worst(a: AwsDecision, v: AwsVerdict, item?: string) {
	if (v !== "allow" && item) a.items.push(item);
	if (RANK[v] > RANK[a.verdict]) a.verdict = v;
}

// ── aws CLI in a shell command ───────────────────────────────────────────────

const GLOBAL_OPTS_WITH_VALUE = new Set([
	"--profile", "--region", "--output", "--endpoint-url", "--query", "--ca-bundle", "--color",
	"--cli-read-timeout", "--cli-connect-timeout", "--cli-binary-format",
]);

/** Shell-ish tokenizer for one command: stops at an unquoted control operator. */
function tokenize(s: string): string[] {
	const out: string[] = [];
	let cur = "", has = false, q: string | null = null;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (q) {
			if (c === q) q = null;
			else if (c === "\\" && q === '"' && i + 1 < s.length) cur += s[++i];
			else cur += c;
			continue;
		}
		if (c === "'" || c === '"') { q = c; has = true; continue; }
		if (c === "\\" && i + 1 < s.length) {
			if (s[i + 1] === "\n") { i++; continue; } // line continuation
			cur += s[++i]; has = true; continue;
		}
		if (c === ";" || c === "&" || c === "|" || c === "\n" || c === ")" || c === "`") break;
		if (c === " " || c === "\t") { if (has || cur) { out.push(cur); cur = ""; has = false; } continue; }
		cur += c; has = true;
	}
	if (has || cur) out.push(cur);
	return out;
}

const isDynamic = (t: string) => /[$`]/.test(t);

/** Local-only CLI commands and customisations that are not API operations. */
function decideCustom(service: string, op: string | undefined, rest: string[], argText: string): AwsVerdict | undefined {
	if (op === undefined || op === "help" || op === "wait") return "allow"; // help text / polling
	if (service === "s3") {
		return op === "ls" ? "allow" : "ask"; // cp mv rm sync mb rb presign website
	}
	if (service === "configure") {
		if (op === "list" || op === "list-profiles") return "allow";
		if (op === "export-credentials") return "block";
		if (op === "get") {
			return /secret|session_?token|access_?key/.test(norm(rest[0] ?? "")) ? "block" : "allow";
		}
		return "ask"; // set, import, sso, sso-session, add-model ...
	}
	if (service === "login") return "allow"; // `aws login`: browser sign-in
	if (service === "sso" && op === "login") return "allow";
	if (service === "eks" && op === "get-token") return "block";
	if (service === "ecr" && op === "get-login-password") return "block";
	if (service === "rds" && op === "generate-db-auth-token") return "block";
	if (service === "logs" && op === "tail") return "allow";
	if (service === "eks" && op === "update-kubeconfig") return "ask";
	return undefined;
}

export function classifyAwsCli(command: string): AwsDecision {
	const d: AwsDecision = { verdict: "allow", items: [] };
	const profileM = /(?:--profile[ =]|AWS_PROFILE=)["']?([\w.@+-]+)/.exec(command);
	if (profileM) d.profile = profileM[1];

	// `aws` as a command word: start of line, after a separator/paren/quote/$( , or via a path ending /aws
	const re = /(?:^|[\s;&|(){}`'"]|\/)aws(?=[ \t])/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(command))) {
		const toks = tokenize(command.slice(m.index + m[0].length));
		// skip global options
		const pos: string[] = [];
		for (let i = 0; i < toks.length; i++) {
			const t = toks[i];
			if (t.startsWith("--") && !t.includes("=") && GLOBAL_OPTS_WITH_VALUE.has(t) && pos.length === 0) { i++; continue; }
			if (pos.length === 0 && t.startsWith("-")) continue;
			pos.push(t);
		}
		const service = (pos[0] ?? "").toLowerCase();
		if (!service || service === "help" || service === "version") continue; // bare `aws`
		const shown = pos.slice(0, 2).join(" ");
		if (pos.slice(0, 2).some(isDynamic)) { worst(d, "ask", `aws ${shown} (dynamic service/operation)`); continue; }

		const op = pos[1]?.toLowerCase();
		const argText = norm(toks.join(" "));
		const custom = decideCustom(service, op, pos.slice(2), argText);
		if (custom) { worst(d, custom, `aws ${shown}`); continue; }

		const sdk = CLI_TO_SDK[service] ?? service;
		worst(d, decideOp(sdk, norm(op ?? ""), argText, "cli"), `aws ${shown}`);
	}
	return d;
}

// ── MCP run_script (Python, call_boto3) ──────────────────────────────────────

/** Text between the parentheses starting at `open` (index of "("), string-aware. Null if unbalanced. */
function balanced(code: string, open: number): string | null {
	let depth = 0, q: string | null = null;
	for (let i = open; i < code.length; i++) {
		const c = code[i];
		if (q) { if (c === "\\") i++; else if (c === q) q = null; continue; }
		if (c === "'" || c === '"') { q = c; continue; }
		if (c === "(") depth++;
		else if (c === ")" && --depth === 0) return code.slice(open + 1, i);
	}
	return null;
}

const kwLiteral = (args: string, name: string) =>
	new RegExp(`(?:^|[\\s,(])${name}\\s*=\\s*(['"])([^'"\\n]+)\\1`).exec(args)?.[2];

export function classifyRunScript(code: string, profile?: string): AwsDecision {
	const d: AwsDecision = { verdict: "allow", items: [], profile };
	const argText = norm(code);

	// Escape hatches that hide which API is called
	if (/(?<![\w.])(exec|eval|compile|__import__|globals|locals|getattr)\s*\(|\bimportlib\b/.test(code)) {
		worst(d, "ask", "script uses exec/eval/getattr/importlib (cannot tell which API it calls)");
	}
	// Other aws_mcp helpers can do anything call_boto3 can
	for (const am of code.matchAll(/\baws_mcp\s*\.\s*(\w+)/g)) {
		if (am[1] !== "search_functions") worst(d, "ask", `aws_mcp.${am[1]} (higher-level helper, not inspectable)`);
	}

	const all = [...code.matchAll(/\bcall_boto3\b/g)];
	let direct = 0;
	for (const cm of all) {
		const after = code.slice(cm.index! + cm[0].length);
		const open = after.search(/\S/);
		if (open < 0 || after[open] !== "(") continue; // alias / reference: counted below
		// not a `def call_boto3(` re-definition
		if (/\bdef\s+$/.test(code.slice(0, cm.index!))) continue;
		direct++;
		const args = balanced(code, cm.index! + cm[0].length + open);
		const svc = args && kwLiteral(args, "service_name");
		const op = args && kwLiteral(args, "operation_name");
		if (!svc || !op || (args && args.includes("**"))) {
			worst(d, "ask", "call_boto3 with a non-literal service/operation");
			continue;
		}
		const sdk = svc.toLowerCase();
		worst(d, decideOp(CLI_TO_SDK[sdk] ?? sdk, norm(op), argText, "script"), `${svc} ${op}`);
	}
	const refs = all.filter((cm) => {
		const after = code.slice(cm.index! + cm[0].length).trimStart();
		return after[0] !== "(" && !/\bdef\s+$/.test(code.slice(0, cm.index!));
	}).length;
	if (refs > 0) worst(d, "ask", "call_boto3 used as a value (alias or callback)");
	return d;
}

// ── MCP get_presigned_url ────────────────────────────────────────────────────

export function classifyPresign(input: unknown): AwsDecision {
	const d: AwsDecision = { verdict: "allow", items: [] };
	const reqs = (input as { requests?: unknown })?.requests;
	if (!Array.isArray(reqs) || reqs.length === 0) { worst(d, "ask", "get_presigned_url with unreadable requests"); return d; }
	for (const r of reqs as Array<{ operation?: string; bucket?: string; key?: string }>) {
		if (r?.operation !== "download") worst(d, "ask", `${r?.operation ?? "?"} URL for s3://${r?.bucket}/${r?.key} (upload = write)`);
	}
	return d;
}

// ── MCP tool names ───────────────────────────────────────────────────────────

/** AWS MCP tools that only read public documentation / metadata. */
const SAFE_MCP_TOOLS = new Set([
	"get_tasks", "get_regional_availability", "list_regions", "read_documentation", "retrieve_skill", "search_documentation",
]);

/** `mcp__aws__aws___run_script` -> "run_script"; null if the tool is not from the AWS MCP server. */
export function awsMcpToolName(toolName: string): string | null {
	const m = /^mcp__aws\w*?__(?:aws___)?(\w+)$/.exec(toolName);
	return m ? m[1] : null;
}

export function classifyAwsMcp(toolName: string, input: any): AwsDecision | null {
	const t = awsMcpToolName(toolName);
	if (!t) return null;
	if (t === "run_script") return classifyRunScript(String(input?.code ?? ""), input?.aws_profile);
	if (t === "get_presigned_url") return { ...classifyPresign(input), profile: input?.aws_profile };
	if (SAFE_MCP_TOOLS.has(t)) return { verdict: "allow", items: [] };
	return { verdict: "ask", items: [`unknown AWS MCP tool ${t}`], profile: input?.aws_profile };
}
