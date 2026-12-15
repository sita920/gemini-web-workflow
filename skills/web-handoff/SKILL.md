---
name: web-handoff
description: Execute a Web-to-AGY handoff with universal real-world triage, staggered Git discipline, soft leases, and a concise report.
---

# Web Handoff

1. Read unread work with `workflow_get_inbox` (use `autoAck: true` or `workflow_ack_messages` to acknowledge handled items) and check `routing` from `workflow_status` / hook injection.
2. Verify the task passes the universal 3-question triage (multi-round edit-build-debug / cross-module parallel or heavy regression / long-lived service restart, IDE workflow, or restricted local env — or a cohesive `agy_heavy` batch). If Web mistakenly dispatched a trivial small task, push back concisely instead of rubber-stamping.
3. Claim only your edit paths with `workflow_claim_lease`; respect active Web leases and stagger `git commit/push` or full test runs so working trees do not collide.
4. Adapt to `routing` (`web_heavy`/`conserve` => minimize AGY turns, prefer `flash`/external `dsh`; `agy_heavy` => absorb cohesive batch coding/testing to save Web quota). If AGY hits HTTP 429 / `RESOURCE_EXHAUSTED`, call `workflow_report_rate_limit` immediately.
5. Keep normal updates ≤500 chars and reports ≤1500 chars (logs by path, never paste whole files). Skip round-trips for `needsReply:false`, terminal PASS, courtesy, or single-step progress.
6. Finish with `workflow_complete_task` (summary, files, diff, verification, open questions, next action) and release leases.
