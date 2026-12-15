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
  document: { readyState: "loading", addEventListener() {} },
  sessionStorage: { getItem: () => null, setItem() {} },
  console,
  setTimeout,
  clearTimeout,
};
vm.createContext(relayContext);
vm.runInContext(relaySource, relayContext);

const parse = relayContext.parseWebUsageText;
assert.equal(typeof parse, "function", "parseWebUsageText must be exposed for tests");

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
      json: async () => ({ port: 9999, token: "test-token" }),
      text: async () => "",
    };
  }
  if (url === "http://127.0.0.1:9999/api/quota/calibrate") {
    return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => JSON.stringify({ ok: true }) };
  }
  if (url === "http://127.0.0.1:9999/api/messages/send") {
    return { ok: true, status: 201, json: async () => ({ ok: true, message: { id: "m-1" } }), text: async () => JSON.stringify({ ok: true, message: { id: "m-1" } }) };
  }
  throw new Error(`unexpected fetch: ${url}`);
}

const bridgeContext = {
  chrome: chromeMock,
  fetch: fetchMock,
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

function invoke(message) {
  return new Promise((resolve, reject) => {
    const sender = { frameId: 0, url: "https://gemini.google.com/app" };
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

console.log("✔ test-web-usage-sync: all assertions passed");
