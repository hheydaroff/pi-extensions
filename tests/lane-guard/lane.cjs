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

// ../../lane-guard/lane.ts
var lane_exports = {};
__export(lane_exports, {
  PROTECTED_BRANCHES: () => PROTECTED_BRANCHES,
  allowlistPath: () => allowlistPath,
  autoDecision: () => autoDecision,
  identity: () => identity,
  laneContext: () => laneContext,
  loadAllowlist: () => loadAllowlist,
  networkAllowlisted: () => networkAllowlisted,
  pushOwnBranch: () => pushOwnBranch,
  rmInsideWorktree: () => rmInsideWorktree,
  words: () => words
});
module.exports = __toCommonJS(lane_exports);
var fs = __toESM(require("node:fs"));
var os = __toESM(require("node:os"));
var path = __toESM(require("node:path"));
var import_node_child_process = require("node:child_process");
var PROTECTED_BRANCHES = /^(main|master|develop|development|dev|trunk|staging|stage|production|prod|release([/-].*)?|hotfix([/-].*)?)$/i;
var git = (cwd, args) => {
  try {
    return (0, import_node_child_process.execFileSync)("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 3e3, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};
function identity(env = process.env) {
  const child = !!env.HERDR_SUBAGENT;
  const pane = env.HERDR_PANE_ID || `pid${process.pid}`;
  const group = (child ? env.HERDR_SUBAGENT_GROUP : env.PI_SESSION_ID) || pane || "nogroup";
  return { child, group, pane, role: env.HERDR_SUBAGENT_ROLE || (child ? "unknown" : "parent") };
}
function laneContext(cwd, env = process.env) {
  const { child, group, pane } = identity(env);
  let worktree = null;
  let branch = null;
  if (child) {
    const top = git(cwd, ["rev-parse", "--show-toplevel"]);
    const gitDir = git(cwd, ["rev-parse", "--absolute-git-dir"]);
    const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (top && gitDir && common && path.resolve(gitDir) !== path.resolve(common)) {
      try {
        worktree = fs.realpathSync(top);
      } catch {
        worktree = null;
      }
      branch = git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]) || null;
    }
  }
  return { child, worktree, branch, group, pane };
}
var COMPOUND = /[;&`\n<>]|\$\(|\|\|/;
function words(cmd) {
  const s = cmd.trim();
  if (!s || COMPOUND.test(s) || s.includes("|")) return null;
  const out = [];
  let cur = "", q = null, has = false;
  for (const ch of s) {
    if (q) {
      if (ch === q) q = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur || has) out.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += ch;
  }
  if (q) return null;
  if (cur || has) out.push(cur);
  return out;
}
function realpathLoose(p) {
  let head = p, tail = "";
  for (; ; ) {
    try {
      return path.join(fs.realpathSync(head), tail);
    } catch {
    }
    const parent = path.dirname(head);
    if (parent === head) return p;
    tail = path.join(path.basename(head), tail);
    head = parent;
  }
}
function rmInsideWorktree(cmd, cwd, lane) {
  if (!lane.child || !lane.worktree) return null;
  const w = words(cmd);
  if (!w || w[0] !== "rm") return null;
  const paths = [];
  let dashdash = false;
  for (const a of w.slice(1)) {
    if (!dashdash && a === "--") {
      dashdash = true;
      continue;
    }
    if (!dashdash && a.startsWith("-")) {
      if (a.startsWith("--no-preserve-root")) return null;
      continue;
    }
    paths.push(a);
  }
  if (!paths.length) return null;
  const root = lane.worktree;
  for (const p of paths) {
    if (/[$~]/.test(p) || p.startsWith("~")) return null;
    const abs = path.resolve(cwd, p);
    const real = realpathLoose(abs);
    const rel = path.relative(root, real);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    const relAbs = path.relative(root, path.resolve(abs));
    if (!relAbs || relAbs.startsWith("..")) return null;
    if (rel.split(path.sep)[0] === ".git" || relAbs.split(path.sep)[0] === ".git") return null;
    if (rel.split(path.sep).includes(".git")) return null;
  }
  return { kind: "lane-rm", why: `delete inside own worktree ${root}`, covers: /^recursive delete/i };
}
function pushOwnBranch(cmd, lane) {
  if (!lane.child || !lane.worktree || !lane.branch) return null;
  if (PROTECTED_BRANCHES.test(lane.branch)) return null;
  const w = words(cmd);
  if (!w || w[0] !== "git" || w[1] !== "push") return null;
  const pos = [];
  for (const a of w.slice(2)) {
    if (a === "-u" || a === "--set-upstream" || a === "-q" || a === "--quiet" || a === "-v" || a === "--verbose") continue;
    if (a.startsWith("-")) return null;
    pos.push(a);
  }
  if (pos.length > 2) return null;
  if (pos.length < 2) {
    if (pos.length === 1 && !/^[A-Za-z0-9._-]+$/.test(pos[0])) return null;
    const def = git(lane.worktree, ["config", "--get", "push.default"]) ?? "";
    const remotePush = git(lane.worktree, ["config", "--get-regexp", "^remote\\..*\\.push$"]) ?? "";
    const pushRemote = git(lane.worktree, ["config", "--get", `branch.${lane.branch}.pushRemote`]) ?? "";
    if (!["", "simple", "current"].includes(def.trim()) || remotePush.trim() || pushRemote.trim()) return null;
    return { kind: "lane-push", why: `bare push of own lane branch ${lane.branch}`, covers: /git push/i };
  }
  const [remote, spec] = pos;
  if (!/^[A-Za-z0-9._-]+$/.test(remote)) return null;
  if (spec !== void 0) {
    if (spec.startsWith("+") || spec.includes("*")) return null;
    const [src, dst, extra] = spec.split(":");
    if (extra !== void 0) return null;
    const d = dst ?? src;
    const srcOk = src === "HEAD" || src === lane.branch;
    const dstOk = d === lane.branch || d === "HEAD" && src === "HEAD";
    if (!srcOk || !dstOk || !src || PROTECTED_BRANCHES.test(d)) return null;
  }
  return { kind: "lane-push", why: `push to own lane branch ${lane.branch}`, covers: /git push/i };
}
var allowlistPath = () => process.env.PI_NETWORK_ALLOWLIST || path.join(os.homedir(), ".pi", "agent", "network-allowlist.json");
function loadAllowlist(now = Date.now()) {
  try {
    const j = JSON.parse(fs.readFileSync(allowlistPath(), "utf8"));
    return (Array.isArray(j.hosts) ? j.hosts : []).filter(
      (e) => e && typeof e.host === "string" && e.review && Date.parse(e.review) > now
      // expired review = ask again
    );
  } catch {
    return [];
  }
}
var SAFE_FILTERS = /* @__PURE__ */ new Set(["head", "tail", "jq", "grep", "wc", "sort", "uniq", "cut", "tr"]);
var BAD_CURL_FLAG = /^(-[A-Za-z]*[dFTKuEbcxoO][A-Za-z]*|--(data.*|form.*|upload-file|json|user|proxy.*|cookie.*|cert.*|netrc.*|config|output.*|remote-name.*|unix-socket|request-target))$/;
function networkAllowlisted(cmd, list = loadAllowlist()) {
  if (!list.length) return null;
  const s = cmd.trim();
  if (/[;&`\n<>]|\$\(|\|\|/.test(s)) return null;
  const segs = s.split("|").map((x) => x.trim());
  if (segs.slice(1).some((x) => !SAFE_FILTERS.has(x.split(/\s+/)[0]))) return null;
  const w = words(segs[0]);
  if (!w || w[0] !== "curl" && w[0] !== "wget") return null;
  const hosts = /* @__PURE__ */ new Set();
  for (let i = 1; i < w.length; i++) {
    const a = w[i];
    if (a === "-X" || a === "--request") {
      if (!/^(GET|HEAD)$/i.test(w[i + 1] ?? "")) return null;
      i++;
      continue;
    }
    if (a === "-H" || a === "--header") {
      if (/auth|cookie|token|key|secret/i.test(w[i + 1] ?? "")) return null;
      i++;
      continue;
    }
    if (a.startsWith("-")) {
      if (BAD_CURL_FLAG.test(a) || a.startsWith("--post")) return null;
      continue;
    }
    if (a.startsWith("@")) return null;
    if (/^\d+$/.test(a)) continue;
    const m = /^https?:\/\/([^/:?#\s]+)(?::\d+)?(?:[/?#]|$)/i.exec(a);
    if (!m) return null;
    if (/[$`]/.test(a)) return null;
    hosts.add(m[1].toLowerCase());
  }
  if (!hosts.size) return null;
  const byHost = new Map(list.map((e) => [e.host.toLowerCase(), e]));
  for (const h of hosts) if (!byHost.has(h)) return null;
  return { kind: "net-allowlist", why: `read-only request to reviewed host(s): ${[...hosts].join(", ")}`, covers: /curl|wget/i };
}
function autoDecision(cmd, cwd, lane, matched) {
  const d = rmInsideWorktree(cmd, cwd, lane) ?? pushOwnBranch(cmd, lane) ?? networkAllowlisted(cmd);
  if (!d) return null;
  return matched.length && matched.every((m) => d.covers.test(m)) ? d : null;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  PROTECTED_BRANCHES,
  allowlistPath,
  autoDecision,
  identity,
  laneContext,
  loadAllowlist,
  networkAllowlisted,
  pushOwnBranch,
  rmInsideWorktree,
  words
});
