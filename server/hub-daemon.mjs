import { createServer } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WorkflowStore, PLUGIN_ROOT, resolveDataDir, publicThread, normalizeWebChatPath, atomicWriteFile, isActiveSlot } from './store.mjs';
import { createAgyClient } from './agy-client.mjs';
import { DEFAULT_ROLE_CHARTER, CHARTER_HASH, MAX_MESSAGE_BODY_CHARS, evaluateMessageBudget, evaluateDispatchContract, evaluateWebSmallTaskGuard, renderReceipt } from './protocol.mjs';
import { isRateLimitText } from './quota.mjs';
import { maybeSyncAgyReduxQuota, createFocusedWindowReader, discoverAgyLsSession, openAgyConversationWindow } from './agy-quota-reader.mjs';

const VERSION = '0.4.2';
const WEB_PRESENCE_TTL_MS = 20_000;
const AGY_PRESENCE_TTL_MS = 30_000;
const PAIR_TTL_MS = 120_000;
const MAX_PENDING_PAIRS = 10;
const LS_CONVERSATIONS_TTL_MS = 10_000;
const LS_ENDPOINTS_TTL_MS = 10 * 60_000;
const MAX_RECENT_AGY_SESSIONS = 30;
const MAX_PRESENCE_AGY_SESSIONS = 25;
const BRIDGE_RUNTIME = join(
  process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '', 'AppData', 'Local'),
  'GeminiBridge',
  'runtime.json',
);

function json(res, status, payload) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function cors(res, origin = '') {
  res.setHeader('Vary', 'Origin');
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Workflow-Token');
  }
}

function validHost(value) {
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(value || ''));
}

function validOrigin(value) {
  return /^chrome-extension:\/\/[a-z0-9_-]+$/i.test(value)
    || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(value);
}

function readBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

function extractConversationId(data) {
  if (!data || typeof data !== 'object') return '';
  return data.conversationId
    || data.conversation?.id
    || data.conversation?.conversationId
    || data.result?.conversationId
    || data.result?.conversation?.id
    || '';
}

function geminiWebChatPathError(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim())) return '';
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    return 'Valid Gemini webChatPath (e.g. /app/...) is required';
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (hostname !== 'gemini.google.com') {
    return 'Gemini Web chat URL must use the gemini.google.com host';
  }
  return '';
}

function sanitizePresenceTitle(value) {
  let title = String(value ?? '').trim();
  title = title.replace(/\s*(?:\||-|–|—)?\s*Google Gemini\s*$/i, '').trim();
  title = title.replace(/\s*(?:\||-|–|—)\s*$/, '').trim();
  return title.slice(0, 80);
}

function buildAgyPrompt({ task, thread, routing }) {
  const sections = [
    '[GEMINI WEB WORKFLOW] You are the Antigravity execution side of a Web/Agy handoff.',
    `Role charter: ${DEFAULT_ROLE_CHARTER}`,
    `Task: ${task.title}`,
    `Project: ${task.project}`,
    `Goal:\n${task.goal}`,
  ];
  if (routing && (routing.mode !== 'balanced' || routing.highContextWarning)) {
    const parts = [`[${routing.mode}] ${routing.hint}`];
    if (routing.highContextWarning) parts.push(routing.highContextWarning);
    sections.push(`Dynamic routing: ${parts.join(' | ')}`);
  }
  if (task.projectRoot) sections.push(`Project root: ${task.projectRoot}`);
  if (task.ownedPaths?.length) sections.push(`Owned paths (soft lease):\n${task.ownedPaths.map((p) => `- ${p}`).join('\n')}`);
  if (task.constraints) sections.push(`Constraints:\n${typeof task.constraints === 'string' ? task.constraints : JSON.stringify(task.constraints, null, 2)}`);
  if (task.acceptance) sections.push(`Acceptance:\n${typeof task.acceptance === 'string' ? task.acceptance : JSON.stringify(task.acceptance, null, 2)}`);
  sections.push(
    'Workflow rules:',
    '- Pre-flight architecture veto: if the plan stacks patches/fallbacks onto existing debt, duplicates a source of truth, or bloats code without removing obsolete logic, pause and send a leaner root-cause alternative via workflow_send_to_web instead of blindly implementing.',
    '- Do not edit paths outside the owned paths. Claim a lease first with workflow_claim_lease if you need more scope.',
    '- Report progress or questions to the Web panel with workflow_send_to_web.',
    '- When finished, call workflow_complete_task with summary, filesChanged, diffStat, verification, openQuestions, and nextAction.',
  );
  if (thread?.id) sections.push(`Thread id: ${thread.id}`);
  return sections.join('\n\n');
}

export function createHubServer(options = {}) {
  const store = options.store || new WorkflowStore({
    dataDir: options.dataDir,
    pluginRoot: options.pluginRoot,
    controlDbPath: options.controlDbPath,
    mcpUsage3h: options.mcpUsage3h,
  });
  let persistedToken = '';
  try {
    const rtPath = join(resolveDataDir(options.dataDir), 'hub-runtime.json');
    if (existsSync(rtPath)) {
      const existing = JSON.parse(readFileSync(rtPath, 'utf-8'));
      if (typeof existing?.token === 'string' && /^[0-9a-f]{64}$/i.test(existing.token)) {
        persistedToken = existing.token.toLowerCase();
      }
    }
  } catch {
    // ignore corrupt runtime file
  }
  const token = String(options.token || process.env.GEMINI_WEB_WORKFLOW_TOKEN || persistedToken || randomBytes(32).toString('hex'));
  const startedAt = new Date().toISOString();
  let runtimeCsrfToken = '';
  const discoverLsSession = typeof options.discoverLsSession === 'function'
    ? options.discoverLsSession
    : (options.disableCdpWindowProbe === true
      ? async () => ({ ok: false, reason: 'disabled' })
      : () => discoverAgyLsSession());
  const openAgyWindow = typeof options.openAgyWindow === 'function'
    ? options.openAgyWindow
    : (options.disableCdpWindowProbe === true
      ? async () => ({ ok: false, reason: 'disabled' })
      : (conversationId, winOptions) => openAgyConversationWindow(conversationId, winOptions));
  let bridgeCache = { at: 0, value: { connected: false, error: 'not probed' } };
  const webPresence = new Map();
  const agyPresence = new Map();
  const pendingPairs = new Map();
  let lsConversationsCache = { at: 0, list: [] };
  const lsEndpoints = new Map();
  const recentAgySessions = new Map();
  const injectedAgyClient = options.agyClient || null;

  async function refreshLsFromCdp() {
    try {
      const discovered = await discoverLsSession();
      if (!discovered?.ok || !discovered.lsAddress || !discovered.csrfToken) return null;
      runtimeCsrfToken = String(discovered.csrfToken);
      const csrfHash = createHash('sha256').update(runtimeCsrfToken).digest('hex').slice(0, 16);
      const registration = store.registerLs({
        lsAddress: discovered.lsAddress,
        csrfHash,
        hubPid: process.pid,
      });
      const now = Date.now();
      pruneLsEndpoints(now);
      lsEndpoints.set(registration.lsAddress, {
        lsAddress: registration.lsAddress,
        csrfToken: runtimeCsrfToken,
        conversationId: lsEndpoints.get(registration.lsAddress)?.conversationId || '',
        updatedAt: now,
      });
      return { lsAddress: registration.lsAddress, csrfToken: runtimeCsrfToken };
    } catch {
      return null;
    }
  }

  const agyClient = options.agyClient || createAgyClient({
    lsAddress: store.getLsRegistration()?.lsAddress,
    getLsAddress: () => store.getLsRegistration()?.lsAddress || '',
    getCsrfToken: () => runtimeCsrfToken,
    refreshConnection: refreshLsFromCdp,
  });
  const readFocusedWindow = typeof options.readFocusedWindow === 'function'
    ? options.readFocusedWindow
    : createFocusedWindowReader({ disableCdpWindowProbe: options.disableCdpWindowProbe === true });
  let lastFocusedWindow = { ok: false, focusedConversationId: null, panelConversationId: null, windowCount: 0, windows: [] };

  async function getFocusedWindow(force = false) {
    let value = null;
    try {
      value = await new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolve(null);
        }, 700);
        Promise.resolve()
          .then(() => readFocusedWindow(force === true))
          .then((result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
          }, () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(null);
          });
      });
    } catch {
      value = null;
    }
    const windows = Array.isArray(value?.windows)
      ? value.windows
        .map((entry) => ({
          conversationId: String(entry?.conversationId || '').trim(),
          title: String(entry?.title || ''),
          hasWorkflowPanel: Boolean(entry?.hasWorkflowPanel),
          focused: Boolean(entry?.focused),
        }))
        .filter((entry) => entry.conversationId)
      : [];
    const focusedConversationId = value?.focusedConversationId ? String(value.focusedConversationId) : null;
    const panelConversationId = value?.panelConversationId ? String(value.panelConversationId) : null;
    lastFocusedWindow = {
      ok: Boolean(value?.ok),
      focusedConversationId,
      panelConversationId,
      windowCount: Number.isFinite(Number(value?.windowCount)) ? Number(value.windowCount) : windows.length,
      windows,
    };
    return lastFocusedWindow;
  }

  function pruneLsEndpoints(now = Date.now()) {
    for (const [address, endpoint] of lsEndpoints) {
      if (now - Number(endpoint.updatedAt || 0) > LS_ENDPOINTS_TTL_MS) lsEndpoints.delete(address);
    }
  }

  function prunePresence(now = Date.now()) {
    for (const [key, entry] of webPresence) {
      if (now - Number(entry.lastSeenAt) > WEB_PRESENCE_TTL_MS) webPresence.delete(key);
    }
    for (const [key, entry] of agyPresence) {
      if (now - Number(entry.lastSeenAt) > AGY_PRESENCE_TTL_MS) agyPresence.delete(key);
    }
  }

  function prunePendingPairs(now = Date.now()) {
    for (const [pairId, pair] of pendingPairs) {
      if (!Number.isFinite(Date.parse(pair.expiresAt)) || Date.parse(pair.expiresAt) <= now) pendingPairs.delete(pairId);
    }
  }

  function upsertWebPresence(webChatPath, title = '', now = Date.now()) {
    const normalized = normalizeWebChatPath(webChatPath);
    if (!normalized) return null;
    const entry = { webChatPath: normalized, title: sanitizePresenceTitle(title), lastSeenAt: now };
    webPresence.set(normalized, entry);
    return entry;
  }

  function rememberAgySession(entry = {}) {
    const id = String(entry.conversationId || '').trim();
    if (!id) return null;
    const previous = recentAgySessions.get(id) || {};
    const next = {
      conversationId: id,
      title: sanitizePresenceTitle(entry.title || previous.title || ''),
      project: sanitizePresenceTitle(entry.project || previous.project || ''),
      runState: String(entry.runState || previous.runState || ''),
      updatedAt: entry.updatedAt || previous.updatedAt || '',
      lastSeenAt: Number(entry.lastSeenAt || previous.lastSeenAt || Date.now()),
      lastHookAt: Number(entry.lastHookAt || previous.lastHookAt || 0),
      source: String(entry.source || previous.source || ''),
    };
    recentAgySessions.delete(id);
    recentAgySessions.set(id, next);
    while (recentAgySessions.size > MAX_RECENT_AGY_SESSIONS) {
      const oldest = recentAgySessions.keys().next().value;
      if (!oldest) break;
      recentAgySessions.delete(oldest);
    }
    return next;
  }

  function pickUnboundWebChatPath(now = Date.now()) {
    prunePresence(now);
    const activeBoundPaths = new Set(
      store.getThreads()
        .filter(isActiveSlot)
        .map((thread) => normalizeWebChatPath(thread.webChatPath))
        .filter(Boolean),
    );
    const candidates = [...webPresence.values()]
      .filter((entry) => entry.webChatPath && !activeBoundPaths.has(entry.webChatPath))
      .sort((left, right) => Number(right.lastSeenAt) - Number(left.lastSeenAt));
    return candidates[0]?.webChatPath || '';
  }

  function upsertAgyPresence(conversationId, title = '', project = '', now = Date.now(), extra = {}) {
    const id = String(conversationId || '').trim();
    if (!id) return null;
    const previous = agyPresence.get(id) || {};
    const entry = {
      conversationId: id,
      title: sanitizePresenceTitle(title),
      project: sanitizePresenceTitle(project),
      lastSeenAt: now,
      ...(extra.updatedAt ? { updatedAt: extra.updatedAt } : {}),
      lastHookAt: Number(extra.lastHookAt || previous.lastHookAt || 0),
      source: String(extra.source || previous.source || ''),
    };
    agyPresence.set(id, entry);
    rememberAgySession(entry);
    return entry;
  }

  function mergeConversationLists(lists) {
    const merged = new Map();
    for (const list of lists) {
      for (const entry of list || []) {
        const id = String(entry?.conversationId || '').trim();
        if (!id) continue;
        const current = merged.get(id) || { conversationId: id, title: '', project: '', runState: '', updatedAt: '', lastSeenAt: 0 };
        const incomingUpdated = Date.parse(entry.updatedAt || '') || 0;
        const currentUpdated = Date.parse(current.updatedAt || '') || 0;
        const newer = !current.updatedAt || incomingUpdated >= currentUpdated;
        const title = sanitizePresenceTitle(entry.title);
        if (title && (newer || !current.title)) current.title = title;
        if (entry.project && (newer || !current.project)) current.project = sanitizePresenceTitle(entry.project);
        if (entry.runState && (newer || !current.runState)) current.runState = String(entry.runState);
        if (entry.updatedAt && newer) current.updatedAt = entry.updatedAt;
        if (entry.lastSeenAt) current.lastSeenAt = Math.max(Number(current.lastSeenAt) || 0, Number(entry.lastSeenAt) || 0);
        merged.set(id, current);
      }
    }
    return [...merged.values()];
  }

  async function listConversationsForEndpoint(endpoint) {
    if (injectedAgyClient) {
      return injectedAgyClient.listConversations({
        pageSize: 25,
        lsAddress: endpoint.lsAddress,
        csrfToken: endpoint.csrfToken,
      });
    }
    const client = createAgyClient({
      lsAddress: endpoint.lsAddress,
      csrfToken: endpoint.csrfToken,
      timeoutMs: 1500,
    });
    return client.listConversations({ pageSize: 25 });
  }

  async function refreshLsConversations(force = false) {
    if (!force && Date.now() - lsConversationsCache.at < LS_CONVERSATIONS_TTL_MS) {
      return lsConversationsCache.list;
    }
    pruneLsEndpoints();
    const endpoints = [...lsEndpoints.values()];
    if (!endpoints.length) {
      try {
        const result = await agyClient.listConversations({ pageSize: 25 });
        if (result?.ok && Array.isArray(result.conversations)) {
          lsConversationsCache = { at: Date.now(), list: mergeConversationLists([result.conversations]) };
        }
      } catch {
        // Keep the last successful snapshot when the LS is transiently unavailable.
      }
      return lsConversationsCache.list;
    }
    try {
      const results = await Promise.all(endpoints.map((endpoint) => listConversationsForEndpoint(endpoint).catch(() => null)));
      const lists = results
        .filter((result) => result?.ok && Array.isArray(result.conversations))
        .map((result) => result.conversations);
      if (lists.length) {
        lsConversationsCache = { at: Date.now(), list: mergeConversationLists(lists) };
      }
    } catch {
      // Keep the last successful snapshot when every registered LS is transiently unavailable.
    }
    return lsConversationsCache.list;
  }

  function buildPresenceSnapshot(focusedWindow = lastFocusedWindow) {
    prunePresence();
    const threads = store.getThreads();
    const activeThreads = threads.filter(isActiveSlot);
    const webTabs = [...webPresence.values()]
      .map((entry) => {
        const bound = activeThreads.find((thread) => Boolean(thread.webChatPath)
          && normalizeWebChatPath(thread.webChatPath) === entry.webChatPath);
        return {
          ...entry,
          boundThreadId: bound?.id || null,
          boundThreadTitle: bound?.displayName || bound?.title || null,
        };
      })
      .sort((left, right) => Number(right.lastSeenAt) - Number(left.lastSeenAt));

    const merged = new Map();
    const mergeAgyEntry = (entry, { preferTitle = false } = {}) => {
      const id = String(entry?.conversationId || '').trim();
      if (!id) return;
      const current = merged.get(id) || { conversationId: id, title: '', project: '', runState: '', updatedAt: '', lastSeenAt: 0 };
      const incomingUpdated = Date.parse(entry.updatedAt || '') || 0;
      const currentUpdated = Date.parse(current.updatedAt || '') || 0;
      const newer = !current.updatedAt || incomingUpdated >= currentUpdated;
      const title = sanitizePresenceTitle(entry.title);
      if (title && (preferTitle ? (newer || !current.title) : !current.title)) current.title = title;
      if (entry.project && (preferTitle ? (newer || !current.project) : true)) current.project = sanitizePresenceTitle(entry.project);
      if (entry.runState && (preferTitle ? (newer || !current.runState) : true)) current.runState = String(entry.runState);
      if (entry.updatedAt && newer) current.updatedAt = entry.updatedAt;
      if (entry.lastSeenAt) current.lastSeenAt = Math.max(Number(current.lastSeenAt) || 0, Number(entry.lastSeenAt) || 0);
      if (entry.lastHookAt) current.lastHookAt = Math.max(Number(current.lastHookAt) || 0, Number(entry.lastHookAt) || 0);
      if (entry.source && (preferTitle ? (newer || !current.source) : true)) current.source = String(entry.source);
      if (entry.hasWorkflowPanel !== undefined) current.hasWorkflowPanel = Boolean(entry.hasWorkflowPanel);
      merged.set(id, current);
    };
    for (const entry of recentAgySessions.values()) mergeAgyEntry(entry);
    for (const entry of agyPresence.values()) mergeAgyEntry(entry);
    for (const entry of lsConversationsCache.list) mergeAgyEntry(entry, { preferTitle: true });
    for (const entry of (focusedWindow?.windows || [])) mergeAgyEntry(entry, { preferTitle: true });

    const registration = store.getLsRegistration();
    const hookConversationId = String(registration?.conversationId || '').trim();
    const pinnedIds = new Set();
    if (hookConversationId) pinnedIds.add(hookConversationId);
    const focusedConversationId = String(focusedWindow?.focusedConversationId || '').trim();
    if (focusedConversationId) pinnedIds.add(focusedConversationId);
    for (const entry of (focusedWindow?.windows || [])) {
      const id = String(entry?.conversationId || '').trim();
      if (id) pinnedIds.add(id);
    }
    for (const thread of threads) {
      const boundId = String(thread.agyConversationId || '').trim();
      if (boundId) pinnedIds.add(boundId);
    }
    for (const id of pinnedIds) {
      if (merged.has(id)) continue;
      merged.set(id, {
        conversationId: id,
        title: '',
        project: '',
        runState: '',
        updatedAt: '',
        lastSeenAt: 0,
        ...(id === hookConversationId
          ? { lastHookAt: Date.parse(registration?.updatedAt || '') || 0, source: 'hook' }
          : {}),
      });
    }

    const sorted = [...merged.values()].sort((left, right) => {
      const leftTime = Math.max(Date.parse(left.updatedAt || '') || 0, Number(left.lastSeenAt) || 0);
      const rightTime = Math.max(Date.parse(right.updatedAt || '') || 0, Number(right.lastSeenAt) || 0);
      return rightTime - leftTime;
    });
    const selected = sorted.slice(0, MAX_PRESENCE_AGY_SESSIONS);
    for (const entry of sorted.slice(MAX_PRESENCE_AGY_SESSIONS)) {
      if (pinnedIds.has(entry.conversationId)) selected.push(entry);
    }
    const agySessions = selected.map((entry) => {
      const bound = activeThreads.find((thread) => thread.agyConversationId === entry.conversationId);
      return {
        ...entry,
        hasWorkflowPanel: Boolean(entry.hasWorkflowPanel),
        focused: Boolean(focusedConversationId && entry.conversationId === focusedConversationId),
        boundThreadId: bound?.id || null,
        boundThreadTitle: bound?.displayName || bound?.title || null,
      };
    });
    return { webTabs, agySessions };
  }

  function getPendingPairsSnapshot() {
    prunePendingPairs();
    return [...pendingPairs.values()]
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .map((pair) => ({ ...pair }));
  }

  function addPendingPair(pair) {
    prunePendingPairs();
    while (pendingPairs.size >= MAX_PENDING_PAIRS) {
      const oldest = [...pendingPairs.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
      if (!oldest) break;
      pendingPairs.delete(oldest.pairId);
    }
    pendingPairs.set(pair.pairId, pair);
  }

  function removePendingPairs({ pairId = '', agyConversationId = '', webChatPath = '' } = {}) {
    const id = String(pairId || '').trim();
    const conversationId = String(agyConversationId || '').trim();
    const normalizedWeb = normalizeWebChatPath(webChatPath);
    let cancelled = 0;
    for (const [candidateId, pair] of pendingPairs) {
      const matches = (id && candidateId === id)
        || (conversationId && pair.agyConversationId === conversationId)
        || (normalizedWeb && pair.webChatPath === normalizedWeb);
      if (matches) {
        pendingPairs.delete(candidateId);
        cancelled += 1;
      }
    }
    return cancelled;
  }

  function conflictPayload(conflict, message = 'Binding conflict') {
    return {
      ok: false,
      status: 409,
      ...conflict,
      error: message,
    };
  }

  async function bridgeStatus(force = false) {
    if (!force && Date.now() - bridgeCache.at < 5000) return bridgeCache.value;
    let runtime = null;
    try {
      if (existsSync(BRIDGE_RUNTIME)) runtime = JSON.parse(readFileSync(BRIDGE_RUNTIME, 'utf-8'));
    } catch {
      runtime = null;
    }
    const address = String(runtime?.address || runtime?.url || 'http://127.0.0.1:47645').replace(/\/+$/, '');
    const nonce = runtime?.nonce || runtime?.token || runtime?.csrfToken || '';
    let value;
    let bridgePort = 0;
    try {
      bridgePort = Number(new URL(address).port) || 0;
    } catch {
      bridgePort = 0;
    }
    try {
      const headers = {};
      if (nonce) {
        headers['x-bridge-nonce'] = String(nonce);
        headers['x-gemini-bridge-nonce'] = String(nonce);
      }
      const response = await fetch(`${address}/healthz`, {
        headers,
        signal: AbortSignal.timeout(900),
      });
      const data = await response.json().catch(() => ({}));
      value = { connected: response.ok, online: response.ok, address, origin: address, port: bridgePort, status: response.status, data, noncePresent: Boolean(nonce) };
    } catch (error) {
      value = { connected: false, online: false, address, origin: address, port: bridgePort, error: String(error?.message || error), noncePresent: Boolean(nonce) };
    }
    bridgeCache = { at: Date.now(), value };
    return value;
  }

  async function buildStateResponse(url, { compactStatus = false, verboseDetail = false } = {}) {
    void maybeSyncAgyReduxQuota(store);
    const requestedWebPath = url.searchParams.get('webChatPath') || '';
    if (requestedWebPath && !geminiWebChatPathError(requestedWebPath)) {
      const normalized = normalizeWebChatPath(requestedWebPath);
      if (normalized) upsertWebPresence(normalized, url.searchParams.get('webChatTitle') || '');
    }
    const requestedConversationId = String(url.searchParams.get('agyConversationId') || '').trim();
    if (requestedConversationId) {
      upsertAgyPresence(
        requestedConversationId,
        url.searchParams.get('agyTitle') || '',
        url.searchParams.get('agyProject') || '',
        Date.now(),
        { source: 'panel' },
      );
    }
    const refreshConversations = ['1', 'true', 'yes'].includes(String(url.searchParams.get('refreshConversations') || '').toLowerCase());
    const requestedThreadId = String(
      url.searchParams.get('threadId') || url.searchParams.get('thread_id') || '',
    ).trim() || undefined;
    if (compactStatus) {
      const snapshot = store.snapshot({
        view: 'compact',
        compactStatus: true,
        to: url.searchParams.get('to') || 'agy',
        threadId: requestedThreadId,
        webChatPath: url.searchParams.get('webChatPath') || undefined,
        limit: url.searchParams.get('limit') || undefined,
        maxBodyChars: url.searchParams.get('maxBodyChars') || undefined,
        rolloverToken: url.searchParams.get('rolloverToken') || '',
      });
      return { ok: true, ...snapshot };
    }
    await refreshLsConversations(refreshConversations);
    const focusedWindow = await getFocusedWindow(refreshConversations);
    const snapshot = store.snapshot({
      view: verboseDetail ? '' : (url.searchParams.get('view') || ''),
      verbose: verboseDetail,
      to: url.searchParams.get('to') || 'agy',
      threadId: requestedThreadId,
      webChatPath: url.searchParams.get('webChatPath') || undefined,
      limit: url.searchParams.get('limit') || undefined,
      maxBodyChars: url.searchParams.get('maxBodyChars') || undefined,
      rolloverToken: url.searchParams.get('rolloverToken') || '',
    });
    snapshot.bridgeStatus = await bridgeStatus();
    snapshot.hubOnline = true;
    snapshot.hubPort = server.address()?.port || 0;
    snapshot.currentConversationId = null;
    const registration = store.getLsRegistration();
    snapshot.lastHookConversationId = String(registration?.conversationId || '').trim() || null;
    snapshot.activeHookAt = registration?.updatedAt || null;
    snapshot.focusedConversationId = focusedWindow.focusedConversationId || null;
    snapshot.panelConversationId = focusedWindow.panelConversationId || null;
    snapshot.cdpWindowCount = Number(focusedWindow.windowCount) || 0;
    snapshot.openWindows = focusedWindow.windows;
    snapshot.presence = buildPresenceSnapshot(focusedWindow);
    snapshot.pendingPairs = getPendingPairsSnapshot();
    return { ok: true, ...snapshot };
  }

  async function handle(req, res) {
    const origin = String(req.headers.origin || '');
    if (!validHost(req.headers.host)) {
      cors(res, '');
      json(res, 403, { ok: false, error: 'Forbidden host' });
      return;
    }
    if (origin && !validOrigin(origin)) {
      cors(res, '');
      json(res, 403, { ok: false, error: 'Forbidden origin' });
      return;
    }
    cors(res, origin);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/')) {
      json(res, 404, { ok: false, error: 'Not found' });
      return;
    }
    if (!(req.method === 'GET' && pathname === '/api/health')) {
      const provided = req.headers['x-workflow-token'];
      if (!safeEqual(provided, token)) {
        json(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      json(res, 200, { ok: true, name: 'gemini-web-workflow', version: VERSION, pid: process.pid, startedAt, emergencyStopped: Boolean(store.settings.emergencyStopped) });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      json(res, 200, await buildStateResponse(url));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      const verbose = ['1', 'true', 'yes'].includes(String(url.searchParams.get('verbose') || '').toLowerCase());
      json(res, 200, await buildStateResponse(url, { compactStatus: !verbose, verboseDetail: verbose }));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/quota') {
      await maybeSyncAgyReduxQuota(store);
      json(res, 200, { ok: true, routing: store.getRouting(), quota: store.state.quota });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/quota/signal') {
      const body = await readBody(req);
      const kind = String(body.kind || 'rate_limit').toLowerCase();
      const cleared = kind === 'clear' || body.cleared === true;
      const routing = store.recordAgyRateLimit({
        retryAfterSec: body.retryAfterSec,
        reason: body.reason || kind,
        cleared,
      });
      json(res, 200, { ok: true, routing });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/quota/calibrate') {
      const body = await readBody(req);
      const patch = {};
      let fieldCount = 0;
      for (const side of ['web', 'agy']) {
        const raw = body?.[side];
        if (raw === undefined) continue;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          json(res, 400, { ok: false, error: `${side} must be an object` });
          return;
        }
        const target = {};
        for (const key of ['pct5h', 'pctWeekly']) {
          if (raw[key] === undefined) continue;
          const value = Number(raw[key]);
          if (!Number.isFinite(value) || value < 0 || value > 100) {
            json(res, 400, { ok: false, error: `${side}.${key} must be a number in 0..100` });
            return;
          }
          target[key] = value;
          fieldCount += 1;
        }
        for (const key of ['reset5hAt', 'resetWeeklyAt']) {
          if (raw[key] === undefined) continue;
          if (raw[key] !== null && String(raw[key]).trim() !== '' && !Number.isFinite(Date.parse(String(raw[key])))) {
            json(res, 400, { ok: false, error: `${side}.${key} must be a valid timestamp` });
            return;
          }
          target[key] = raw[key] ? String(raw[key]) : null;
          fieldCount += 1;
        }
        if (raw.source !== undefined && String(raw.source || '').trim()) {
          target.source = String(raw.source).trim();
          fieldCount += 1;
        }
        patch[side] = target;
      }
      if (fieldCount === 0) {
        json(res, 400, { ok: false, error: 'At least one web or agy quota field is required' });
        return;
      }
      const routing = store.calibrateQuota(patch);
      json(res, 200, { ok: true, quota: store.state.quota, routing });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rollovers/start') {
      const body = await readBody(req);
      if (store.settings.emergencyStopped) {
        json(res, 423, { ok: false, error: 'Emergency stop is active' });
        return;
      }
      const result = store.startRollover({
        threadId: body.threadId,
        fromWebChatPath: body.fromWebChatPath,
        handoffBrief: body.handoffBrief,
        ttlSeconds: body.ttlSeconds,
        initiatedBy: body.initiatedBy,
      });
      json(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rollovers/mark-sent') {
      const body = await readBody(req);
      if (store.settings.emergencyStopped) {
        json(res, 423, { ok: false, error: 'Emergency stop is active' });
        return;
      }
      const result = store.markRolloverSent({ token: body.token });
      json(res, result.ok ? 200 : (Number(result.status) || 404), result);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rollovers/complete') {
      const body = await readBody(req);
      if (store.settings.emergencyStopped) {
        json(res, 423, { ok: false, error: 'Emergency stop is active' });
        return;
      }
      const result = store.completeRollover({
        token: body.token,
        newWebChatPath: body.newWebChatPath,
        newWebChatTitle: body.newWebChatTitle,
      });
      if (result.ok) webPresence.delete(normalizeWebChatPath(result.fromWebChatPath));
      json(res, result.ok ? 200 : (Number(result.status) || 400), result);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rollovers/cancel') {
      const body = await readBody(req);
      const result = store.cancelRollover({ token: body.token, threadId: body.threadId });
      json(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/settings') {
      const body = await readBody(req);
      const settings = store.updateSettings(body);
      json(res, 200, { ok: true, settings });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/emergency-stop') {
      const body = await readBody(req);
      const stopped = store.setEmergencyStop(body.stopped);
      json(res, 200, { ok: true, stopped, emergencyStopped: stopped });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/agy/register-ls') {
      const body = await readBody(req);
      if (!body.lsAddress) {
        json(res, 400, { ok: false, error: 'lsAddress is required' });
        return;
      }
      runtimeCsrfToken = String(body.csrfToken || '');
      const csrfHash = runtimeCsrfToken ? createHash('sha256').update(runtimeCsrfToken).digest('hex').slice(0, 16) : '';
      const previousRegistration = store.getLsRegistration();
      const registration = store.registerLs({
        lsAddress: body.lsAddress,
        csrfHash,
        hubPid: process.pid,
        conversationId: body.conversationId,
      });
      const now = Date.now();
      pruneLsEndpoints(now);
      const isNewEndpoint = !lsEndpoints.has(registration.lsAddress);
      const previousEndpoint = lsEndpoints.get(registration.lsAddress);
      lsEndpoints.set(registration.lsAddress, {
        lsAddress: registration.lsAddress,
        csrfToken: runtimeCsrfToken,
        conversationId: String(body.conversationId || '').trim() || previousEndpoint?.conversationId || '',
        updatedAt: now,
      });
      if (isNewEndpoint
        || !previousRegistration
        || previousRegistration.lsAddress !== registration.lsAddress
        || previousRegistration.csrfHash !== registration.csrfHash) {
        lsConversationsCache.at = 0;
      }
      if (body.conversationId) {
        upsertAgyPresence(
          body.conversationId,
          body.agyTitle || body.title || '',
          body.agyProject || body.project || '',
          now,
          { source: 'hook', lastHookAt: now },
        );
      }
      json(res, 200, { ok: true, registration });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/presence/heartbeat') {
      const body = await readBody(req);
      const side = body.side === 'web' ? 'web' : body.side === 'agy' ? 'agy' : '';
      if (!side) {
        json(res, 400, { ok: false, error: "side must be 'web' or 'agy'" });
        return;
      }
      const title = sanitizePresenceTitle(body.title);
      if (side === 'web') {
        const webChatPathError = geminiWebChatPathError(body.webChatPath);
        if (webChatPathError) {
          json(res, 400, { ok: false, error: webChatPathError });
          return;
        }
        const normalized = normalizeWebChatPath(body.webChatPath);
        if (!normalized) {
          json(res, 400, { ok: false, error: 'Valid Gemini webChatPath is required' });
          return;
        }
        upsertWebPresence(normalized, title);
      } else {
        const conversationId = String(body.agyConversationId || '').trim();
        if (!conversationId) {
          json(res, 400, { ok: false, error: 'agyConversationId is required' });
          return;
        }
        upsertAgyPresence(conversationId, title, body.project || '', Date.now(), { source: 'heartbeat' });
      }
      json(res, 200, {
        ok: true,
        presence: buildPresenceSnapshot(),
        pendingPairs: getPendingPairsSnapshot(),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/threads/rename') {
      const body = await readBody(req);
      const thread = store.renameThread({
        threadId: body.threadId,
        title: body.title,
        project: body.project,
      });
      json(res, 200, { ok: true, thread });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/threads/delete') {
      const body = await readBody(req);
      const existing = store.findThread({ threadId: body.threadId });
      const result = store.deleteThread({ threadId: body.threadId });
      if (existing) {
        removePendingPairs({
          agyConversationId: existing.agyConversationId,
          webChatPath: existing.webChatPath,
        });
      }
      json(res, 200, result);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/pair/start') {
      const body = await readBody(req);
      const side = body.side === 'web' ? 'web' : body.side === 'agy' ? 'agy' : '';
      if (!side) {
        json(res, 400, { ok: false, error: "side must be 'web' or 'agy'" });
        return;
      }
      let agyConversationId = '';
      let webChatPath = '';
      let title = sanitizePresenceTitle(body.title);
      if (side === 'agy') {
        agyConversationId = String(body.agyConversationId || '').trim();
        if (!agyConversationId) {
          json(res, 400, { ok: false, error: 'agyConversationId is required' });
          return;
        }
      } else {
        const webChatPathError = geminiWebChatPathError(body.webChatPath);
        if (webChatPathError) {
          json(res, 400, { ok: false, error: webChatPathError });
          return;
        }
        webChatPath = normalizeWebChatPath(body.webChatPath);
        if (!webChatPath) {
          json(res, 400, { ok: false, error: 'Valid Gemini webChatPath is required' });
          return;
        }
        title = title || webPresence.get(webChatPath)?.title || '';
      }
      if (body.force !== true) {
        const conflict = store.findBindingConflict({ agyConversationId, webChatPath });
        if (conflict) {
          json(res, 409, conflictPayload(conflict, `Binding conflict: ${conflict.existingThreadTitle} is already linked`));
          return;
        }
      }
      if (side === 'agy') removePendingPairs({ agyConversationId });
      else removePendingPairs({ webChatPath });
      const now = Date.now();
      const pair = {
        pairId: randomUUID(),
        side,
        agyConversationId,
        webChatPath,
        title,
        project: String(body.project || '').trim(),
        projectRoot: String(body.projectRoot || '').trim(),
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + PAIR_TTL_MS).toISOString(),
      };
      addPendingPair(pair);
      if (side === 'agy') upsertAgyPresence(agyConversationId, title, pair.project, now);
      else upsertWebPresence(webChatPath, title, now);
      json(res, 201, { ok: true, pair, pendingPairs: getPendingPairsSnapshot() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/pair/accept') {
      const body = await readBody(req);
      const pairId = String(body.pairId || '').trim();
      prunePendingPairs();
      const pair = pendingPairs.get(pairId);
      if (!pair) {
        json(res, 404, { ok: false, error: 'Pairing request not found or expired' });
        return;
      }
      const side = body.side === 'web' ? 'web' : body.side === 'agy' ? 'agy' : '';
      if (!side) {
        json(res, 400, { ok: false, error: "side must be 'web' or 'agy'" });
        return;
      }
      if (side === pair.side) {
        json(res, 400, { ok: false, error: 'Acceptor must join from the opposite side' });
        return;
      }
      let agyConversationId = '';
      let webChatPath = '';
      if (side === 'agy') {
        agyConversationId = String(body.agyConversationId || pair.agyConversationId || '').trim();
        webChatPath = pair.webChatPath || normalizeWebChatPath(body.webChatPath);
      } else {
        const webChatPathError = geminiWebChatPathError(body.webChatPath);
        if (webChatPathError) {
          json(res, 400, { ok: false, error: webChatPathError });
          return;
        }
        webChatPath = normalizeWebChatPath(body.webChatPath);
        agyConversationId = pair.agyConversationId || String(body.agyConversationId || '').trim();
      }
      if (!agyConversationId || !webChatPath) {
        json(res, 400, { ok: false, error: 'Both agyConversationId and webChatPath are required to pair' });
        return;
      }
      if (body.force !== true) {
        const conflict = store.findBindingConflict({ agyConversationId, webChatPath });
        if (conflict) {
          json(res, 409, conflictPayload(conflict, `Binding conflict: ${conflict.existingThreadTitle} is already linked`));
          return;
        }
      }
      const acceptorTitle = sanitizePresenceTitle(body.title);
      const webTitle = side === 'web' ? acceptorTitle : pair.side === 'web' ? pair.title : '';
      const threadTitle = webTitle || acceptorTitle || sanitizePresenceTitle(pair.title);
      const threadProject = String(body.project || pair.project || threadTitle || 'workspace').trim() || 'workspace';
      const thread = store.linkThread({
        createNew: true,
        agyConversationId,
        webChatPath,
        title: threadTitle,
        project: threadProject,
        projectRoot: body.projectRoot || pair.projectRoot || '',
      });
      removePendingPairs({ pairId });
      removePendingPairs({ agyConversationId });
      removePendingPairs({ webChatPath });
      json(res, 200, { ok: true, thread: publicThread(thread), pendingPairs: getPendingPairsSnapshot() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/pair/cancel') {
      const body = await readBody(req);
      const cancelled = removePendingPairs({
        pairId: body.pairId,
        agyConversationId: body.agyConversationId,
        webChatPath: body.webChatPath,
      });
      json(res, 200, { ok: true, cancelled, pendingPairs: getPendingPairsSnapshot() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/pair/quick') {
      const body = await readBody(req);
      const agyConversationId = String(body.agyConversationId || '').trim();
      if (!agyConversationId) {
        json(res, 400, { ok: false, error: 'agyConversationId is required' });
        return;
      }
      const webChatPathError = geminiWebChatPathError(body.webChatPath);
      if (webChatPathError) {
        json(res, 400, { ok: false, error: webChatPathError });
        return;
      }
      const webChatPath = normalizeWebChatPath(body.webChatPath);
      if (!webChatPath) {
        json(res, 400, { ok: false, error: 'Valid Gemini webChatPath is required' });
        return;
      }
      const existing = store.state.threads.find((thread) => isActiveSlot(thread)
        && thread.agyConversationId === agyConversationId
        && Boolean(thread.webChatPath)
        && normalizeWebChatPath(thread.webChatPath) === webChatPath);
      if (existing) {
        removePendingPairs({ agyConversationId, webChatPath });
        json(res, 200, {
          ok: true,
          thread: publicThread(existing),
          alreadyLinked: true,
          pendingPairs: getPendingPairsSnapshot(),
        });
        return;
      }
      if (body.force !== true) {
        const conflict = store.findBindingConflict({ agyConversationId, webChatPath });
        if (conflict) {
          json(res, 409, conflictPayload(conflict, `Binding conflict: ${conflict.existingThreadTitle} is already linked`));
          return;
        }
      }
      const project = String(body.project || '').trim();
      const shortPath = webChatPath.split('/').filter(Boolean).pop() || '';
      const threadTitle = sanitizePresenceTitle(body.title)
        || webPresence.get(webChatPath)?.title
        || project
        || shortPath;
      const thread = store.linkThread({
        createNew: true,
        agyConversationId,
        webChatPath,
        title: threadTitle,
        project: project || threadTitle || 'workspace',
        projectRoot: body.projectRoot || '',
      });
      removePendingPairs({ agyConversationId, webChatPath });
      upsertWebPresence(webChatPath, threadTitle);
      upsertAgyPresence(agyConversationId, threadTitle, project);
      json(res, 201, { ok: true, thread: publicThread(thread), pendingPairs: getPendingPairsSnapshot() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/threads/reset-relay') {
      const body = await readBody(req);
      const result = store.resetAutoRelay(body.threadId);
      json(res, 200, result);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/threads/handshake') {
      const body = await readBody(req);
      if (!body.project || typeof body.project !== 'string') {
        json(res, 400, { ok: false, error: 'project is required' });
        return;
      }
      const result = store.upsertThread({
        threadId: body.threadId,
        title: body.title,
        project: body.project,
        projectRoot: body.projectRoot,
        webChatPath: body.webChatPath,
        agyConversationId: body.agyConversationId,
        proposal: body.proposal,
        webScope: body.webScope,
        agyScope: body.agyScope,
      });
      store.event('thread.handshake', { threadId: result.thread.id, from: body.from || 'web' });
      json(res, result.created ? 201 : 200, { ok: true, thread: publicThread(result.thread), created: result.created, roleCharter: DEFAULT_ROLE_CHARTER, charterHash: CHARTER_HASH });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/threads/link-agy') {
      const body = await readBody(req);
      if (!body.agyConversationId) {
        json(res, 400, { ok: false, error: 'agyConversationId is required' });
        return;
      }
      const webChatPathError = geminiWebChatPathError(body.webChatPath);
      if (webChatPathError) {
        json(res, 400, { ok: false, error: webChatPathError });
        return;
      }
      const thread = store.linkThread({
        threadId: body.threadId,
        webChatPath: body.webChatPath,
        title: body.title,
        project: body.project,
        projectRoot: body.projectRoot,
        agyConversationId: body.agyConversationId,
        agyMode: body.agyMode,
        createNew: body.createNew === true,
        strictConflict: Boolean(body.strictConflict),
        force: Boolean(body.force),
      });
      json(res, 200, {
        ok: true,
        thread: publicThread(thread),
        created: Boolean(thread._created),
        roleCharter: DEFAULT_ROLE_CHARTER,
        charterHash: CHARTER_HASH,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/threads/bind-web') {
      const body = await readBody(req);
      const result = store.bindWebChat({
        threadId: body.threadId,
        webChatPath: body.webChatPath,
        title: body.title,
        project: body.project,
        projectRoot: body.projectRoot,
        createNew: body.createNew === true,
        strictConflict: Boolean(body.strictConflict),
        force: Boolean(body.force),
      });
      json(res, result.created ? 201 : 200, {
        ok: true,
        thread: publicThread(result.thread),
        created: result.created,
        roleCharter: DEFAULT_ROLE_CHARTER,
        charterHash: CHARTER_HASH,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/threads/unlink') {
      const body = await readBody(req);
      const result = store.unlinkThread({
        threadId: body.threadId,
        target: body.target,
      });
      json(res, 200, {
        ok: true,
        thread: publicThread(result.thread),
        unlinked: result.unlinked,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/threads') {
      const threads = store.getThreads({
        threadId: url.searchParams.get('threadId') || undefined,
        webChatPath: url.searchParams.get('webChatPath') || undefined,
        agyConversationId: url.searchParams.get('agyConversationId') || undefined,
      });
      json(res, 200, { ok: true, threads });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/messages/send') {
      const body = await readBody(req);
      if (store.settings.emergencyStopped) {
        json(res, 423, { ok: false, error: 'Emergency stop is active' });
        return;
      }
      const thread = store.findThread({ threadId: body.threadId });
      if (!thread) {
        json(res, 404, { ok: false, error: 'Thread not found' });
        return;
      }
      const from = body.from === 'agy' ? 'agy' : body.from === 'web' ? 'web' : '';
      const to = body.to === 'agy' ? 'agy' : body.to === 'web' ? 'web' : '';
      if (!from || !to || from === to) {
        json(res, 400, { ok: false, error: 'from/to must be web and agy (opposite sides)' });
        return;
      }
      if (!body.body || typeof body.body !== 'string') {
        json(res, 400, { ok: false, error: 'body is required' });
        return;
      }
      const guard = evaluateWebSmallTaskGuard({
        from, to, kind: body.kind, title: body.title, body: body.body,
        payload: body.payload, ownedPaths: body.ownedPaths,
      });
      if (guard.blocked) {
        json(res, 400, {
          ok: false, blocked: true, code: guard.code, category: guard.category,
          error: guard.reason, reason: guard.reason,
        });
        return;
      }
      if (Array.isArray(body.ownedPaths) && body.ownedPaths.length) {
        const check = store.checkLeases({ owner: from, paths: body.ownedPaths, threadId: thread.id });
        if (!check.ok) {
          json(res, 409, { ok: false, error: 'Soft lease conflict', conflicts: check.conflicts });
          return;
        }
      }
      const sent = store.sendMessage({
        threadId: thread.id,
        from,
        to,
        kind: body.kind,
        title: body.title,
        body: body.body,
        payload: body.payload,
        ownedPaths: body.ownedPaths,
        dedupeKey: body.dedupeKey ?? body.dedupe_key,
        needsReply: body.needsReply ?? body.needs_reply,
      });
      const deduplicated = Boolean(sent?.deduplicated);
      const message = deduplicated ? (({ deduplicated: _omit, ...rest }) => rest)(sent) : sent;
      const budget = evaluateMessageBudget(message.kind, message.body);
      json(res, deduplicated ? 200 : 201, {
        ok: true,
        message,
        threadId: thread.id,
        deduplicated,
        budget,
        ...(budget.overBudget ? { budgetWarning: budget.warning } : {}),
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/messages/inbox') {
      const to = url.searchParams.get('to') === 'web' ? 'web' : 'agy';
      const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit')) || 5));
      const maxBodyChars = Math.max(0, Math.min(MAX_MESSAGE_BODY_CHARS, Number(url.searchParams.get('maxBodyChars')) || 3000));
      const autoAck = ['1', 'true', 'yes'].includes(String(url.searchParams.get('autoAck') || '').toLowerCase());
      const page = store.getInboxPage({
        to,
        threadId: url.searchParams.get('threadId') || undefined,
        webChatPath: url.searchParams.get('webChatPath') || undefined,
        agyConversationId: url.searchParams.get('agyConversationId') || undefined,
        unreadOnly: ['1', 'true', 'yes'].includes(String(url.searchParams.get('unreadOnly') || '').toLowerCase()),
        afterId: url.searchParams.get('afterId') || undefined,
        limit,
      });
      const messages = page.messages.map((message) => {
        const bodyLength = String(message.body || '').length;
        const truncated = maxBodyChars > 0 && bodyLength > maxBodyChars;
        return {
          ...message,
          body: truncated ? message.body.slice(0, maxBodyChars) : message.body,
          truncated,
          bodyLength,
          ...(to === 'web' ? { renderedReceipt: renderReceipt(message) } : {}),
        };
      });
      let ackedIds = [];
      if (autoAck) {
        const unreadIds = messages.filter((item) => item.unread !== false).map((item) => item.id);
        if (unreadIds.length) ackedIds = store.ackMessages(unreadIds, 'acknowledged');
      }
      json(res, 200, {
        ok: true,
        messages,
        count: messages.length,
        total: page.total,
        ...(autoAck ? { ackedIds } : {}),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/messages/ack') {
      const body = await readBody(req);
      if (!Array.isArray(body.messageIds)) {
        json(res, 400, { ok: false, error: 'messageIds must be an array' });
        return;
      }
      const expectedAgyConvId = String(body.agyConversationId || '').trim();
      if (expectedAgyConvId) {
        for (const msgId of body.messageIds) {
          const msg = store.state.messages.find((item) => item.id === msgId);
          if (!msg || msg.to !== 'agy') continue;
          const msgThread = store.findThread({ threadId: msg.threadId });
          const boundConvId = String(msgThread?.agyConversationId || '').trim();
          if (boundConvId && boundConvId !== expectedAgyConvId) {
            json(res, 409, {
              ok: false,
              status: 409,
              conflict: true,
              error: 'Conversation mismatch: message belongs to another AGY window',
              threadId: msgThread.id,
              messageId: msg.id,
              expectedAgyConversationId: boundConvId,
              actualAgyConversationId: expectedAgyConvId,
            });
            return;
          }
        }
      }
      let thread = null;
      let relayThreadId = body.incrementAutoRelayThreadId;
      if (relayThreadId === true) {
        const first = store.state.messages.find((message) => message.id === body.messageIds[0]);
        relayThreadId = first?.threadId || '';
      }
      if (relayThreadId && !store.findThread({ threadId: relayThreadId })) {
        json(res, 404, { ok: false, error: 'Thread not found for auto relay' });
        return;
      }
      const acked = store.ackMessages(body.messageIds, body.deliveryState || 'acknowledged', { persist: false });
      if (relayThreadId) {
        thread = store.incrementAutoRelay(relayThreadId, { persist: false });
      }
      if (acked.length || thread) store.save();
      json(res, 200, { ok: true, acked, thread });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/tasks/dispatch-agy') {
      const body = await readBody(req);
      if (store.settings.emergencyStopped) {
        json(res, 423, { ok: false, error: 'Emergency stop is active' });
        return;
      }
      if (!body.project || !body.title || !body.goal) {
        json(res, 400, { ok: false, error: 'project, title and goal are required' });
        return;
      }
      const ownedPaths = Array.isArray(body.ownedPaths) ? body.ownedPaths.map(String).filter(Boolean) : [];
      const guard = evaluateWebSmallTaskGuard({
        from: 'web', to: 'agy', kind: 'task_dispatch', title: body.title,
        body: body.goal, payload: body, ownedPaths,
      });
      if (guard.blocked) {
        json(res, 400, {
          ok: false, blocked: true, code: guard.code, category: guard.category,
          error: guard.reason, reason: guard.reason,
        });
        return;
      }
      const requestedMode = ['auto', 'linked_window', 'dedicated_session'].includes(body.mode) ? body.mode : 'auto';
      let existing = store.findThread({ threadId: body.threadId, webChatPath: body.webChatPath });
      const resolvedMode = requestedMode === 'auto'
        ? (existing?.agyConversationId ? 'linked_window' : 'dedicated_session')
        : requestedMode;
      const autoWebChatPath = !body.webChatPath && !existing?.webChatPath && resolvedMode === 'dedicated_session'
        ? pickUnboundWebChatPath()
        : '';
      const resolvedWebChatPath = body.webChatPath || existing?.webChatPath || autoWebChatPath;
      if (ownedPaths.length) {
        const check = store.checkLeases({ owner: 'agy', threadId: existing?.id, paths: ownedPaths, projectRoot: body.projectRoot });
        if (!check.ok) {
          json(res, 409, { ok: false, error: 'Soft lease conflict', conflicts: check.conflicts });
          return;
        }
      }
      const threadResult = store.upsertThread({
        threadId: existing?.id || body.threadId,
        project: body.project,
        projectRoot: body.projectRoot,
        title: existing?.title || body.title,
        webChatPath: resolvedWebChatPath,
        agyMode: resolvedMode,
      });
      const thread = threadResult.thread;
      if (ownedPaths.length) {
        const claim = store.claimLeases({ owner: 'agy', threadId: thread.id, paths: ownedPaths, projectRoot: body.projectRoot });
        if (!claim.ok) {
          json(res, 409, { ok: false, error: 'Soft lease conflict', conflicts: claim.conflicts });
          return;
        }
      }
      const routing = store.getRouting();
      store.recordAgyTaskBurn(Date.now(), false);
      const adaptiveModel = ['web_heavy', 'conserve'].includes(routing.mode)
        ? (routing.recommendedAgyModel || 'flash')
        : (store.settings.defaultAgyModel || 'pro');
      const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
      const explicitModel = requestedModel && requestedModel.toLowerCase() !== 'auto' ? requestedModel : '';
      const linkedModel = (existing && typeof existing.model === 'string' && existing.model.trim())
        || (thread && typeof thread.model === 'string' && thread.model.trim())
        || store.settings.defaultAgyModel
        || 'pro';
      const model = explicitModel || (resolvedMode === 'linked_window' ? linkedModel : adaptiveModel);
      const task = store.createTask({
        threadId: thread.id,
        project: body.project,
        projectRoot: body.projectRoot,
        title: body.title,
        goal: body.goal,
        mode: resolvedMode,
        model,
        ownedPaths,
        constraints: body.constraints,
        acceptance: body.acceptance,
      });
      let lsResult = { ok: false, error: 'linked window mode' };
      let windowResult = { ok: false, skipped: true, reason: 'linked_window' };
      let pending = true;
      if (resolvedMode === 'dedicated_session') {
        lsResult = await agyClient.createConversation({
          title: body.title,
          model,
          tags: ['gemini-web-workflow', thread.id],
          prompt: buildAgyPrompt({ task, thread, routing }),
          ...(body.projectId ? { projectId: body.projectId } : {}),
        });
        if (lsResult.ok) {
          const conversationId = extractConversationId(lsResult.data);
          if (conversationId) {
            task.agyConversationId = conversationId;
            task.status = 'dispatched';
            thread.agyConversationId = conversationId;
            thread.linkedAt = new Date().toISOString();
            store.updateTask(task.id, { agyConversationId: conversationId, status: 'dispatched' });
            store.save();
            upsertAgyPresence(conversationId, body.title, body.project, Date.now(), {
              runState: lsResult.data?.conversation?.state?.runState || 'RUN_STATE_RUNNING',
              source: 'dedicated_session',
            });
            pending = false;
            if (body.openWindow === false) {
              windowResult = { ok: false, skipped: true, reason: 'disabled_by_caller' };
            } else {
              const resolvedLsProjectId = String(lsResult.data?.conversation?.metadata?.projectId || body.projectId || 'outside-of-project');
              try {
                windowResult = await openAgyWindow(conversationId, {
                  projectId: resolvedLsProjectId,
                  openWorkflowPanel: body.openWorkflowPanel !== false,
                });
              } catch (error) {
                windowResult = { ok: false, reason: error instanceof Error ? error.message : String(error) };
              }
            }
          } else {
            windowResult = { ok: false, skipped: true, reason: 'missing_conversation_id' };
          }
        } else {
          windowResult = { ok: false, skipped: true, reason: 'create_conversation_failed' };
          task.status = 'pending_inbox';
          task.dispatchError = lsResult.error;
          store.updateTask(task.id, { status: 'pending_inbox', dispatchError: lsResult.error });
          if (isRateLimitText(lsResult.error)) {
            store.recordAgyRateLimit({ reason: lsResult.error });
          }
        }
      } else if (thread.agyConversationId) {
        task.status = 'dispatched';
        store.updateTask(task.id, { status: 'dispatched', agyConversationId: thread.agyConversationId });
        pending = false;
      }
      const deliveredViaDedicated = resolvedMode === 'dedicated_session' && !pending;
      const message = store.sendMessage({
        threadId: thread.id,
        from: 'web',
        to: 'agy',
        kind: 'task_dispatch',
        title: body.title,
        body: body.goal,
        unread: !deliveredViaDedicated,
        deliveryState: deliveredViaDedicated ? 'delivered' : 'pending',
        payload: { taskId: task.id, mode: resolvedMode, model, ownedPaths, constraints: body.constraints, acceptance: body.acceptance },
      });
      const contract = evaluateDispatchContract({ acceptance: body.acceptance, ownedPaths });
      const dispatchBudget = evaluateMessageBudget('task_dispatch', body.goal);
      store.event('task.dispatched', {
        taskId: task.id,
        mode: resolvedMode,
        pending,
        windowOpened: Boolean(windowResult?.ok),
        autoBoundWebChatPath: Boolean(autoWebChatPath),
        contractMissing: contract.missing,
        bodyChars: dispatchBudget.actual,
        overBudget: dispatchBudget.overBudget,
      });
      json(res, 200, {
        ok: true,
        task,
        thread,
        message,
        mode: resolvedMode,
        pending,
        routing: {
          mode: routing.mode,
          label: routing.label,
          recommendedAgyModel: routing.recommendedAgyModel,
        },
        autoBoundWebChatPath: Boolean(autoWebChatPath),
        window: windowResult,
        contract,
        budget: dispatchBudget,
        ...(contract.warning ? { contractWarning: contract.warning } : {}),
        ...(dispatchBudget.overBudget ? { budgetWarning: dispatchBudget.warning } : {}),
        ls: lsResult.ok ? { ok: true } : { ok: false, error: lsResult.error },
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/tasks/complete') {
      const body = await readBody(req);
      if (store.settings.emergencyStopped) {
        json(res, 423, { ok: false, error: 'Emergency stop is active' });
        return;
      }
      if (!body.threadId || !body.summary) {
        json(res, 400, { ok: false, error: 'threadId and summary are required' });
        return;
      }
      const result = store.completeTask({
        threadId: body.threadId,
        taskId: body.taskId,
        summary: body.summary,
        filesChanged: body.filesChanged,
        diffStat: body.diffStat,
        verification: body.verification,
        openQuestions: body.openQuestions,
        nextAction: body.nextAction,
        releaseLeases: body.releaseLeases !== false,
        needsReply: body.needsReply ?? body.needs_reply,
        closeThread: body.closeThread === true,
      });
      if (!result.ok) {
        json(res, 404, result);
        return;
      }
      json(res, 200, result);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/leases/claim') {
      const body = await readBody(req);
      if (store.settings.emergencyStopped) {
        json(res, 423, { ok: false, error: 'Emergency stop is active' });
        return;
      }
      if (!Array.isArray(body.paths) || !body.paths.length) {
        json(res, 400, { ok: false, error: 'paths must be a non-empty array' });
        return;
      }
      const owner = body.owner === 'web' ? 'web' : 'agy';
      const thread = body.threadId ? store.findThread({ threadId: body.threadId }) : null;
      const result = store.claimLeases({
        owner,
        threadId: body.threadId,
        paths: body.paths,
        ttlMinutes: body.ttlMinutes,
        excludeOwner: null,
        projectRoot: body.projectRoot || thread?.projectRoot || '',
      });
      json(res, result.ok ? 200 : 409, result);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/leases/check') {
      const body = await readBody(req);
      const thread = body.threadId ? store.findThread({ threadId: body.threadId }) : null;
      const result = store.checkLeases({
        owner: body.owner === 'web' ? 'web' : 'agy',
        threadId: body.threadId,
        paths: body.paths,
        excludeOwner: body.excludeOwner,
        projectRoot: body.projectRoot || thread?.projectRoot || '',
      });
      json(res, 200, result);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/leases/release') {
      const body = await readBody(req);
      const thread = body.threadId ? store.findThread({ threadId: body.threadId }) : null;
      const result = store.releaseLeases({
        ids: body.ids || body.leaseIds,
        leaseId: body.leaseId,
        threadId: body.threadId,
        owner: body.owner === 'web' ? 'web' : body.owner === 'agy' ? 'agy' : null,
        path: body.path,
        paths: body.paths,
        projectRoot: body.projectRoot || thread?.projectRoot || '',
      });
      json(res, 200, result);
      return;
    }

    json(res, 404, { ok: false, error: 'Not found' });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      const status = Number(error?.status) || 500;
      const payload = { ok: false, error: String(error?.message || error) };
      if (status === 409 && error?.conflict) Object.assign(payload, { status, ...error.conflict });
      json(res, status, payload);
    });
  });
  server.store = store;
  server.token = token;
  server.hubVersion = VERSION;
  server.bridgeStatus = bridgeStatus;
  return server;
}

export function writeRuntime(dataDir, details) {
  const target = join(dataDir, 'hub-runtime.json');
  atomicWriteFile(target, `${JSON.stringify(details, null, 2)}\n`);
  return target;
}

export async function startHubServer(options = {}) {
  const server = createHubServer(options);
  const dataDir = resolveDataDir(options.dataDir);
  const host = options.host || '127.0.0.1';
  const port = options.port ?? Number(process.env.GEMINI_WEB_WORKFLOW_PORT || 47665);
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolvePromise);
  });
  const address = server.address();
  const runtime = {
    host,
    port: address.port,
    token: server.token,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  };
  writeRuntime(dataDir, runtime);
  server.runtime = runtime;
  server.removeRuntime = () => {
    try {
      const current = JSON.parse(readFileSync(join(dataDir, 'hub-runtime.json'), 'utf-8'));
      if (current.token === runtime.token && current.pid === process.pid) {
        writeRuntime(dataDir, { host: runtime.host, port: runtime.port, token: runtime.token });
      }
    } catch {
      // best effort
    }
  };
  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const host = process.env.GEMINI_WEB_WORKFLOW_HOST || '127.0.0.1';
  const port = Number(process.env.GEMINI_WEB_WORKFLOW_PORT || 47665);
  startHubServer({ host, port, dataDir: process.env.GEMINI_WEB_WORKFLOW_DATA_DIR })
    .then((server) => {
      console.error(`[gemini-web-workflow] hub listening on http://${host}:${server.runtime.port}`);
      const shutdown = () => {
        server.removeRuntime();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 500).unref();
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((error) => {
      console.error(`[gemini-web-workflow] hub failed: ${error?.message || error}`);
      process.exit(1);
    });
}

export default createHubServer;
