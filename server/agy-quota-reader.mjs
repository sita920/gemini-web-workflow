import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CACHE_MS = 60_000;
let cache = { at: 0, value: null };
let inFlight = null;

function round1(value) {
  return Math.round(Number(value) * 10) / 10;
}

function toIsoReset(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof value === 'object') {
    if (Number.isFinite(Number(value.seconds))) {
      return new Date(Number(value.seconds) * 1000).toISOString();
    }
    if (Number.isFinite(Number(value.ms))) return new Date(Number(value.ms)).toISOString();
  }
  return null;
}

function fractionOf(bucket) {
  const candidates = [
    bucket?.remainingFraction,
    bucket?.remaining?.remainingFraction,
    bucket?.remaining?.case === 'remainingFraction' ? bucket?.remaining?.value : undefined,
    typeof bucket?.remaining === 'number' ? bucket.remaining : undefined,
  ];
  for (const candidate of candidates) {
    const value = Number(candidate);
    if (Number.isFinite(value) && value >= 0 && value <= 1) return value;
  }
  return null;
}

function windowOf(bucket) {
  const text = `${bucket?.window || ''} ${bucket?.bucketId || ''} ${bucket?.displayName || ''} ${bucket?.description || ''}`.toLowerCase();
  if (/week|7d|7-day|weekly/.test(text)) return 'weekly';
  if (/5h|5-hour|5 hour|five|session|short|rolling/.test(text)) return '5h';
  return '';
}

export function normalizeReduxQuota(raw) {
  if (raw && raw.ok === false) return { ok: false, reason: String(raw.reason || 'cold') };
  const groups = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.groups)
      ? raw.groups
      : Array.isArray(raw?.data?.groups)
        ? raw.data.groups
        : [];
  if (!groups.length) return { ok: false, reason: 'cold_or_empty' };
  const groupText = (group) => `${group?.displayName || ''} ${group?.description || ''} ${(Array.isArray(group?.buckets) ? group.buckets : []).map((b) => `${b?.bucketId || ''} ${b?.displayName || ''} ${b?.description || ''}`).join(' ')}`.toLowerCase();
  const isThirdParty = (group) => /claude|gpt|openai|anthropic|(?:^|[^a-z0-9])3p(?:[^a-z0-9]|$)/i.test(groupText(group));
  const isGemini = (group) => /gemini|neon|carbon|hydrogen|orchestrator|argon/i.test(groupText(group)) && !isThirdParty(group);
  const geminiGroups = groups.filter(isGemini);
  const selectedGroups = geminiGroups.length ? geminiGroups : groups;
  const windows = { '5h': null, weekly: null };
  for (const group of selectedGroups) {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== 'object') continue;
      const window = windowOf(bucket);
      if (!window) continue;
      const fraction = fractionOf(bucket);
      const resetTime = toIsoReset(bucket.resetTime ?? bucket.resetAt);
      if (fraction === null) continue;
      if (fraction === 0 && !resetTime) continue;
      const pct = round1(fraction * 100);
      const current = windows[window];
      if (!current || pct < current.pct) windows[window] = { pct, resetTime };
    }
  }
  if (windows['5h'] === null && windows.weekly === null) return { ok: false, reason: 'cold_or_empty' };
  return {
    ok: true,
    pct5h: windows['5h']?.pct ?? null,
    pctWeekly: windows.weekly?.pct ?? null,
    reset5hAt: windows['5h']?.resetTime ?? null,
    resetWeeklyAt: windows.weekly?.resetTime ?? null,
    source: 'agy_redux',
    observedAt: new Date().toISOString(),
  };
}

function devToolsPortFromFile(filePath) {
  try {
    if (!existsSync(filePath)) return 0;
    const first = readFileSync(filePath, 'utf-8').split(/\r?\n/)[0].trim();
    const port = Number(first);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
  } catch {
    return 0;
  }
}

export function discoverCdpPort() {
  const envPort = Number(process.env.GEMINI_WEB_WORKFLOW_CDP_PORT || process.env.AG_CDP_PORT || 0);
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) return envPort;
  const candidates = [];
  if (process.platform === 'win32') {
    if (process.env.APPDATA) candidates.push(join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort'));
  } else if (process.platform === 'darwin') {
    candidates.push(join(homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
  } else {
    candidates.push(join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Antigravity', 'DevToolsActivePort'));
  }
  for (const candidate of candidates) {
    const port = devToolsPortFromFile(candidate);
    if (port) return port;
  }
  return 0;
}

const FOCUS_PROBE_EXPRESSION = 'document.hasFocus() ? 2 : (document.visibilityState === "visible" ? 1 : 0)';
const WORKFLOW_PANEL_TAB = 'mcp_app__gemini-web-workflow%255Fhub__open%255Fworkflow%255Fpanel';
const CSRF_PROBE_EXPRESSION = 'String(window.__APP_CONFIG__?.csrfToken || "")';

function isLocalAgyPageUrl(url) {
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(String(url || ''));
}

function sendCdpCommands(wsUrl, calls, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let ws = null;
    const results = [];
    let index = 0;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (ws) ws.close(); } catch {}
      resolve(value);
    };
    const sendNext = () => {
      if (index >= calls.length) {
        finish({ ok: true, results });
        return;
      }
      const { method, params } = calls[index];
      try {
        ws.send(JSON.stringify({ id: index + 1, method, params }));
      } catch {
        finish({ ok: false, reason: 'cdp_send_failed', results });
      }
    };
    try {
      ws = new WebSocket(wsUrl);
      timer = setTimeout(() => finish({ ok: false, reason: 'cdp_timeout', results }), Math.max(200, Number(timeoutMs) || 4000));
      ws.addEventListener('open', sendNext);
      ws.addEventListener('message', (event) => {
        try {
          const message = JSON.parse(String(event.data));
          if (message.id !== index + 1) return;
          results.push(message.error ? { error: message.error } : (message.result ?? {}));
          index += 1;
          sendNext();
        } catch {
          finish({ ok: false, reason: 'cdp_parse_failed', results });
        }
      });
      ws.addEventListener('error', () => finish({ ok: false, reason: 'websocket_error', results }));
      ws.addEventListener('close', () => { if (!settled) finish({ ok: false, reason: 'websocket_closed', results }); });
    } catch {
      finish({ ok: false, reason: 'websocket_unavailable', results });
    }
  });
}

async function evalStringInTarget(wsUrl, expression, timeoutMs = 1500) {
  const result = await sendCdpCommands(wsUrl, [{
    method: 'Runtime.evaluate',
    params: { expression, returnByValue: true, awaitPromise: false },
  }], timeoutMs);
  if (!result.ok) return '';
  const value = result.results[0]?.result?.value;
  return typeof value === 'string' ? value : '';
}

export async function discoverAgyLsSession(options = {}) {
  if (options.disableCdpWindowProbe === true || process.env.GWW_DISABLE_CDP_WINDOW === '1') {
    return { ok: false, reason: 'disabled' };
  }
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const timeoutMs = Math.max(150, Number(options.timeoutMs) || 1200);
  const port = Number(options.port) || discoverCdpPort(options);
  if (!port) return { ok: false, reason: 'cdp_port_not_found' };
  let targets;
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response?.ok) return { ok: false, reason: `cdp_http_${response?.status || 0}` };
    targets = await response.json();
  } catch (error) {
    return { ok: false, reason: error?.name === 'TimeoutError' ? 'cdp_timeout' : 'cdp_unreachable' };
  }
  const pages = (Array.isArray(targets) ? targets : [])
    .filter((target) => target?.type === 'page' && isLocalAgyPageUrl(target.url));
  if (!pages.length) return { ok: false, reason: 'agy_page_not_found' };
  const evalImpl = typeof options.evalExpressionImpl === 'function' ? options.evalExpressionImpl : null;
  for (const page of pages) {
    let origin = '';
    try { origin = new URL(page.url).origin; } catch { continue; }
    let csrfToken = '';
    try {
      csrfToken = evalImpl
        ? String((await evalImpl(page, CSRF_PROBE_EXPRESSION, timeoutMs)) || '').trim()
        : (page.webSocketDebuggerUrl ? (await evalStringInTarget(page.webSocketDebuggerUrl, CSRF_PROBE_EXPRESSION, timeoutMs)).trim() : '');
    } catch {
      csrfToken = '';
    }
    if (csrfToken) {
      return { ok: true, lsAddress: origin, csrfToken, pageId: String(page.id || ''), pageUrl: page.url };
    }
  }
  return { ok: false, reason: 'csrf_token_not_found' };
}

export function buildAgyConversationUrl(origin, conversationId, { projectId = 'outside-of-project', openWorkflowPanel = true } = {}) {
  const base = String(origin || '').replace(/\/+$/, '');
  const cid = String(conversationId || '').trim();
  const project = String(projectId || 'outside-of-project').trim() || 'outside-of-project';
  const tabPart = openWorkflowPanel !== false ? `&tab=${WORKFLOW_PANEL_TAB}` : '';
  return `${base}/c/${encodeURIComponent(cid)}?project=${encodeURIComponent(project)}${tabPart}`;
}

export async function openAgyConversationWindow(conversationId, options = {}) {
  const cid = String(conversationId || '').trim();
  if (!cid) return { ok: false, reason: 'missing_conversation_id' };
  if (options.disableCdpWindowProbe === true || process.env.GWW_DISABLE_CDP_WINDOW === '1') {
    return { ok: false, reason: 'disabled' };
  }
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const cdpSend = typeof options.cdpSendImpl === 'function' ? options.cdpSendImpl : sendCdpCommands;
  const timeoutMs = Math.max(200, Number(options.timeoutMs) || 1500);
  const pollIntervalMs = Math.max(20, Number(options.pollIntervalMs) || 200);
  const maxWaitMs = Math.max(pollIntervalMs, Number(options.maxWaitMs) || 5000);
  const port = Number(options.port) || discoverCdpPort(options);
  if (!port) return { ok: false, reason: 'cdp_port_not_found' };

  const listTargets = async () => {
    const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response?.ok) return null;
    const data = await response.json();
    return Array.isArray(data) ? data : [];
  };

  let initialTargets;
  try {
    initialTargets = await listTargets();
  } catch (error) {
    return { ok: false, reason: error?.name === 'TimeoutError' ? 'cdp_timeout' : 'cdp_unreachable' };
  }
  if (!initialTargets) return { ok: false, reason: 'cdp_list_failed' };

  const localPages = initialTargets.filter((target) => target?.type === 'page' && isLocalAgyPageUrl(target.url));
  const already = localPages.find((page) => parseAgyConversationFromUrl(page.url)?.conversationId === cid);
  if (already) {
    return { ok: true, alreadyOpen: true, targetId: String(already.id || ''), url: already.url };
  }
  const anchor = localPages.find((page) => page.webSocketDebuggerUrl) || localPages[0];
  if (!anchor || (!anchor.webSocketDebuggerUrl && typeof options.cdpSendImpl !== 'function')) {
    return { ok: false, reason: 'agy_window_not_found' };
  }

  let origin = String(options.origin || '').trim();
  if (!origin) {
    try { origin = new URL(anchor.url).origin; } catch { origin = ''; }
  }
  if (!origin) return { ok: false, reason: 'invalid_origin' };

  const targetUrl = buildAgyConversationUrl(origin, cid, {
    projectId: options.projectId || 'outside-of-project',
    openWorkflowPanel: options.openWorkflowPanel !== false,
  });
  const beforeIds = new Set(initialTargets.map((target) => String(target?.id || '')));
  const modifiers = process.platform === 'darwin' ? 12 : 10;
  const keyResult = await cdpSend(anchor.webSocketDebuggerUrl, [
    { method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', modifiers, key: 'N', code: 'KeyN', windowsVirtualKeyCode: 78, nativeVirtualKeyCode: 78 } },
    { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', modifiers, key: 'N', code: 'KeyN', windowsVirtualKeyCode: 78, nativeVirtualKeyCode: 78 } },
  ], timeoutMs);
  if (!keyResult?.ok) return { ok: false, reason: keyResult?.reason || 'new_window_trigger_failed' };

  let newPage = null;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    let current = null;
    try { current = await listTargets(); } catch { current = null; }
    if (!current) continue;
    newPage = current.find((target) => target?.type === 'page'
      && !beforeIds.has(String(target?.id || ''))
      && isLocalAgyPageUrl(target.url)
      && (target.webSocketDebuggerUrl || typeof options.cdpSendImpl === 'function'));
    if (newPage) break;
  }
  if (!newPage) return { ok: false, reason: 'new_window_timeout' };

  const navResult = await cdpSend(newPage.webSocketDebuggerUrl, [
    { method: 'Page.navigate', params: { url: targetUrl } },
  ], timeoutMs);
  if (!navResult?.ok) return { ok: false, reason: navResult?.reason || 'navigate_failed' };

  return { ok: true, alreadyOpen: false, targetId: String(newPage.id || ''), url: targetUrl };
}

function emptyFocusedWindow() {
  return { ok: false, focusedConversationId: null, panelConversationId: null, windowCount: 0, windows: [] };
}

function safeDecode(value) {
  let current = String(value || '');
  for (let index = 0; index < 2; index += 1) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = next;
    } catch {
      break;
    }
  }
  return current;
}

export function parseAgyConversationFromUrl(url) {
  const raw = typeof url === 'string' ? url : '';
  if (!raw || !/^https?:\/\//i.test(raw)) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const match = parsed.pathname.match(/\/c\/([0-9a-f]{8}-[0-9a-f-]{27,64}|[a-z0-9_-]{8,64})/i);
  if (!match) return null;
  const tab = safeDecode(parsed.searchParams.get('tab') || '');
  return {
    conversationId: match[1],
    hasWorkflowPanel: tab.includes('mcp_app__gemini-web-workflow'),
  };
}

export function cleanAgyWindowTitle(rawTitle, workspace = '') {
  let title = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  const cleanWorkspace = String(workspace || '').replace(/\s+/g, ' ').trim();
  for (let index = 0; index < 4; index += 1) {
    let next = title;
    next = next.replace(/\s+-\s+Antigravity(?:\s+IDE)?\s*$/i, '');
    next = next.replace(/\s+-\s+Outside of Project\s*$/i, '');
    if (cleanWorkspace) {
      const escaped = cleanWorkspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      next = next.replace(new RegExp(`\\s+-\\s+${escaped}\\s*$`, 'i'), '');
    }
    if (next === title) break;
    title = next;
  }
  return title.trim().slice(0, 80);
}

function evaluateFocusInTarget(wsUrl, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let ws = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (ws) ws.close(); } catch {}
      resolve(value);
    };
    try {
      ws = new WebSocket(wsUrl);
      timer = setTimeout(() => finish(0), timeoutMs);
      ws.addEventListener('open', () => {
        try {
          ws.send(JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: { expression: FOCUS_PROBE_EXPRESSION, returnByValue: true, awaitPromise: false },
          }));
        } catch {
          finish(0);
        }
      });
      ws.addEventListener('message', (event) => {
        try {
          const message = JSON.parse(String(event.data));
          if (message.id !== 1) return;
          const score = Number(message.result?.result?.value);
          finish(Number.isFinite(score) ? score : 0);
        } catch {
          finish(0);
        }
      });
      ws.addEventListener('error', () => finish(0));
      ws.addEventListener('close', () => { if (!settled) finish(0); });
    } catch {
      finish(0);
    }
  });
}

async function scoreFocusTarget(target, timeoutMs, options = {}) {
  const hook = options.evalFocusImpl;
  if (typeof hook !== 'function') {
    if (!target.webSocketDebuggerUrl) return 0;
    return evaluateFocusInTarget(target.webSocketDebuggerUrl, timeoutMs);
  }
  const tryCall = async (first) => {
    try {
      const value = await hook(first, timeoutMs);
      const score = Number(value);
      return Number.isFinite(score) ? score : null;
    } catch {
      return null;
    }
  };
  let score = await tryCall(target.webSocketDebuggerUrl);
  if (score === null) score = await tryCall(target);
  return score ?? 0;
}

export async function readFocusedAgyWindow(options = {}) {
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const timeoutMs = Math.max(50, Number(options.timeoutMs) || 600);
  const port = Number(options.port) || discoverCdpPort(options);
  if (!port) return emptyFocusedWindow();
  let targets;
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response?.ok) return emptyFocusedWindow();
    targets = await response.json();
  } catch {
    return emptyFocusedWindow();
  }
  const pages = (Array.isArray(targets) ? targets : [])
    .filter((target) => target?.type === 'page')
    .map((target) => {
      const parsed = parseAgyConversationFromUrl(target.url);
      if (!parsed) return null;
      let workspace = '';
      try { workspace = new URL(target.url).searchParams.get('project') || ''; } catch {}
      return {
        ...parsed,
        title: cleanAgyWindowTitle(target.title, workspace),
        target,
      };
    })
    .filter(Boolean);
  if (!pages.length) return emptyFocusedWindow();
  if (pages.length === 1) {
    const page = pages[0];
    return {
      ok: true,
      focusedConversationId: page.conversationId,
      panelConversationId: page.hasWorkflowPanel ? page.conversationId : null,
      windowCount: 1,
      windows: [{
        conversationId: page.conversationId,
        title: page.title,
        hasWorkflowPanel: page.hasWorkflowPanel,
        focused: true,
      }],
    };
  }
  const scored = await Promise.all(pages.map(async (page) => ({
    page,
    score: page.target.webSocketDebuggerUrl || typeof options.evalFocusImpl === 'function'
      ? await scoreFocusTarget(page.target, 400, options)
      : 0,
  })));
  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return Number(right.page.hasWorkflowPanel) - Number(left.page.hasWorkflowPanel);
  });
  const focused = scored[0]?.page || pages[0];
  const panelPages = pages.filter((page) => page.hasWorkflowPanel);
  const panelConversationId = focused.hasWorkflowPanel
    ? focused.conversationId
    : (panelPages.length === 1 ? panelPages[0].conversationId : null);
  return {
    ok: true,
    focusedConversationId: focused.conversationId,
    panelConversationId,
    windowCount: pages.length,
    windows: pages.map((page) => ({
      conversationId: page.conversationId,
      title: page.title,
      hasWorkflowPanel: page.hasWorkflowPanel,
      focused: page === focused,
    })),
  };
}

export function createFocusedWindowReader(options = {}) {
  const ttlMs = Math.max(0, Number(options.ttlMs) || 1200);
  const disabled = options.disableCdpWindowProbe === true || process.env.GWW_DISABLE_CDP_WINDOW === '1';
  let cache = { at: 0, value: null };
  return async function readFocusedWindow(force = false) {
    if (disabled) return emptyFocusedWindow();
    if (!force && cache.value && Date.now() - cache.at < ttlMs) return cache.value;
    let value;
    try {
      value = await readFocusedAgyWindow(options);
    } catch {
      value = emptyFocusedWindow();
    }
    cache = { at: Date.now(), value };
    return value;
  };
}

const REDUX_QUOTA_EXPRESSION = `(() => {
  const isStore = (st) => { try { const s = st && st.getState && st.getState(); return !!(s && s.modelQuotaApi && s.modelQuotaApi.queries && typeof s.modelQuotaApi.queries === 'object'); } catch { return false; } };
  const storeFromProps = (props) => {
    if (!props || typeof props !== 'object') return null;
    const candidates = [props.store, props.value && props.value.store, props.stateNode && props.stateNode.store];
    for (const candidate of candidates) if (isStore(candidate)) return candidate;
    return null;
  };
  const storeFromFiber = (fiber) => {
    if (!fiber) return null;
    let hit = storeFromProps(fiber.memoizedProps) || storeFromProps(fiber.pendingProps);
    if (hit) return hit;
    try {
      for (let d = fiber.dependencies && fiber.dependencies.firstContext; d; d = d.next) {
        hit = storeFromProps(d.memoizedValue);
        if (hit) return hit;
      }
    } catch {}
    return null;
  };
  let store = null;
  try {
    const anchors = document.querySelectorAll('[data-testid="new-conversation-button"],[data-testid="home-greeting"],[data-testid="agent-input-box"],[data-testid="conversation-view"],[data-testid="conversation-row-sidebar"]');
    for (const el of anchors) {
      const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
      let fiber = key ? el[key] : null;
      for (let depth = 0; fiber && depth < 60; depth += 1, fiber = fiber.return) {
        store = storeFromFiber(fiber);
        if (store) break;
      }
      if (store) break;
    }
  } catch {}
  if (!store) {
    const roots = [];
    try { roots.push(document.getElementById('root'), document.querySelector('[data-reactroot]'), document.body, document.documentElement); } catch {}
    for (const root of roots) {
      if (!root || typeof root !== 'object') continue;
      for (const key of Object.keys(root)) {
        if (!key.startsWith('__reactFiber$') && !key.startsWith('__reactContainer$')) continue;
        const value = root[key];
        roots.push(value && value.current ? value.current : value);
      }
    }
    const queue = roots.filter(Boolean);
    const seen = new Set();
    let visited = 0;
    while (queue.length && visited < 800) {
      const fiber = queue.shift();
      if (!fiber || typeof fiber !== 'object' || seen.has(fiber)) continue;
      seen.add(fiber);
      visited += 1;
      store = storeFromFiber(fiber);
      if (store) break;
      try {
        if (fiber.child) queue.push(fiber.child);
        if (fiber.sibling) queue.push(fiber.sibling);
      } catch {}
    }
  }
  if (!store) {
    for (const name of ['__REDUX_STORE__', '__AG_STORE__', '__antigravityStore__', 'store']) {
      try { if (isStore(window[name])) { store = window[name]; break; } } catch {}
    }
  }
  if (!store) return { ok: false, reason: 'redux_store_not_found' };
  try {
    const state = store.getState();
    const queries = state && state.modelQuotaApi && state.modelQuotaApi.queries;
    if (!queries || typeof queries !== 'object') return { ok: false, reason: 'quota_query_missing' };
    let groups = null;
    let best = -1;
    for (const key of Object.keys(queries)) {
      const query = queries[key];
      if (!query || query.status !== 'fulfilled' || !query.data || !Array.isArray(query.data.groups) || !query.data.groups.length) continue;
      const exact = query.endpointName === 'getModelQuota' || /getModelQuota/i.test(key);
      const score = (exact ? 1e15 : 0) + Number(query.fulfilledTimeStamp || 0);
      if (score > best) { best = score; groups = query.data.groups; }
    }
    if (!groups) return { ok: false, reason: 'cold_or_empty' };
    const prim = (v) => typeof v === 'bigint' ? String(v) : typeof v === 'number' ? (Number.isFinite(v) ? v : null) : typeof v === 'string' ? v : null;
    const iso = (v) => {
      if (typeof v === 'string') return v;
      if (v && typeof v === 'object' && Number.isFinite(Number(v.seconds))) return new Date(Number(v.seconds) * 1000).toISOString();
      return null;
    };
    const projected = groups.slice(0, 32).map((group) => ({
      displayName: typeof group?.displayName === 'string' ? group.displayName : '',
      description: typeof group?.description === 'string' ? group.description : '',
      buckets: Array.isArray(group?.buckets) ? group.buckets.slice(0, 32).map((bucket) => ({
        window: typeof bucket?.window === 'string' ? bucket.window : '',
        bucketId: typeof bucket?.bucketId === 'string' ? bucket.bucketId : '',
        displayName: typeof bucket?.displayName === 'string' ? bucket.displayName : '',
        description: typeof bucket?.description === 'string' ? bucket.description : '',
        remainingFraction: prim(bucket?.remainingFraction ?? bucket?.remaining?.remainingFraction ?? (bucket?.remaining?.case === 'remainingFraction' ? bucket?.remaining?.value : undefined)),
        resetTime: iso(bucket?.resetTime ?? bucket?.resetAt),
      })) : [],
    }));
    return { ok: true, groups: projected };
  } catch { return { ok: false, reason: 'redux_read_failed' }; }
})()`;

function evaluateInTarget(wsUrl, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let ws = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (ws) ws.close(); } catch {}
      resolve(value);
    };
    try {
      ws = new WebSocket(wsUrl);
      timer = setTimeout(() => finish({ ok: false, reason: 'evaluate_timeout' }), timeoutMs);
      ws.addEventListener('open', () => {
        try {
          ws.send(JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: { expression: REDUX_QUOTA_EXPRESSION, returnByValue: true, awaitPromise: false },
          }));
        } catch {
          finish({ ok: false, reason: 'evaluate_send_failed' });
        }
      });
      ws.addEventListener('message', (event) => {
        try {
          const message = JSON.parse(String(event.data));
          if (message.id !== 1) return;
          const value = message.result?.result?.value;
          finish(value && typeof value === 'object' ? value : { ok: false, reason: 'empty_evaluate_result' });
        } catch {
          finish({ ok: false, reason: 'evaluate_parse_failed' });
        }
      });
      ws.addEventListener('error', () => finish({ ok: false, reason: 'websocket_error' }));
      ws.addEventListener('close', () => { if (!settled) finish({ ok: false, reason: 'websocket_closed' }); });
    } catch {
      finish({ ok: false, reason: 'websocket_unavailable' });
    }
  });
}

async function readUncached(options = {}) {
  const timeoutMs = Math.max(100, Math.min(1500, Number(options.timeoutMs) || 1500));
  const port = Number(options.port) || discoverCdpPort();
  if (!port) return { ok: false, reason: 'cdp_port_not_found' };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return { ok: false, reason: `cdp_http_${response.status}` };
    const targets = await response.json();
    const pages = Array.isArray(targets)
      ? [
        ...targets.filter((target) => target?.type === 'page' && target?.webSocketDebuggerUrl),
        ...targets.filter((target) => (target?.type === 'iframe' || target?.type === 'webview') && target?.webSocketDebuggerUrl),
      ]
      : [];
    if (!pages.length) return { ok: false, reason: 'cdp_page_not_found' };
    for (const target of pages) {
      const raw = await evaluateInTarget(target.webSocketDebuggerUrl, timeoutMs);
      if (raw?.ok === false && raw.reason === 'redux_store_not_found') continue;
      const normalized = normalizeReduxQuota(raw);
      if (normalized.ok) return normalized;
      return normalized;
    }
    return { ok: false, reason: 'redux_store_not_found' };
  } catch (error) {
    return { ok: false, reason: error?.name === 'TimeoutError' ? 'cdp_timeout' : 'cdp_unreachable' };
  }
}

export async function readAgyReduxQuota(options = {}) {
  const now = Date.now();
  if (cache.value && now - cache.at < CACHE_MS) return cache.value;
  if (inFlight) return inFlight;
  inFlight = readUncached(options)
    .catch(() => ({ ok: false, reason: 'read_failed' }))
    .then((value) => {
      cache = { at: Date.now(), value };
      inFlight = null;
      return value;
    });
  return inFlight;
}

export function resetAgyQuotaReaderCache() {
  cache = { at: 0, value: null };
  inFlight = null;
}

export async function maybeSyncAgyReduxQuota(store, reader = readAgyReduxQuota, options = {}) {
  try {
    const result = await reader({ timeoutMs: 1500, ...options });
    if (!result?.ok) return { synced: false, changed: false, reason: result?.reason || 'unavailable' };
    const current = store?.state?.quota?.agy || {};
    const next = {
      pct5h: result.pct5h,
      pctWeekly: result.pctWeekly,
      reset5hAt: result.reset5hAt,
      resetWeeklyAt: result.resetWeeklyAt,
      source: result.source || 'agy_redux',
    };
    const hasStaleBurns = (Array.isArray(current.burn5h) && current.burn5h.length > 0)
      || (Array.isArray(current.burnWeekly) && current.burnWeekly.length > 0);
    const changed = hasStaleBurns || ['pct5h', 'pctWeekly', 'reset5hAt', 'resetWeeklyAt', 'source']
      .some((key) => next[key] !== undefined && next[key] !== null && next[key] !== current[key]);
    if (!changed) return { synced: true, changed: false };
    const patch = { agy: { source: next.source } };
    for (const key of ['pct5h', 'pctWeekly', 'reset5hAt', 'resetWeeklyAt']) {
      if (next[key] !== undefined && next[key] !== null) patch.agy[key] = next[key];
    }
    store.calibrateQuota(patch);
    return { synced: true, changed: true };
  } catch {
    return { synced: false, changed: false, reason: 'sync_failed' };
  }
}
