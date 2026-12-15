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

## Multi-conversation 1:1 linking

Each AGY conversation can own its own workflow thread. In a new conversation, call `workflow_link_session` with `createNew:true` (optionally `projectRoot`) so it gets an independent thread instead of reusing another conversation's link. Bindings are 1:1: re-binding a conversation or Web chat path moves the link and clears the previous owner. The Web capsule/panel can bind or unbind with one click (`app_bind_web_chat` / `app_unlink_thread`); use `workflow_unlink_session` to detach `agy`, `web`, or `both` without deleting the thread.

## v0.4.1 1-click pairing, presence, and safe links

- **Online pairing beacon**: use `app_pair_start` in AGY, then accept the pending request from the online Web tab (or start from Web and accept in AGY); `app_pair_cancel` clears it. `app_pair_quick` is the fastest path when both `agyConversationId` and `webChatPath` are known.
- **Live presence**: `/api/state` returns `presence.webTabs` / `presence.agySessions` with `boundThreadId`; refresh AGY presence by passing `agyConversationId`/`agyTitle`/`agyProject` to `app_get_snapshot`.
- **Never silently steal a link**: pass `strictConflict:true` to `workflow_link_session` / `app_bind_web_chat` to receive a structured 409 (`conflict:true`, `existingThreadId`, `existingThreadTitle`) instead of overwriting. Use `force:true` only when the user explicitly wants to move the binding.
- **Rename/delete links**: `workflow_rename_thread` / `app_rename_thread` set a human title (1–80 chars) and `displayName`; `workflow_delete_thread` / `app_delete_thread` remove the thread, its messages, and its leases.

Normal messages ≤500 chars, reports ≤1500; no round-trip for `needsReply:false`, terminal PASS, courtesy, or single-step progress.
