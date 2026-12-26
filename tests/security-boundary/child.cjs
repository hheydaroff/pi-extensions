// Drives the real security.ts as a herdr child: lane tier, no-fuse prompts, circuit breaker, spend caps, protected state.
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { execFileSync } = require("node:child_process");
const mod = require("./sec-ext.cjs");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "child-")));
const sh = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { stdio: "ignore" });
const main = path.join(tmp, "main"), wt = path.join(tmp, "wt");
fs.mkdirSync(main); sh(main, "init", "-q", "-b", "main");
sh(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x");
sh(main, "worktree", "add", "-q", "-b", "lane/a", wt);
fs.mkdirSync(path.join(wt, "dist"));

process.env.PI_SECURITY_CONFIG = path.join(__dirname, "fixture", "child-rules.json");
process.env.PI_SPEND_CONFIG = path.join(tmp, "none.json");
process.env.PI_NETWORK_ALLOWLIST = path.join(tmp, "allow.json");
fs.writeFileSync(process.env.PI_NETWORK_ALLOWLIST, JSON.stringify({ hosts: [{ host: "api.github.com", reason: "t", added: "2026-12-26", review: "2099-01-01" }] }));
const LEDGER = process.env.PI_APPROVAL_LEDGER;
const ledger = () => (fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : []);
let n = 0, bad = 0, seq = 0;
const t = async (name, fn) => { try { await fn(); n++; } catch (e) { bad++; console.log("FAIL", name, "\n ", e.message); } };

/** One fresh extension instance. role: "child" | "parent". */
async function session({ role = "child", cwd = wt, answers = [] } = {}) {
  seq++;
  const env = role === "child"
    ? { HERDR_SUBAGENT: "1", HERDR_PANE_ID: `pane${seq}`, HERDR_SUBAGENT_GROUP: process.env.TEST_GROUP || `grp${process.pid}`, HERDR_SUBAGENT_ROLE: "scout" }
    : { HERDR_SUBAGENT: "", HERDR_PANE_ID: `pane${seq}`, PI_SESSION_ID: `sess${seq}` };
  for (const [k, v] of Object.entries(env)) { if (v === "") delete process.env[k]; else process.env[k] = v; }
  const h = {}, entries = [], prompts = [];
  mod.default({ on: (e, f) => { h[e] = f; }, registerTool() {}, registerCommand() {}, appendEntry: (_k, e) => entries.push(e) });
  const queue = [...answers];
  const ctx = { cwd, hasUI: true, ui: { notify() {}, setStatus() {}, confirm: async (title, body, opts) => { prompts.push({ title, body, opts }); return queue.length ? queue.shift() : false; } } };
  await h.session_start(null, ctx);
  return {
    prompts, entries,
    call: async (toolName, input) => { const r = await h.tool_call({ toolName, input }, ctx); return { blocked: !!r?.block, reason: r?.reason ?? "" }; },
    bash: (command) => { const s = { toolName: "bash", input: { command } }; return h.tool_call(s, ctx).then((r) => ({ blocked: !!r?.block, reason: r?.reason ?? "" })); },
    spendMsg: (cost) => h.message_end({ message: { usage: { cost: { total: cost } } } }, ctx),
  };
}

(async () => {
  await t("child: rm inside own worktree runs without a prompt", async () => {
    const s = await session(); const r = await s.bash("rm -rf dist");
    assert.equal(r.blocked, false); assert.equal(s.prompts.length, 0);
    const rec = ledger().filter((x) => x.action === "approved_by_rule").pop();
    assert.equal(rec.decided_by, "lane-rule"); assert.match(rec.note, /lane-rm/); assert.equal(rec.child, true);
  });
  await t("child: rm outside the worktree still asks", async () => {
    const s = await session(); await s.bash("rm -rf /tmp/some-other-dir"); assert.equal(s.prompts.length, 1);
  });
  await t("child: rm of .git asks", async () => { const s = await session(); await s.bash("rm -rf .git"); assert.equal(s.prompts.length, 1); });
  await t("child: push own lane branch no prompt, main asks", async () => {
    const s = await session(); await s.bash("git push -u origin lane/a"); assert.equal(s.prompts.length, 0);
    await s.bash("git push origin HEAD:main"); assert.equal(s.prompts.length, 1);
  });
  await t("parent session never gets the lane tier", async () => {
    const s = await session({ role: "parent", cwd: wt }); await s.bash("rm -rf dist"); assert.equal(s.prompts.length, 1);
  });
  await t("allowlisted host: no prompt for anyone; other host asks", async () => {
    const s = await session({ role: "parent", cwd: main });
    await s.bash("curl -s https://api.github.com/zen"); assert.equal(s.prompts.length, 0);
    await s.bash("curl -s https://evil.example/x"); assert.equal(s.prompts.length, 1);
    assert.ok(ledger().some((x) => x.note?.startsWith("net-allowlist")));
  });
  await t("child prompt has no fuse; parent prompt keeps its fuse", async () => {
    const c = await session(); await c.bash("rm -rf /tmp/zz-a"); assert.equal(c.prompts[0].opts?.timeout, undefined);
    const p = await session({ role: "parent", cwd: main }); await p.bash("rm -rf /tmp/zz-b"); assert.ok(p.prompts[0].opts?.timeout >= 30000, JSON.stringify([p.prompts.length, p.prompts[0]?.opts, process.env.HERDR_SUBAGENT, process.env.PI_APPROVAL_TIMEOUT_MS]));
  });
  await t("circuit breaker: 3 denials in a row pause the child, owner says go on", async () => {
    const s = await session({ answers: [false, false, false, true, true] });
    for (let i = 0; i < 3; i++) await s.bash(`rm -rf /tmp/zz-${i}`);
    assert.equal(s.prompts.length, 3);
    const r = await s.bash("rm -rf /tmp/zz-4");
    assert.match(s.prompts[3].title, /repeated denials/); assert.equal(r.blocked, false);
  });
  await t("circuit breaker: owner says stop keeps blocking", async () => {
    const s = await session({ answers: [false, false, false, false] });
    for (let i = 0; i < 3; i++) await s.bash(`rm -rf /tmp/zy-${i}`);
    const r = await s.bash("rm -rf /tmp/zy-9"); assert.equal(r.blocked, true);
  });
  await t("protected state is invisible to a child, not to the parent", async () => {
    const c = await session(); const r = await c.bash("cat ~/.local/state/herdr-subagent/spend/x/y.json"); assert.equal(r.blocked, true);
    const w = await c.call("write", { path: "/x/spend-caps.json", content: "{}" }); assert.equal(w.blocked, true);
    const p = await session({ role: "parent", cwd: main }); const r2 = await p.bash("ls ~/.local/state/herdr-subagent/spend"); assert.equal(r2.blocked, false);
  });
  await t("file tools are judged by path: editing source that mentions the ledger is fine, touching the ledger is not", async () => {
    const c = await session();
    const ok = await c.call("edit", { path: "/repo/lane-guard/approval-report.mjs", edits: [{ oldText: "a", newText: "reads approval-ledger.jsonl and factory-ledger.jsonl and .factory/tasks.json" }] }); assert.equal(ok.blocked, false);
    const bad1 = await c.call("edit", { path: "/home/u/.pi/agent/approval-ledger.jsonl", edits: [] }); assert.equal(bad1.blocked, true);
    const bad2 = await c.call("read", { path: "/repo/.factory/tasks.json" }); assert.equal(bad2.blocked, true);
    const bad3 = await c.bash("cat /repo/.factory/tasks.json"); assert.equal(bad3.blocked, true);
  });
  // spend
  process.env.PI_SPEND_DIR = path.join(tmp, "spend");
  await t("spend: warn at 80% does not interrupt", async () => {
    const s = await session(); await s.spendMsg(8.2); const r = await s.bash("ls"); assert.equal(r.blocked, false); assert.equal(s.prompts.length, 0);
    assert.ok(ledger().some((x) => x.action === "spend_warning"));
  });
  await t("spend: cap asks the owner; yes extends and continues", async () => {
    const s = await session({ answers: [true] }); await s.spendMsg(10.5);
    const r = await s.bash("ls"); assert.equal(s.prompts.length, 1); assert.match(s.prompts[0].title, /Spend cap/); assert.equal(r.blocked, false);
    assert.equal(s.prompts[0].opts?.timeout, undefined);
    assert.ok(ledger().some((x) => x.action === "spend_extended" && x.extendedBy === 5));
    const r2 = await s.bash("ls"); assert.equal(r2.blocked, false); assert.equal(s.prompts.length, 1); // 10.5 < 15, no second prompt
  });
  await t("spend: no = pause with handoff; only HANDOFF writes pass; no second prompt", async () => {
    const s = await session({ answers: [false] }); await s.spendMsg(11);
    const r = await s.bash("ls"); assert.equal(r.blocked, true); assert.match(r.reason, /HANDOFF/);
    const r2 = await s.bash("echo hi"); assert.equal(r2.blocked, true); assert.equal(s.prompts.length, 1);
    const w = await s.call("write", { path: path.join(wt, "HANDOFF-a.md"), content: "state" }); assert.equal(w.blocked, false);
    const w2 = await s.call("write", { path: path.join(wt, "src.ts"), content: "x" }); assert.equal(w2.blocked, true);
    assert.ok(ledger().some((x) => x.action === "spend_stopped"));
  });
  await t("spend: session cap is the sum of children and pauses a cheap child", async () => {
    const group = `grp${process.pid}`;
    const spend = require("./spend.cjs");
    for (let i = 0; i < 6; i++) spend.record(group + "-x", `c${i}`, true, 9); // unrelated group, must not count
    for (let i = 0; i < 5; i++) spend.record(group, `other${i}`, true, 9.9); // 49.5 in this group
    const s = await session({ answers: [false] }); await s.spendMsg(1);
    const r = await s.bash("ls"); assert.equal(s.prompts.length, 1); assert.match(s.prompts[0].body, /session cap/); assert.equal(r.blocked, true);
  });
  await t("resumed session continues from recorded spend, role is stored", async () => {
    const spend = require("./spend.cjs"); const group = `grp${process.pid}-resume`; process.env.TEST_GROUP = group;
    spend.record(group, `pane${seq + 1}`, true, 9.5, "scout");
    const s = await session({ answers: [false] }); await s.spendMsg(1); // 9.5 + 1 = 10.5 >= $10
    const r = await s.bash("ls"); assert.equal(s.prompts.length, 1); assert.equal(r.blocked, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(process.env.PI_SPEND_DIR, group, `pane${seq}.json`), "utf8")).role, "scout");
    assert.ok(ledger().some((x) => x.role === "scout" && x.child));
    delete process.env.TEST_GROUP;
  });
  await t("declined session cap stops sibling children without a second prompt", async () => {
    const spend = require("./spend.cjs"); const group = `grp${process.pid}-sess`; process.env.TEST_GROUP = group;
    for (let i = 0; i < 5; i++) spend.record(group, `o${i}`, false, 9.9); // 49.5, parents have no child cap
    const a = await session({ answers: [false] }); await a.spendMsg(1);
    assert.equal((await a.bash("ls")).blocked, true); assert.equal(a.prompts.length, 1);
    const b = await session({ answers: [true, true] }); // would approve if asked
    const r = await b.bash("ls"); assert.equal(r.blocked, true); assert.equal(b.prompts.length, 0); assert.match(r.reason, /already declined/);
    delete process.env.TEST_GROUP;
  });
  await t("child at cap with 2 extensions used is stopped without a prompt", async () => {
    const spend = require("./spend.cjs"); const group = `grp${process.pid}-ext`; process.env.TEST_GROUP = group;
    const pane = `pane${seq + 1}`; spend.record(group, pane, true, 9.9, "scout");
    spend.extend(group, pane, "child"); spend.extend(group, pane, "child"); // cap now 20
    spend.record(group, pane, true, 20.5, "scout");
    const s = await session({ answers: [true] }); await s.spendMsg(0.01);
    const r = await s.bash("ls"); assert.equal(r.blocked, true); assert.equal(s.prompts.length, 0); assert.match(r.reason, /already used its 2 extensions/);
    delete process.env.TEST_GROUP;
  });
  await t("two children at the session cap at once: one prompt, the other follows the answer", async () => {
    const spend = require("./spend.cjs"); const group = `grp${process.pid}-race`; process.env.TEST_GROUP = group;
    for (let i = 0; i < 5; i++) spend.record(group, `q${i}`, false, 10.1);
    const a = await session({ answers: [true] }), b = await session({ answers: [true] });
    const [ra, rb] = await Promise.all([a.bash("ls"), b.bash("ls")]);
    assert.equal(a.prompts.length + b.prompts.length, 1); assert.equal(ra.blocked || rb.blocked, false);
    delete process.env.TEST_GROUP;
  });
  console.log(`child: ${n} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
})();
