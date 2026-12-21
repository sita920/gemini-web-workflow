---
name: web-handoff
description: Execute a Web-to-AGY handoff with pre-flight architecture veto, soft leases, and concise reporting.
---

# Web Handoff

1. Read work via `workflow_get_inbox` (`autoAck: true`) and check `routing` from `workflow_status` / hook injection.
2. **Pre-Flight Gate**: Reject trivial small tasks. **Architecture Veto**: Before editing, pause and return a leaner alternative via `workflow_send_to_web` if the plan stacks patches/fallbacks onto existing debt, duplicates a source of truth, bloats code without removing dead logic, or patches the same bug a 3rd time.
3. Claim paths with `workflow_claim_lease`; respect active Web leases and stagger `git commit/push` or full test runs.
4. Adapt to `routing` (keep AGY lead model fixed for KV cache; tune batching/worker tier; dispose polluted or one-shot subagents). Report 429 via `workflow_report_rate_limit`.
5. Close via `workflow_complete_task` (logs by path; justify net line growth) and release leases. Skip ping-pong on `needsReply: false`, terminal PASS, or single-step progress.
