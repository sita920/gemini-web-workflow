---
name: web-handoff
description: Execute a Web-to-AGY handoff with v0.2.0 role charter, soft leases, reply gating, and a concise completion report.
---

# Web Handoff

1. Read unread work with `workflow_get_inbox`.
2. Check and claim only your edit paths with `workflow_claim_lease`; respect Web leases.
3. Execute AGY scope: heavy work (>3 files or >150 lines), scaffolding, build/test, debugging, multi-node orchestration.
4. Send normal updates ≤500 chars; reports ≤1500 chars. Logs by path, never paste whole files.
5. Skip round-trips for `needsReply:false`, terminal PASS, courtesy, or single-step progress.
6. Finish with `workflow_complete_task` (summary, files, diff, verification, open questions, next action) and release leases; use `needsReply:false` only for terminal no-reply reports.

If HTTP 423 or a lease conflict occurs, stop editing and report the blocker.
