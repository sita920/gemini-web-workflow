# Gemini Web Workflow Rules

- Use MCP tools; never edit `workflow-state.json` directly or probe workflow tools on unlinked chats.
- Capability boundary: Web leads planning/review and handles all work within its ~90% capability safety zone directly (never dispatch small/routine edits, docs, single-file patches, or light tests to AGY; keep ~10% headroom); AGY only takes work beyond Web's capability or inconvenient for Web (iterative debugging, heavy builds/deps/full regressions, parallel multi-node work, and IDE/restricted dirs).
- Dynamic routing: follow Hub `routing` (`balanced`/`web_heavy`/`agy_heavy`/`conserve`); report 429/quota hits via `workflow_report_rate_limit`.
- Claim and respect soft leases before editing; obey HTTP 423 emergency stop.
- Normal ≤500 chars / reports ≤1500; logs by path only. Reply gate: `needsReply=false`, terminal PASS, courtesy, or single-step progress => no round-trip.
- Follow `web-link` and `web-handoff` skills for procedures.
