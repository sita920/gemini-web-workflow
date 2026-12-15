---
name: web-link
description: Link a Gemini Web chat to an AGY workflow thread with the capability-driven charter and dynamic routing.
---

# Web Link

1. Open `open_workflow_panel` when the user wants the panel.
2. Collect project, Web chat path, and intended scope. Default boundary: Web leads architecture/research/review and completes all tasks within its ~90% capability zone directly (never dispatch small tasks, docs, or light edits to AGY, keeping ~10% headroom); AGY only handles work beyond Web's capability or inconvenient for Web (iterative debugging, heavy builds/deps/full regressions, parallel multi-node orchestration, IDE/restricted dirs).
3. Call `workflow_link_session`; apply the returned `roleCharter` and Hub `routing` mode (`balanced`/`web_heavy`/`agy_heavy`/`conserve`).
4. Confirm thread id and boundaries. Do not edit files yet.

Normal messages ≤500 chars, reports ≤1500; no round-trip for `needsReply:false`, terminal PASS, courtesy, or single-step progress.
