# Gemini Web Workflow Rules

- Use MCP tools; never edit `workflow-state.json` directly.
- Do not probe workflow tools on unlinked chats.
- Claim and respect soft leases before editing; report conflicts instead of overlapping.
- Obey emergency stop (HTTP 423); do not dispatch or edit while active.
- Normal ≤500 chars / reports ≤1500; logs by path only.
- Reply gate: needsReply=false, terminal PASS, courtesy, or single-step progress => no round-trip.
- Complete with summary, files, diff, verification, open questions, next action, and lease release.
- Follow the `web-link` and `web-handoff` skills for procedures.
