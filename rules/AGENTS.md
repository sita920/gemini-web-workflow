# Gemini Web Workflow Rules

- Use MCP tools; never edit `workflow-state.json` directly or probe workflow tools on unlinked chats.
- Real-world capability boundary & 3-question fast triage (project-agnostic):
  - AGY handles tasks meeting ANY of: (a) multi-round edit-build-debug loops (complex root-cause debugging, build/dependency/toolchain fixes, UI bundling or concurrency/timing faults), (b) cross-module parallel orchestration or heavy full-suite regressions, (c) long-lived service restarts (including anything that would break Web's link), IDE-integrated workflows, or restricted local environments/dirs.
  - Web self-closes all other work within its ~90% capability safety zone (architecture, research, review, docs, config, controllable logic/frontend/backend code & unit tests, light patches, and routine `git commit/push` when credentials work; keep ~10% headroom). Never dispatch small/routine tasks to AGY; AGY may reject mis-dispatched small tasks.
- Handoff & Git discipline: stagger `git commit/push` and full test runs across sides to avoid dirty-tree collisions; Web heavy handoffs must include goal + verification commands + located anchors and release leases at a compilable checkpoint; always claim and respect soft leases before editing; obey HTTP 423 emergency stop.
- Dynamic routing: follow Hub `routing` (`balanced`/`web_heavy`/`agy_heavy`/`conserve`); only under `agy_heavy` may Web bundle a cohesive batch (never piecemeal small fixes) to AGY; report 429/quota hits via `workflow_report_rate_limit`.
- Normal ≤500 chars / reports ≤1500; logs by path only. Reply gate: `needsReply=false`, terminal PASS, courtesy, or single-step progress => no round-trip.
- Follow `web-link` and `web-handoff` skills for procedures.
