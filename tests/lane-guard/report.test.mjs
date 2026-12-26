// approval-report: pure report builder + CLI promote/demote against temp files.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "..", "lane-guard", "approval-report.mjs");
const { buildReport } = await import(CLI);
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

const env = { ...process.env, PI_NETWORK_ALLOWLIST: path.join(tmp, "a.json"), PI_APPROVAL_LEDGER: path.join(tmp, "l.jsonl"), PI_SPEND_DIR: path.join(tmp, "s"), HERDR_SUBAGENT: "" };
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

console.log(`report: ${n} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
