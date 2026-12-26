// approval-report: pure report builder + CLI promote/demote against temp files.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "..", "lane-guard", "approval-report.mjs");
const { buildReport, factorySection } = await import(CLI);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rep-"));
let n = 0, bad = 0;
const t = (name, fn) => { try { fn(); n++; } catch (e) { bad++; console.log("FAIL", name, "\n ", e.message); } };

const now = Date.parse("2026-12-26T12:00:00Z"), ts = (d) => new Date(now - d * 86400_000).toISOString();
const rec = (o) => ({ ts: ts(1), decided_by: "owner", action: "approved_by_user", category: "bash.ask", rule: "outbound curl request", input: "curl https://raw.githubusercontent.com/a/b", child: false, pane: "p", ...o });
const records = [
  ...Array.from({ length: 6 }, () => rec({})),
  ...Array.from({ length: 5 }, () => rec({ input: "curl https://api.github.com/x" })),
  rec({ input: "curl https://api.github.com/x", action: "blocked_by_user" }),
  ...Array.from({ length: 3 }, () => rec({ input: "curl https://few.example.com" })),
  rec({ decided_by: "lane-rule", action: "approved_by_rule", note: "lane-rm: x", child: true }),
  rec({ category: "breaker", rule: "circuit-breaker", action: "breaker", child: true }),
  rec({ action: "spend_stopped", category: "spend", rule: "child-cap", child: true }),
  rec({ ts: ts(60) }), // outside the window
];
const allow = [{ host: "old.example.com", reason: "r", added: ts(80), review: ts(-5) }, { host: "api.github.com", reason: "r", added: ts(10), review: ts(-60) }];
const md = buildReport({ records, allow, spendRecs: [{ child: true, cost: 1 }, { child: true, cost: 2 }, { child: true, cost: 9 }, { child: false, cost: 50 }], now });

t("window excludes old records", () => assert.match(md, /18 ledger records/));
t("promotion candidate needs 5 asks and no denial", () => { assert.match(md, /`raw\.githubusercontent\.com`: asked 6x/); assert.doesNotMatch(md, /promote api\.github\.com/); assert.doesNotMatch(md, /promote few\.example\.com/); });
t("denial on a listed host is a demotion hint", () => assert.match(md, /Demotion hints[\s\S]*api\.github\.com/));
t("review soon flagged", () => assert.match(md, /old\.example\.com.*due/));
t("auto tier + breaker + spend", () => { assert.match(md, /lane-rm \| 1/); assert.match(md, /Circuit breaker fired 1x/); assert.match(md, /stopped 1/); });
t("per-role table, cap only with enough samples", () => {
  assert.match(md, /\| unlabelled \| 3 \| \$2\.00 \| \$9\.00 \| \$9\.00 \| \(need 5\+ children\) \|/);
  const m2 = buildReport({ records, allow, now, spendRecs: [...[1, 2, 3, 4, 5].map((c) => ({ child: true, role: "scout", cost: c })), { child: true, role: "build", cost: 7 }] });
  assert.match(m2, /\| scout \| 5 \| \$3\.00 \| \$5\.00 \| \$5\.00 \| \$9\.00 \|/); assert.match(m2, /\| build \| 1 \|/);
});
t("empty ledger does not crash", () => assert.match(buildReport({ records: [], allow: [], now }), /0 ledger records/));

const fr = (o) => ({ type: "task", ts: ts(1), outcome: "done", cost: 1, rounds: 1, ...o });
const frs = [fr({}), fr({ cost: 3, rounds: 2, outcome: "draft_pr" }), fr({ outcome: "needs_human", cost: 2 }), fr({ ts: ts(60), outcome: "abandoned" }),
  fr({ outcome: "human_result", human_result: "merged" }), fr({ outcome: "human_result", human_result: "merged" }), fr({ outcome: "human_result", human_result: "closed" }), fr({ outcome: "human_result", human_result: "closed", ts: ts(90) })];
t("factory: counts, cost, rework, needs-human, window", () => {
  const s = factorySection(frs, 30, now);
  assert.match(s, /^## Factory/); assert.match(s, /3 finished task\(s\)/); assert.match(s, /done 1, draft_pr 1, needs_human 1/);
  assert.match(s, /median cost: \$2\.00/); assert.match(s, /rework rate \(rounds>1\): 1\/3 \(33%\)/); assert.match(s, /needs-human rate: 33%/);
  assert.doesNotMatch(s, /abandoned/);
});
t("factory: merge rate maths from human_result in window", () => assert.match(factorySection(frs, 30, now), /merge rate: 67% \(merged 2 of 3/));
t("factory: no verdicts", () => assert.match(factorySection([fr({})], 30, now), /no verdicts yet/));
t("factory: empty, out-of-window and non-task give no section", () => {
  assert.equal(factorySection([], 30, now), ""); assert.equal(factorySection([fr({ ts: ts(60) })], 30, now), "");
  assert.equal(factorySection([fr({ type: "other" }), null, "x"], 30, now), ""); assert.equal(factorySection(undefined, 30, now), "");
});
t("factory: report unchanged without records, section appended with", () => {
  assert.equal(buildReport({ records, allow, now, factoryRecords: [] }), buildReport({ records, allow, now }));
  assert.match(buildReport({ records, allow, now, factoryRecords: frs }), /\n## Factory\n/);
});

const env = { ...process.env, PI_NETWORK_ALLOWLIST: path.join(tmp, "a.json"), PI_APPROVAL_LEDGER: path.join(tmp, "l.jsonl"), PI_SPEND_DIR: path.join(tmp, "s"), HERDR_SUBAGENT: "", FACTORY_LEDGER: path.join(tmp, "f.jsonl") };
const cli = (...a) => spawnSync("node", [CLI, ...a], { env, encoding: "utf8" });
t("promote needs a reason", () => assert.equal(cli("promote", "x.example.com").status, 1));
t("promote rejects junk host", () => assert.equal(cli("promote", "x y;rm", "--reason", "r").status, 1));
t("promote then list then demote", () => {
  assert.equal(cli("promote", "Docs.Example.com", "--reason", "docs", "--review-days", "30").status, 0);
  const l = JSON.parse(fs.readFileSync(env.PI_NETWORK_ALLOWLIST, "utf8")).hosts; assert.equal(l[0].host, "docs.example.com"); assert.equal(l[0].reason, "docs");
  assert.match(cli("allowlist").stdout, /docs\.example\.com/);
  assert.equal(cli("demote", "docs.example.com").status, 0); assert.equal(JSON.parse(fs.readFileSync(env.PI_NETWORK_ALLOWLIST, "utf8")).hosts.length, 0);
});
t("refused inside a child", () => assert.equal(spawnSync("node", [CLI, "promote", "x.example.com", "--reason", "r"], { env: { ...env, HERDR_SUBAGENT: "1" }, encoding: "utf8" }).status, 2));
t("report command runs on an empty ledger", () => assert.match(cli("report").stdout, /Approval report/));

t("factory ledger: missing file no section; corrupt line skipped", () => {
  assert.doesNotMatch(cli("report").stdout, /## Factory/);
  fs.writeFileSync(env.FACTORY_LEDGER, "{not json\n" + JSON.stringify({ type: "task", ts: new Date().toISOString(), outcome: "done", cost: 1 }) + "\n");
  const r = cli("report"); assert.equal(r.status, 0); assert.match(r.stdout, /## Factory\n1 finished task/);
});

// push: temp unix socket server, never the real socket
const { shorten, buildDigest } = await import(CLI);
const bad1 = [
  rec({ input: "curl https://tok3n:pw@secret.example.com/x?a=1" }), rec({ input: "curl https://ghp_ABC@leak.example.org/" }),
  rec({ input: "rm -rf /Users/hido/private/file.txt", cwd: "/Users/hido/proj-secret", rule: "outbound curl request" }),
  rec({ rule: "/Users/hido/evil path/x", category: "bash.ask" }), rec({ rule: "cat $(whoami)", category: "bash.ask" }),
  rec({ input: "curl https://web.example.com/", path: "/etc/passwd" }),
];
const dg = buildDigest({ records: [...bad1, ...records], allow, now });
t("digest holds no command, cwd, path or userinfo", () => {
  for (const w of ["tok3n", "pw@", "ghp_ABC", "rm -rf", "/Users/hido", "proj-secret", "private", "/etc/passwd", "whoami", "a=1", "http"]) assert.ok(!dg.includes(w), w);
  assert.match(dg, /Approval digest, last 7 days/);
});
t("userinfo urls yield the host only in the report too", () => {
  const m = buildReport({ records: bad1, allow: [], now });
  assert.ok(!m.includes("tok3n") && !m.includes("ghp_ABC")); assert.match(m, /secret\.example\.com/);
});
t("digest drops the role label and unsafe auto notes", () => {
  const d = buildDigest({ records: [rec({ decided_by: "lane-rule", action: "approved_by_rule", note: "/Users/x/y: z" })], now });
  assert.ok(!d.includes("/Users"));
  assert.ok(!dg.includes("unlabelled"));
});
t("digest lists promotion candidate host names only", () => assert.match(dg, /Hosts to review for the allowlist: raw\.githubusercontent\.com/));
t("report keeps odd auto-approval kinds (filter is not applied to it)", () => assert.match(buildReport({ records: [rec({ decided_by: "lane-rule", action: "approved_by_rule", note: "weird kind: x" })], allow: [], now }), /weird kind/));
t("shorten cuts on a line boundary within 1500", () => {
  const text = Array.from({ length: 200 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
  const s = shorten(text);
  assert.ok(s.length <= 1500);
  const lines = s.split("\n"); assert.equal(lines.pop(), "…(truncated)");
  assert.ok(lines.length > 10 && lines.every((l, i) => l === text.split("\n")[i]));
  assert.equal(shorten("short"), "short");
});
t("push refused inside a child", () => assert.equal(spawnSync("node", [CLI, "push"], { env: { ...env, HERDR_SUBAGENT: "1", PI_MATRIX_APPROVAL_SOCK: path.join(tmp, "none.sock") }, encoding: "utf8" }).status, 2));

const { spawn } = await import("node:child_process");
const net = await import("node:net");
const runPush = (sock) => new Promise((res) => {
  const p = spawn("node", [CLI, "push", "--days", "7"], { env: { ...env, PI_MATRIX_APPROVAL_SOCK: sock, PI_PUSH_ACK_MS: "400" } });
  let err = ""; p.stderr.on("data", (d) => (err += d)); p.on("close", (code) => res({ code, err }));
});
const serve = async (name, reply) => {
  const sock = path.join(tmp, name), got = [];
  const srv = net.createServer((c) => { let b = ""; c.on("data", (d) => { b += d; if (b.includes("\n")) { got.push(b.trim()); if (reply) c.write(reply + "\n"); } }); });
  await new Promise((r) => srv.listen(sock, r));
  return { sock, got, close: () => srv.close() };
};
let s = await serve("ok.sock", '{"type":"ok"}');
let r = await runPush(s.sock); s.close();
t("push ok exits 0 and sends one digest line", () => { assert.equal(r.code, 0); assert.equal(s.got.length, 1); const m = JSON.parse(s.got[0]); assert.equal(m.type, "digest"); assert.match(m.text, /Approval digest, last 7 days/); assert.ok(m.text.length <= 1500); });
s = await serve("err.sock", '{"type":"error"}');
r = await runPush(s.sock); s.close();
t("push error reply exits 1", () => assert.equal(r.code, 1));
r = await runPush(path.join(tmp, "missing.sock"));
t("push without socket exits 3", () => { assert.equal(r.code, 3); assert.match(r.err, /bridge not running/); });
s = await serve("silent.sock", null);
r = await runPush(s.sock); s.close();
t("push without ack exits 4", () => { assert.equal(r.code, 4); assert.match(r.err, /bridge did not acknowledge \(older bridge\?\)/); });

console.log(`report: ${n} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
