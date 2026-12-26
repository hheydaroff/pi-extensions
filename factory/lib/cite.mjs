// Deterministic citation check for research/learning notes. Fail-closed: a note without sources does not pass.
import fs from "node:fs";

const TAG = /\[(primary|secondary|unverified)\b[^\]]*\]/i;
const URL_RE = /https?:\/\/[^\s)\]>]+/g;
const FIGURE = /(\d[\d.,]*\s?(%|x|×|ms|s\b|k\b|m\b|b\b|usd|eur|\$|€|days?|hours?|tokens?|users?|stars?))|[$€]\s?\d/i;

export function checkNote(text, { minUrls = 3, maxUntaggedShare = 0.1, kind = "research" } = {}) {
	const problems = [];
	const fm = text.startsWith("---") ? text.slice(3, text.indexOf("\n---", 3)) : null;
	if (!fm) problems.push("missing YAML frontmatter");
	else {
		if (!/^type:\s*\S+/m.test(fm)) problems.push("frontmatter: type missing");
		if (!/^created:\s*\S+/m.test(fm)) problems.push("frontmatter: created missing");
		if (!/^tags:\s*$/m.test(fm) || /^tags:\s*#/m.test(fm)) problems.push("frontmatter: tags must be a YAML list");
	}
	const body = fm ? text.slice(text.indexOf("\n---", 3) + 4) : text;
	const urls = new Set((body.match(URL_RE) || []).map((u) => u.replace(/[.,;]+$/, "")));
	if (urls.size < minUrls) problems.push(`only ${urls.size} distinct source URLs (need ${minUrls})`);
	let inCode = false, claims = 0, untagged = 0;
	const figureLines = [];
	let section = "";
	for (const raw of body.split("\n")) {
		const line = raw.trim();
		if (line.startsWith("```")) { inCode = !inCode; continue; }
		if (inCode || !line) continue;
		if (/^#{1,6}\s/.test(line)) { section = line.toLowerCase(); continue; }
		if (/^\|?[-: |]+\|?$/.test(line)) continue;
		if (/not verified|open questions|evidence levels|caveat|scope|method/.test(section)) continue;
		if (!/^([-*]\s|\d+\.\s|\|)/.test(line) || line.length < 50) continue;
		claims++;
		const ok = TAG.test(line) || URL_RE.test(line);
		URL_RE.lastIndex = 0;
		if (!ok) { untagged++; if (FIGURE.test(line)) figureLines.push(line.slice(0, 120)); }
	}
	for (const l of figureLines) problems.push(`figure without source or evidence tag: "${l}"`);
	if (claims && untagged / claims > maxUntaggedShare) problems.push(`${untagged}/${claims} claim lines have no source URL or [primary|secondary|unverified] tag (max ${Math.round(maxUntaggedShare * 100)}%)`);
	if (/\[primary\]/i.test(body) && !/\[primary\]\s*:?\s*\(?https?:/i.test(body) && !/\[primary[:\s][^\]]*https?:/i.test(body) && !/https?:[^\n]*\[primary\]|\[primary\][^\n]*https?:/i.test(body)) problems.push("[primary] tags with no URL on the same line");
	if (!claims) problems.push("no claim lines found (bullets or table rows)");
	return { pass: problems.length === 0, problems, stats: { urls: urls.size, claims, untagged } };
}
export const checkFile = (p, opts) => (fs.existsSync(p) ? checkNote(fs.readFileSync(p, "utf8"), opts) : { pass: false, problems: [`${p} does not exist`], stats: {} });
