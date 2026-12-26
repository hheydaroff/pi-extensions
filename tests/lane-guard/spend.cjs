var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// ../../lane-guard/spend.ts
var spend_exports = {};
__export(spend_exports, {
  DEFAULT_CFG: () => DEFAULT_CFG,
  PROTECTED_STATE: () => PROTECTED_STATE,
  check: () => check,
  extend: () => extend,
  extensionsExhausted: () => extensionsExhausted,
  groupTotal: () => groupTotal,
  loadCfg: () => loadCfg,
  record: () => record,
  recorded: () => recorded,
  spendDir: () => spendDir,
  stopSession: () => stopSession,
  withAskLock: () => withAskLock
});
module.exports = __toCommonJS(spend_exports);
var fs = __toESM(require("node:fs"));
var os = __toESM(require("node:os"));
var path = __toESM(require("node:path"));
var DEFAULT_CFG = { child: 10, session: 50, warnAt: 0.8, maxExtensions: 2, extendChild: 5, extendSession: 25 };
var spendDir = () => process.env.PI_SPEND_DIR || path.join(os.homedir(), ".local", "state", "herdr-subagent", "spend");
var cfgPath = () => process.env.PI_SPEND_CONFIG || path.join(os.homedir(), ".pi", "agent", "spend-caps.json");
function loadCfg() {
  try {
    const j = JSON.parse(fs.readFileSync(cfgPath(), "utf8"));
    const out = { ...DEFAULT_CFG };
    for (const k of Object.keys(DEFAULT_CFG)) if (typeof j[k] === "number" && j[k] > 0) out[k] = j[k];
    return out;
  } catch {
    return { ...DEFAULT_CFG };
  }
}
var safe = (s) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "x";
var groupDir = (g) => path.join(spendDir(), safe(g));
var readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};
var writeJson = (f, o) => {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 448 });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(o), { mode: 384 });
  fs.renameSync(tmp, f);
};
var recorded = (group, pane) => readJson(path.join(groupDir(group), `${safe(pane)}.json`))?.cost ?? 0;
function record(group, pane, child, cost, role = "") {
  try {
    const f = path.join(groupDir(group), `${safe(pane)}.json`);
    const old = readJson(f) ?? {};
    writeJson(f, { pane, child, role: role || old.role || "", cost, ts: Date.now(), extra: old.extra ?? 0, extensions: old.extensions ?? 0 });
  } catch {
  }
}
var groupTotal = (group) => {
  try {
    return fs.readdirSync(groupDir(group)).filter((n) => n.endsWith(".json") && !n.startsWith("_")).reduce((s, n) => s + (readJson(path.join(groupDir(group), n))?.cost ?? 0), 0);
  } catch {
    return 0;
  }
};
var sessionExtra = (group) => readJson(path.join(groupDir(group), "_session.json"))?.extra ?? 0;
function stopSession(group) {
  try {
    const f = path.join(groupDir(group), "_session.json");
    writeJson(f, { ...readJson(f) ?? {}, stopped: true, ts: Date.now() });
  } catch {
  }
}
var sessionStopped = (group) => !!readJson(path.join(groupDir(group), "_session.json"))?.stopped;
function check(group, pane, child, cfg = loadCfg()) {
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
var extensionsExhausted = (extensions, cfg = loadCfg()) => extensions >= cfg.maxExtensions;
var alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};
async function withAskLock(group, fn, pollMs = 300) {
  const d = path.join(groupDir(group), "_ask.lock");
  fs.mkdirSync(groupDir(group), { recursive: true, mode: 448 });
  for (; ; ) {
    try {
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, "pid"), String(process.pid));
      break;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      const pid = Number(fs.readFileSync(path.join(d, "pid"), "utf8").trim() || 0);
      if (!pid || !alive(pid)) {
        try {
          fs.rmSync(d, { recursive: true, force: true });
        } catch {
        }
        continue;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
    }
  }
}
function extend(group, pane, scope, cfg = loadCfg()) {
  if (scope === "session") {
    const f2 = path.join(groupDir(group), "_session.json");
    const extra = (readJson(f2)?.extra ?? 0) + cfg.extendSession;
    writeJson(f2, { extra, stopped: false, ts: Date.now() });
    return cfg.session + extra;
  }
  const f = path.join(groupDir(group), `${safe(pane)}.json`);
  const me = readJson(f) ?? { pane, child: true, cost: 0, ts: Date.now(), extra: 0, extensions: 0 };
  me.extra = (me.extra ?? 0) + cfg.extendChild;
  me.extensions = (me.extensions ?? 0) + 1;
  writeJson(f, me);
  return cfg.child + me.extra;
}
var PROTECTED_STATE = /herdr-subagent\/spend|approval-report(?![.\w-])|spend-caps\.json|approval-ledger|network-allowlist|\.factory(\/|\b)|factory-ledger/;
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  DEFAULT_CFG,
  PROTECTED_STATE,
  check,
  extend,
  extensionsExhausted,
  groupTotal,
  loadCfg,
  record,
  recorded,
  spendDir,
  stopSession,
  withAskLock
});
