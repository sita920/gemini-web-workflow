#!/usr/bin/env node
/**
 * v0.3.2 passive Web usage sync tests.
 * Zero external deps: Node assert + vm only. Keeps MV3 scripts untouched.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const webMount = path.join(here, "..", "web-mount");

/* ---------------------------------------------------------- parser tests */

const relaySource = readFileSync(path.join(webMount, "workflow_relay.js"), "utf8").replace(/export\s*\{\s*\}\s*;?\s*$/, "");
const relayContext = {
  location: { pathname: "/app", hash: "" },
  document: { readyState: "loading", addEventListener() {}, title: "My Chat - Gemini", querySelectorAll: () => [] },
  sessionStorage: { getItem: () => null, setItem() {} },
  console,
  setTimeout,
  clearTimeout,
};
vm.createContext(relayContext);
vm.runInContext(relaySource, relayContext);

const parse = relayContext.parseWebUsageText;
assert.equal(typeof parse, "function", "parseWebUsageText must be exposed for tests");
assert.equal(relayContext.getCurrentChatTitle(), "My Chat");
relayContext.document.title = "Google Gemini";
assert.equal(relayContext.getCurrentChatTitle(), "");

const cases = [
  ["5小时 剩余 33%，每周 剩余 57%", 33, 57],
  ["5小时 已用 67%，每周 已用 43%", 33, 57],
  ["5-hour: 40% remaining, Weekly: 80% left", 40, 80],
  ["5-hour limit 25% used, Weekly 10% used", 75, 90],
];
for (const [text, pct5h, pctWeekly] of cases) {
  const parsed = parse(text);
  assert.ok(parsed, `expected parse result for: ${text}`);
  assert.equal(parsed.pct5h, pct5h, `pct5h for: ${text}`);
  assert.equal(parsed.pctWeekly, pctWeekly, `pctWeekly for: ${text}`);
}

assert.equal(parse("今天聊聊怎么优化这个 React 组件？顺便看看测试覆盖率。"), null);
assert.equal(parse(""), null);

const withReset = parse("5小时 剩余 42%，每周 剩余 61%。5小时重置时间 2026-02-01T10:00:00Z");
assert.ok(withReset);
assert.equal(withReset.pct5h, 42);
assert.equal(withReset.pctWeekly, 61);
assert.equal(withReset.reset5hAt, "2026-02-01T10:00:00Z");

// Real Gemini Web multi-line "用量限额" card layout + Chinese reset timestamps + bottom bar noise
const fixedNow = new Date(2026, 11, 15, 14, 46, 0, 0).getTime();
const realZhPage = [
  "用量限额 PRO",
  "方案的用量限额决定你在一段时间内可享受的 Gemini 用量。",
  "刚刚更新",
  "当前用量",
  "已使用 56%",
  "重置时间：16:04",
  "每周限额",
  "重置时间：12月18日2:04",
  "已使用 47%",
  "使用 AI Ultra，用量限额是原来的 5 倍",
  "额外用量",
  "已关闭 >",
  "12K · 1%",
].join("\n");
const parsedZh = parse(realZhPage, fixedNow);
assert.ok(parsedZh, "must parse real multi-line Gemini Web usage page");
assert.equal(parsedZh.pct5h, 44);
assert.equal(parsedZh.pctWeekly, 53);
assert.equal(parsedZh.reset5hAt, new Date(2026, 11, 15, 16, 4, 0, 0).toISOString());
assert.equal(parsedZh.resetWeeklyAt, new Date(2026, 11, 18, 2, 4, 0, 0).toISOString());

// English multi-line layout
const realEnPage = [
  "Usage limits",
  "Current usage",
  "56% used",
  "Resets at 4:04 PM",
  "Weekly limit",
  "Resets Dec 18, 2:04 AM",
  "47% used",
  "Extra usage",
  "12K · 1%",
].join("\n");
const parsedEn = parse(realEnPage, fixedNow);
assert.ok(parsedEn, "must parse English multi-line usage page");
assert.equal(parsedEn.pct5h, 44);
assert.equal(parsedEn.pctWeekly, 53);
assert.equal(parsedEn.reset5hAt, new Date(2026, 11, 15, 16, 4, 0, 0).toISOString());
assert.equal(parsedEn.resetWeeklyAt, new Date(2026, 11, 18, 2, 4, 0, 0).toISOString());

/* ------------------------------------- completed-vs-active slot priority */

const chooseThreadForPage = relayContext.chooseThreadForPage;
assert.equal(typeof chooseThreadForPage, "function", "chooseThreadForPage must be exposed for tests");
const completedSlot = { threadId: "th-done", webChatPath: "/app/chat", status: "completed", updatedAt: "2026-02-01T00:00:00Z" };
const activeOldSlot = { threadId: "th-active-old", webChatPath: "/app/chat", status: "active", updatedAt: "2026-01-01T00:00:00Z" };
const activeNewSlot = { threadId: "th-active-new", webChatPath: "/app/chat", status: "idle", updatedAt: "2026-03-01T00:00:00Z" };
assert.equal(
  chooseThreadForPage([completedSlot, activeOldSlot], { currentPath: "/app/chat" })?.threadId,
  "th-active-old",
  "active slot must beat a newer completed history slot",
);
assert.equal(
  chooseThreadForPage([activeOldSlot, activeNewSlot, completedSlot], { currentPath: "/app/chat" })?.threadId,
  "th-active-new",
  "newest active slot wins",
);
assert.equal(
  chooseThreadForPage([completedSlot], { currentPath: "/app/chat" }),
  null,
  "completed slot with no unread must not lock the page",
);
assert.equal(
  chooseThreadForPage([completedSlot], { currentPath: "/app/chat", unreadThreadIds: new Set(["th-done"]) })?.threadId,
  "th-done",
  "completed slot with unread messages may still surface",
);
assert.equal(
  chooseThreadForPage([completedSlot], { currentPath: "/app/chat", matchedThreadId: "th-done" })?.threadId,
  "th-done",
  "Hub matchedThreadId consistent with pathname is respected",
);
assert.equal(
  chooseThreadForPage([completedSlot], { currentPath: "/app/other", matchedThreadId: "th-done" }),
  null,
  "Hub matchedThreadId for a different pathname is ignored",
);

/* ---------------------------------------------------- bridge op tests */

const bridgeSource = readFileSync(path.join(webMount, "workflow_bg_bridge.js"), "utf8");
const listeners = [];
const fetchCalls = [];

const chromeMock = {
  runtime: {
    getURL: (asset) => `chrome-extension://test/${asset}`,
    onMessage: { addListener: (listener) => listeners.push(listener) },
  },
};

async function fetchMock(input, init = {}) {
  const url = String(input);
  fetchCalls.push({ url, init });
  if (url.endsWith("/workflow_config.json")) {
    return {
      ok: true,
      status: 200,
      json: async () => ({ port: 9999, token: "unit-test-token" }),
      text: async () => "",
    };
  }
  if (url === "http://127.0.0.1:9999/api/quota/calibrate") {
    return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => JSON.stringify({ ok: true }) };
  }
  if (url === "http://127.0.0.1:9999/api/messages/send") {
    return { ok: true, status: 201, json: async () => ({ ok: true, message: { id: "m-1" } }), text: async () => JSON.stringify({ ok: true, message: { id: "m-1" } }) };
  }
  if (url === "http://127.0.0.1:9999/api/threads/bind-web") {
    return { ok: true, status: 200, json: async () => ({ ok: true, thread: { id: "th-bound" }, created: false }), text: async () => JSON.stringify({ ok: true, thread: { id: "th-bound" }, created: false }) };
  }
  if (url === "http://127.0.0.1:9999/api/threads/unlink") {
    return { ok: true, status: 200, json: async () => ({ ok: true, unlinked: ["web"], thread: { id: "th-bound" } }), text: async () => JSON.stringify({ ok: true, unlinked: ["web"], thread: { id: "th-bound" } }) };
  }
  if (url === "http://127.0.0.1:9999/api/rollovers/start") {
    const starts = fetchCalls.filter((call) => call.url.endsWith("/api/rollovers/start")).length;
    const token = starts === 1 ? "0123456789abcdef" : ["fedc", "ba98", "7654", "3210"].join("");
    const payload = {
      ok: true,
      rollover: {
        id: `roll-${starts}`,
        threadId: "th-roll",
        fromWebChatPath: "/u/1/app/rollover-old",
        handoffBrief: "[AGY切窗续聊·th:th-roll]",
        token,
        expiresAt: new Date(Date.now() + 300000).toISOString(),
      },
    };
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  }
  if (url === "http://127.0.0.1:9999/api/rollovers/mark-sent") {
    const payload = { ok: true, alreadySent: false, rollover: { token: "0123456789abcdef", status: "sending" } };
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  }
  if (url === "http://127.0.0.1:9999/api/rollovers/complete") {
    const payload = { ok: true, thread: { id: "th-roll", webChatPath: "/u/1/app/rollover-new" }, newWebChatPath: "/u/1/app/rollover-new" };
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  }
  if (url === "http://127.0.0.1:9999/api/rollovers/cancel") {
    const payload = { ok: true, cancelled: true, count: 1 };
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  }
  if (url.startsWith("http://127.0.0.1:9999/api/state")) {
    const parsed = new URL(url);
    const rolloverToken = parsed.searchParams.get("rolloverToken") || "";
    const payload = {
      ok: true,
      threads: [{ id: "th-bound", displayName: "Bound thread", threadId: "th-bound" }],
      presence: { webTabs: [], agySessions: [] },
      pendingPairs: [],
      ...(rolloverToken ? { matchedRollover: { threadId: "th-roll", token: rolloverToken, fromWebChatPath: "/u/1/app/rollover-old" } } : {}),
    };
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  }
  if (url === "http://127.0.0.1:9999/api/threads/rename") {
    const payload = { ok: true, thread: { id: "thread-1", title: "Renamed", displayName: "Renamed" } };
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  }
  if (url === "http://127.0.0.1:9999/api/threads/delete") {
    const payload = { ok: true, deletedThreadId: "thread-1", removedMessages: 2, releasedLeases: 1 };
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  }
  if (url === "http://127.0.0.1:9999/api/pair/start" || url === "http://127.0.0.1:9999/api/pair/accept" || url === "http://127.0.0.1:9999/api/pair/quick") {
    const body = JSON.parse(init.body || "{}");
    if (url.endsWith("/api/pair/quick") && body.webChatPath === "/app/conflict") {
      const conflict = {
        ok: false,
        status: 409,
        conflict: true,
        conflictSide: "web",
        existingThreadId: "th-existing",
        existingThreadTitle: "Existing thread",
        error: "Binding conflict",
      };
      return { ok: false, status: 409, json: async () => conflict, text: async () => JSON.stringify(conflict) };
    }
    const payload = url.endsWith("/api/pair/start")
      ? { ok: true, pair: { pairId: "pair-1", side: "web" }, pendingPairs: [] }
      : url.endsWith("/api/pair/accept")
        ? { ok: true, thread: { id: "th-pair", displayName: "Paired" }, pendingPairs: [] }
        : { ok: true, thread: { id: "th-quick", displayName: "Quick paired" }, pendingPairs: [] };
    return { ok: true, status: url.endsWith("/api/pair/start") || url.endsWith("/api/pair/quick") ? 201 : 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  }
  if (url === "http://127.0.0.1:9999/api/pair/cancel") {
    const payload = { ok: true, cancelled: 1, pendingPairs: [] };
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  }
  if (url === "chrome-extension://test/workflow_relay.js" || url === "chrome-extension://test/workflow_bg_bridge.js") {
    return { ok: true, status: 200, json: async () => ({}), text: async () => `// ${url}` };
  }
  throw new Error(`unexpected fetch: ${url}`);
}

const bridgeContext = {
  chrome: chromeMock,
  fetch: fetchMock,
  crypto: globalThis.crypto,
  TextEncoder,
  URL,
  URLSearchParams,
  AbortController,
  setTimeout,
  clearTimeout,
  console,
};
vm.createContext(bridgeContext);
vm.runInContext(bridgeSource, bridgeContext);
assert.equal(listeners.length, 1, "bridge must register exactly one onMessage listener");

function invoke(message, senderOverride) {
  return new Promise((resolve, reject) => {
    const sender = senderOverride || { frameId: 0, url: "https://gemini.google.com/app" };
    const returned = listeners[0](message, sender, resolve);
    if (returned !== true) reject(new Error("listener did not accept async response"));
  });
}

const first = await invoke({
  channel: "gemini-web-workflow-v1",
  op: "calibrate_quota",
  web: { pct5h: 50, pctWeekly: 60, reset5hAt: "2026-02-01T10:00:00Z", extra: "drop-me" },
  agy: { pct5h: 99, pctWeekly: 99 },
});
assert.equal(first.ok, true, "calibrate_quota should succeed");
const calibrateCalls = fetchCalls.filter((call) => call.url.endsWith("/api/quota/calibrate"));
assert.equal(calibrateCalls.length, 1, "exactly one calibrate POST expected");
const posted = JSON.parse(calibrateCalls[0].init.body);
assert.deepEqual(posted, {
  web: { pct5h: 50, pctWeekly: 60, reset5hAt: "2026-02-01T10:00:00Z", source: "web_usage_dom" },
});
assert.equal(JSON.stringify(posted).includes("agy"), false, "agy must never be forwarded");
assert.equal(JSON.stringify(posted).includes("99"), false, "agy values must be stripped");
assert.equal(posted.web.extra, undefined);

const before = calibrateCalls.length;
const agyOnly = await invoke({
  channel: "gemini-web-workflow-v1",
  op: "calibrate_quota",
  web: {},
  agy: { pct5h: 99, pctWeekly: 99 },
});
assert.equal(agyOnly.ok, false);
assert.equal(agyOnly.error.code, "invalid_request");
assert.equal(fetchCalls.filter((call) => call.url.endsWith("/api/quota/calibrate")).length, before, "no POST on invalid input");

const outOfRange = await invoke({
  channel: "gemini-web-workflow-v1",
  op: "calibrate_quota",
  web: { pct5h: 150 },
});
assert.equal(outOfRange.ok, false);
assert.equal(outOfRange.error.code, "invalid_request");

const weeklyOnly = await invoke({
  channel: "gemini-web-workflow-v1",
  op: "calibrate_quota",
  web: { pctWeekly: 80 },
});
assert.equal(weeklyOnly.ok, true);
const weeklyPosted = JSON.parse(fetchCalls.filter((call) => call.url.endsWith("/api/quota/calibrate")).at(-1).init.body);
assert.deepEqual(weeklyPosted, { web: { pctWeekly: 80, source: "web_usage_dom" } });

const sendRes = await invoke({
  channel: "gemini-web-workflow-v1",
  op: "send",
  threadId: "thread-1",
  kind: "fyi",
  title: "Notice",
  body: "No reply needed",
  needsReply: false,
  dedupeKey: "notice-1",
});
assert.equal(sendRes.ok, true);
const sendPosted = JSON.parse(fetchCalls.filter((call) => call.url.endsWith("/api/messages/send")).at(-1).init.body);
assert.equal(sendPosted.needsReply, false);
assert.equal(sendPosted.dedupeKey, "notice-1");
assert.equal(sendPosted.title, "Notice");

/* ------------------------------------------- 1:1 link ops (bind_web/unlink) */

const bindRes = await invoke(
  { channel: "gemini-web-workflow-v1", op: "bind_web", threadId: "thread-1", project: "antigravity", createNew: false },
  { frameId: 0, url: "https://gemini.google.com/app/sender-chat?hl=en" },
);
assert.equal(bindRes.ok, true);
const bindPosted = JSON.parse(fetchCalls.filter((call) => call.url.endsWith("/api/threads/bind-web")).at(-1).init.body);
assert.deepEqual(bindPosted, {
  threadId: "thread-1",
  webChatPath: "/app/sender-chat",
  project: "antigravity",
  strictConflict: false,
  force: false,
});

const bindExplicit = await invoke(
  { channel: "gemini-web-workflow-v1", op: "bind_web", webChatPath: "https://gemini.google.com/app/explicit", createNew: true },
  { frameId: 0, url: "https://gemini.google.com/app/ignored" },
);
assert.equal(bindExplicit.ok, true);
const explicitPosted = JSON.parse(fetchCalls.filter((call) => call.url.endsWith("/api/threads/bind-web")).at(-1).init.body);
assert.equal(explicitPosted.webChatPath, "/app/explicit");
assert.equal(explicitPosted.createNew, true);

const beforeBindInvalid = fetchCalls.filter((call) => call.url.endsWith("/api/threads/bind-web")).length;
const rootBind = await invoke(
  { channel: "gemini-web-workflow-v1", op: "bind_web" },
  { frameId: 0, url: "https://gemini.google.com/" },
);
assert.equal(rootBind.ok, false);
assert.equal(rootBind.error.code, "invalid_request");
assert.equal(fetchCalls.filter((call) => call.url.endsWith("/api/threads/bind-web")).length, beforeBindInvalid);

const unlinkBoth = await invoke({
  channel: "gemini-web-workflow-v1",
  op: "unlink",
  threadId: "thread-1",
  target: "both",
});
assert.equal(unlinkBoth.ok, true);
const unlinkPosted = JSON.parse(fetchCalls.filter((call) => call.url.endsWith("/api/threads/unlink")).at(-1).init.body);
assert.deepEqual(unlinkPosted, { threadId: "thread-1", target: "both" });

const unlinkDefault = await invoke({ channel: "gemini-web-workflow-v1", op: "unlink", threadId: "thread-2" });
assert.equal(unlinkDefault.ok, true);
assert.equal(JSON.parse(fetchCalls.filter((call) => call.url.endsWith("/api/threads/unlink")).at(-1).init.body).target, "web");

const unlinkMissing = await invoke({ channel: "gemini-web-workflow-v1", op: "unlink", threadId: "" });
assert.equal(unlinkMissing.ok, false);
assert.equal(unlinkMissing.error.code, "invalid_request");

/* ------------------------------------ v0.4.1 state/title, pair, rename/delete */

const stateRes = await invoke(
  { channel: "gemini-web-workflow-v1", op: "state", compact: true, to: "web", webChatPath: "/app/live", webChatTitle: "Live Chat - Google Gemini" },
  { frameId: 0, url: "https://gemini.google.com/app/live" },
);
assert.equal(stateRes.ok, true);
const stateCall = fetchCalls.filter((call) => call.url.includes("/api/state")).at(-1);
const stateUrl = new URL(stateCall.url);
assert.equal(stateUrl.searchParams.get("view"), "compact");
assert.equal(stateUrl.searchParams.get("to"), "web");
assert.equal(stateUrl.searchParams.get("webChatPath"), "/app/live");
assert.equal(stateUrl.searchParams.get("webChatTitle"), "Live Chat - Google Gemini");
assert.equal(stateRes.data.loadedShellHash.length, 12);
assert.ok(Array.isArray(stateRes.data.presence.webTabs));

const renameRes = await invoke({
  channel: "gemini-web-workflow-v1",
  op: "rename_thread",
  threadId: "thread-1",
  title: "  Renamed  ",
  project: " renamed-project ",
});
assert.equal(renameRes.ok, true);
const renamePosted = JSON.parse(fetchCalls.filter((call) => call.url.endsWith("/api/threads/rename")).at(-1).init.body);
assert.deepEqual(renamePosted, { threadId: "thread-1", title: "Renamed", project: "renamed-project" });
const renameInvalid = await invoke({ channel: "gemini-web-workflow-v1", op: "rename_thread", threadId: "thread-1", title: "" });
assert.equal(renameInvalid.ok, false);
assert.equal(renameInvalid.error.code, "invalid_request");

const deleteRes = await invoke({ channel: "gemini-web-workflow-v1", op: "delete_thread", threadId: "thread-1" });
assert.equal(deleteRes.ok, true);
assert.equal(JSON.parse(fetchCalls.filter((call) => call.url.endsWith("/api/threads/delete")).at(-1).init.body).threadId, "thread-1");
assert.equal((await invoke({ channel: "gemini-web-workflow-v1", op: "delete_thread", threadId: "" })).error.code, "invalid_request");

const pairStartRes = await invoke(
  { channel: "gemini-web-workflow-v1", op: "pair_start", title: "Pair title", project: "pair-project", projectRoot: "C:/Pair", force: true },
  { frameId: 0, url: "https://gemini.google.com/app/pair-tab" },
);
assert.equal(pairStartRes.ok, true);
const pairStartPosted = JSON.parse(fetchCalls.filter((call) => call.url.endsWith("/api/pair/start")).at(-1).init.body);
assert.deepEqual(pairStartPosted, {
  side: "web",
  webChatPath: "/app/pair-tab",
  title: "Pair title",
  project: "pair-project",
  projectRoot: "C:/Pair",
  force: true,
});

const pairAcceptRes = await invoke(
  { channel: "gemini-web-workflow-v1", op: "pair_accept", pairId: "pair-1", title: "Accept title", force: false },
  { frameId: 0, url: "https://gemini.google.com/app/pair-accept" },
);
assert.equal(pairAcceptRes.ok, true);
const pairAcceptPosted = JSON.parse(fetchCalls.filter((call) => call.url.endsWith("/api/pair/accept")).at(-1).init.body);
assert.deepEqual(pairAcceptPosted, {
  side: "web",
  pairId: "pair-1",
  webChatPath: "/app/pair-accept",
  title: "Accept title",
  force: false,
});

const pairCancelRes = await invoke({
  channel: "gemini-web-workflow-v1",
  op: "pair_cancel",
  pairId: "pair-1",
  webChatPath: "https://gemini.google.com/app/pair-tab",
});
assert.equal(pairCancelRes.ok, true);
assert.deepEqual(
  JSON.parse(fetchCalls.filter((call) => call.url.endsWith("/api/pair/cancel")).at(-1).init.body),
  { pairId: "pair-1", webChatPath: "/app/pair-tab" },
);

const quickRes = await invoke(
  { channel: "gemini-web-workflow-v1", op: "pair_quick", agyConversationId: "conv-1", title: "Quick title", project: "quick-project", projectRoot: "C:/Quick", force: true },
  { frameId: 0, url: "https://gemini.google.com/app/quick-tab" },
);
assert.equal(quickRes.ok, true);
const quickPosted = JSON.parse(fetchCalls.filter((call) => call.url.endsWith("/api/pair/quick")).at(-1).init.body);
assert.deepEqual(quickPosted, {
  agyConversationId: "conv-1",
  webChatPath: "/app/quick-tab",
  title: "Quick title",
  project: "quick-project",
  projectRoot: "C:/Quick",
  force: true,
});

const conflictRes = await invoke(
  { channel: "gemini-web-workflow-v1", op: "pair_quick", agyConversationId: "conv-2", webChatPath: "https://gemini.google.com/app/conflict" },
  { frameId: 0, url: "https://gemini.google.com/app/conflict" },
);
assert.equal(conflictRes.ok, false);
assert.equal(conflictRes.status, 409);
assert.equal(conflictRes.conflict, true);
assert.equal(conflictRes.conflictSide, "web");
assert.equal(conflictRes.existingThreadId, "th-existing");

assert.equal(typeof relayContext.shouldAutoRelay, "function", "shouldAutoRelay must be exposed for tests");
assert.equal(relayContext.shouldAutoRelay({ kind: "task_report", needsReply: false }), false, "terminal task_report must stay unread for badge/manual relay");
assert.equal(relayContext.shouldAutoRelay({ kind: "task_report", needsReply: true }), true);
assert.equal(relayContext.shouldAutoRelay({ kind: "task_report" }), true);
assert.equal(relayContext.shouldAutoRelay({ kind: "fyi", needsReply: false }), false);
assert.equal(relayContext.shouldAutoRelay({ kind: "progress" }), false);
assert.equal(relayContext.shouldAutoRelay({ kind: "chat", needsReply: false }), false);
assert.equal(relayContext.shouldAutoRelay({ kind: "question", needsReply: true }), true);
assert.match(relaySource, /autoRelayEnabled:\s*false\b/, "relay fallback default must keep auto-wake off");
assert.match(relaySource, /if \(!state\.settings\.autoRelayEnabled \|\| state\.settings\.emergencyStopped\) \{\s*setAutoRelayPauseReason\(""\);\s*return;/, "disabled auto-relay must gate auto-relay work even for needsReply:true messages");

assert.equal(typeof relayContext.createConnectionStability, "function", "createConnectionStability must be exposed for tests");
const stab = relayContext.createConnectionStability();
assert.equal(stab.step(true, 1000), true);
assert.equal(stab.step(false, 2000), true, "single transient failure within 12s should not flap to offline");
assert.equal(stab.step(false, 3000), false, "second consecutive failure should mark offline");
assert.equal(stab.step(true, 4000), true);
assert.equal(stab.step(false, 20000), false, "stale healthy window past 12s should mark offline immediately");

assert.equal(typeof relayContext.prependWebFirstTurnHeader, "function", "prependWebFirstTurnHeader must be exposed for tests");
const pairedActive = { threadId: "th-live-1", title: "My AGY Win", agyConversationId: "conv-1", status: "active" };
const firstTurn = relayContext.prependWebFirstTurnHeader("帮我排查一个构建问题", {
  thread: pairedActive,
  alreadyBriefed: false,
});
assert.equal(firstTurn.injected, true);
assert.equal(firstTurn.text, "[AGY已联·th:th-live-1 Web自评90%能力内自闭环，禁派提交/推送/备份/微调等小活；前端Web定稿、AGY按定稿1:1落地，重活派AGY并拥架构否决权；查路由调agy_workflow_status；切新窗必调agy_workflow_send(kind=\"web_rollover\")传摘要]\n帮我排查一个构建问题");
const policyTurn = relayContext.prependWebFirstTurnHeader("测试服务端策略透传", {
  thread: { threadId: "th-live-1", agyConversationId: "conv-1", status: "active" },
  relayPolicy: { charterLine: "[双端分工] 服务端统一下发分工文案" },
  alreadyBriefed: false,
});
assert.equal(policyTurn.injected, true);
assert.ok(policyTurn.text.includes("服务端统一下发分工文案"), "first-turn header should prefer relayPolicy.charterLine");
assert.ok(firstTurn.header.includes('kind="web_rollover"'), "first-turn header must teach web_rollover tool usage");
assert.ok(firstTurn.header.includes("禁派提交/推送/备份/微调等小活"), "first-turn header must warn against small-task dispatch");
assert.ok(relaySource.includes("禁派提交/推送/备份/微调等小活"), "relay source must carry the small-task guardrail line");
assert.ok(firstTurn.header.length <= 165, "first-turn header must stay compact");
const badgeBlockStart = relaySource.indexOf("const longContextActive = Boolean(");
const badgeBlockEnd = relaySource.indexOf("const slotLabel", badgeBlockStart);
const badgeBlock = relaySource.slice(badgeBlockStart, badgeBlockEnd);
assert.ok(badgeBlockStart >= 0 && badgeBlockEnd > badgeBlockStart);
assert.ok(badgeBlock.includes("state.inbox.length === 0"));
assert.ok(badgeBlock.includes("state.contextMetrics?.longContext"));
assert.ok(badgeBlock.includes("💡 建议切窗"), "collapsed capsule must show rollover suggestion badge for long context with zero unread");
const secondTurn = relayContext.prependWebFirstTurnHeader("继续下一个任务", {
  thread: pairedActive,
  alreadyBriefed: true,
});
assert.equal(secondTurn.injected, false);
assert.equal(secondTurn.text, "继续下一个任务");
const completedTurn = relayContext.prependWebFirstTurnHeader("已完成线程不应注入", {
  thread: { ...pairedActive, status: "completed" },
  alreadyBriefed: false,
});
assert.equal(completedTurn.injected, false);
const dupTurn = relayContext.prependWebFirstTurnHeader("[AGY已联·th:th-live-1 Web自评90%能力内(留10%余量)自闭环；前端视觉/改建调/重回归/重启派AGY，查路由调agy_workflow_status]\n原文", {
  thread: pairedActive,
  alreadyBriefed: false,
});
assert.equal(dupTurn.injected, false);
assert.equal(dupTurn.alreadyHasHeader, true);

assert.equal(typeof relayContext.shouldInjectWebBrief, "function", "shouldInjectWebBrief must be exposed for tests");
assert.equal(relayContext.shouldInjectWebBrief(undefined, { now: 1000 }), true, "first turn must inject");
assert.equal(relayContext.shouldInjectWebBrief({ turns: 14, lastAt: 1000 }, { now: 2000 }), false, "under 15 turns and 2h must not inject");
assert.equal(relayContext.shouldInjectWebBrief({ turns: 15, lastAt: 1000 }, { now: 2000 }), true, "at 15 turns must re-inject");
assert.equal(relayContext.shouldInjectWebBrief({ turns: 1, lastAt: 1000 }, { now: 1000 + 2 * 60 * 60 * 1000 }), true, "after 2h must re-inject");

assert.equal(typeof relayContext.isSendButtonUsable, "function", "isSendButtonUsable must be exposed for tests");
const mkBtn = ({ disabled = false, ariaDisabled = null, label = "Send message", classes = [] } = {}) => ({
  disabled,
  getAttribute: (name) => (name === "aria-disabled" ? ariaDisabled : name === "aria-label" ? label : ""),
  classList: { contains: (c) => classes.includes(c) },
  textContent: "",
});
assert.equal(relayContext.isSendButtonUsable(mkBtn()), true);
assert.equal(relayContext.isSendButtonUsable(mkBtn({ label: "プロンプトを送信" })), true);
assert.equal(relayContext.isSendButtonUsable(mkBtn({ disabled: true })), false, "HTML disabled button must be skipped");
assert.equal(relayContext.isSendButtonUsable(mkBtn({ ariaDisabled: "true" })), false, "aria-disabled=true button must be skipped");
assert.equal(relayContext.isSendButtonUsable(mkBtn({ label: "Stop response", classes: ["send-button", "stop"] })), false, "Stop button must never be clicked as Send");
assert.equal(relayContext.isSendButtonUsable(mkBtn({ label: "停止回答" })), false, "Chinese Stop button must be skipped");

assert.equal(typeof relayContext.isSameComposerText, "function", "isSameComposerText must be exposed for tests");
assert.equal(
  relayContext.isSameComposerText("[Antigravity 回执] 报告\n\n第一行\u200b\n\n第二行\u00a0完成", "[Antigravity 回执] 报告\n第一行\n第二行 完成"),
  true,
  "Quill paragraph double-newlines and zero-width chars must still match pendingAutoSend",
);
assert.equal(relayContext.isSameComposerText("用户自己打的草稿", "[Antigravity 回执] 报告"), false);

/* ----------------------------------- background-tab DOM + wake regressions */
class FakeElement {
  constructor() { this.style = {}; this._value = ""; this.dispatched = []; }
  closest() { return null; }
  getBoundingClientRect() { return { width: 0, height: 0 }; }
  focus() { this.focused = true; }
  dispatchEvent(event) { this.dispatched.push(event); return true; }
  get value() { return this._value; }
  set value(next) { this._value = String(next); }
  get textContent() { return this._value; }
  set textContent(next) { this._value = String(next); }
}
class FakeTextArea extends FakeElement {}
class FakeInputEvent { constructor(type, init = {}) { this.type = type; this.data = init.data; } }
relayContext.Element = FakeElement;
relayContext.HTMLTextAreaElement = FakeTextArea;
relayContext.InputEvent = FakeInputEvent;
relayContext.Event = FakeInputEvent;
relayContext.getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
relayContext.window = { getSelection: () => null };
const bgComposer = new FakeTextArea();
relayContext.document.hidden = true;
relayContext.document.querySelectorAll = (selector) => selector === "textarea" ? [bgComposer] : [];
assert.equal(relayContext.visible(bgComposer), true, "hidden tab must fall back to CSS visibility, not 0x0 rect");
assert.equal(relayContext.findComposer(), bgComposer, "hidden tab must still find composer");
assert.equal(relayContext.insertComposer("background text"), true);
assert.equal(relayContext.composerText(bgComposer), "background text");

const panelSource = readFileSync(path.join(here, "..", "ui", "src", "panel-app.ts"), "utf8");
const verifyStart = panelSource.indexOf("function verifiedAutoDeliveryConversationId");
const verifyEnd = panelSource.indexOf("\nfunction activeAgyConversationId", verifyStart);
const verifyBody = panelSource.slice(verifyStart, verifyEnd);
assert.ok(verifyStart >= 0 && verifyEnd > verifyStart);
assert.equal(verifyBody.includes('if (!isPanelVisible()) return "";'), false, "hidden panel must not block verified auto-delivery");
assert.equal(verifyBody.includes("match.hasWorkflowPanel"), false, "side-pane tab switches must not invalidate locked window");
assert.ok(verifyBody.includes("if (!match) return \"\";"));
assert.ok(panelSource.includes("hiddenTick % 2 === 0"), "hidden panel polling must continue");
assert.ok(bridgeSource.includes("wakeGeminiTabs"), "MV3 bridge must implement wake poller");
assert.ok(bridgeSource.includes('op: "wake"'), "MV3 bridge must send wake messages");
assert.ok(bridgeSource.includes("ext.alarms.create"), "MV3 bridge must install optional safety alarm");

/* ----------------------------------------------- rollover helper tests */
assert.equal(relayContext.isConcreteGeminiChatPath("/app"), false);
assert.equal(relayContext.isConcreteGeminiChatPath("/u/1/app"), false);
assert.equal(relayContext.isConcreteGeminiChatPath("/"), false);
assert.equal(relayContext.isConcreteGeminiChatPath("/app/abc123"), true);
assert.equal(relayContext.isConcreteGeminiChatPath("/u/1/app/63567e32cdc501b1"), true);
assert.equal(relayContext.isConcreteGeminiChatPath("/u/0/gem/coding/xyz99"), true);
const rolloverDirective = relayContext.buildWebRolloverDirective({ threadId: "th-9" });
assert.ok(rolloverDirective.includes('thread_id="th-9"'));
assert.ok(rolloverDirective.includes('kind="web_rollover"'));
assert.equal(relayContext.ROLLOVER_INTENT_RE.test("切新窗续聊"), true);
assert.equal(relayContext.ROLLOVER_INTENT_RE.test("换新对话"), true);
assert.equal(relayContext.ROLLOVER_INTENT_RE.test("帮我查日志"), false);
assert.ok(relaySource.includes('data-action="rollover-ask"'), "one-click rollover-ask action must exist in relay");
assert.equal(relayContext.extractRolloverTokenFromHash("#wf_rollover=0123456789abcdef"), "0123456789abcdef");
assert.equal(relayContext.extractRolloverTokenFromHash("#other=1"), "");
const belowContext = relayContext.estimateWebContextMetrics({ turns: 29, chars: 79999 });
assert.equal(belowContext.longContext, false);
assert.equal(belowContext.hint, "");
const turnsContext = relayContext.estimateWebContextMetrics({ turns: 30, chars: 12000 });
assert.equal(turnsContext.longContext, true);
assert.ok(turnsContext.hint.includes("切新窗续聊"));
assert.equal(/按钮|手动切换|点击切换/.test(turnsContext.hint), false, "hint must be reminder-only, not a manual button flow");
const charsContext = relayContext.estimateWebContextMetrics({ turns: 10, chars: 80000 });
assert.equal(charsContext.longContext, true);
assert.ok(charsContext.hint.includes("切新窗续聊"));

/* ------------------------------------------- web context stats + snooze */
const ctxTextNode = (value) => ({ nodeType: 3, nodeValue: value, textContent: value });
const ctxElement = (tagName, children = [], { attrs = {}, hidden = false, style = {}, open = false } = {}) => {
  const node = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    childNodes: children,
    hidden,
    style,
    open,
    getAttribute(name) {
      if (name === "open") return open ? "" : null;
      return attrs[name] ?? null;
    },
    closest() { return null; },
  };
  Object.defineProperty(node, "textContent", {
    get() { return children.map((child) => child.nodeValue ?? child.textContent ?? "").join(""); },
  });
  node.contains = (target) => target === node || children.some((child) => child === target || (typeof child.contains === "function" && child.contains(target)));
  return node;
};
const nestedUserQuery = ctxElement("div", [ctxTextNode("Hello")], { attrs: { "data-test-id": "user-query" } });
const outerUserQuery = ctxElement("user-query", [nestedUserQuery], { attrs: { "data-test-id": "user-query" } });
const hiddenNode = ctxElement("div", [ctxTextNode("HIDDEN_SECRET")], { hidden: true });
const ariaHiddenNode = ctxElement("div", [ctxTextNode("ARIA_SECRET")], { attrs: { "aria-hidden": "true" } });
const displayNoneNode = ctxElement("div", [ctxTextNode("DISPLAY_SECRET")], { style: { display: "none" } });
const buttonNode = ctxElement("button", [ctxTextNode("BUTTON_SECRET")]);
const roleButtonNode = ctxElement("div", [ctxTextNode("ROLE_SECRET")], { attrs: { role: "button" } });
const collapsedDetails = ctxElement("details", [ctxTextNode("DETAILS_SECRET")], { open: false });
const modelResponseNode = ctxElement("model-response", [
  ctxTextNode("Answer"), hiddenNode, ariaHiddenNode, displayNoneNode, buttonNode, roleButtonNode, collapsedDetails,
]);
const statsRoot = {
  querySelectorAll(selector) {
    if (selector.includes("user-query")) return [outerUserQuery, nestedUserQuery];
    if (selector.includes("model-response")) return [modelResponseNode];
    return [];
  },
};
const stats = relayContext.collectWebContextStats(statsRoot);
assert.equal(stats.turns, 1, "nested user-query wrappers must count as one turn");
assert.equal(stats.chars, "Hello".length + "Answer".length, "only visible conversation text may be counted");
const fallbackContainerA = ctxElement("div", [ctxTextNode("one")], { attrs: { class: "conversation-container" } });
const fallbackContainerB = ctxElement("div", [ctxTextNode("two")], { attrs: { class: "conversation-container" } });
const fallbackRoot = {
  querySelectorAll(selector) {
    return selector === ".conversation-container" ? [fallbackContainerA, fallbackContainerB] : [];
  },
};
const fallbackStats = relayContext.collectWebContextStats(fallbackRoot);
assert.equal(fallbackStats.turns, 2, "without message nodes, count unique conversation containers");
assert.equal(fallbackStats.chars, "one".length + "two".length);

const snoozeMap = {};
const snoozeUntil = relayContext.nextLongContextSnoozeTurns(30);
assert.equal(snoozeUntil, 40, "snooze must defer at least 10 turns");
snoozeMap["/u/1/app/snooze-chat"] = snoozeUntil;
assert.equal(relayContext.isLongContextSnoozed({ path: "/u/1/app/snooze-chat", turns: 39, snoozeMap }), true);
assert.equal(relayContext.isLongContextSnoozed({ path: "/u/1/app/snooze-chat", turns: 40, snoozeMap }), false);
assert.equal(relayContext.isLongContextSnoozed({ path: "/u/1/app/other-chat", turns: 30, snoozeMap }), false);
assert.ok(relaySource.includes('data-action="rollover-snooze"'), "rollover snooze action must exist");
assert.ok(relaySource.includes('data-action="rollover-ask"'), "manual rollover-ask action must remain");
const rolloverGate = {
  id: "roll-1",
  token: "0123456789abcdef",
  status: "pending_navigate",
  fromWebChatPath: "/u/1/app/rollover-old",
};
const gateBase = {
  rollover: rolloverGate,
  currentPath: "/u/1/app/rollover-old",
  idle: true,
  idleElapsedMs: 3000,
  emergencyStopped: false,
  alreadyNavigatingId: "",
};
assert.equal(relayContext.ROLLOVER_MIN_IDLE_MS, 1200);
assert.equal(relayContext.shouldTriggerInTabRollover({ ...gateBase, idle: false }), false);
assert.equal(relayContext.shouldTriggerInTabRollover({ ...gateBase, idleElapsedMs: relayContext.ROLLOVER_MIN_IDLE_MS - 1 }), false);
assert.equal(relayContext.shouldTriggerInTabRollover({ ...gateBase, idleElapsedMs: relayContext.ROLLOVER_MIN_IDLE_MS }), true);
assert.equal(relayContext.shouldTriggerInTabRollover({ ...gateBase, emergencyStopped: true }), false);
assert.equal(relayContext.shouldTriggerInTabRollover({ ...gateBase, alreadyNavigatingId: rolloverGate.id }), false);
assert.equal(relayContext.shouldTriggerInTabRollover({ ...gateBase, currentPath: "/u/1/app/other" }), false);
assert.equal(relayContext.shouldTriggerInTabRollover(gateBase), true);
assert.equal(relayContext.shouldTriggerInTabRollover({
  ...gateBase,
  currentPath: "/U/1/App/ABC",
  rollover: { ...rolloverGate, fromWebChatPath: "/u/1/app/abc" },
}), true, "rollover path matching must be case-insensitive");
assert.equal(relayContext.shouldTriggerInTabRollover({ ...gateBase, rollover: { ...rolloverGate, status: "sending" } }), false);
assert.equal(bridgeSource.includes("tabs.create"), false, "in-tab rollover must never create tabs");

/* ------------------------------------- native SPA new-chat + composer tests */
relayContext.document.hidden = false;
const newChatClick = { count: 0 };
const newChatNode = ({
  label = "New chat", disabled = false, hidden = false, internal = false, width = 40, height = 40,
  testId = null, href = "",
} = {}) => ({
  disabled,
  offsetParent: { id: "visible" },
  click() { newChatClick.count += 1; },
  getAttribute(name) {
    if (name === "aria-label") return label;
    if (name === "aria-hidden") return hidden ? "true" : null;
    if (name === "aria-disabled") return disabled ? "true" : null;
    if (name === "data-test-id") return testId;
    if (name === "href") return href;
    return null;
  },
  closest(selector) {
    if (hidden && /hidden/.test(selector)) return {};
    if (internal && /data-gemini-(?:bridge|workflow)-host/.test(selector)) return {};
    return null;
  },
  getBoundingClientRect() { return { width, height }; },
});
const nativeNewChat = newChatNode({ label: "New chat" });
const newChatDoc = {
  querySelectorAll() {
    return [
      newChatNode({ label: "New chat disabled", disabled: true }),
      newChatNode({ label: "New chat hidden", hidden: true }),
      newChatNode({ label: "New chat internal", internal: true }),
      nativeNewChat,
    ];
  },
};
assert.equal(relayContext.findNewChatButton(newChatDoc), nativeNewChat);
relayContext.findNewChatButton(newChatDoc).click();
assert.equal(newChatClick.count, 1);
assert.equal(relayContext.findNewChatButton({ querySelectorAll: () => [] }), null);
const sparkleButton = newChatNode({
  label: "Gemini – 发起新对话", testId: "side-nav-sparkle-button", href: "/",
});
const rootHomeLink = newChatNode({ label: "Home", href: "/" });
const spaNewChatLink = newChatNode({ label: "发起新对话", href: "/app" });
const selectorDoc = { querySelectorAll: () => [sparkleButton, rootHomeLink, spaNewChatLink] };
assert.equal(relayContext.findNewChatButton(selectorDoc), spaNewChatLink, "must skip side-nav-sparkle-button and href=/ and select /app SPA link");
assert.equal(relayContext.findNewChatButton({ querySelectorAll: () => [sparkleButton, rootHomeLink] }), null);

const exactBrief = "[AGY切窗续聊·th:th-roll]\n继续处理剩余任务";
assert.equal(relayContext.composerContainsText(exactBrief, exactBrief), true);
assert.equal(relayContext.composerContainsText(`@Gemini Bridge\n${exactBrief}`, exactBrief), true);
assert.equal(relayContext.composerContainsText("   ", exactBrief), false);
assert.equal(relayContext.composerContainsText("完全无关的草稿内容", exactBrief), false);
assert.equal(relayContext.composerContainsText("", exactBrief), false);

const navigateStart = relaySource.indexOf("async function navigateToNewChatInPlace");
const navigateEnd = relaySource.indexOf("async function executeInTabRollover", navigateStart);
const navigateBody = relaySource.slice(navigateStart, navigateEnd);
assert.ok(navigateStart >= 0 && navigateEnd > navigateStart);
assert.ok(navigateBody.indexOf("findNewChatButton") >= 0);
assert.ok(navigateBody.indexOf("findNewChatButton") < navigateBody.indexOf("window.location.assign"), "SPA New Chat button must be tried before hard navigation");
const phase2Start = relaySource.indexOf("// Phase 2:");
const phase3Start = relaySource.indexOf("// Phase 3:", phase2Start);
const phase2Body = relaySource.slice(phase2Start, phase3Start);
assert.ok(phase2Body.indexOf("clickSend()") >= 0);
assert.ok(phase2Body.indexOf("clickSend()") < phase2Body.indexOf("rollover_mark_sent"), "clickSend must precede mark-sent");
assert.ok(phase2Body.indexOf("pressEnterSend()") >= 0);
assert.ok(phase2Body.indexOf("pressEnterSend()") < phase2Body.indexOf("rollover_mark_sent"), "pressEnterSend fallback must precede mark-sent");
assert.ok(relaySource.includes("rollover-retry-send"), "retry-send fallback action must exist");

/* ------------------------------------------------ inspectGeminiIdle tests */
relayContext.document.hidden = false;
const idleNode = ({
  label = "", busy = null, disabled = false, width = 32, height = 32, text = "", inComposer = false,
} = {}) => ({
  disabled,
  textContent: text,
  offsetParent: { id: "visible" },
  getAttribute(name) {
    if (name === "aria-label") return label;
    if (name === "aria-busy") return busy;
    if (name === "aria-disabled") return disabled ? "true" : null;
    return null;
  },
  closest(selector) {
    if (inComposer && /input-container|input-area|input-buttons|send-button/.test(selector)) return {};
    return null;
  },
  getBoundingClientRect() { return { width, height }; },
});
const idleDoc = ({ buttons = [], responses = [] } = {}) => ({
  querySelectorAll(selector) {
    return selector.startsWith("model-response") ? responses : buttons;
  },
});
const unrelatedButtons = [
  idleNode({ label: "Stop listening" }),
  idleNode({ label: "停止朗读" }),
  idleNode({ label: "Stop recording" }),
  idleNode({ label: "Stop response", disabled: true }),
  idleNode({ label: "Stop response", width: 0, height: 0 }),
];
const unrelatedIdle = relayContext.inspectGeminiIdle(idleDoc({ buttons: unrelatedButtons }));
assert.equal(unrelatedIdle.idle, true, "unrelated or invisible Stop buttons must not mark busy");
assert.equal(unrelatedIdle.reason, "");
const genStopEn = relayContext.inspectGeminiIdle(idleDoc({ buttons: [idleNode({ label: "Stop response" })] }));
assert.equal(genStopEn.idle, false);
assert.ok(genStopEn.reason.length > 0);
const genStopZh = relayContext.inspectGeminiIdle(idleDoc({ buttons: [idleNode({ label: "停止生成" })] }));
assert.equal(genStopZh.idle, false);
assert.ok(genStopZh.reason.length > 0);
const staleBusy = relayContext.inspectGeminiIdle(idleDoc({
  responses: [idleNode({ busy: "true", width: 400, height: 120 }), idleNode({ busy: null, width: 400, height: 120 })],
}));
assert.equal(staleBusy.idle, true, "stale earlier aria-busy response must be ignored when latest is settled");
const latestBusy = relayContext.inspectGeminiIdle(idleDoc({
  responses: [idleNode({ busy: null, width: 400, height: 120 }), idleNode({ busy: "true", width: 400, height: 120 })],
}));
assert.equal(latestBusy.idle, false);
assert.ok(latestBusy.reason.length > 0);

/* ------------------------------------------- MV3 rollover bridge flow */
const tabMessages = [];
chromeMock.tabs = {
  query: async () => [],
  sendMessage: async (tabId, message) => { tabMessages.push({ tabId, message }); },
  onRemoved: { addListener() {} },
};
const rollStartRes = await invoke(
  { channel: "gemini-web-workflow-v1", op: "rollover_prepare_tab", token: "0123456789abcdef", threadId: "th-roll", fromWebChatPath: "/u/1/app/rollover-old", expiresAt: new Date(Date.now() + 300000).toISOString() },
  { frameId: 0, url: "https://gemini.google.com/u/1/app/rollover-old", tab: { id: 7001, url: "https://gemini.google.com/u/1/app/rollover-old" } },
);
assert.equal(rollStartRes.ok, true);
assert.equal(rollStartRes.data.url, "https://gemini.google.com/u/1/app#wf_rollover=0123456789abcdef");
assert.equal(rollStartRes.data.tabId, 7001);

const rollState = await invoke(
  { channel: "gemini-web-workflow-v1", op: "state", compact: true, to: "web" },
  { frameId: 0, url: "https://gemini.google.com/u/1/app", tab: { id: 7001, url: "https://gemini.google.com/u/1/app" } },
);
assert.equal(rollState.ok, true);
assert.equal(rollState.data.tabRolloverToken, "0123456789abcdef");
assert.ok(fetchCalls.at(-1).url.includes("rolloverToken=0123456789abcdef"));

const otherState = await invoke(
  { channel: "gemini-web-workflow-v1", op: "state", compact: true, to: "web" },
  { frameId: 0, url: "https://gemini.google.com/u/1/app/other", tab: { id: 9999, url: "https://gemini.google.com/u/1/app/other" } },
);
assert.equal(otherState.ok, true);
assert.equal(otherState.data.tabRolloverToken, undefined);
assert.equal(fetchCalls.at(-1).url.includes("rolloverToken="), false);

const markSentRes = await invoke(
  { channel: "gemini-web-workflow-v1", op: "rollover_mark_sent", token: "0123456789abcdef" },
  { frameId: 0, url: "https://gemini.google.com/u/1/app", tab: { id: 7001, url: "https://gemini.google.com/u/1/app" } },
);
assert.equal(markSentRes.ok, true);
assert.ok(fetchCalls.some((call) => call.url === "http://127.0.0.1:9999/api/rollovers/mark-sent"));

const rollCompleteRes = await invoke(
  { channel: "gemini-web-workflow-v1", op: "rollover_complete", token: "0123456789abcdef", newWebChatPath: "/u/1/app/rollover-new", newWebChatTitle: "New" },
  { frameId: 0, url: "https://gemini.google.com/u/1/app/rollover-new", tab: { id: 7001, url: "https://gemini.google.com/u/1/app/rollover-new" } },
);
assert.equal(rollCompleteRes.ok, true);
assert.equal(rollCompleteRes.data.ok, true);
assert.ok(fetchCalls.some((call) => call.url === "http://127.0.0.1:9999/api/rollovers/complete"));
const stateAfterComplete = await invoke(
  { channel: "gemini-web-workflow-v1", op: "state", compact: true, to: "web" },
  { frameId: 0, url: "https://gemini.google.com/u/1/app/rollover-new", tab: { id: 7001, url: "https://gemini.google.com/u/1/app/rollover-new" } },
);
assert.equal(stateAfterComplete.data.tabRolloverToken, undefined);

const ROLL_TOKEN_2 = ["fedc", "ba98", "7654", "3210"].join("");
const rollStart2 = await invoke(
  { channel: "gemini-web-workflow-v1", op: "rollover_prepare_tab", token: ROLL_TOKEN_2, threadId: "th-roll", fromWebChatPath: "/u/1/app/rollover-new", expiresAt: new Date(Date.now() + 300000).toISOString() },
  { frameId: 0, url: "https://gemini.google.com/u/1/app/rollover-new", tab: { id: 7002, url: "https://gemini.google.com/u/1/app/rollover-new" } },
);
assert.equal(rollStart2.ok, true);
assert.equal(rollStart2.data.tabId, 7002);
const cancelRes = await invoke(
  { channel: "gemini-web-workflow-v1", op: "rollover_cancel", token: ROLL_TOKEN_2, threadId: "th-roll" },
  { frameId: 0, url: "https://gemini.google.com/u/1/app/rollover-new", tab: { id: 7002, url: "https://gemini.google.com/u/1/app/rollover-new" } },
);
assert.equal(cancelRes.ok, true);
assert.equal(cancelRes.data.cancelled, true);
assert.ok(fetchCalls.some((call) => call.url === "http://127.0.0.1:9999/api/rollovers/cancel"));
const stateAfterCancel = await invoke(
  { channel: "gemini-web-workflow-v1", op: "state", compact: true, to: "web" },
  { frameId: 0, url: "https://gemini.google.com/u/1/app/rollover-new", tab: { id: 7002, url: "https://gemini.google.com/u/1/app/rollover-new" } },
);
assert.equal(stateAfterCancel.data.tabRolloverToken, undefined);

/* -------------------------------------- fill-only auto-relay regressions */
assert.equal(relayContext.stripComposerMentionPrefix("@Gemini Bridge \u200b\n待发正文"), "待发正文");
assert.equal(relayContext.stripComposerMentionPrefix("Gemini Bridge 待发正文"), "待发正文");
assert.equal(relayContext.stripComposerMentionPrefix("@Gemini Bridge"), "");
assert.equal(relayContext.isSameComposerText("@Gemini Bridge \u200b\n待发正文", "待发正文"), true);
assert.equal(relayContext.isSameComposerText("Gemini Bridge 待发正文", "待发正文"), true);
assert.equal(relayContext.isSameComposerText("@Gemini Bridge 我在改代码", "待发正文"), false);

class SendEventMock { constructor(type) { this.type = type; } }
relayContext.PointerEvent = SendEventMock;
relayContext.MouseEvent = SendEventMock;
relayContext.document.hidden = false;
class SendButtonMock extends FakeElement {
  constructor({ label = "Send", type = "", disabled = false, host = false, classes = [], icon = "" } = {}) {
    super();
    this.label = label;
    this.type = type;
    this.disabled = disabled;
    this.host = host;
    this.classes = classes;
    this.icon = icon;
    this.className = classes.join(" ");
    this.events = [];
    this.style = { display: "block", visibility: "visible", opacity: "1" };
    this.classList = { contains: (name) => classes.includes(name) };
  }
  getAttribute(name) {
    if (name === "aria-label") return this.label;
    if (name === "type") return this.type;
    if (name === "title") return "";
    if (name === "data-test-id") return "";
    if (name === "aria-disabled") return this.disabled ? "true" : null;
    return null;
  }
  closest(selector) {
    if (this.host && /data-gemini-(?:bridge|workflow)-host/.test(selector)) return {};
    return null;
  }
  querySelector(selector) {
    if (!this.icon || !/mat-icon|fonticon/.test(selector)) return null;
    return { getAttribute: (name) => (name === "fonticon" ? this.icon : null), textContent: this.icon };
  }
  getBoundingClientRect() { return { width: 36, height: 36 }; }
  focus() { this.focused = true; }
  dispatchEvent(event) { this.events.push(event.type); return true; }
  click() { this.events.push("click"); }
}
const conventionalSend = new SendButtonMock({ label: "发送" });
relayContext.document.querySelectorAll = (selector) => (
  selector === 'button[aria-label*="Send" i]' || selector === 'button[aria-label*="发送"]'
    ? [conventionalSend]
    : []
);
assert.equal(relayContext.sendButton(), conventionalSend);
assert.equal(relayContext.clickSend(), true);
assert.deepEqual(conventionalSend.events, ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]);

const excludedButtons = [
  new SendButtonMock({ label: "Stop response" }),
  new SendButtonMock({ label: "停止生成" }),
  new SendButtonMock({ label: "Microphone" }),
  new SendButtonMock({ label: "Attach file" }),
  new SendButtonMock({ label: "Menu" }),
  new SendButtonMock({ label: "Model" }),
  new SendButtonMock({ label: "Send", host: true }),
];
const nearbySubmit = new SendButtonMock({ type: "submit", label: "" });
const nearbyScope = {
  querySelectorAll(selector) {
    return selector === 'button, [role="button"]' ? [...excludedButtons, nearbySubmit] : [];
  },
};
const nearbyComposer = new FakeTextArea();
nearbyComposer.getBoundingClientRect = () => ({ width: 400, height: 48 });
nearbyComposer.closest = (selector) => (/input-area|\.form|^form$/.test(selector) ? nearbyScope : null);
relayContext.document.querySelectorAll = () => [];
assert.equal(relayContext.sendButton(nearbyComposer), nearbySubmit, "nearby form submit button must be fallback");
assert.equal(relayContext.clickSend(nearbyComposer), true);

const nearbyArrow = new SendButtonMock({ label: "", icon: "arrow_upward" });
const arrowScope = { querySelectorAll: (selector) => (selector === 'button, [role="button"]' ? [nearbyArrow] : []) };
const arrowComposer = new FakeTextArea();
arrowComposer.getBoundingClientRect = () => ({ width: 400, height: 48 });
arrowComposer.closest = (selector) => (/input-area|^form$/.test(selector) ? arrowScope : null);
assert.equal(relayContext.sendButton(arrowComposer), nearbyArrow, "nearby arrow_upward send icon must be fallback");

assert.equal(relayContext.getAutoRelayStatusReason({
  autoRelayEnabled: true,
  latest: { unread: true, kind: "task_report", needsReply: false },
}), "未自动发送：完工汇报待手动确认");
assert.equal(relayContext.getAutoRelayStatusReason({
  autoRelayEnabled: true,
  pauseReason: "send_button_not_ready",
}), "未自动发送：发送按钮未就绪");
assert.equal(relayContext.getAutoRelayStatusReason({
  autoRelayEnabled: true,
  pauseReason: "manual_draft",
}), "未自动发送：检测到手动草稿暂停");
assert.equal(relayContext.getAutoRelayStatusReason({ autoRelayEnabled: false, pauseReason: "manual_draft" }), "");
assert.equal(relayContext.getAutoRelayStatusReason({ autoRelayEnabled: true, emergencyStopped: true, pauseReason: "manual_draft" }), "");

/* ------------------------------------------------ strict-mode regression */
const strictContext = {
  location: { pathname: "/u/1/app/abc123", hash: "" },
  document: { readyState: "loading", hidden: false, addEventListener() {}, title: "Gemini", querySelectorAll: () => [] },
  sessionStorage: { getItem: () => null, setItem() {} },
  console,
  setTimeout,
  clearTimeout,
  URL,
  URLSearchParams,
};
vm.createContext(strictContext);
vm.runInContext(`"use strict";\n${relaySource}`, strictContext);
assert.equal(strictContext.isConcreteGeminiChatPath("/u/1/app/abc123"), true);
assert.equal(strictContext.isConcreteGeminiChatPath("/u/1/app"), false);
assert.equal(strictContext.shouldTriggerInTabRollover({
  rollover: { id: "strict-roll", token: "0123456789abcdef", status: "pending_navigate", fromWebChatPath: "/u/1/app/abc123" },
  currentPath: "/u/1/app/abc123",
  idle: true,
  idleElapsedMs: strictContext.ROLLOVER_MIN_IDLE_MS,
}), true);

console.log("✔ test-web-usage-sync: all assertions passed");
