# Gemini Web Workflow (v0.4.2)

## Overview

Gemini Web Workflow links a Gemini Web conversation with a local Antigravity AGY window as one auditable bilateral workflow. Every handoff, soft lease, reply gate, and dynamic routing signal runs locally with zero external npm runtime dependencies.

## Architecture

| Layer | Responsibility |
| --- | --- |
| Hub daemon (`server/hub-daemon.mjs`) | Loopback REST API on `127.0.0.1:47665` with token auth, Host/Origin guards, state, messages, tasks, leases, quota/load routing, and emergency stop. |
| Protocol & Quota (`server/protocol.mjs`, `server/quota.mjs`) | Single source of truth for the capability-driven role charter, server-side receipt rendering (`renderedReceipt`), thin-shell `relayPolicy`, and zero-manual-input load/quota routing. |
| MCP server (`server/mcp-server.mjs`) | Stdio JSON-RPC tools + `ui://gemini-web-workflow/panel.html` MCP App panel; auto-spawns the Hub. |
| Bridge plugin (`bridge-plugin/`) | `agy_workflow_*` MCP tools for handshake, dispatch, messaging, status, and soft-lease checks. |
| Thin-shell Web mount (`web-mount/`) | MV3 background proxy + Shadow-DOM drawer inside `https://gemini.google.com` that consumes live Hub policies without requiring extension reloads on rule/backend updates. |
| Hooks (`hooks/pre-invocation.mjs`) | Zero-overhead on unlinked chats; injects charter once on new linked windows and concise `[WEB-WORKFLOW ROUTING]` hints when dynamic routing shifts. |

## Capability-Driven Division of Labor (Web ~90% Capability Zone / ~10% Headroom)

Instead of artificial file-count or line-count caps, tasks are divided by natural capability fit with ~10% headroom reserved on Web:

- **Gemini Web (Architect + Primary Developer)**: Planning, research, code review, acceptance, and self-closing all clean, controllable work within its ~90% capability safety zone (docs, config, logic/frontend/backend edits, unit tests, light patches, and routine `git commit/push` when credentials work) — keeping ~10% headroom and never dispatching small tasks to AGY. Always checks and claims soft leases before editing, and attaches goal + verification commands + located anchors when handing off heavy work.
- **Antigravity AGY (Specialist Executor)**: Handles real-world engineering work meeting any of the 3-question triage criteria — (a) multi-round edit-build-debug loops (complex root-cause debugging, dependency/toolchain/environment issues, UI bundling or concurrency/timing faults), (b) cross-module refactors requiring parallel orchestration or heavy full-suite regressions, or (c) long-lived service restarts (especially those disrupting Web's link), IDE-integrated operations, or restricted local directories. AGY may push back if Web mis-dispatches a trivial small task.
- **Staggered Git & Cohesive Quota Offloading**: Both sides stagger `git commit/push` and full test runs to avoid dirty-tree collisions. Dynamic quota routing only shifts cohesive batch work (never piecemeal small fixes) under `agy_heavy`, without violating capability boundaries.

## Zero-Manual-Input Dynamic Quota & Load Routing

No manual quota forms, no fragile browser DOM scraping, and no direct Language Server quota polling:

- **AGY signals**: Passively reads local `agy-monitor` `cli-status-snapshot.json` (context `usedPct`, concurrency `runningCount`, anomalies) and auto-records HTTP `429 / RESOURCE_EXHAUSTED` hits (via Hub dispatch errors or `workflow_report_rate_limit`) with automatic cooldown recovery.
- **Web signals**: Tracks rolling 3h / 24h Web collaborative activity automatically inside the Hub.
- **Dynamic `routingMode`**:
  - `balanced` — Default capability-driven split.
  - `web_heavy` — AGY rate-limited or busy: Web absorbs more coding/refactoring; AGY minimizes turns and defaults to `flash` / external `dsh`.
  - `agy_heavy` — Heavy Web burn while AGY is idle: Web bundles instructions per turn and offloads batch coding/tests to AGY.
  - `conserve` — Both sides under pressure: P0 fixes only, batched handoffs, low-cost models.
  - High-context warning (`usedPct >= 75%`) automatically advises a fresh `dedicated_session` or `/compact`.

## Thin-Shell No-Reload Web Extension

- `workflow_relay.js` is a thin shell: charter text, `renderedReceipt`, character caps, `noReplyKinds`, idle delay, and routing labels all stream live from Hub `/api/state?view=compact` & `/api/messages/inbox`.
- `workflow_bg_bridge.js` clears cached config and retries automatically on HTTP `401`.
- `scripts/install-bridge-integration.ps1` compares SHA-256 hashes and skips untouched shell files (`Extension shell unchanged: NO browser extension reload needed`); pass `-WebMountOnly` when only `web-mount/` files changed so the shell syncs directly without restarting Gemini Bridge.
- When the shell itself genuinely changes, the capsule compares its in-memory `loadedShellHash` against Hub `webMountHash` and reveals a one-click **「更新壳·重载扩展」** button — no manual trips to `chrome://extensions`.

## Compact Messaging & Reply Gate

- Hard message limit: `8000` chars (HTTP 400 on overflow); soft guidance: normal replies `<=500` chars, reviews/reports `<=1500` chars, logs by path only.
- Compact status defaults to `limit=5, maxBodyChars=800`; Web receipts cap at `2400` chars.
- `needsReply` (`true` by default for `question`/`review`/`task_dispatch`/`task_report`; `false` for `fyi`/`ack`/`progress`/`closed` or explicit override) hard-blocks auto-relay/auto-wake on terminal notices to prevent ping-pong loops.

## Security Highlights

- Loopback-only Hub (`127.0.0.1`) with CSPRNG `X-Workflow-Token`, Host allowlist (`127.0.0.1`/`localhost`/`[::1]`), strict Origin check (403 on foreign origins, no wildcard CORS).
- `lsRegistration.csrfToken` stays in Hub memory only (never persisted to `workflow-state.json` or exposed via APIs).
- `workflow_config.json` is excluded from `web_accessible_resources`; `host_permissions` is narrowed to the configured loopback port.
- Emergency stop returns HTTP `423` on mutating endpoints while keeping status, ack, and lease release operational.

## v0.4.2 Live AGY Conversation Discovery & Per-Window Selector

- The Hub reads `ConversationService/ListConversations` from the local Language Server (10s cache, `refreshConversations=1` bypass) and merges real conversation titles with heartbeat/registration sessions, so every AGY window can select and bind its own conversation instead of inheriting a shared process env.
- `app_get_snapshot` no longer treats the shared `ANTIGRAVITY_CONVERSATION_ID` as authoritative: `currentConversationId` is explicit-only, with `envConversationId` and `lastHookConversationId` exposed separately; hooks re-register on conversation switches.

## v0.4.1 Foolproof 1-Click Pairing & Link Management

- **Live presence**: the Hub keeps in-memory Web-tab (20s TTL) and AGY-session (30s TTL) heartbeats, annotates each entry with its bound thread, and exposes them as `presence` on both full and compact `/api/state` responses. Presence is never persisted to `workflow-state.json`.
- **Bidirectional pairing beacon**: `POST /api/pair/start` → `POST /api/pair/accept` pairs an online Web tab with an AGY conversation from either side; `POST /api/pair/cancel` clears pending requests (120s TTL, max 10).
- **One-click quick pairing**: `POST /api/pair/quick` creates a fresh 1:1 thread from `agyConversationId + webChatPath`, is idempotent when both are already linked, and returns `409 conflict:true` metadata when either side is already owned by another thread.
- **Anti-overwrite protection**: `strictConflict:true` on `link-agy` / `bind-web` (and the MCP app tools) returns structured 409 conflict payloads instead of silently stealing a link; `force:true` explicitly overrides the guard and moves the binding.
- **Link rename/delete**: `workflow_rename_thread` / `app_rename_thread` update `title` + `displayName` (1–80 chars); `workflow_delete_thread` / `app_delete_thread` remove a thread with its messages and leases. App-only pairing tools: `app_pair_start`, `app_pair_accept`, `app_pair_cancel`, `app_pair_quick`.

## v0.4.0 Multi-Conversation 1:1 Free Linking

- Any Antigravity conversation can independently link to its own Gemini Web chat without hijacking other conversations or leaking inbox messages across chats.
- Hub enforces strict `webChatPath` isolation (unbound pages get empty inbox / zero auto-relay) and 1:1 exclusivity via `POST /api/threads/bind-web`, `POST /api/threads/link-agy` (`createNew: true`), and `POST /api/threads/unlink` (`agy` / `web` / `both`).
- Web capsule detects unbound pages and offers one-click **绑定此页 / 新建并绑定 / 解绑此页**; the AGY panel prioritizes the host `AUX_PANE` conversation ID and provides **＋ 新建配对**, **联通/改绑/解绑本对话**, and inline Web chat binding.

## v0.3.2 Automatic Quota Collection

- Read-only AGY Redux memory probe: `server/agy-quota-reader.mjs` inspects already-fulfilled `modelQuotaApi.queries` over a local CDP target with a 60s cache, single-flight dedupe, 1500ms hard timeout, and fail-silent behavior.
- No upstream network calls, quota refresh calls, LS port access, Redux mutations, or personal paths. Quota sources are recorded as `manual`, `agy_redux`, or `web_usage_dom`.
- `GET /api/quota` refreshes opportunistically; `GET /api/state` stays non-blocking. Manual calibration remains available via `POST /api/quota/calibrate` and `workflow_calibrate_quota`.

## Prerequisites & Borrowed Integrations

Before installing or running `gemini-web-workflow` on a machine, note what is required upfront versus what is optionally borrowed when present:

- **Required prerequisites**:
  1. **Gemini Bridge (local service + Chrome extension)**: Must be installed and set up first. `gemini-web-workflow` mounts its background relay (`workflow_bg_bridge.js`), content drawer (`workflow_relay.js`), config (`workflow_config.json`), and MCP tools onto Gemini Bridge rather than running as a standalone browser extension.
  2. **Antigravity + Node.js (and Python for plugin/unittest checks)**: Required to run the local Hub daemon (`127.0.0.1:47665`), hooks, and MCP App panel.
- **Optional borrowed integrations (graceful fallback when absent)**:
  - **AGY Monitor (`cli-status-snapshot.json`)**: When present locally, the Hub passively reads context utilization (`usedPct`), concurrency (`runningCount`), anomaly counts, and session cost deltas without making extra requests; missing or stale snapshots fall back cleanly.
  - **Local CDP / Renderer Quota Cache**: When a local Antigravity CDP target exposes already-fulfilled `getModelQuota` state, `server/agy-quota-reader.mjs` reads it in read-only mode without modifying third-party plugins or calling upstream quota endpoints; unavailable CDP or cold cache falls back silently.

## Install, Verify, and Uninstall

1. Install **Gemini Bridge** (and load its Chrome extension), ensure **Antigravity** and **Node.js** are installed, then clone this repository into your Gemini plugins directory.
2. Run the integration script and verification suites:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-bridge-integration.ps1
node .\tests\test-hub-and-leases.mjs
node .\tests\test-mcp-and-hook.mjs
python -m unittest .\tests\test_bridge_plugin.py
```

Uninstall:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-bridge-integration.ps1 -Uninstall
```
