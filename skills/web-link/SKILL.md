---
name: web-link
description: Link a Gemini Web chat to an AGY workflow thread with 1:1 pairing and anti-overwrite protection.
---

# Web Link

1. Call `open_workflow_panel` if the user wants the UI panel.
2. Call `workflow_link_session` (pass `createNew: true` for a new 1:1 thread; pass `strictConflict: true` so existing links return structured HTTP 409 instead of silently stealing; use `force: true` only on explicit user confirmation).
3. Apply the returned `roleCharter` and Hub `routing` mode; confirm thread id & scope before editing files.
4. **1-click pairing & maintenance**:
   - Beacon pairing: `app_pair_start` -> accept on peer tab (`app_pair_accept` / `app_pair_cancel`), or `app_pair_quick` when both `agyConversationId` and `webChatPath` are known.
   - Presence & lifecycle: `app_get_snapshot` refreshes AGY presence; `workflow_unlink_session` detaches `agy`/`web`/`both`; `workflow_rename_thread` / `workflow_delete_thread` rename or delete threads.
