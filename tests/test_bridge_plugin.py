from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import sys
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
import unittest
from urllib.parse import parse_qs, urlparse

PLUGIN_ROOT = Path(__file__).resolve().parents[1] / "bridge-plugin"
BRIDGE_BACKEND = Path(
    os.environ.get("GEMINI_BRIDGE_BACKEND")
    or Path(os.environ.get("LOCALAPPDATA", "")) / "GeminiBridge" / "source" / "Gemini-Bridge-Antigravity" / "backend"
)
sys.path.insert(0, str(PLUGIN_ROOT))
sys.path.insert(0, str(BRIDGE_BACKEND))

try:
    from gemini_bridge.permission_scope import Scope  # noqa: F401
except Exception:
    import types
    from dataclasses import dataclass

    package = types.ModuleType("gemini_bridge")
    package.__path__ = []
    permission_scope = types.ModuleType("gemini_bridge.permission_scope")

    @dataclass
    class Scope:
        project: str
        permissions: tuple
        targets: list
        impact: str
        command_prefix: str | None = None
        window_identity: tuple | None = None

        def mode(self, policy):
            modes = []
            for permission in self.permissions:
                key = permission.removeprefix("plugin:")
                modes.append(policy.get("plugins", {}).get(key, policy.get(key, "deny")))
            return "deny" if "deny" in modes else "ask" if "ask" in modes else "allow"

    permission_scope.Scope = Scope
    package.permission_scope = permission_scope
    sys.modules["gemini_bridge"] = package
    sys.modules["gemini_bridge.permission_scope"] = permission_scope

from gemini_bridge_agy_workflow import TOOLS, plugin  # noqa: E402
import gemini_bridge_agy_workflow as workflow_plugin  # noqa: E402


class HubHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        return

    def _handle(self, method):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        parsed = urlparse(self.path)
        request_body = json.loads(raw.decode("utf-8")) if raw else None
        self.server.records.append({
            "method": method,
            "path": parsed.path,
            "query": parse_qs(parsed.query),
            "token": self.headers.get("X-Workflow-Token"),
            "body": request_body,
        })
        if self.server.next_status != 200:
            payload = {"ok": False, "error": self.server.next_error or "mock error"}
            self._write(self.server.next_status, payload)
            return
        if parsed.path in ("/api/state", "/api/status"):
            requested_thread = (parse_qs(parsed.query).get("threadId") or [""])[0]
            threads = [
                {"id": "thread-2", "threadId": "thread-2", "title": "Other", "project": "p2", "status": "active"},
                {"id": "thread-1", "threadId": "thread-1", "title": "Target", "project": "p1", "status": "active"},
            ]
            payload = {
                "ok": True,
                "settings": {"autoRelayMaxTurns": 6, "autoRelayEnabled": False},
                "charterHash": "charter-hash-v1",
                "roleCharter": self.server.role_charter or "test charter",
                "routing": {"mode": "balanced", "label": "均衡", "recommendedAgyModel": "pro", "hint": "xx" * 100},
                "threads": threads,
                "activeLeases": [],
                "matchedThreadId": requested_thread or None,
                "unreadCount": 1,
                "emergencyStopped": bool(self.server.state_emergency),
                "csrfToken": "should-never-leak",
                "lsRegistration": {"token": "also-secret"},
            }
            if self.server.state_include_inbox:
                payload["inbox"] = [{"id": "msg-1", "kind": "report", "body": "x" * 1500}]
            if (parse_qs(parsed.query).get("verbose") or [""])[0] in ("1", "true", "yes"):
                payload["tasks"] = [{"id": f"task-{i}", "goal": "g" * 1200} for i in range(15)]
                payload["recentMessages"] = [{"id": f"msg-v-{i}", "body": "m" * 1200} for i in range(15)]
        elif parsed.path == "/api/messages/send":
            body_text = str((request_body or {}).get("body") or "")
            payload = {
                "ok": True,
                "message": {
                    "id": "msg-sent-1",
                    "threadId": (request_body or {}).get("threadId"),
                    "kind": (request_body or {}).get("kind"),
                    "needsReply": (request_body or {}).get("needsReply"),
                    "body": body_text,
                },
                "threadId": (request_body or {}).get("threadId"),
                "deduplicated": False,
                "budget": {"actual": len(body_text), "limit": 1500, "overBudget": len(body_text) > 1500},
                **({"budgetWarning": "over budget"} if len(body_text) > 1500 else {}),
            }
        elif parsed.path == "/api/tasks/dispatch-agy":
            payload = {
                "ok": True,
                "task": {
                    "id": "task-1", "status": "pending_inbox", "model": "pro",
                    "goal": "x" * 2000, "constraints": ["c" * 500], "acceptance": ["a" * 500],
                },
                "thread": {"id": "thread-1", "title": "t", "webChatPath": "/u/1/app/demo"},
                "message": {
                    "id": "msg-9", "body": "x" * 2000,
                    "payload": {"constraints": ["c" * 500], "acceptance": ["a" * 500]},
                },
                "mode": "dedicated_session", "pending": True,
                "routing": {"mode": "balanced", "label": "均衡", "recommendedAgyModel": "pro"},
                "contract": {"ok": True, "missing": []},
                "budget": {"actual": 2000, "overBudget": True, "limit": 1500},
                "ls": {"ok": False, "error": "offline"},
            }
        elif parsed.path == "/api/rollovers/start":
            payload = {
                "ok": True,
                "rollover": {
                    "id": "rollover-1", "threadId": "thread-1", "token": "0123456789abcdef",
                    "fromWebChatPath": "/u/1/app/demo", "status": "pending_navigate",
                    "initiatedBy": "web_ai",
                },
            }
        elif parsed.path == "/api/messages/inbox":
            payload = {"ok": True, "items": [{"id": "msg-1", "kind": "report", "body": "done"}]}
        else:
            payload = {"ok": True, "path": parsed.path}
        if getattr(self.server, "role_charter", None) and isinstance(payload, dict):
            payload["roleCharter"] = self.server.role_charter
        self._write(200, payload)

    def _write(self, status, payload):
        encoded = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self):
        self._handle("GET")

    def do_POST(self):
        self._handle("POST")


class FakeMCP:
    def __init__(self):
        self.tools = {}

    def tool(self, *_args, **_kwargs):
        def decorate(function):
            self.tools[function.__name__] = function
            return function
        return decorate


class FakeProjects:
    def __init__(self, root):
        self.config = {
            "default": "antigravity",
            "projects": {"antigravity": {"root": str(root), "tasks": {}}},
        }

    def select(self, project=None):
        name = project or self.config["default"]
        spec = self.config["projects"].get(name)
        if spec is None:
            raise ValueError(f"unknown project {name}")
        return name, spec, Path(spec["root"])


class FakeContext:
    def __init__(self, root):
        self.mcp = FakeMCP()
        self.projects = FakeProjects(root)
        self.tool_names = set()
        self.resolver = None

    def register_tools(self, names, resolver):
        self.tool_names = set(names)
        self.resolver = resolver


class BridgePluginTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), HubHandler)
        cls.server.records = []
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=3)

    def setUp(self):
        # Use an inherited-ACL workspace directory instead of tempfile's 0o700
        # TemporaryDirectory, which the confined test runner cannot traverse.
        self.data = Path(__file__).resolve().parents[1] / ".tmp-bridge-tests" / f"case-{uuid.uuid4().hex}"
        self.data.mkdir(parents=True, exist_ok=False)
        os.environ["GEMINI_WEB_WORKFLOW_DATA_DIR"] = str(self.data)
        self.token = "a" * 64
        (self.data / "hub-runtime.json").write_text(json.dumps({
            "host": "127.0.0.1",
            "port": self.server.server_address[1],
            "token": self.token,
        }), encoding="utf-8")
        self.server.records.clear()
        self.server.next_status = 200
        self.server.next_error = None
        self.server.state_include_inbox = True
        self.server.state_emergency = False
        self.server.role_charter = None
        workflow_plugin._LAST_STATUS_CHARTER_HASH = None
        self.root = self.data / "project"
        self.root.mkdir()
        self.ctx = FakeContext(self.root)
        plugin.register_tools(self.ctx)

    def tearDown(self):
        os.environ.pop("GEMINI_WEB_WORKFLOW_DATA_DIR", None)
        shutil.rmtree(self.data, ignore_errors=True)
        try:
            self.data.parent.rmdir()
        except OSError:
            pass

    def call(self, name, **arguments):
        return json.loads(self.ctx.mcp.tools[name](**arguments))

    def test_contract_and_scope_resolution(self):
        self.assertEqual(plugin.id, "agy_workflow")
        self.assertEqual(plugin.permission_key, "agy_workflow")
        self.assertEqual(plugin.risk, "normal")
        self.assertEqual(self.ctx.tool_names, TOOLS)
        self.assertEqual(set(self.ctx.mcp.tools), TOOLS)
        scope = self.ctx.resolver(SimpleNamespace(projects=self.ctx.projects), "cid", "agy_workflow_status", {
            "project": "antigravity",
        })
        self.assertIsInstance(scope, Scope)
        self.assertEqual(scope.project, "antigravity")
        self.assertEqual(scope.permissions, ("plugin:agy_workflow",))

    def test_status_uses_compact_single_request_and_hides_secrets(self):
        status = self.call(
            "agy_workflow_status", project="antigravity", thread_id="thread-1",
            chat_path="/u/1/app/demo", include_inbox=True,
        )
        self.assertEqual(status["project"], "antigravity")
        self.assertEqual(status["state"]["settings"]["autoRelayMaxTurns"], 6)
        self.assertEqual(status["state"]["inbox"][0]["id"], "msg-1")
        self.assertEqual(status["state"]["unreadCount"], 1)
        self.assertNotIn("roleCharter", status)
        self.assertNotIn("routing", status)
        self.assertNotIn("csrfToken", json.dumps(status))
        self.assertNotIn("lsRegistration", json.dumps(status))
        state_records = [r for r in self.server.records if r["path"] == "/api/status"]
        inbox_records = [r for r in self.server.records if r["path"] == "/api/messages/inbox"]
        self.assertEqual(len(state_records), 1)
        self.assertEqual(inbox_records, [])
        query = state_records[0]["query"]
        self.assertEqual(query["view"], ["compact"])
        self.assertEqual(query["to"], ["web"])
        self.assertEqual(query["limit"], ["5"])
        self.assertEqual(query["maxBodyChars"], ["1600"])
        self.assertEqual(query["threadId"], ["thread-1"])
        self.assertEqual(query["webChatPath"], ["/u/1/app/demo"])
        self.assertNotIn("verbose", query)

    def test_status_compact_keeps_1500_char_unread_report_body(self):
        status = self.call("agy_workflow_status", project="antigravity", thread_id="thread-1")
        message = status["state"]["inbox"][0]
        self.assertEqual(message["id"], "msg-1")
        self.assertEqual(len(message["body"]), 1500)
        self.assertEqual(message["body"], "x" * 1500)
        self.assertFalse(message.get("truncated", False))

    def test_status_explicit_thread_id_retains_target_and_matched_thread(self):
        status = self.call("agy_workflow_status", project="antigravity", thread_id="  thread-1  ")
        state = status["state"]
        self.assertEqual(state["matchedThreadId"], "thread-1")
        self.assertEqual([t.get("threadId") for t in state["threads"]], ["thread-2", "thread-1"])
        self.assertEqual(state["threads"].count(next(t for t in state["threads"] if t.get("threadId") == "thread-1")), 1)
        record = [r for r in self.server.records if r["path"] == "/api/status"][-1]
        self.assertEqual(record["query"]["threadId"], ["thread-1"])

    def test_status_verbose_forwards_flag(self):
        status = self.call("agy_workflow_status", project="antigravity", verbose=True)
        self.assertEqual(status["project"], "antigravity")
        self.assertIn("roleCharter", status["state"])
        self.assertIn("settings", status["state"])
        self.assertIn("threads", status["state"])
        self.assertEqual(len(status["state"]["tasks"]), 15)
        self.assertEqual(len(status["state"]["recentMessages"]), 15)
        records = [r for r in self.server.records if r["path"] == "/api/status"]
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["query"].get("verbose"), ["1"])

    def test_status_repeat_omits_repeated_charter_and_settings(self):
        first = self.call("agy_workflow_status", project="antigravity", thread_id="thread-1")
        self.assertEqual(first["state"]["roleCharter"], "test charter")
        self.assertIn("settings", first["state"])
        second = self.call("agy_workflow_status", project="antigravity", thread_id="thread-1")
        self.assertNotIn("roleCharter", second["state"])
        self.assertNotIn("settings", second["state"])
        self.assertEqual(second["state"]["charterHash"], "charter-hash-v1")
        self.assertEqual(second["state"]["routing"]["mode"], "balanced")
        self.assertNotIn("hint", second["state"]["routing"])
        self.assertEqual(len(second["state"]["threads"]), 1)
        self.assertEqual(second["state"]["threads"][0]["threadId"], "thread-1")
        self.assertLess(len(json.dumps(second, ensure_ascii=False)), len(json.dumps(first, ensure_ascii=False)))

    def test_status_emergency_keeps_full_context(self):
        self.server.state_emergency = True
        status = self.call("agy_workflow_status", project="antigravity")
        self.assertIn("roleCharter", status["state"])
        self.assertIn("settings", status["state"])
        self.assertIs(status["state"]["emergencyStopped"], True)

    def test_send_compact_receipt_does_not_echo_body(self):
        body = "x" * 1500
        sent = self.call(
            "agy_workflow_send", project="antigravity", thread_id="thread-1",
            message=body, kind="chat", needs_reply=True,
        )
        self.assertTrue(sent["ok"])
        self.assertEqual(sent["messageId"], "msg-sent-1")
        self.assertEqual(sent["threadId"], "thread-1")
        self.assertEqual(sent["kind"], "chat")
        self.assertEqual(sent["budget"]["actual"], 1500)
        dumped = json.dumps(sent, ensure_ascii=False)
        self.assertNotIn(body, dumped)
        self.assertLess(len(dumped), 500)
        send_record = next(r for r in self.server.records if r["path"] == "/api/messages/send")
        self.assertEqual(send_record["body"]["body"], body)

    def test_status_falls_back_for_older_hub_without_inbox(self):
        self.server.state_include_inbox = False
        status = self.call("agy_workflow_status", project="antigravity", include_inbox=True)
        self.assertEqual(status["state"]["unreadCount"], 1)
        self.assertEqual(status["inbox"]["items"][0]["id"], "msg-1")
        self.assertEqual(len([r for r in self.server.records if r["path"] == "/api/status"]), 1)
        self.assertEqual(len([r for r in self.server.records if r["path"] == "/api/messages/inbox"]), 1)

    def test_lease_checks_and_claims(self):
        alt_root = str(self.root / "alt")
        checked = self.call(
            "agy_workflow_check_lease", project="antigravity", paths=["src/app.py"], project_root=alt_root,
        )
        self.assertTrue(checked["ok"])
        checked_body = next(r["body"] for r in self.server.records if r["path"] == "/api/leases/check")
        self.assertEqual(checked_body["excludeOwner"], "web")
        self.assertEqual(checked_body["projectRoot"], alt_root)

        claimed = self.call(
            "agy_workflow_claim_lease", project="antigravity", paths=["src/app.py"],
            action="claim", thread_id="thread-1", project_root=alt_root,
        )
        self.assertTrue(claimed["ok"])
        claim_body = next(r["body"] for r in self.server.records if r["path"] == "/api/leases/claim")
        self.assertNotIn("excludeOwner", claim_body)
        self.assertEqual(claim_body["projectRoot"], alt_root)

        released = self.call(
            "agy_workflow_claim_lease", project="antigravity", paths=["src/app.py"],
            action="release", thread_id="thread-1", project_root=alt_root,
        )
        self.assertTrue(released["ok"])
        release_body = next(r["body"] for r in self.server.records if r["path"] == "/api/leases/release")
        self.assertNotIn("excludeOwner", release_body)

    def test_http_423_and_400_are_clean_errors(self):
        self.server.next_status = 423
        self.server.next_error = "emergency stop active"
        stopped = self.call(
            "agy_workflow_claim_lease", project="antigravity", paths=["src/app.py"], action="claim",
        )
        self.assertFalse(stopped["ok"])
        self.assertIn("423", stopped["error"])
        self.assertIn("emergency", stopped["error"].lower())

        self.server.next_status = 400
        self.server.next_error = "body exceeds 16000 chars"
        bad = self.call(
            "agy_workflow_claim_lease", project="antigravity", paths=["src/app.py"], action="claim",
        )
        self.assertFalse(bad["ok"])
        self.assertIn("400", bad["error"])
        self.assertIn("body exceeds", bad["error"].lower())

    def test_all_calls_include_token(self):
        handshake = self.call(
            "agy_workflow_handshake", project="antigravity", proposal="Build the workflow",
            chat_path="/u/1/app/demo", web_scope="edit", agy_scope="execute", thread_id="thread-1",
        )
        self.assertTrue(handshake["ok"])
        self.assertLessEqual(len(handshake["roleCharter"]), 320)
        self.assertTrue(handshake["roleCharter"])
        dispatch = self.call(
            "agy_workflow_dispatch", project="antigravity", title="Ship it", goal="Implement end to end",
            mode="auto", model="pro", owned_paths=["src/app.py"], constraints=["no force push"],
            acceptance=["tests pass"], chat_path="/u/1/app/demo", thread_id="thread-1",
        )
        self.assertTrue(dispatch["ok"])
        self.assertEqual(dispatch["taskId"], "task-1")
        self.assertEqual(dispatch["threadId"], "thread-1")
        self.assertEqual(dispatch["mode"], "dedicated_session")
        self.assertEqual(dispatch["status"], "pending_inbox")
        self.assertEqual(dispatch["routing"]["mode"], "balanced")
        dispatch_json = json.dumps(dispatch, ensure_ascii=False)
        self.assertNotIn("goal", dispatch)
        self.assertNotIn("constraints", dispatch)
        self.assertNotIn("acceptance", dispatch)
        self.assertNotIn("x" * 100, dispatch_json)
        self.assertLessEqual(len(dispatch_json), 500)
        sent = self.call(
            "agy_workflow_send", project="antigravity", thread_id="thread-1",
            message="Please review", kind="chat", owned_paths=["src/app.py"], needs_reply=False,
        )
        self.assertTrue(sent["ok"])
        self.assertTrue(all(record["token"] == self.token for record in self.server.records))
        handshake_record = next(r for r in self.server.records if r["path"] == "/api/threads/handshake")
        self.assertEqual(handshake_record["body"]["from"], "web")
        dispatch_record = next(r for r in self.server.records if r["path"] == "/api/tasks/dispatch-agy")
        self.assertEqual(dispatch_record["body"]["ownedPaths"], ["src/app.py"])
        send_record = next(r for r in self.server.records if r["path"] == "/api/messages/send")
        self.assertEqual(send_record["body"]["body"], "Please review")
        self.assertIs(send_record["body"]["needsReply"], False)

    def test_hub_role_charter_takes_precedence(self):
        self.server.role_charter = "Hub-specific charter: Web reviews; AGY executes."
        status = self.call("agy_workflow_status", project="antigravity")
        self.assertEqual(status["state"]["roleCharter"], self.server.role_charter)
        handshake = self.call(
            "agy_workflow_handshake", project="antigravity", proposal="Test charter precedence",
        )
        self.assertEqual(handshake["roleCharter"], self.server.role_charter)

    def test_dispatch_default_auto_model_and_send_metadata(self):
        dispatch = self.call(
            "agy_workflow_dispatch", project="antigravity", title="Adaptive", goal="Use Hub routing model",
        )
        self.assertTrue(dispatch["ok"])
        dispatch_record = next(r for r in self.server.records if r["path"] == "/api/tasks/dispatch-agy")
        self.assertEqual(dispatch_record["body"]["model"], "auto")

        sent = self.call(
            "agy_workflow_send", project="antigravity", thread_id="thread-1",
            message="Idempotent update", kind="fyi", needs_reply=False,
            title="Status", dedupe_key="sync-001",
        )
        self.assertTrue(sent["ok"])
        send_record = next(r for r in self.server.records if r["path"] == "/api/messages/send")
        self.assertEqual(send_record["body"]["title"], "Status")
        self.assertEqual(send_record["body"]["dedupeKey"], "sync-001")
        self.assertIs(send_record["body"]["needsReply"], False)

    def test_web_rollover_uses_rollover_endpoint_and_keeps_tool_list(self):
        result = self.call(
            "agy_workflow_send", project="antigravity", thread_id="thread-1",
            message="[AGY切窗续聊·th:thread-1] 交接摘要", kind="web_rollover", title="Handoff",
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["rollover"]["token"], "0123456789abcdef")
        self.assertIn("原地切窗", result["hint"])
        paths = [record["path"] for record in self.server.records]
        self.assertIn("/api/rollovers/start", paths)
        self.assertNotIn("/api/messages/send", paths)
        start_record = next(r for r in self.server.records if r["path"] == "/api/rollovers/start")
        self.assertEqual(start_record["body"]["threadId"], "thread-1")
        self.assertEqual(start_record["body"]["handoffBrief"], "[AGY切窗续聊·th:thread-1] 交接摘要")
        self.assertEqual(start_record["body"]["initiatedBy"], "web_ai")
        self.assertEqual(start_record["body"]["title"], "Handoff")
        self.assertEqual(set(TOOLS), {
            "agy_workflow_handshake", "agy_workflow_dispatch", "agy_workflow_send",
            "agy_workflow_status", "agy_workflow_check_lease", "agy_workflow_claim_lease",
        })
        self.assertEqual(set(self.ctx.mcp.tools), TOOLS)

    def test_offline_hub_returns_clear_error(self):
        os.environ["GEMINI_WEB_WORKFLOW_DATA_DIR"] = str(self.data / "missing")
        result = self.call("agy_workflow_status", project="antigravity")
        self.assertFalse(result["ok"])
        self.assertIn("offline", result["error"].lower())


if __name__ == "__main__":
    unittest.main()
