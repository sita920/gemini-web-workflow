# Gemini Web Workflow Rules

- Use MCP tools only; never edit `workflow-state.json` directly or probe workflow tools in unlinked conversations.
- Follow injected `[WEB-WORKFLOW CHARTER]` & Hub `routing`; claim soft leases before edits, stagger `git commit/push`, report 429 via `workflow_report_rate_limit`, obey HTTP 423 stop.
- Frontend by strength: Web leads visual design, interactive previews (exact sign-off source) & light tweaks; AGY ports 1:1 with real APIs, full tests & browser screenshots; Web reviews & releases.
- Use `web-link` / `web-handoff` skills for linking and handoff.
