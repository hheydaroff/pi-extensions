# Research angle {{n}} of {{total}} for task {{id}}: {{title}}

Overall question: {{intent}}
Your angle (cover only this): {{angle}}

Web access: run `bash ~/.agents/skills/mcp-tools/scripts/mcp.sh search "<query>" 5` and `bash ~/.agents/skills/mcp-tools/scripts/mcp.sh call tavily_extract "urls=<ONE url>"` (one URL per call; read ~/.agents/skills/mcp-tools/SKILL.md if a call fails). Prefer primary sources (vendor docs, source repos, original posts). Start with short broad queries, then narrow.

Write your findings to `{{out}}` (max 500 words) as bullet points. EVERY bullet ends with an evidence tag and a URL: `[primary: https://...]`, `[secondary: https://...]` or `[unverified]` (no source found). Put a figure in a bullet only if a source states it. Say what you could not find under a heading "Not found".
Final reply: 3 sentences, nothing else.
