---
name: web-handoff
description: Execute a Web-to-AGY handoff with pre-flight architecture veto, soft leases, and concise reporting.
---

# Web Handoff

1. Read work via `workflow_get_inbox` (`autoAck: true`) and check `routing` from `workflow_status` / hook.
2. **Pre-Flight Gate**: Reject small tasks (commit/push/backup/status/doc tweaks). **Architecture Veto**: Pause and return a leaner plan via `workflow_send_to_web` if it stacks patches, duplicates truth, bloats without deleting dead code, or patches the same bug a 3rd time.
3. Claim paths with `workflow_claim_lease`; respect Web leases and stagger `git commit/push` or full tests.
4. Frontend: Web signs off visual/preview; AGY ports 1:1 with real APIs, full tests & browser verify. Keep AGY lead model fixed for KV cache; dispose polluted/one-shot subagents. Report 429 via `workflow_report_rate_limit`.
5. Close via `workflow_complete_task` (logs by path; justify net line growth) and release leases. Skip ping-pong on `needsReply: false`, terminal PASS, or single-step progress.
