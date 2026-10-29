#!/usr/bin/env node
// Regenerates read-ops.json from AWS's machine-readable Service Reference
// (https://docs.aws.amazon.com/service-authorization/latest/reference/service-reference.html).
//
// An API operation is "read" only when the IAM action behind it is NOT Write,
// NOT Permissions-management and NOT Tagging. Everything else (and everything
// AWS has not mapped) is absent from the file, and the guard treats absent as
// "ask the user". So gaps in AWS's data fail towards a prompt, never towards allow.
//
// Usage: node aws-guard/build-data.mjs        (needs network; ~460 small fetches)
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "read-ops.json");
const INDEX = "https://servicereference.us-east-1.amazonaws.com/";
const RANK = { read: 0, tag: 1, write: 2, perm: 3 };

const cls = (p) => (p.IsPermissionManagement ? "perm" : p.IsTaggingOnly ? "tag" : p.IsWrite ? "write" : "read");
const norm = (s) => s.toLowerCase().replace(/[_-]/g, "");
const strictest = (a, b) => (a === undefined || RANK[b] > RANK[a] ? b : a);

async function getJson(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (r.ok) return await r.json();
    } catch {}
  }
  throw new Error(`fetch failed: ${url}`);
}

const index = await getJson(INDEX);
const bySdk = {}; // boto3 service name -> { normalisedOperation: class }
let next = 0;
async function worker() {
  while (next < index.length) {
    const s = index[next++];
    const d = await getJson(s.url);
    const actions = new Map();
    for (const a of d.Actions ?? []) if (a.Annotations?.Properties) actions.set(a.Name, cls(a.Annotations.Properties));
    for (const o of d.Operations ?? []) {
      let c = actions.get(o.Name); // the action named like the operation decides
      if (c === undefined) {
        // otherwise the strictest action AWS says the operation needs, within this service
        for (const au of o.AuthorizedActions ?? []) {
          if (au.Service === d.Name && actions.has(au.Name)) c = strictest(c, actions.get(au.Name));
        }
      }
      if (c === undefined) continue; // unmapped -> not in the read set -> guard asks
      for (const sdk of o.SDK ?? []) {
        if (sdk.Package !== "Boto3") continue;
        const m = (bySdk[sdk.Name] ??= {});
        const k = norm(o.Name);
        m[k] = strictest(m[k], c);
      }
    }
  }
}
await Promise.all(Array.from({ length: 12 }, worker));

const svc = {};
let reads = 0;
for (const name of Object.keys(bySdk).sort()) {
  const ops = Object.entries(bySdk[name]).filter(([, c]) => c === "read").map(([k]) => k).sort();
  if (ops.length) { svc[name] = ops.join(" "); reads += ops.length; }
}
writeFileSync(OUT, JSON.stringify({ generated: new Date().toISOString().slice(0, 10), source: INDEX, svc }) + "\n");
console.log(`wrote ${OUT}: ${Object.keys(svc).length} services, ${reads} read operations`);
