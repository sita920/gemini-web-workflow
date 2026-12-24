// Gemini Web Workflow MV3 relay: validated page -> loopback Hub proxy.
const WORKFLOW_CHANNEL = "gemini-web-workflow-v1";
const WORKFLOW_ORIGIN = "https://gemini.google.com";
const ext = globalThis.browser ?? globalThis.chrome;

let configPromise = null;
let shellHashPromise = null;
const tabRollovers = new Map();

function pruneTabRollovers(now = Date.now()) {
  for (const [tabId, entry] of tabRollovers) {
    if (!entry || Number(entry.expiresAt) <= now) tabRollovers.delete(tabId);
  }
}

function getTabRollover(tabId) {
  if (!tabId) return null;
  pruneTabRollovers();
  return tabRollovers.get(tabId) || null;
}

function removeTabRolloverByToken(token = "") {
  for (const [tabId, entry] of tabRollovers) {
    if (!token || entry?.token === token) tabRollovers.delete(tabId);
  }
}

if (ext?.tabs?.onRemoved?.addListener) {
  ext.tabs.onRemoved.addListener((tabId) => {
    tabRollovers.delete(tabId);
  });
}

async function loadedShellHash() {
  if (!shellHashPromise) {
    shellHashPromise = (async () => {
      try {
        const [r1, r2] = await Promise.all([
          fetch(ext.runtime.getURL("workflow_relay.js"), { cache: "no-store" }),
          fetch(ext.runtime.getURL("workflow_bg_bridge.js"), { cache: "no-store" }),
        ]);
        if (!r1.ok || !r2.ok) return "";
        const norm = (s) => String(s || "").replace(/\r\n/g, "\n");
        const combined = `${norm(await r1.text())}\n${norm(await r2.text())}`;
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(combined));
        return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
      } catch {
        return "";
      }
    })();
  }
  return shellHashPromise;
}

function allowedSender(sender) {
  try {
    if (sender?.frameId !== undefined && sender.frameId !== 0) return false;
    const url = new URL(String(sender?.url || sender?.tab?.url || ""));
    return url.origin === WORKFLOW_ORIGIN;
  } catch {
    return false;
  }
}

async function workflowConfig() {
  if (!configPromise) {
    configPromise = (async () => {
      const url = ext.runtime.getURL("workflow_config.json");
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw Object.assign(new Error(`workflow_config.json HTTP ${response.status}`), { code: "config" });
      const config = await response.json();
      const port = Number(config?.port);
      const token = String(config?.token || "");
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
        throw Object.assign(new Error("workflow_config.json is invalid"), { code: "config" });
      }
      return { port, token };
    })().catch((error) => {
      configPromise = null;
      throw error;
    });
  }
  return configPromise;
}

async function hubRequest(path, { method = "GET", body, _retried = false } = {}) {
  const config = await workflowConfig();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const response = await fetch(`http://127.0.0.1:${config.port}${path}`, {
      method,
      cache: "no-store",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "X-Workflow-Token": config.token,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 401 && !_retried) {
      configPromise = null;
      return hubRequest(path, { method, body, _retried: true });
    }
    const text = await response.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { text };
      }
    }
    if (!response.ok) {
      if (response.status === 409 && data && data.conflict === true) return data;
      const message = data?.error || data?.message || text.slice(0, 400) || `HTTP ${response.status}`;
      throw Object.assign(new Error(String(message)), { code: `http_${response.status}` });
    }
    return data;
  } catch (error) {
    if (error?.name === "AbortError") {
      throw Object.assign(new Error("Hub request timed out."), { code: "timeout" });
    }
    if (!_retried && (error?.code === "timeout" || error instanceof TypeError)) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return hubRequest(path, { method, body, _retried: true });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function queryString(values) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizeGeminiPath(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw, WORKFLOW_ORIGIN);
    if (/^https?:/i.test(raw) && url.origin !== WORKFLOW_ORIGIN) return "";
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    return pathname;
  } catch {
    return "";
  }
}

function optionalText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function geminiPathFrom(message, sender) {
  const explicit = typeof message.webChatPath === "string" ? message.webChatPath : "";
  const senderUrl = String(sender?.tab?.url || sender?.url || "");
  const webChatPath = normalizeGeminiPath(explicit || senderUrl);
  if (!webChatPath || webChatPath === "/") {
    throw Object.assign(new Error("A Gemini chat pathname is required."), { code: "invalid_request" });
  }
  return webChatPath;
}

function rolloverUrlFor(fromWebChatPath, token) {
  const path = normalizeGeminiPath(fromWebChatPath);
  const account = /^(\/u\/\d+)(?:\/|$)/.exec(path || "");
  return `${WORKFLOW_ORIGIN}${account ? account[1] : ""}/app#wf_rollover=${encodeURIComponent(token)}`;
}

async function handleWorkflowMessage(message, sender = {}) {
  const op = String(message?.op || "");
  switch (op) {
    case "inbox":
      return hubRequest(`/api/messages/inbox${queryString({
        to: "web",
        threadId: message.threadId,
        webChatPath: message.webChatPath,
        unreadOnly: message.unreadOnly === false ? "false" : "true",
      })}`);
    case "state": {
      const compact = message.compact === true || message.view === "compact";
      const tabId = sender?.tab?.id;
      const tabEntry = getTabRollover(tabId);
      const rolloverToken = String(tabEntry?.token || message.rolloverToken || "").trim();
      const query = queryString({
        view: compact ? "compact" : message.view,
        to: message.to,
        threadId: message.threadId,
        webChatPath: message.webChatPath,
        webChatTitle: message.webChatTitle,
        limit: compact ? (message.limit ?? 5) : message.limit,
        maxBodyChars: compact ? (message.maxBodyChars ?? 800) : message.maxBodyChars,
        rolloverToken: rolloverToken || undefined,
      });
      const [data, shellHash] = await Promise.all([hubRequest(`/api/state${query}`), loadedShellHash()]);
      const enriched = data && typeof data === "object" && !Array.isArray(data) && shellHash
        ? { ...data, loadedShellHash: shellHash }
        : data;
      if (enriched && typeof enriched === "object" && !Array.isArray(enriched) && tabEntry?.token) {
        return { ...enriched, tabRolloverToken: tabEntry.token };
      }
      return enriched;
    }
    case "reload_extension": {
      setTimeout(() => {
        try { ext?.runtime?.reload?.(); } catch { /* ignore */ }
      }, 120);
      return { ok: true, reloading: true };
    }
    case "ack": {
      const ids = Array.isArray(message.messageIds)
        ? message.messageIds.filter((id) => typeof id === "string" && id).slice(0, 200)
        : [];
      if (!ids.length) throw Object.assign(new Error("messageIds is required."), { code: "invalid_request" });
      return hubRequest("/api/messages/ack", {
        method: "POST",
        body: {
          messageIds: ids,
          deliveryState: typeof message.deliveryState === "string" ? message.deliveryState : "delivered",
          ...(message.incrementAutoRelayThreadId ? { incrementAutoRelayThreadId: true } : {}),
        },
      });
    }
    case "settings": {
      const settings = asObject(message.settings ?? message.payload);
      if (!Object.keys(settings).length) throw Object.assign(new Error("settings is required."), { code: "invalid_request" });
      return hubRequest("/api/settings", { method: "POST", body: settings });
    }
    case "emergency_stop":
      return hubRequest("/api/emergency-stop", {
        method: "POST",
        body: { stopped: message.stopped !== false },
      });
    case "bind_web": {
      const webChatPath = geminiPathFrom(message, sender);
      return hubRequest("/api/threads/bind-web", {
        method: "POST",
        body: {
          ...(typeof message.threadId === "string" && message.threadId.trim() ? { threadId: message.threadId.trim() } : {}),
          webChatPath,
          ...(typeof message.project === "string" && message.project.trim() ? { project: message.project.trim() } : {}),
          ...(message.createNew === true ? { createNew: true } : {}),
          strictConflict: Boolean(message.strictConflict),
          force: Boolean(message.force),
        },
      });
    }
    case "unlink": {
      const threadId = typeof message.threadId === "string" ? message.threadId.trim() : "";
      if (!threadId) throw Object.assign(new Error("threadId is required."), { code: "invalid_request" });
      const target = message.target === "both" ? "both" : "web";
      return hubRequest("/api/threads/unlink", {
        method: "POST",
        body: { threadId, target },
      });
    }
    case "rename_thread": {
      const threadId = typeof message.threadId === "string" ? message.threadId.trim() : "";
      const title = typeof message.title === "string" ? message.title.trim() : "";
      if (!threadId || !title) {
        throw Object.assign(new Error("threadId and title are required."), { code: "invalid_request" });
      }
      return hubRequest("/api/threads/rename", {
        method: "POST",
        body: { threadId, title, ...(optionalText(message.project) ? { project: optionalText(message.project) } : {}) },
      });
    }
    case "delete_thread": {
      const threadId = typeof message.threadId === "string" ? message.threadId.trim() : "";
      if (!threadId) throw Object.assign(new Error("threadId is required."), { code: "invalid_request" });
      return hubRequest("/api/threads/delete", { method: "POST", body: { threadId } });
    }
    case "pair_start": {
      const webChatPath = geminiPathFrom(message, sender);
      return hubRequest("/api/pair/start", {
        method: "POST",
        body: {
          side: "web",
          webChatPath,
          ...(optionalText(message.title) ? { title: optionalText(message.title) } : {}),
          ...(optionalText(message.project) ? { project: optionalText(message.project) } : {}),
          ...(optionalText(message.projectRoot) ? { projectRoot: optionalText(message.projectRoot) } : {}),
          force: Boolean(message.force),
        },
      });
    }
    case "pair_accept": {
      const pairId = typeof message.pairId === "string" ? message.pairId.trim() : "";
      if (!pairId) throw Object.assign(new Error("pairId is required."), { code: "invalid_request" });
      const webChatPath = geminiPathFrom(message, sender);
      return hubRequest("/api/pair/accept", {
        method: "POST",
        body: {
          side: "web",
          pairId,
          webChatPath,
          ...(optionalText(message.title) ? { title: optionalText(message.title) } : {}),
          force: Boolean(message.force),
        },
      });
    }
    case "pair_cancel": {
      const pairId = typeof message.pairId === "string" ? message.pairId.trim() : "";
      const webChatPath = normalizeGeminiPath(message.webChatPath || "");
      return hubRequest("/api/pair/cancel", {
        method: "POST",
        body: {
          ...(pairId ? { pairId } : {}),
          ...(webChatPath && webChatPath !== "/" ? { webChatPath } : {}),
        },
      });
    }
    case "pair_quick": {
      const agyConversationId = typeof message.agyConversationId === "string" ? message.agyConversationId.trim() : "";
      if (!agyConversationId) {
        throw Object.assign(new Error("agyConversationId is required."), { code: "invalid_request" });
      }
      const webChatPath = geminiPathFrom(message, sender);
      return hubRequest("/api/pair/quick", {
        method: "POST",
        body: {
          agyConversationId,
          webChatPath,
          ...(optionalText(message.title) ? { title: optionalText(message.title) } : {}),
          ...(optionalText(message.project) ? { project: optionalText(message.project) } : {}),
          ...(optionalText(message.projectRoot) ? { projectRoot: optionalText(message.projectRoot) } : {}),
          force: Boolean(message.force),
        },
      });
    }
    case "rollover_prepare_tab": {
      const token = String(message.token || "").trim();
      const threadId = String(message.threadId || "").trim();
      const fromWebChatPath = normalizeGeminiPath(message.fromWebChatPath || sender?.tab?.url || "");
      if (!token) throw Object.assign(new Error("token is required."), { code: "invalid_request" });
      if (!fromWebChatPath || fromWebChatPath === "/") {
        throw Object.assign(new Error("fromWebChatPath is required."), { code: "invalid_request" });
      }
      const tabId = sender?.tab?.id;
      if (tabId !== undefined && tabId !== null) {
        tabRollovers.set(tabId, {
          token,
          threadId,
          expiresAt: Date.parse(String(message.expiresAt || "")) || (Date.now() + 300_000),
        });
      }
      return { ok: true, url: rolloverUrlFor(fromWebChatPath, token), tabId: tabId ?? null };
    }
    case "rollover_mark_sent": {
      const token = String(message.token || "").trim();
      if (!token) throw Object.assign(new Error("token is required."), { code: "invalid_request" });
      return hubRequest("/api/rollovers/mark-sent", { method: "POST", body: { token } });
    }
    case "rollover_complete": {
      const token = String(message.token || "").trim();
      if (!token) throw Object.assign(new Error("token is required."), { code: "invalid_request" });
      const newWebChatPath = normalizeGeminiPath(message.newWebChatPath || sender?.tab?.url || "");
      if (!newWebChatPath || newWebChatPath === "/") {
        throw Object.assign(new Error("newWebChatPath is required."), { code: "invalid_request" });
      }
      const body = {
        token,
        newWebChatPath,
        ...(optionalText(message.newWebChatTitle) ? { newWebChatTitle: optionalText(message.newWebChatTitle) } : {}),
      };
      try {
        const data = await hubRequest("/api/rollovers/complete", { method: "POST", body });
        if (sender?.tab?.id !== undefined) tabRollovers.delete(sender.tab.id);
        removeTabRolloverByToken(token);
        return data;
      } catch (error) {
        if (error?.code === "http_404") {
          if (sender?.tab?.id !== undefined) tabRollovers.delete(sender.tab.id);
          removeTabRolloverByToken(token);
          return { ok: false, status: 404, error: error.message };
        }
        throw error;
      }
    }
    case "rollover_cancel": {
      const token = String(message.token || "").trim();
      const threadId = String(message.threadId || "").trim();
      const data = await hubRequest("/api/rollovers/cancel", { method: "POST", body: { ...(token ? { token } : {}), ...(threadId ? { threadId } : {}) } });
      for (const [tabId, entry] of tabRollovers) {
        if ((token && entry?.token === token) || (threadId && entry?.threadId === threadId)) tabRollovers.delete(tabId);
      }
      return data;
    }
    case "send": {
      const threadId = String(message.threadId || "");
      if (!threadId) throw Object.assign(new Error("threadId is required."), { code: "invalid_request" });
      const needsReply = typeof message.needsReply === "boolean"
        ? message.needsReply
        : typeof message.needs_reply === "boolean"
          ? message.needs_reply
          : undefined;
      const dedupeKey = typeof (message.dedupeKey ?? message.dedupe_key) === "string"
        ? String(message.dedupeKey ?? message.dedupe_key).trim()
        : "";
      return hubRequest("/api/messages/send", {
        method: "POST",
        body: {
          threadId,
          from: "web",
          to: "agy",
          kind: String(message.kind || "chat"),
          ...(message.title ? { title: String(message.title) } : {}),
          body: String(message.body ?? message.message ?? ""),
          ...(message.payload !== undefined ? { payload: message.payload } : {}),
          ...(Array.isArray(message.ownedPaths) ? { ownedPaths: message.ownedPaths.filter((p) => typeof p === "string") } : {}),
          ...(needsReply !== undefined ? { needsReply } : {}),
          ...(dedupeKey ? { dedupeKey } : {}),
        },
      });
    }
    case "calibrate_quota": {
      // Security: accept Web usage DOM calibration ONLY; any agy field is stripped.
      const source = asObject(message.web ?? message.payload?.web);
      const pctOf = (value) => {
        if (value === null || value === undefined || value === "") return null;
        const num = Number(value);
        return Number.isFinite(num) && num >= 0 && num <= 100 ? num : null;
      };
      const web = {};
      const pct5h = pctOf(source.pct5h);
      const pctWeekly = pctOf(source.pctWeekly);
      if (pct5h === null && pctWeekly === null) {
        throw Object.assign(new Error("web.pct5h or web.pctWeekly (0..100) is required."), { code: "invalid_request" });
      }
      if (pct5h !== null) web.pct5h = pct5h;
      if (pctWeekly !== null) web.pctWeekly = pctWeekly;
      for (const key of ["reset5hAt", "resetWeeklyAt"]) {
        const value = source[key];
        if (typeof value === "string" && value.trim()) web[key] = value.trim();
      }
      web.source = "web_usage_dom";
      return hubRequest("/api/quota/calibrate", { method: "POST", body: { web } });
    }
    default:
      throw Object.assign(new Error(`Unsupported workflow op: ${op || "(empty)"}`), { code: "unsupported" });
  }
}

ext?.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
  if (!message || message.channel !== WORKFLOW_CHANNEL) return false;
  if (!allowedSender(sender)) {
    sendResponse({ ok: false, error: { code: "forbidden_origin", message: "Only the Gemini top frame may use this relay." } });
    return false;
  }
  handleWorkflowMessage(message, sender)
    .then((data) => {
      if (data && typeof data === "object" && data.conflict === true && Number(data.status) === 409) {
        sendResponse({ ...data, ok: false, status: 409, conflict: true });
        return;
      }
      sendResponse({ ok: true, data });
    })
    .catch((error) => sendResponse({
      ok: false,
      error: { code: error?.code || "unknown", message: error?.message || String(error) },
    }));
  return true;
});

let wakeInFlight = false;
async function wakeGeminiTabs() {
  if (wakeInFlight || !ext?.tabs?.query || !ext?.tabs?.sendMessage) return;
  wakeInFlight = true;
  try {
    const tabs = await ext.tabs.query({ url: "https://gemini.google.com/*" });
    if (!Array.isArray(tabs) || !tabs.length) return;
    const state = await hubRequest("/api/state?view=compact&to=web&limit=5");
    const messages = Array.isArray(state?.inbox) ? state.inbox.filter((message) => message?.needsReply !== false) : [];
    if (!messages.length) return;
    const threads = Array.isArray(state?.threads) ? state.threads : [];
    for (const tab of tabs) {
      if (!tab?.id || !tab.url) continue;
      let tabPath = "";
      try { tabPath = normalizeGeminiPath(new URL(tab.url).pathname); } catch { continue; }
      const threadIds = new Set();
      for (const message of messages) {
        if (!message?.threadId) continue;
        const thread = threads.find((item) => String(item?.threadId || item?.id || "") === String(message.threadId));
        const path = normalizeGeminiPath(thread?.webChatPath || message?.webChatPath || "");
        if (path && path === tabPath) threadIds.add(String(message.threadId));
      }
      for (const threadId of threadIds) {
        try {
          await ext.tabs.sendMessage(tab.id, { channel: WORKFLOW_CHANNEL, op: "wake", threadId });
        } catch { /* tab may be gone */ }
      }
    }
  } catch {
    // Background wake polling is best effort and must never reject.
  } finally {
    wakeInFlight = false;
  }
}

if (ext?.tabs?.query && ext?.tabs?.sendMessage && !globalThis.__gwwWakePolling) {
  globalThis.__gwwWakePolling = true;
  setInterval(() => { void wakeGeminiTabs(); }, 5000);
  try {
    if (ext?.alarms?.create) {
      ext.alarms.create("gww-web-wake", { periodInMinutes: 1 });
      if (ext.alarms.onAlarm?.addListener) {
        ext.alarms.onAlarm.addListener((alarm) => {
          if (alarm?.name === "gww-web-wake") void wakeGeminiTabs();
        });
      }
    }
  } catch { /* alarms optional */ }
  void wakeGeminiTabs();
}
