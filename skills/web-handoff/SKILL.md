---
name: web-handoff
description: Execute a Web-to-AGY handoff with soft leases, dynamic routing adaptation, and concise reporting.
---

# Web Handoff

1. Read pending work via `workflow_get_inbox` (`autoAck: true`) and check `routing` from `workflow_status` / hook injection.
2. Verify the task fits the injected `[WEB-WORKFLOW CHARTER]` heavy-work boundary (or cohesive `agy_heavy` batch); push back concisely if Web dispatched a trivial small task.
3. Claim edit paths with `workflow_claim_lease`; respect active Web leases and stagger `git commit/push` or full test runs.
4. Adapt to `routing` (`web_heavy`/`conserve` => minimize AGY turns; `agy_heavy` => absorb cohesive batch coding/testing). Report HTTP 429 / `RESOURCE_EXHAUSTED` via `workflow_report_rate_limit`.
5. Finish with `workflow_complete_task` (logs by path, never paste whole files) and release leases. Skip round-trips when `needsReply: false`, terminal PASS, or single-step progress.
