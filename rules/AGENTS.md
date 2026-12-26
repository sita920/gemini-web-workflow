# Gemini Web Workflow Rules

- Use MCP tools only; never edit `workflow-state.json` directly or probe workflow tools in unlinked conversations.
- Follow injected `[WEB-WORKFLOW CHARTER]` & Hub `routing`; claim soft leases before edits, stagger `git commit/push`, report 429 via `workflow_report_rate_limit`, obey HTTP 423 stop.
- Frontend visual redesigns: Web plans & builds interactive preview for user sign-off first, then dispatches AGY to implement & screenshot-verify, then Web reviews & releases.
- Use `web-link` / `web-handoff` skills for linking and handoff.
