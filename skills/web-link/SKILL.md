---
name: web-link
description: Link a Gemini Web chat to an AGY workflow thread with the v0.2.0 role charter and handoff scope.
---

# Web Link

1. Open `open_workflow_panel` when the user wants the panel.
2. Collect project, Web chat path, and intended scope; default Web is architecture/research/review/acceptance plus quick fixes (≤3 files, ≤150 lines, no new dependencies or cross-module refactor).
3. Call `workflow_link_session`; the result includes `roleCharter`—apply it immediately.
4. Confirm thread id and role boundaries. Do not edit files yet.

Normal messages ≤500 chars, reports ≤1500; no round-trip for `needsReply:false`, terminal PASS, courtesy, or single-step progress.
