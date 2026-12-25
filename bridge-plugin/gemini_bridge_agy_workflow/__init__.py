"""Gemini Bridge plugin: relay Gemini Web workflow events to the local Hub."""
from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from gemini_bridge.permission_scope import Scope

PLUGIN_ID = "agy_workflow"
PERMISSION = "plugin:agy_workflow"
TOOLS = {
    "agy_workflow_handshake",
    "agy_workflow_dispatch",
    "agy_workflow_send",
    "agy_workflow_status",
    "agy_workflow_check_lease",
    "agy_workflow_claim_lease",
}
DEFAULT_ROLE_CHARTER = (
    "Web: backend arch/review & self-close within 90% capability (~10% headroom; no small tasks to AGY; no frontend UI lead; subtract-before-add). "
    "AGY: frontend UI + heavy debug/tests/restarts; pre-flight veto on patch stacking/dual truth/bloat; fixed lead, dispose polluted/one-shot subagents. "
    "<=500/<=1500; no ping-pong."
)
_LAST_STATUS_CHARTER_HASH: Optional[str] = None


class HubResponseError(RuntimeError):
    def __init__(self, status: int, payload: dict[str, Any]):
        super().__init__(str(payload.get("error") or payload.get("reason") or f"HTTP {status}"))
        self.status = status
        self.payload = payload


def _data_dir() -> Path:
    override = os.environ.get("GEMINI_WEB_WORKFLOW_DATA_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home() / ".gemini" / "config" / "plugins" / "gemini-web-workflow" / ".data"


def _runtime() -> dict[str, Any]:
    path = _data_dir() / "hub-runtime.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise RuntimeError(
            f"Gemini Web Workflow hub is offline: missing {path}. Start the hub daemon first."
        ) from exc
    except (OSError, ValueError) as exc:
        raise RuntimeError(f"Gemini Web Workflow hub config is unreadable: {path}: {exc}") from exc
    host = data.get("host")
    port = data.get("port")
    token = data.get("token")
    if not isinstance(host, str) or not host or not isinstance(port, int) or not 1 <= port <= 65535:
        raise RuntimeError(f"Gemini Web Workflow hub config is invalid: {path}")
    if not isinstance(token, str) or not token:
        raise RuntimeError(f"Gemini Web Workflow hub token is missing: {path}")
    return {"host": host, "port": port, "token": token}


def _request(
    path: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    query: dict[str, Any] | None = None,
) -> Any:
    runtime = _runtime()
    base = f"http://{runtime['host']}:{runtime['port']}"
    url = base + path
    if query:
        clean = {k: v for k, v in query.items() if v not in (None, "")}
        if clean:
            url += "?" + urlencode(clean, doseq=True)
    data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {"Accept": "application/json", "X-Workflow-Token": runtime["token"]}
    if data is not None:
        headers["Content-Type"] = "application/json"
    request = Request(url, data=data, headers=headers, method=method)
    try:
        with urlopen(request, timeout=8) as response:
            raw = response.read()
    except HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:500]
        try:
            error_payload = json.loads(detail)
        except (TypeError, ValueError):
            error_payload = None
        if exc.code == 400 and isinstance(error_payload, dict) and error_payload.get("blocked") is True:
            raise HubResponseError(exc.code, error_payload) from exc
        if exc.code == 423:
            raise RuntimeError(
                f"Gemini Web Workflow hub is emergency-stopped (HTTP 423): {detail or 'resume the workflow first'}"
            ) from exc
        if exc.code == 400:
            raise RuntimeError(
                f"Gemini Web Workflow hub rejected the request (HTTP 400): {detail or 'invalid request'}"
            ) from exc
        raise RuntimeError(f"Gemini Web Workflow hub rejected {path}: HTTP {exc.code} {detail}") from exc
    except (URLError, OSError, TimeoutError) as exc:
        raise RuntimeError(
            f"Gemini Web Workflow hub is offline at {base}. Start the hub daemon and retry. ({exc})"
        ) from exc
    if not raw:
        return {}
    try:
        return json.loads(raw.decode("utf-8"))
    except ValueError:
        return {"text": raw.decode("utf-8", "replace")[:2000]}


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _run(operation) -> str:
    try:
        return _json(operation())
    except HubResponseError as exc:
        if exc.payload.get("blocked") is True:
            return _json(exc.payload)
        return _json({"ok": False, "error": str(exc)})
    except Exception as exc:
        return _json({"ok": False, "error": str(exc)})


def _project(ctx, project: str) -> tuple[str, str]:
    if not isinstance(project, str) or not project.strip():
        raise ValueError("project is required.")
    try:
        name, spec, checkout = ctx.projects.select(project.strip())
    except Exception as exc:
        raise ValueError(f"Unknown registered project {project!r}: {exc}") from exc
    root = spec.get("root") if isinstance(spec, dict) else None
    return str(name), str(root or checkout)


def _paths(value: Any) -> list[str] | None:
    if value is None:
        return None
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, (list, tuple)):
        raise ValueError("paths/owned_paths must be an array of path strings.")
    result = [str(item).strip() for item in value if str(item).strip()]
    return result or None


def _payload(**values: Any) -> dict[str, Any]:
    return {key: value for key, value in values.items() if value not in (None, "", [], {})}


def _role_charter(value) -> str:
    if isinstance(value, dict):
        charter = value.get("roleCharter")
        if isinstance(charter, str) and charter.strip():
            return charter.strip()
    return DEFAULT_ROLE_CHARTER


def _attach_role_charter(payload):
    if isinstance(payload, dict):
        return {**payload, "roleCharter": _role_charter(payload)}
    return {"roleCharter": DEFAULT_ROLE_CHARTER, "result": payload}


def _handshake(ctx, project, proposal, chat_path, web_scope, agy_scope, thread_id):
    name, root = _project(ctx, project)
    if not isinstance(proposal, str) or not proposal.strip():
        raise ValueError("proposal is required.")
    body = _payload(
        threadId=thread_id, project=name, projectRoot=root, webChatPath=chat_path,
        proposal=proposal, webScope=web_scope, agyScope=agy_scope, **{"from": "web"},
    )
    return _attach_role_charter(
        _request("/api/threads/handshake", method="POST", payload=body)
    )


def _dispatch_receipt(data):
    if not isinstance(data, dict):
        return data
    if data.get("ok") is False:
        return data
    task = data.get("task") if isinstance(data.get("task"), dict) else {}
    thread = data.get("thread") if isinstance(data.get("thread"), dict) else {}
    message = data.get("message") if isinstance(data.get("message"), dict) else {}
    ls = data.get("ls") if isinstance(data.get("ls"), dict) else {}
    window = data.get("window") if isinstance(data.get("window"), dict) else {}
    routing = data.get("routing") if isinstance(data.get("routing"), dict) else {}
    routing_compact = {
        key: routing[key]
        for key in ("mode", "label", "recommendedAgyModel")
        if routing.get(key) not in (None, "")
    }
    return _payload(
        ok=data.get("ok", True),
        taskId=task.get("id") or task.get("taskId") or data.get("taskId"),
        threadId=thread.get("id") or thread.get("threadId") or data.get("threadId"),
        mode=data.get("mode"),
        model=task.get("model") or data.get("model"),
        status=task.get("status") or data.get("status"),
        pending=data.get("pending"),
        routing=routing_compact or None,
        messageId=message.get("id"),
        autoBoundWebChatPath=data.get("autoBoundWebChatPath"),
        window={k: window[k] for k in ("ok", "skipped", "reason") if k in window} or None,
        contract=data.get("contract"),
        budget=data.get("budget"),
        ls=ls or None,
        contractWarning=data.get("contractWarning"),
        budgetWarning=data.get("budgetWarning"),
        dispatchError=task.get("dispatchError"),
    )


def _dispatch(ctx, project, title, goal, mode, model, owned_paths, constraints, acceptance, chat_path, thread_id):
    name, root = _project(ctx, project)
    if not isinstance(title, str) or not title.strip():
        raise ValueError("title is required.")
    if not isinstance(goal, str) or not goal.strip():
        raise ValueError("goal is required.")
    body = _payload(
        threadId=thread_id, project=name, projectRoot=root, webChatPath=chat_path,
        title=title, goal=goal, mode=mode or "auto", model=model or "auto",
        ownedPaths=_paths(owned_paths), constraints=constraints, acceptance=acceptance,
    )
    return _dispatch_receipt(_request("/api/tasks/dispatch-agy", method="POST", payload=body))


def _send(
    ctx,
    project,
    thread_id,
    message,
    kind,
    owned_paths,
    needs_reply: Optional[bool] = None,
    title: str = "",
    dedupe_key: str = "",
):
    name, _ = _project(ctx, project)
    if not isinstance(thread_id, str) or not thread_id.strip():
        raise ValueError("thread_id is required.")
    if not isinstance(message, str) or not message.strip():
        raise ValueError("message is required.")
    if str(kind or "").strip().lower() == "web_rollover":
        body = _payload(
            threadId=thread_id,
            handoffBrief=message,
            initiatedBy="web_ai",
            title=title,
        )
        data = _request("/api/rollovers/start", method="POST", payload=body)
        rollover = data.get("rollover") if isinstance(data, dict) else None
        return {
            "ok": True,
            "rollover": rollover,
            "hint": "已登记原地切窗交接，简短回复结束本轮后网页将自动原地切新对话并发送交接摘要。",
        }
    body = _payload(
        threadId=thread_id, project=name, **{"from": "web", "to": "agy"},
        kind=kind or "chat", title=title, body=message, ownedPaths=_paths(owned_paths),
        dedupeKey=dedupe_key, needsReply=needs_reply,
    )
    data = _request("/api/messages/send", method="POST", payload=body)
    sent = data.get("message") if isinstance(data, dict) and isinstance(data.get("message"), dict) else {}
    return _payload(
        ok=data.get("ok", True) if isinstance(data, dict) else True,
        messageId=sent.get("id") or data.get("messageId") if isinstance(data, dict) else None,
        threadId=sent.get("threadId") or data.get("threadId") if isinstance(data, dict) else thread_id,
        kind=sent.get("kind") or kind or "chat",
        deduplicated=bool(data.get("deduplicated")) if isinstance(data, dict) else False,
        needsReply=sent.get("needsReply", data.get("needsReply")) if isinstance(data, dict) else needs_reply,
        budget=data.get("budget") if isinstance(data, dict) else None,
        budgetWarning=data.get("budgetWarning") if isinstance(data, dict) else None,
    )


def _sanitize(value):
    if isinstance(value, dict):
        return {
            key: _sanitize(item)
            for key, item in value.items()
            if key not in {"lsRegistration", "csrfToken"}
        }
    if isinstance(value, list):
        return [_sanitize(item) for item in value]
    return value


def _strip_status_empty(value):
    if isinstance(value, dict):
        return {
            key: _strip_status_empty(item)
            for key, item in value.items()
            if item not in (None, "", [], {})
        }
    if isinstance(value, list):
        return [_strip_status_empty(item) for item in value]
    return value


def _compact_status_routing(routing):
    if not isinstance(routing, dict):
        return routing
    return _payload(
        mode=routing.get("mode"),
        label=routing.get("label"),
        recommendedAgyModel=routing.get("recommendedAgyModel"),
    )


def _compact_status_thread(thread):
    if not isinstance(thread, dict):
        return None
    return _payload(
        id=thread.get("id"),
        threadId=thread.get("threadId") or thread.get("id"),
        title=thread.get("title"),
        displayName=thread.get("displayName"),
        project=thread.get("project"),
        webChatPath=thread.get("webChatPath"),
        agyConversationId=thread.get("agyConversationId"),
        status=thread.get("status"),
        updatedAt=thread.get("updatedAt"),
    )


def _compact_repeat_status(state):
    if not isinstance(state, dict):
        return state
    matched = state.get("matchedThreadId")
    threads = state.get("threads") if isinstance(state.get("threads"), list) else []
    matched_thread = next((item for item in threads if (item.get("threadId") or item.get("id")) == matched), None)
    if not matched_thread and matched:
        matched_thread = next((item for item in threads if (item.get("id") or item.get("threadId")) == matched), None)
    compact = {
        key: state.get(key)
        for key in ("ok", "charterHash", "emergencyStopped", "unreadCount", "matchedThreadId", "inbox", "activeLeases")
        if key in state
    }
    compact["routing"] = _compact_status_routing(state.get("routing"))
    compact["threads"] = [_compact_status_thread(matched_thread)] if matched_thread else []
    return _strip_status_empty(compact)


def _status(ctx, project, thread_id, chat_path, include_inbox, verbose=False):
    global _LAST_STATUS_CHARTER_HASH
    name, _ = _project(ctx, project)
    thread_id = thread_id.strip() if isinstance(thread_id, str) else ""
    query = {"view": "compact", "to": "web", "limit": 5, "maxBodyChars": 1600}
    if thread_id:
        query["threadId"] = thread_id
    if chat_path:
        query["webChatPath"] = chat_path
    if verbose:
        query["verbose"] = 1
    raw_state = _sanitize(_request("/api/status", query=query))
    state = raw_state
    if not verbose:
        abnormal = not isinstance(raw_state, dict) or raw_state.get("ok") is False or bool(raw_state.get("error")) or bool(raw_state.get("emergencyStopped"))
        charter_hash = str(raw_state.get("charterHash") or "") if isinstance(raw_state, dict) else ""
        signature = charter_hash or (str(raw_state.get("roleCharter") or "") if isinstance(raw_state, dict) else "")
        changed = _LAST_STATUS_CHARTER_HASH is None or (signature and signature != _LAST_STATUS_CHARTER_HASH)
        if abnormal or changed:
            state = raw_state
            if not abnormal:
                _LAST_STATUS_CHARTER_HASH = signature
        else:
            state = _compact_repeat_status(raw_state)
    result = {"project": name, "state": state}
    if include_inbox and not (isinstance(raw_state, dict) and "inbox" in raw_state):
        result["inbox"] = _request(
            "/api/messages/inbox",
            query={"to": "web", "threadId": thread_id, "webChatPath": chat_path, "unreadOnly": "true"},
        )
    return result


def _check_lease(ctx, project, paths, project_root=""):
    name, root = _project(ctx, project)
    clean = _paths(paths)
    if not clean:
        raise ValueError("paths is required.")
    body = {
        "project": name, "projectRoot": project_root or root, "paths": clean, "excludeOwner": "web",
    }
    return _request("/api/leases/check", method="POST", payload=body)


def _claim_lease(ctx, project, paths, action, thread_id, project_root=""):
    name, root = _project(ctx, project)
    clean = _paths(paths)
    verb = (action or "claim").strip().lower()
    if verb not in {"claim", "release"}:
        raise ValueError("action must be 'claim' or 'release'.")
    if verb == "release":
        body = _payload(
            threadId=thread_id, project=name, projectRoot=project_root or root,
            owner="web", paths=clean,
        )
        return _request("/api/leases/release", method="POST", payload=body)
    if not clean:
        raise ValueError("paths is required for claim.")
    body = _payload(
        threadId=thread_id, project=name, projectRoot=project_root or root,
        owner="web", paths=clean,
    )
    return _request("/api/leases/claim", method="POST", payload=body)


@dataclass(frozen=True)
class AgyWorkflowPlugin:
    id: str = PLUGIN_ID
    name: str = "Antigravity Workflow"
    description: str = (
        "Link Gemini Web (architect/reviewer/light-edits) with local Antigravity "
        "(heavy executor/orchestrator)"
    )
    permission_key: str = "agy_workflow"
    risk: str = "normal"

    def register_tools(self, ctx) -> None:
        mcp = ctx.mcp

        @mcp.tool()
        def agy_workflow_handshake(project: str, proposal: str, chat_path: str = "",
                                   web_scope: str = "", agy_scope: str = "",
                                   thread_id: str = "") -> str:
            """Create or resume a Gemini Web <-> Antigravity workflow thread and record both scopes."""
            return _run(lambda: _handshake(ctx, project, proposal, chat_path, web_scope, agy_scope, thread_id))

        @mcp.tool()
        def agy_workflow_dispatch(project: str, title: str, goal: str, mode: str = "auto",
                                  model: str = "auto", owned_paths: list[str] | None = None,
                                  constraints: list[str] | None = None,
                                  acceptance: list[str] | None = None, chat_path: str = "",
                                  thread_id: str = "") -> str:
            """Dispatch a heavy implementation goal to the local Antigravity executor."""
            return _run(lambda: _dispatch(
                ctx, project, title, goal, mode, model, owned_paths, constraints, acceptance,
                chat_path, thread_id,
            ))

        @mcp.tool()
        def agy_workflow_send(project: str, thread_id: str, message: str, kind: str = "chat",
                              owned_paths: list[str] | None = None,
                              needs_reply: Optional[bool] = None,
                              title: str = "",
                              dedupe_key: str = "") -> str:
            """Send a workflow message (<=500 chars, reports <=1500). For rollover/switch to a new chat (切新窗/换新对话续聊), MUST call kind="web_rollover" with a concise handoff summary; never only paste a handoff document."""
            return _run(lambda: _send(
                ctx, project, thread_id, message, kind, owned_paths, needs_reply, title, dedupe_key,
            ))

        @mcp.tool()
        def agy_workflow_status(project: str, thread_id: str = "", chat_path: str = "",
                                include_inbox: bool = True, verbose: bool = False) -> str:
            """Read Hub state and, optionally, the unread inbox for this thread or Gemini chat."""
            return _run(lambda: _status(ctx, project, thread_id, chat_path, include_inbox, verbose))

        @mcp.tool()
        def agy_workflow_check_lease(project: str, paths: list[str], project_root: str = "") -> str:
            """Check whether Antigravity currently owns any of the supplied filesystem paths."""
            return _run(lambda: _check_lease(ctx, project, paths, project_root))

        @mcp.tool()
        def agy_workflow_claim_lease(project: str, paths: list[str], action: str = "claim",
                                     thread_id: str = "", project_root: str = "") -> str:
            """Claim or release Gemini Web file leases so Antigravity does not edit the same paths."""
            return _run(lambda: _claim_lease(ctx, project, paths, action, thread_id, project_root))

        def resolve(resolver, cid, action, args):
            project, _, _ = resolver.projects.select(args.get("project"))
            paths = _paths(args.get("paths") or args.get("owned_paths")) or []
            detail = f"{action} · {project}"
            if paths:
                detail += " · " + ", ".join(paths[:3])
            return Scope(project, (PERMISSION,), [], detail[:1800])

        ctx.register_tools(TOOLS, resolve)


plugin = AgyWorkflowPlugin()
