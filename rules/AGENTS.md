# Gemini Web Workflow Rules

- Use MCP tools only; never edit state directly or probe workflow tools in unlinked conversations.
- Follow `[WEB-WORKFLOW CHARTER]` & Hub routing; claim soft leases before edits, stagger `git commit/push`, report 429, obey HTTP 423 stop.
- Frontend by strength: Web finalizes visual/interaction preview (signed-off source is baseline); AGY ports 1:1 with real APIs, full tests & browser acceptance.
- Small tasks (commit/push/backup/status/doc tweaks) stay with Web; never dispatch to AGY. AGY has pre-flight architecture veto; keep lead model fixed for cache.
- Use `web-link` / `web-handoff` skills.
