# Gemini Web Workflow Rules

- Use MCP tools only; never edit `workflow-state.json` directly or probe workflow tools in unlinked conversations.
- When linked, follow the dynamically injected `[WEB-WORKFLOW CHARTER]` and Hub `routing` mode (`balanced`/`web_heavy`/`agy_heavy`/`conserve`); claim & respect soft leases before edits, stagger `git commit/push` across sides, report 429 via `workflow_report_rate_limit`, and obey HTTP 423 emergency stop.
- Use `web-link` / `web-handoff` skills for linking and handoff procedures.
