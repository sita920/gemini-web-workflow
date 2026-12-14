# Gemini Web Workflow Rules

- Use MCP tools; never edit `workflow-state.json` directly or probe workflow tools on unlinked chats.
- Capability boundary: Web leads planning/review/primary coding (no rigid line caps, keep ~10% headroom); AGY handles iterative debugging, heavy builds/deps/regressions, parallel multi-node work, and IDE/restricted dirs.
- Dynamic routing: follow Hub `routing` (`balanced`/`web_heavy`/`agy_heavy`/`conserve`); report 429/quota hits via `workflow_report_rate_limit`.
- Claim and respect soft leases before editing; obey HTTP 423 emergency stop.
- Normal ≤500 chars / reports ≤1500; logs by path only. Reply gate: `needsReply=false`, terminal PASS, courtesy, or single-step progress => no round-trip.
- Follow `web-link` and `web-handoff` skills for procedures.
