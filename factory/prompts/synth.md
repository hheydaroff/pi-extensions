# Synthesize task {{id}}: {{title}}

Question: {{intent}}
Acceptance: 
{{acceptance}}

Inputs: the scout files {{inputs}} (read all of them). Write ONE note to `{{out}}` in English with this frontmatter (YAML lists, exactly this style):
---
type: note
created: {{date}}
tags:
  - kebab-case-tag
related: []
---
Structure: a one-paragraph answer first; then sections per angle; then "Where sources disagree"; then "Not verified" (what stays open). Rules: every bullet or table row that states a fact ends with `[primary: URL]`, `[secondary: URL]` or `[unverified]`; never upgrade an evidence tag the scouts gave; do not add facts the scouts did not source; no figure without a source. At least 3 distinct source URLs.
{{quiz}}{{previous}}
Final reply: 3 sentences.
