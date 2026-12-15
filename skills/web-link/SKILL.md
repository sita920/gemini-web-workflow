---
name: web-link
description: Link a Gemini Web chat to an AGY workflow thread with the universal real-world capability charter and dynamic routing.
---

# Web Link

1. Open `open_workflow_panel` when the user wants the panel.
2. Collect project, Web chat path, and intended scope. Universal 3-question triage for real-world engineering work:
   - AGY takes work matching ANY of: (a) multi-round edit-build-debug loops (complex debugging, build/dependency/toolchain fixes, UI bundling/timing faults), (b) cross-module parallel orchestration or heavy regressions, (c) long-lived service restarts, IDE-integrated operations, or restricted local environments/dirs.
   - Web self-closes everything else within its ~90% capability zone (architecture, review, docs, config, controllable code/tests, and routine `git commit/push`; keep ~10% headroom). Never dispatch small tasks to AGY (AGY may reject them). Stagger `git commit/push` across sides; heavy handoffs include goal + verification commands + anchors.
3. Call `workflow_link_session`; apply the returned `roleCharter` and Hub `routing` mode (`balanced`/`web_heavy`/`agy_heavy`/`conserve`).
4. Confirm thread id and boundaries. Do not edit files yet.

Normal messages ≤500 chars, reports ≤1500; no round-trip for `needsReply:false`, terminal PASS, courtesy, or single-step progress.
