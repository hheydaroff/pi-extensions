// factory doctor: preflight checks. Pure logic with an injectable exec(cmd, args, {cwd}) -> {code, stdout}.
// Never reads secret files or env values; env is only tested for presence and only names are printed.
import path from "node:path";
import { createRunner } from "./runner.mjs";

const c = (name, status, detail) => ({ name, status, detail });
const BASES = ["main", "master", "develop", "trunk"];

export function parseRemote(url) {
	if (/github\.com[:/]/i.test(url)) return "github";
	if (/bitbucket\.org[:/]/i.test(url)) return "bitbucket";
	return "other";
}

export function runDoctor({ exec, top, env = {}, home = "", name = "herdr", runner = createRunner("herdr") }) {
	const run = (cmd, args) => exec(cmd, args, { cwd: top });
	const onPath = (bin) => run("bash", ["-c", 'command -v "$1" >/dev/null 2>&1', "_", bin]).code === 0;
	const out = [];

	const inRepo = run("git", ["rev-parse", "--git-dir"]).code === 0;
	if (!inRepo) {
		out.push(c("git repo", "fail", `${top} is not a git repository`));
	} else {
		const base = BASES.find((b) => run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`]).code === 0);
		out.push(base ? c("git repo", "ok", `base branch ${base}`) : c("git repo", "fail", `no base branch (${BASES.join("/")})`));
	}

	for (const bin of runner.requires) out.push(onPath(bin) ? c(bin, "ok", "on PATH") : c(bin, "fail", "not on PATH"));
	for (const bin of ["tmo", "resource-lock"]) {
		out.push(onPath(bin) ? c(bin, "ok", "on PATH") : c(bin, "warn", "not on PATH (timeouts / shared-resource locks unavailable)"));
	}
	if (name !== "herdr") out.push(c("runner guard", "warn", "no approval or spend guard for this runner"));

	const verify = path.join(top, "scripts", "verify.sh");
	if (run("test", ["-f", verify]).code !== 0) out.push(c("scripts/verify.sh", "fail", "missing"));
	else if (run("test", ["-r", verify]).code !== 0) out.push(c("scripts/verify.sh", "fail", "not readable"));
	else out.push(c("scripts/verify.sh", "ok", "present and readable"));

	out.push(run("git", ["check-ignore", "-q", ".factory/x"]).code === 0
		? c(".factory gitignored", "ok", ".factory/ is ignored")
		: c(".factory gitignored", "fail", "add .factory/ to .gitignore"));

	const hp = run("git", ["config", "--get", "core.hooksPath"]);
	out.push(hp.code === 0 && (hp.stdout || "").trim()
		? c("pre-push hook", "ok", `core.hooksPath=${hp.stdout.trim()}`)
		: c("pre-push hook", "fail", "core.hooksPath unset; run: factory hook install"));

	const rem = run("git", ["remote", "get-url", "origin"]);
	const url = (rem.stdout || "").trim();
	if (rem.code !== 0 || !url) {
		out.push(c("remote", "warn", "no origin remote; ship will not push or open a PR"));
	} else {
		const provider = parseRemote(url);
		out.push(c("remote", "ok", `provider ${provider}`));
		if (provider === "github") {
			if (!onPath("gh")) out.push(c("gh", "fail", "gh not on PATH"));
			else {
				out.push(c("gh", "ok", "on PATH"));
				out.push(run("gh", ["auth", "status"]).code === 0 ? c("gh auth", "ok", "gh auth status") : c("gh auth", "warn", "gh auth status failed; run: gh auth login"));
			}
		} else if (provider === "bitbucket") {
			const bb = path.join(home, ".agents/skills/pr-create/scripts/bb.sh");
			if (run("test", ["-f", bb]).code === 0) out.push(c("bb.sh", "ok", "pr-create skill script present"));
			else out.push(c("bb.sh", "fail", "pr-create bb.sh missing"));
			const set = (n) => typeof env[n] === "string" && env[n] !== "";
			const names = set("BITBUCKET_TOKEN") ? ["BITBUCKET_TOKEN"]
				: set("BITBUCKET_USERNAME") && set("BITBUCKET_APP_PASSWORD") ? ["BITBUCKET_USERNAME", "BITBUCKET_APP_PASSWORD"] : [];
			out.push(names.length ? c("bitbucket auth", "ok", `env set: ${names.join(", ")}`)
				: c("bitbucket auth", "warn", "env not set: BITBUCKET_TOKEN (or BITBUCKET_USERNAME + BITBUCKET_APP_PASSWORD)"));
		} else {
			out.push(c("remote provider", "warn", "unknown provider; ship will push only"));
		}
	}
	return out;
}

export const exitCode = (checks) => (checks.some((x) => x.status === "fail") ? 1 : 0);

export function formatDoctor(checks) {
	const tag = { ok: "ok  ", warn: "warn", fail: "FAIL" };
	const n = (s) => checks.filter((x) => x.status === s).length;
	return [...checks.map((x) => `${tag[x.status]} ${x.name}: ${x.detail}`), `${n("ok")} ok, ${n("warn")} warn, ${n("fail")} FAIL`].join("\n");
}
