---
name: web-handoff
description: Execute a Web-to-AGY handoff with v0.3.0 capability boundary, automatic load/quota routing, soft leases, and a concise report.
---

# Web Handoff

1. Read unread work with `workflow_get_inbox` and check `routing` from `workflow_status` / hook injection.
2. Claim only your edit paths with `workflow_claim_lease`; respect active Web leases.
3. Focus on AGY strengths (iterative debugging, heavy builds/deps/full regression suites, parallel multi-node orchestration, IDE/restricted directories) and adapt to `routing` (`web_heavy`/`conserve` => minimize AGY turns, prefer `flash`/external `dsh`; `agy_heavy` => absorb batch coding/testing to save Web quota).
4. If AGY hits HTTP 429 / `RESOURCE_EXHAUSTED`, call `workflow_report_rate_limit` immediately so the Hub shifts work toward Web automatically.
5. Keep normal updates ≤500 chars and reports ≤1500 chars (logs by path, never paste whole files). Skip round-trips for `needsReply:false`, terminal PASS, courtesy, or single-step progress.
6. Finish with `workflow_complete_task` (summary, files, diff, verification, open questions, next action) and release leases.
