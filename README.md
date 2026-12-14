# Gemini Web Workflow

## Overview

Gemini Web Workflow links a Gemini Web conversation with a local Antigravity AGY window as two halves of one auditable workflow. Web plans, reviews, and makes light edits; AGY executes heavy work and orchestrates. Every handoff, message, lease, and reply gate is stored locally and exposed through MCP tools.

## Architecture

| Layer | Responsibility |
| --- | --- |
| Hub daemon | Loopback REST API on port 47665 with token authentication, state, messages, tasks, leases, settings, and emergency stop. |
| MCP server | Stdio JSON-RPC tools plus the Web Workflow panel resource; starts the Hub when needed. |
| Bridge plugin | `agy_workflow_*` MCP tools for handshake, dispatch, messaging, status, and lease checks. |
| Web mount | MV3 background relay and Shadow-DOM drawer inside `https://gemini.google.com`. |
| AGY client | Dispatches work to linked-window or dedicated-session Antigravity targets. |
| Hooks | Injects workflow hints only into conversations with unread handoffs or active Web leases. |
| State | Atomic JSON state and append-only audit events under `.data/`; override with `GEMINI_WEB_WORKFLOW_DATA_DIR`. |

## Default Division-of-Labor Charter & Cross-Window Auto-Sync

Web owns planning, review, and light edits. AGY owns heavy execution and orchestration. The Hub may publish a window-specific `roleCharter`; the Bridge plugin prefers it and otherwise falls back to the default charter:

> Web plans, reviews, and makes light edits; AGY executes heavy work and orchestrates. Keep normal replies <=500 chars and review replies <=1500 chars. Set needs_reply=false only for terminal/no-reply notices; otherwise wait for a reply before continuing.

Both `agy_workflow_handshake` and `agy_workflow_status` return `roleCharter`, so every Web/Antigravity window receives the same division of labor after refresh or reconnection. No personal path or token is embedded in the charter.

## Compact Messaging Limits

- Status reads use `GET /api/state?view=compact&to=web&limit=5&maxBodyChars=800`.
- Normal chat replies should stay within 500 characters.
- Review replies may use up to 1500 characters.
- Large request bodies are rejected with HTTP 400; oversized handoffs must be summarized or split.
- Compact status never exposes `csrfToken` or `lsRegistration` to MCP clients.

## Reply vs No-Reply Gate

| Situation | `needs_reply` | Expected behavior |
| --- | --- | --- |
| Normal question, update, or review request | `true` (default) | Wait for the counterpart's reply before continuing. |
| Review requiring detail | `true` | Reply with a concise review, at most 1500 characters. |
| Terminal notice, acknowledgement, or FYI | `false` | Continue without waiting; no reply is expected. |

Use `agy_workflow_send(..., needs_reply=False)` for terminal or no-reply notices. Omitting the parameter preserves the normal reply gate.

## Security Highlights

- Hub binds only to `127.0.0.1` and requires `X-Workflow-Token` for all API routes except health.
- Health responses do not emit wildcard CORS headers; foreign origins receive HTTP 403.
- Runtime credentials live only in local state and are never written into documentation, manifests, or logs.
- `workflow_config.json` is not exposed through `web_accessible_resources`; only the relay script is.
- Extension host permissions are narrowed to the configured loopback port.
- Soft file leases prevent Web and AGY from editing overlapping paths.
- Emergency stop rejects new dispatch work with HTTP 423 while preserving status and lease release.

## Installation, Verification, and Uninstall

Run from the plugin directory:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-bridge-integration.ps1
```

The installer configures the Hub runtime, installs the editable Bridge plugin, restarts Gemini Bridge, restores permission grants, and copies the Web relay into the extension. Reload the browser extension and the Gemini page after installation.

Verification:

```powershell
node --check .\server\hub-daemon.mjs
node .\tests\test-hub-and-leases.mjs
node .\tests\test-mcp-and-hook.mjs
python -m unittest .\tests\test_bridge_plugin.py
```

Check that Hub health returns HTTP 200, foreign-origin health returns HTTP 403, and the extension manifest contains only `workflow_relay.js` in `web_accessible_resources`.

Uninstall:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-bridge-integration.ps1 -Uninstall
```

The uninstall path removes marked extension hooks, restores manifest entries, removes copied relay files, removes the `agy_workflow` grant, and uninstalls the plugin package. Reload the extension afterward.
