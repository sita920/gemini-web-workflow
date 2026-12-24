import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, appendFileSync, statSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_MESSAGE_BODY_CHARS,
  DEFAULT_WEB_SCOPE,
  DEFAULT_AGY_SCOPE,
  DEFAULT_ROLE_CHARTER,
  CHARTER_HASH,
  evaluateMessageBudget,
  inferNeedsReply,
  buildRoleBrief,
  renderReceipt,
  buildRelayPolicy,
} from './protocol.mjs';
import {
  readAgyMonitorSnapshot,
  pruneBurnTimestamps,
  evaluateRouting,
  computeWebMountHash,
  defaultDualQuota,
  ensureDualQuota,
  recordQuotaBurn,
  applyAgySnapshotCost,
} from './quota.mjs';

export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_DATA_DIR = join(PLUGIN_ROOT, '.data');
export const DEFAULT_BRIDGE_MEMORY_DIR = join(
  process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '', 'AppData', 'Local'),
  'GeminiBridge',
  'memory',
);

export const DEFAULT_SETTINGS = Object.freeze({
  autoRelayEnabled: false,
  autoRelayMaxTurns: 6,
  autoRelayCooldownSec: 15,
  autoWakeAgyPane: true,
  defaultAgyModel: 'pro',
  leaseTtlMinutes: 30,
  syncBridgeMemory: true,
  emergencyStopped: false,
});

let atomicCounter = 0;
export function atomicWriteFile(targetPath, content) {
  const target = resolve(targetPath);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.${atomicCounter++}.tmp`;
  writeFileSync(tmp, content, 'utf-8');
  let lastError;
  for (let attempt = 0; attempt <= 6; attempt += 1) {
    try {
      renameSync(tmp, target);
      return target;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EBUSY'].includes(error?.code) || attempt === 6) break;
      const until = Date.now() + 15 * (attempt + 1);
      while (Date.now() < until) { /* short synchronous backoff */ }
    }
  }
  try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
  throw lastError;
}

export function resolveDataDir(explicit) {
  return resolve(explicit || process.env.GEMINI_WEB_WORKFLOW_DATA_DIR || DEFAULT_DATA_DIR);
}

function nowIso() {
  return new Date().toISOString();
}

function freshState() {
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS },
    threads: [],
    messages: [],
    tasks: [],
    leases: [],
    rollovers: [],
    lsRegistration: null,
    quota: {
      ...defaultDualQuota(),
      agyRateLimitedUntil: null,
      agyRateLimitReason: '',
      webBurnTimestamps: [],
    },
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * Normalize a path for soft-lease comparison. This is intentionally lexical:
 * leases must not fail because an overlapping path does not exist yet.
 */
export function normalizePath(input) {
  if (typeof input !== 'string') return '';
  let value = input.trim().replace(/\\/g, '/');
  if (!value) return '';
  while (value.startsWith('./')) value = value.slice(2);
  const drive = /^([a-zA-Z]):/.exec(value);
  const prefix = drive ? `${drive[1].toLowerCase()}:` : value.startsWith('/') ? '/' : '';
  if (drive) value = value.slice(2);
  const parts = [];
  for (const part of value.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length) parts.pop();
      continue;
    }
    parts.push(part);
  }
  const joined = parts.join('/');
  if (!prefix) return joined.toLowerCase();
  if (prefix === '/') return `/${joined}`.replace(/\/+$/, '').toLowerCase();
  return `${prefix}/${joined}`.replace(/\/+$/, '').toLowerCase();
}

/**
 * Normalize a Gemini Web chat path (or full gemini.google.com URL) for 1:1
 * binding comparison. Empty and root-only values normalize to ''.
 */
export function normalizeWebChatPath(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw) return '';
  let pathname = raw;
  if (/^https?:\/\//i.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return '';
    }
    pathname = parsed.pathname || '';
  } else {
    pathname = raw.replace(/\\/g, '/').split(/[?#]/, 1)[0] || '';
  }
  let normalized = pathname.trim().replace(/\/+$/, '');
  if (!normalized || normalized === '/') return '';
  if (!normalized.startsWith('/')) normalized = `/${normalized}`;
  return normalized;
}

export function isConcreteWebChatPath(value) {
  const normalized = normalizeWebChatPath(value).trim().toLowerCase();
  return /^\/(?:u\/\d+\/)?(?:app|gem\/[^/]+)\/[a-zA-Z0-9_-]+$/.test(normalized);
}

export function pathsOverlap(a, b) {
  const left = normalizePath(a);
  const right = normalizePath(b);
  if (!left || !right) return false;
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export function resolveLeasePath(input, projectRoot) {
  const raw = typeof input === 'string' ? input.trim() : '';
  const slash = raw.replace(/\\/g, '/');
  if (!raw || raw === '.' || raw === '..' || slash === '/' || /^[a-zA-Z]:\/?$/.test(slash)) {
    throw { status: 400, message: `Invalid or overly broad lease path: ${raw || '(empty)'}` };
  }
  const hasDrive = /^[a-zA-Z]:/.test(raw);
  const absolute = hasDrive || slash.startsWith('/');
  const target = !absolute && projectRoot ? join(String(projectRoot), raw) : raw;
  const normalized = normalizePath(target);
  if (!normalized) throw { status: 400, message: `Invalid or overly broad lease path: ${raw}` };
  return normalized;
}

export function truncateUtf8(text, maxBytes, suffix = '\n…[truncated]\n') {
  const value = String(text ?? '');
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  let buffer = Buffer.from(value, 'utf8').subarray(0, Math.max(0, maxBytes - suffixBytes));
  let out = buffer.toString('utf8');
  while (out.endsWith('\uFFFD')) out = out.slice(0, -1);
  return out + suffix;
}

function newestFirst(a, b) {
  return new Date(b.updatedAt || b.createdAt || 0).getTime() - new Date(a.updatedAt || a.createdAt || 0).getTime();
}

export function isActiveSlot(thread) {
  return String(thread?.status || 'active').toLowerCase() !== 'completed';
}

function preferredThread(matches = []) {
  if (!matches.length) return null;
  const active = matches.filter(isActiveSlot).sort(newestFirst);
  if (active.length) return active[0];
  return [...matches].sort(newestFirst)[0] || null;
}

export function cleanThreadTitle(value) {
  return String(value ?? '').trim().slice(0, 80);
}

export function threadDisplayName(thread) {
  if (!thread) return '';
  return cleanThreadTitle(thread.title)
    || String(thread.project || '').trim()
    || String(thread.id || thread.threadId || '').slice(0, 8);
}

export function publicThread(thread) {
  if (!thread) return null;
  const title = cleanThreadTitle(thread.title);
  return {
    ...thread,
    title,
    displayName: threadDisplayName(thread),
    threadId: thread.id,
    roleAgreement: thread.roleAgreement || (thread.agyConversationId ? 'agreed' : 'pending'),
    roleBrief: buildRoleBrief(thread),
    charterHash: CHARTER_HASH,
    autoRelayCount: Number(thread.autoRelayCount) || 0,
    autoRelayLimitReached: Boolean(thread.autoRelayLimitReached),
  };
}

const COMPACT_STATUS_MAX_CHARS = 1380;
const COMPACT_STATUS_DEFAULT_BODY_CHARS = 1600;
const COMPACT_STATUS_MIN_BODY_CHARS = 1500;

function compactMaxBodyChars(value, fallback = COMPACT_STATUS_DEFAULT_BODY_CHARS) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(MAX_MESSAGE_BODY_CHARS, Math.floor(parsed)));
}

function compactStatusThread(thread) {
  if (!thread) return null;
  return {
    id: thread.id,
    threadId: thread.id,
    title: cleanThreadTitle(thread.title),
    project: thread.project,
    webChatPath: thread.webChatPath,
    agyConversationId: thread.agyConversationId,
    status: thread.status,
    updatedAt: thread.updatedAt,
  };
}

function prioritizeStatusThreads(threads = [], matchedThreadId = null) {
  const ordered = [];
  const seen = new Set();
  const push = (thread) => {
    if (!thread || !thread.id || seen.has(thread.id)) return;
    seen.add(thread.id);
    ordered.push(thread);
  };
  if (matchedThreadId) push(threads.find((thread) => thread.id === matchedThreadId));
  for (const thread of threads) push(thread);
  return ordered;
}

function compactStatusLease(lease) {
  const paths = Array.isArray(lease?.paths) ? lease.paths.map(String) : [];
  return {
    leaseId: lease?.leaseId || lease?.id || '',
    owner: lease?.owner || 'web',
    threadId: lease?.threadId || '',
    pathCount: paths.length,
    paths: paths.slice(0, 1).map((p) => (p.length > 80 ? `${p.slice(0, 79)}…` : p)),
    expiresAt: lease?.expiresAt || null,
  };
}

function compactStatusRouting(routing) {
  if (!routing || typeof routing !== 'object') return null;
  return {
    mode: routing.mode,
    label: routing.label,
    hint: routing.hint,
    recommendedAgyModel: routing.recommendedAgyModel,
    highContextWarning: routing.highContextWarning,
    webSharePct: routing.webSharePct,
    agySharePct: routing.agySharePct,
    mcpCalls3h: routing.mcpCalls3h,
    mcpEstTokens3h: routing.mcpEstTokens3h,
  };
}

function fitCompactStatus(
  status,
  maxChars = COMPACT_STATUS_MAX_CHARS,
  minBodyChars = COMPACT_STATUS_MIN_BODY_CHARS,
) {
  const size = () => JSON.stringify(status).length;
  const inboxBodyChars = (status.inbox || [])
    .reduce((sum, message) => sum + String(message?.body ?? '').length, 0);
  const budget = Math.max(maxChars, COMPACT_STATUS_MAX_CHARS + inboxBodyChars);
  if (size() <= budget) return status;
  if (Array.isArray(status.threads) && status.threads.length > 1) {
    const matched = status.matchedThreadId || null;
    status.threads = [...status.threads].sort((a, b) => {
      if (matched) {
        if (a.id === matched && b.id !== matched) return -1;
        if (b.id === matched && a.id !== matched) return 1;
      }
      return (Date.parse(b.updatedAt || 0) || 0) - (Date.parse(a.updatedAt || 0) || 0);
    });
    for (const keep of [3, 2, 1]) {
      status.threads = status.threads.slice(0, keep);
      if (size() <= budget) return status;
    }
  }
  for (const lease of status.activeLeases || []) delete lease.paths;
  if (size() <= budget) return status;
  for (const keep of [2, 1, 0]) {
    if ((status.activeLeases || []).length > keep) {
      status.activeLeases = status.activeLeases.slice(0, keep);
      if (size() <= budget) return status;
    }
  }
  if (status.routing) {
    delete status.routing.hint;
    if (size() <= budget) return status;
    delete status.routing.highContextWarning;
    if (size() <= budget) return status;
  }
  for (const key of ['settings', 'roleCharter', 'charterHash', 'lsConnected']) {
    if (key in status) {
      delete status[key];
      if (size() <= budget) return status;
    }
  }
  if (status.routing) {
    delete status.routing;
    if (size() <= budget) return status;
  }
  for (const keep of [3, 2, 1]) {
    if ((status.inbox || []).length > keep) {
      status.inbox = status.inbox.slice(-keep);
      if (size() <= budget) return status;
    }
  }
  for (const message of status.inbox || []) {
    const body = String(message?.body ?? '');
    if (body.length > minBodyChars) {
      message.body = body.slice(0, minBodyChars);
      message.truncated = true;
    }
  }
  return status;
}

function bindingConflictError(conflict) {
  const error = new Error(`Binding conflict: ${conflict.existingThreadTitle || conflict.existingThreadId} is already linked`);
  error.status = 409;
  error.conflict = conflict;
  return error;
}

export class WorkflowStore {
  constructor(options = {}) {
    this.pluginRoot = resolve(options.pluginRoot || PLUGIN_ROOT);
    this.dataDir = resolveDataDir(options.dataDir);
    this.stateFile = join(this.dataDir, 'workflow-state.json');
    this.eventsFile = join(this.dataDir, 'events.jsonl');
    this.bridgeMemoryDir = options.bridgeMemoryDir || process.env.GEMINI_WEB_WORKFLOW_BRIDGE_MEMORY_DIR || DEFAULT_BRIDGE_MEMORY_DIR;
    this.agySnapshotPath = options.agySnapshotPath || '';
    this.routingThresholds = options.routingThresholds || null;
    this.controlDbPath = options.controlDbPath || '';
    this.mcpUsage3h = options.mcpUsage3h ?? null;
    this.state = this.load();
  }

  ensureDataDir() {
    mkdirSync(this.dataDir, { recursive: true });
  }

  load() {
    this.ensureDataDir();
    if (!existsSync(this.stateFile)) return freshState();
    let raw;
    try {
      raw = readFileSync(this.stateFile, 'utf-8');
    } catch {
      return freshState();
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      try {
        renameSync(this.stateFile, join(this.dataDir, `workflow-state.corrupt.${Date.now()}.json`));
      } catch {
        // Keep the original corrupt file if the backup rename fails.
      }
      return freshState();
    }
    const base = freshState();
    let lsRegistration = parsed?.lsRegistration || null;
    if (lsRegistration && typeof lsRegistration === 'object') {
      const legacyCsrf = typeof lsRegistration.csrfToken === 'string' ? lsRegistration.csrfToken : '';
      lsRegistration = {
        lsAddress: String(lsRegistration.lsAddress || ''),
        csrfHash: String(lsRegistration.csrfHash || ''),
        hasCsrfToken: Boolean(lsRegistration.hasCsrfToken || legacyCsrf),
        hubPid: Number(lsRegistration.hubPid) || 0,
        conversationId: String(lsRegistration.conversationId || ''),
        updatedAt: lsRegistration.updatedAt || lsRegistration.registeredAt || nowIso(),
      };
    }
    return {
      ...base,
      ...(parsed && typeof parsed === 'object' ? parsed : {}),
      settings: { ...DEFAULT_SETTINGS, ...(parsed?.settings || {}) },
      threads: asArray(parsed?.threads),
      messages: asArray(parsed?.messages),
      tasks: asArray(parsed?.tasks),
      leases: asArray(parsed?.leases),
      rollovers: asArray(parsed?.rollovers)
        .filter((item) => item && typeof item === 'object' && item.id && item.threadId && item.token)
        .map((item) => ({
          id: String(item.id),
          threadId: String(item.threadId),
          fromWebChatPath: normalizeWebChatPath(item.fromWebChatPath),
          handoffBrief: String(item.handoffBrief || '').slice(0, 1200),
          token: String(item.token),
          initiatedBy: item.initiatedBy === 'web_ui' ? 'web_ui' : 'web_ai',
          status: String(item.status || 'pending_navigate'),
          sentAt: item.sentAt || null,
          createdAt: item.createdAt || nowIso(),
          expiresAt: item.expiresAt || nowIso(),
        })),
      lsRegistration,
      quota: ensureDualQuota({
        ...(parsed?.quota && typeof parsed.quota === 'object' ? parsed.quota : {}),
        agyRateLimitedUntil: parsed?.quota?.agyRateLimitedUntil || null,
        agyRateLimitReason: String(parsed?.quota?.agyRateLimitReason || ''),
        webBurnTimestamps: pruneBurnTimestamps(parsed?.quota?.webBurnTimestamps),
      }),
    };
  }

  pruneState() {
    if (this.state.threads.length > 50) {
      const primary = this.state.threads.filter((item) => item.status === 'active').sort(newestFirst).slice(0, 50);
      const keep = new Set(primary.map((item) => item.id));
      if (keep.size < 50) {
        for (const item of this.state.threads.filter((item) => item.status !== 'active').sort(newestFirst)) {
          if (keep.size >= 50) break;
          keep.add(item.id);
        }
      }
      this.state.threads = this.state.threads.filter((item) => keep.has(item.id));
    }
    if (this.state.messages.length > 200) {
      const keep = new Set(this.state.messages.filter((item) => item.unread).sort(newestFirst).slice(0, 200).map((item) => item.id));
      for (const item of this.state.messages.filter((item) => !item.unread).sort(newestFirst)) {
        if (keep.size >= 200) break;
        keep.add(item.id);
      }
      this.state.messages = this.state.messages.filter((item) => keep.has(item.id));
    }
    if (this.state.tasks.length > 100) {
      const keep = new Set(this.state.tasks.filter((item) => item.status !== 'completed').sort(newestFirst).slice(0, 100).map((item) => item.id));
      for (const item of this.state.tasks.filter((item) => item.status === 'completed').sort(newestFirst)) {
        if (keep.size >= 100) break;
        keep.add(item.id);
      }
      this.state.tasks = this.state.tasks.filter((item) => keep.has(item.id));
    }
  }

  rotateEventsIfNeeded() {
    try {
      if (!existsSync(this.eventsFile) || statSync(this.eventsFile).size <= 1048576) return;
      const lines = readFileSync(this.eventsFile, 'utf-8').split(/\r?\n/).filter(Boolean);
      atomicWriteFile(this.eventsFile, `${lines.slice(-500).join('\n')}\n`);
    } catch {
      // Audit rotation must never break the workflow.
    }
  }

  save() {
    this.ensureDataDir();
    this.state.updatedAt = nowIso();
    this.pruneState();
    atomicWriteFile(this.stateFile, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  event(type, data = {}) {
    try {
      this.ensureDataDir();
      appendFileSync(this.eventsFile, `${JSON.stringify({ at: nowIso(), type, ...data })}\n`, 'utf-8');
      this.rotateEventsIfNeeded();
    } catch {
      // Audit logging must never break the workflow.
    }
  }

  get settings() {
    return this.state.settings;
  }

  updateSettings(patch = {}) {
    const next = { ...this.state.settings };
    const bounds = {
      autoRelayMaxTurns: [1, 20],
      autoRelayCooldownSec: [5, 120],
      leaseTtlMinutes: [5, 180],
    };
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (!(key in patch)) continue;
      const fallback = DEFAULT_SETTINGS[key];
      if (typeof fallback === 'boolean') next[key] = Boolean(patch[key]);
      else if (key in bounds) {
        const value = Number(patch[key]);
        if (Number.isFinite(value)) next[key] = Math.min(bounds[key][1], Math.max(bounds[key][0], Math.round(value)));
      } else if (key === 'defaultAgyModel') {
        const model = String(patch[key] || '').trim();
        next[key] = ['pro', 'flash', 'flash_lite', 'inherit'].includes(model) ? model : 'pro';
      } else if (typeof patch[key] === 'string' && patch[key].trim()) {
        next[key] = patch[key].trim();
      }
    }
    const turnedOn = !this.state.settings.autoRelayEnabled && next.autoRelayEnabled;
    this.state.settings = next;
    if (turnedOn) this.resetAutoRelay();
    this.save();
    this.event('settings.updated', { settings: next });
    return next;
  }

  resetAutoRelay(threadId = '') {
    const matches = threadId
      ? this.state.threads.filter((thread) => thread.id === threadId)
      : this.state.threads.filter((thread) => Number(thread.autoRelayCount) > 0 || thread.autoRelayLimitReached);
    for (const thread of matches) {
      thread.autoRelayCount = 0;
      thread.autoRelayLimitReached = false;
      thread.lastAutoRelayAt = null;
      thread.updatedAt = nowIso();
    }
    if (matches.length) this.save();
    return { ok: true, reset: matches.length };
  }

  setEmergencyStop(stopped) {
    this.state.settings.emergencyStopped = Boolean(stopped);
    this.save();
    this.event('emergency.stop', { stopped: this.state.settings.emergencyStopped });
    return this.state.settings.emergencyStopped;
  }

  getLsRegistration() {
    return this.state.lsRegistration;
  }

  registerLs({ lsAddress, csrfHash, hubPid, conversationId }) {
    const address = String(lsAddress || '').trim().replace(/\/+$/, '');
    const hash = String(csrfHash || '');
    this.state.lsRegistration = {
      lsAddress: /^https?:\/\//i.test(address) ? address : `http://${address}`,
      csrfHash: hash,
      hasCsrfToken: Boolean(hash),
      hubPid: Number(hubPid) || 0,
      conversationId: String(conversationId || ''),
      updatedAt: nowIso(),
    };
    this.save();
    this.event('agy.ls_registered', { lsAddress: this.state.lsRegistration.lsAddress, hasCsrfToken: Boolean(hash) });
    return this.state.lsRegistration;
  }

  findThread({ threadId, webChatPath, agyConversationId, activeOnly = false } = {}) {
    const list = this.state.threads;
    if (threadId) {
      const found = list.find((thread) => thread.id === threadId);
      if (found) return found;
    }
    const normalizedWeb = normalizeWebChatPath(webChatPath);
    const matches = [];
    if (normalizedWeb) {
      matches.push(...list.filter((thread) => Boolean(thread.webChatPath)
        && normalizeWebChatPath(thread.webChatPath) === normalizedWeb));
    }
    if (agyConversationId) {
      matches.push(...list.filter((thread) => thread.agyConversationId === agyConversationId));
    }
    const unique = [...new Set(matches)];
    return preferredThread(activeOnly ? unique.filter(isActiveSlot) : unique);
  }

  findBindingConflict({ threadId = '', agyConversationId = '', webChatPath = '' } = {}) {
    const id = String(threadId || '').trim();
    const conversationId = String(agyConversationId || '').trim();
    const normalizedWeb = normalizeWebChatPath(webChatPath);
    const agyThread = conversationId
      ? this.state.threads.find((thread) => (thread.id || thread.threadId) !== id
        && isActiveSlot(thread)
        && String(thread.agyConversationId || '') === conversationId)
      : null;
    const webThread = normalizedWeb
      ? this.state.threads.find((thread) => (thread.id || thread.threadId) !== id
        && isActiveSlot(thread)
        && Boolean(thread.webChatPath)
        && normalizeWebChatPath(thread.webChatPath) === normalizedWeb)
      : null;
    if (!agyThread && !webThread) return null;
    const conflictSide = agyThread && webThread ? 'both' : agyThread ? 'agy' : 'web';
    const existing = agyThread || webThread;
    return {
      conflict: true,
      conflictSide,
      existingThreadId: existing.id || existing.threadId,
      existingThreadTitle: threadDisplayName(existing),
      ...(agyThread ? { existingAgyThreadId: agyThread.id || agyThread.threadId } : {}),
      ...(webThread ? { existingWebThreadId: webThread.id || webThread.threadId } : {}),
    };
  }

  renameThread({ threadId = '', title = '', project = '' } = {}) {
    const id = String(threadId || '').trim();
    const thread = this.state.threads.find((item) => item.id === id);
    if (!thread) throw { status: 404, message: 'Thread not found' };
    const cleanTitle = cleanThreadTitle(title);
    if (!cleanTitle) throw { status: 400, message: 'title must be 1..80 characters' };
    thread.title = cleanTitle;
    const cleanProject = typeof project === 'string' ? project.trim() : '';
    if (cleanProject) thread.project = cleanProject;
    thread.updatedAt = nowIso();
    this.save();
    this.event('thread_renamed', { threadId: id, title: cleanTitle, project: thread.project || '' });
    return publicThread(thread);
  }

  deleteThread({ threadId = '' } = {}) {
    const id = String(threadId || '').trim();
    const thread = this.state.threads.find((item) => item.id === id);
    if (!thread) throw { status: 404, message: 'Thread not found' };
    const beforeMessages = this.state.messages.length;
    const beforeLeases = this.state.leases.length;
    this.state.threads = this.state.threads.filter((item) => item.id !== id);
    this.state.messages = this.state.messages.filter((message) => message.threadId !== id);
    this.state.leases = this.state.leases.filter((lease) => lease.threadId !== id);
    const removedMessages = beforeMessages - this.state.messages.length;
    const releasedLeases = beforeLeases - this.state.leases.length;
    this.save();
    this.event('thread_deleted', { threadId: id, removedMessages, releasedLeases });
    return { ok: true, deletedThreadId: id, removedMessages, releasedLeases };
  }

  createThread(input = {}) {
    const at = nowIso();
    const thread = {
      id: input.threadId || randomUUID(),
      title: cleanThreadTitle(input.title),
      project: String(input.project || '').trim(),
      projectRoot: String(input.projectRoot || '').trim(),
      webChatPath: String(input.webChatPath || '').trim(),
      agyConversationId: String(input.agyConversationId || '').trim(),
      agyMode: String(input.agyMode || '').trim(),
      proposal: String(input.proposal || '').trim(),
      webScope: input.webScope ?? null,
      agyScope: input.agyScope ?? null,
      status: 'active',
      autoRelayCount: 0,
      lastAutoRelayAt: null,
      autoRelayLimitReached: false,
      createdAt: at,
      updatedAt: at,
      linkedAt: input.agyConversationId ? at : null,
    };
    this.state.threads.push(thread);
    return thread;
  }

  upsertThread(input = {}) {
    let thread = this.findThread({
      threadId: input.threadId,
      webChatPath: input.webChatPath,
      agyConversationId: input.agyConversationId,
      activeOnly: input.activeOnly === true,
    });
    const created = !thread;
    if (!thread) thread = this.createThread(input);
    const fields = ['project', 'projectRoot', 'webChatPath', 'agyConversationId', 'agyMode', 'proposal', 'webScope', 'agyScope'];
    for (const field of fields) {
      if (input[field] !== undefined && input[field] !== null && input[field] !== '') thread[field] = input[field];
    }
    if (input.title !== undefined && input.title !== null && cleanThreadTitle(input.title)) {
      thread.title = cleanThreadTitle(input.title);
    }
    if (input.agyConversationId && !thread.linkedAt) thread.linkedAt = nowIso();
    if (!thread.webScope) thread.webScope = DEFAULT_WEB_SCOPE;
    if (!thread.agyScope) thread.agyScope = DEFAULT_AGY_SCOPE;
    if (input.status) thread.status = input.status;
    thread.updatedAt = nowIso();
    this.save();
    if (created) this.event('thread.created', { threadId: thread.id });
    return { thread, created };
  }

  linkThread(input = {}) {
    const at = nowIso();
    const hasWebInput = input.webChatPath !== undefined && input.webChatPath !== null;
    const normalizedWeb = hasWebInput ? normalizeWebChatPath(input.webChatPath) : '';
    const createNew = input.createNew === true;
    if (input.strictConflict === true && input.force !== true) {
      const target = createNew ? null : this.findThread({
        threadId: input.threadId,
        webChatPath: hasWebInput ? normalizedWeb : undefined,
        agyConversationId: input.agyConversationId,
      });
      const conflict = this.findBindingConflict({
        threadId: createNew ? '' : String(input.threadId || target?.id || '').trim(),
        agyConversationId: input.agyConversationId,
        webChatPath: normalizedWeb,
      });
      if (conflict) throw bindingConflictError(conflict);
    }
    let thread;
    let created;
    if (createNew) {
      const createInput = { ...input };
      delete createInput.threadId;
      thread = this.createThread({
        ...createInput,
        ...(hasWebInput ? { webChatPath: normalizedWeb } : {}),
      });
      created = true;
    } else {
      const result = this.upsertThread({
        ...input,
        ...(hasWebInput ? { webChatPath: normalizedWeb } : {}),
        status: 'active',
        activeOnly: !String(input.threadId || '').trim(),
      });
      thread = result.thread;
      created = result.created;
    }
    if (!thread.webScope) thread.webScope = DEFAULT_WEB_SCOPE;
    if (!thread.agyScope) thread.agyScope = DEFAULT_AGY_SCOPE;

    const agyConversationId = String(input.agyConversationId ?? thread.agyConversationId ?? '').trim();
    if (agyConversationId) {
      thread.agyConversationId = agyConversationId;
      thread.linkedAt = at;
    }
    const targetWeb = normalizeWebChatPath(thread.webChatPath);
    for (const other of this.state.threads) {
      if (other.id === thread.id) continue;
      if (!isActiveSlot(other)) continue;
      let changed = false;
      if (agyConversationId && other.agyConversationId === agyConversationId) {
        other.agyConversationId = '';
        other.linkedAt = null;
        changed = true;
      }
      if (targetWeb && Boolean(other.webChatPath) && normalizeWebChatPath(other.webChatPath) === targetWeb) {
        other.webChatPath = '';
        changed = true;
      }
      if (changed) other.updatedAt = at;
    }
    thread.updatedAt = at;
    this.save();
    if (createNew) this.event('thread.created', { threadId: thread.id });
    this.event('thread.linked', { threadId: thread.id, agyConversationId: thread.agyConversationId });
    Object.defineProperty(thread, '_created', { value: created, enumerable: false, configurable: true });
    return thread;
  }

  bindWebChat({ threadId = '', webChatPath = '', project = '', projectRoot = '', title = '', createNew = false, strictConflict = false, force = false } = {}) {
    const rawPath = typeof webChatPath === 'string' ? webChatPath.trim() : '';
    if (/^https?:\/\//i.test(rawPath)) {
      let parsed;
      try {
        parsed = new URL(rawPath);
      } catch {
        throw { status: 400, message: 'Valid Gemini webChatPath (e.g. /app/...) is required' };
      }
      if (parsed.hostname.toLowerCase().replace(/\.$/, '') !== 'gemini.google.com') {
        throw { status: 400, message: 'Gemini Web chat URL must use the gemini.google.com host' };
      }
    }
    const normPath = normalizeWebChatPath(rawPath);
    if (!normPath || normPath === '/') {
      throw { status: 400, message: 'Valid Gemini webChatPath (e.g. /app/...) is required' };
    }
    const at = nowIso();
    const id = String(threadId || '').trim();
    let thread = null;
    if (id && !createNew) {
      thread = this.state.threads.find((item) => item.id === id) || null;
      if (!thread) throw { status: 404, message: 'Thread not found' };
    } else if (!createNew) {
      thread = preferredThread(this.state.threads.filter((item) => isActiveSlot(item)
        && Boolean(item.webChatPath)
        && normalizeWebChatPath(item.webChatPath) === normPath));
    }

    if (strictConflict && !force) {
      const conflict = this.findBindingConflict({
        threadId: createNew ? '' : String(id || thread?.id || '').trim(),
        webChatPath: normPath,
      });
      if (conflict) throw bindingConflictError(conflict);
    }

    const applyExclusivity = () => {
      for (const other of this.state.threads) {
        if (other === thread) continue;
        if (!isActiveSlot(other)) continue;
        if (Boolean(other.webChatPath) && normalizeWebChatPath(other.webChatPath) === normPath) {
          other.webChatPath = '';
          other.updatedAt = at;
        }
      }
    };

    if (thread) {
      applyExclusivity();
      thread.webChatPath = normPath;
      thread.status = 'active';
      if (cleanThreadTitle(title)) thread.title = cleanThreadTitle(title);
      if (project && !thread.project) thread.project = String(project).trim();
      if (projectRoot && !thread.projectRoot) thread.projectRoot = String(projectRoot).trim();
      thread.updatedAt = at;
      this.save();
      this.event('thread.web_bound', { threadId: thread.id, webChatPath: normPath, created: false });
      return { thread, created: false };
    }

    applyExclusivity();
    thread = this.createThread({
      title,
      project: project || 'gemini-web',
      projectRoot,
      webChatPath: normPath,
    });
    if (!thread.webScope) thread.webScope = DEFAULT_WEB_SCOPE;
    if (!thread.agyScope) thread.agyScope = DEFAULT_AGY_SCOPE;
    thread.updatedAt = at;
    this.save();
    this.event('thread.web_bound', { threadId: thread.id, webChatPath: normPath, created: true });
    return { thread, created: true };
  }

  unlinkThread({ threadId = '', target = 'both' } = {}) {
    const id = String(threadId || '').trim();
    if (!id) throw { status: 400, message: 'threadId is required' };
    const unlinkTarget = String(target || 'both').trim().toLowerCase() || 'both';
    if (!['agy', 'web', 'both'].includes(unlinkTarget)) {
      throw { status: 400, message: "target must be 'agy', 'web', or 'both'" };
    }
    const thread = this.state.threads.find((item) => item.id === id);
    if (!thread) throw { status: 404, message: 'Thread not found' };
    if (unlinkTarget === 'agy' || unlinkTarget === 'both') {
      thread.agyConversationId = '';
      thread.linkedAt = null;
    }
    if (unlinkTarget === 'web' || unlinkTarget === 'both') {
      thread.webChatPath = '';
    }
    thread.updatedAt = nowIso();
    this.save();
    this.event('thread.unlinked', { threadId: thread.id, target: unlinkTarget });
    return { thread, unlinked: unlinkTarget };
  }

  getThreads(filters = {}) {
    const webFilterRaw = typeof filters.webChatPath === 'string' ? filters.webChatPath.trim() : '';
    const hasWebFilter = webFilterRaw !== '';
    const normalizedWeb = hasWebFilter ? normalizeWebChatPath(webFilterRaw) : '';
    const matches = this.state.threads
      .filter((thread) => !filters.threadId || thread.id === filters.threadId)
      .filter((thread) => !hasWebFilter || (Boolean(thread.webChatPath)
        && normalizeWebChatPath(thread.webChatPath) === normalizedWeb))
      .filter((thread) => !filters.agyConversationId || thread.agyConversationId === filters.agyConversationId);
    matches.sort((left, right) => {
      const activeDiff = Number(isActiveSlot(right)) - Number(isActiveSlot(left));
      return activeDiff || newestFirst(left, right);
    });
    return matches.map(publicThread);
  }

  sendMessage(input = {}) {
    const body = String(input.body || '');
    if (body.length > MAX_MESSAGE_BODY_CHARS) throw { status: 400, message: `Message body exceeds ${MAX_MESSAGE_BODY_CHARS} characters` };
    const threadId = String(input.threadId || '');
    const from = input.from === 'agy' ? 'agy' : 'web';
    const to = input.to === 'web' ? 'web' : 'agy';
    const kind = String(input.kind || 'note');
    const title = String(input.title || '');
    const dedupeKey = typeof input.dedupeKey === 'string' ? input.dedupeKey.trim().slice(0, 128) : '';
    const now = Date.now();
    for (let index = this.state.messages.length - 1; index >= 0; index -= 1) {
      const existing = this.state.messages[index];
      if (existing.threadId !== threadId || existing.from !== from || existing.to !== to) continue;
      if (dedupeKey && existing.dedupeKey === dedupeKey) {
        return Object.assign(clone(existing), { deduplicated: true });
      }
      if (!dedupeKey) {
        const ageMs = now - Date.parse(existing.createdAt || '');
        if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= 5000
          && existing.kind === kind && existing.title === title && existing.body === body) {
          return Object.assign(clone(existing), { deduplicated: true });
        }
      }
    }
    const message = {
      id: input.messageId || randomUUID(),
      threadId,
      from,
      to,
      kind,
      title,
      body,
      payload: input.payload ?? null,
      needsReply: inferNeedsReply(kind, input.needsReply),
      ownedPaths: Array.isArray(input.ownedPaths) ? input.ownedPaths.map(String) : [],
      ...(dedupeKey ? { dedupeKey } : {}),
      unread: input.unread !== false,
      deliveryState: input.deliveryState || 'pending',
      createdAt: nowIso(),
      ackAt: null,
    };
    this.state.messages.push(message);
    const thread = this.state.threads.find((item) => item.id === message.threadId);
    if (thread) {
      thread.updatedAt = nowIso();
      if (message.from === 'web') {
        thread.autoRelayCount = 0;
        thread.autoRelayLimitReached = false;
        thread.lastAutoRelayAt = null;
      }
    }
    if (message.from === 'web') {
      this.recordWebActivity(now, false);
      this.recordWebBurn(now, false);
    }
    if (message.from === 'agy') this.recordAgyTaskBurn(now, false);
    const budget = evaluateMessageBudget(kind, body);
    this.save();
    this.event('message.sent', {
      messageId: message.id,
      threadId: message.threadId,
      from: message.from,
      to: message.to,
      kind: message.kind,
      bodyChars: budget.actual,
      overBudget: budget.overBudget,
    });
    return message;
  }

  getInboxPage({ to = 'agy', threadId, webChatPath, agyConversationId, unreadOnly = false, afterId = '', limit = 0 } = {}) {
    let threadIds = null;
    const hasWebFilter = typeof webChatPath === 'string' && webChatPath.trim() !== '';
    if (threadId) {
      threadIds = new Set(this.getThreads({ threadId, webChatPath, agyConversationId }).map((thread) => thread.id));
    } else if (hasWebFilter || agyConversationId) {
      const matches = this.getThreads({ webChatPath, agyConversationId });
      const selected = matches[0] || null;
      threadIds = new Set(selected ? [selected.id] : []);
    }
    let filtered = this.state.messages
      .filter((message) => message.to === to)
      .filter((message) => !threadIds || threadIds.has(message.threadId));
    const cursor = typeof afterId === 'string' ? afterId.trim() : '';
    if (cursor) {
      const cursorIndex = filtered.findIndex((message) => message.id === cursor);
      if (cursorIndex >= 0) filtered = filtered.slice(cursorIndex + 1);
    }
    if (unreadOnly) filtered = filtered.filter((message) => message.unread);
    const total = filtered.length;
    const sliced = limit > 0 ? filtered.slice(-limit) : filtered;
    return { messages: sliced.map(clone), total };
  }

  getInbox(options = {}) {
    return this.getInboxPage(options).messages;
  }

  ackMessages(messageIds, deliveryState = 'acknowledged', { persist = true } = {}) {
    const ids = new Set(asArray(messageIds).map(String));
    const acked = [];
    for (const message of this.state.messages) {
      if (!ids.has(message.id)) continue;
      if (message.unread === false && message.deliveryState === deliveryState) continue;
      message.unread = false;
      message.deliveryState = deliveryState;
      message.ackAt = nowIso();
      acked.push(message.id);
    }
    if (acked.length) {
      if (persist) this.save();
      this.event('message.acked', { messageIds: acked });
    }
    return acked;
  }

  incrementAutoRelay(threadId, { persist = true } = {}) {
    const thread = this.state.threads.find((item) => item.id === threadId);
    if (!thread) return null;
    const max = Math.max(1, Number(this.state.settings.autoRelayMaxTurns) || 6);
    thread.autoRelayCount = (Number(thread.autoRelayCount) || 0) + 1;
    thread.lastAutoRelayAt = nowIso();
    thread.autoRelayLimitReached = thread.autoRelayCount >= max;
    thread.updatedAt = nowIso();
    if (persist) this.save();
    this.event('thread.auto_relay', { threadId, count: thread.autoRelayCount, limitReached: thread.autoRelayLimitReached });
    return publicThread(thread);
  }

  pruneLeases() {
    const at = Date.now();
    const before = this.state.leases.length;
    this.state.leases = this.state.leases.filter((lease) => new Date(lease.expiresAt).getTime() > at);
    if (this.state.leases.length !== before) this.save();
  }

  activeLeases() {
    this.pruneLeases();
    return this.state.leases.map((lease) => ({ ...clone(lease), leaseId: lease.id }));
  }

  checkLeases({ owner = 'agy', paths = [], excludeOwner = null, threadId = null, projectRoot = '' } = {}) {
    this.pruneLeases();
    const thread = threadId ? this.state.threads.find((item) => item.id === threadId) : null;
    const root = projectRoot || thread?.projectRoot || '';
    const wanted = asArray(paths).map((path) => resolveLeasePath(path, root));
    const conflicts = [];
    for (const lease of this.state.leases) {
      if (excludeOwner && lease.owner === excludeOwner) continue;
      if (threadId && lease.threadId === threadId && lease.owner === owner) continue;
      for (const path of asArray(lease.paths)) {
        for (const wantedPath of wanted) {
          if (pathsOverlap(path, wantedPath)) {
            conflicts.push({
              path: wantedPath,
              leasePath: path,
              owner: lease.owner,
              threadId: lease.threadId,
              expiresAt: lease.expiresAt,
            });
          }
        }
      }
    }
    return { ok: conflicts.length === 0, conflicts, normalizedPaths: wanted };
  }

  claimLeases({ owner = 'agy', threadId = '', paths = [], ttlMinutes, excludeOwner = null, projectRoot = '' } = {}) {
    const thread = threadId ? this.state.threads.find((item) => item.id === threadId) : null;
    const root = projectRoot || thread?.projectRoot || '';
    const check = this.checkLeases({ owner, paths, excludeOwner, threadId, projectRoot: root });
    if (!check.ok) return { ...check, leases: [] };
    const wanted = check.normalizedPaths;
    if (!wanted.length) return { ok: false, error: 'No paths supplied', conflicts: [], leases: [] };
    const configured = Number(ttlMinutes) || Number(this.state.settings.leaseTtlMinutes) || 30;
    const ttl = Math.min(180, Math.max(5, configured));
    const at = nowIso();
    const expiresAt = new Date(Date.now() + ttl * 60_000).toISOString();
    const lease = {
      id: randomUUID(),
      owner: owner === 'web' ? 'web' : 'agy',
      threadId: String(threadId || ''),
      paths: wanted,
      claimedAt: at,
      expiresAt,
    };
    this.state.leases.push(lease);
    if (lease.owner === 'web') {
      this.recordWebActivity(Date.now(), false);
      this.recordWebBurn(Date.now(), false);
    }
    this.save();
    this.event('lease.claimed', { leaseId: lease.id, owner: lease.owner, threadId: lease.threadId, paths: wanted });
    return { ok: true, conflicts: [], lease: { ...clone(lease), leaseId: lease.id }, leases: [{ ...clone(lease), leaseId: lease.id }] };
  }

  releaseLeases({ ids = [], leaseIds = [], leaseId = '', threadId = '', owner = null, path = '', paths = [], projectRoot = '' } = {}) {
    const wantedIds = new Set([...asArray(ids), ...asArray(leaseIds), ...(leaseId ? [leaseId] : [])].map(String));
    const root = projectRoot || (threadId ? this.findThread({ threadId })?.projectRoot : '') || '';
    const normalized = [];
    for (const value of [...asArray(paths), path]) {
      const raw = typeof value === 'string' ? value.trim() : '';
      if (!raw) continue;
      const slash = raw.replace(/\\/g, '/');
      const relative = !/^[a-zA-Z]:/.test(raw) && !slash.startsWith('/');
      const candidate = relative && root ? join(String(root), raw) : raw;
      const clean = normalizePath(candidate);
      if (clean) normalized.push(clean);
    }
    const before = this.state.leases.length;
    const released = [];
    this.state.leases = this.state.leases.filter((lease) => {
      const ownerMatch = !owner || lease.owner === owner;
      const pathMatch = !normalized.length || asArray(lease.paths).some((item) => normalized.some((wanted) => pathsOverlap(item, wanted)));
      const match = (wantedIds.size && wantedIds.has(lease.id))
        || (threadId && lease.threadId === threadId && ownerMatch && pathMatch)
        || (!threadId && !wantedIds.size && normalized.length && ownerMatch && pathMatch);
      if (match) released.push(lease.id);
      return !match;
    });
    if (this.state.leases.length !== before) {
      this.save();
      this.event('lease.released', { leaseIds: released });
    }
    return { ok: true, released };
  }

  createTask(input = {}) {
    const task = {
      id: randomUUID(),
      threadId: String(input.threadId || ''),
      project: String(input.project || ''),
      projectRoot: String(input.projectRoot || ''),
      title: String(input.title || ''),
      goal: String(input.goal || ''),
      mode: String(input.mode || ''),
      model: String(input.model || ''),
      ownedPaths: asArray(input.ownedPaths).map(String),
      constraints: input.constraints ?? null,
      acceptance: input.acceptance ?? null,
      status: 'pending',
      agyConversationId: String(input.agyConversationId || ''),
      createdAt: nowIso(),
      completedAt: null,
      result: null,
    };
    this.state.tasks.push(task);
    this.save();
    this.event('task.created', { taskId: task.id, threadId: task.threadId, mode: task.mode });
    return task;
  }

  updateTask(taskId, patch = {}) {
    const task = this.state.tasks.find((item) => item.id === taskId);
    if (!task) return null;
    Object.assign(task, patch);
    this.save();
    return task;
  }

  completeTask({ threadId, taskId, summary, filesChanged, diffStat, verification, openQuestions, nextAction, releaseLeases = true, needsReply = true, closeThread = false }) {
    const thread = this.findThread({ threadId });
    if (!thread) return { ok: false, error: 'Thread not found' };
    let task = taskId ? this.state.tasks.find((item) => item.id === taskId) : null;
    if (!task) {
      task = [...this.state.tasks].reverse().find((item) => item.threadId === thread.id && item.status !== 'completed');
    }
    const completedAt = nowIso();
    if (task) {
      task.status = 'completed';
      task.completedAt = completedAt;
      task.result = { summary, filesChanged, diffStat, verification, openQuestions, nextAction };
    }
    if (closeThread === true) {
      thread.status = 'completed';
    }
    thread.updatedAt = completedAt;
    if (releaseLeases) this.releaseLeases({ threadId: thread.id, owner: 'agy' });
    const message = this.sendMessage({
      threadId: thread.id,
      from: 'agy',
      to: 'web',
      kind: 'task_report',
      title: task?.title || 'Task completed',
      body: String(summary || ''),
      needsReply,
      payload: { taskId: task?.id || null, filesChanged, diffStat, verification, openQuestions, nextAction },
    });
    const mirror = this.syncBridgeMemoryMirror({
      project: thread.project,
      threadId: thread.id,
      taskId: task?.id || null,
      summary,
      filesChanged,
      diffStat,
      verification,
      openQuestions,
      nextAction,
      completedAt,
    });
    const budget = evaluateMessageBudget('task_report', String(summary || ''));
    this.event('task.completed', { taskId: task?.id || null, threadId: thread.id, bodyChars: budget.actual, overBudget: budget.overBudget });
    return {
      ok: true,
      task,
      thread: publicThread(thread),
      message,
      mirror,
      budget,
      ...(budget.overBudget ? { budgetWarning: budget.warning } : {}),
    };
  }

  syncBridgeMemoryMirror(summaryObj) {
    if (!this.state.settings.syncBridgeMemory) return { ok: false, skipped: true, reason: 'disabled' };
    try {
      if (!existsSync(this.bridgeMemoryDir)) return { ok: false, skipped: true, reason: 'missing-bridge-memory-dir' };
      const target = join(this.bridgeMemoryDir, 'workflow_handoff_latest.md');
      const summary = String(summaryObj.summary || '(none)').slice(0, 1000);
      const diffStat = String(summaryObj.diffStat || '(no diff stat)').slice(0, 600);
      const verification = String(summaryObj.verification || '(not reported)').slice(0, 600);
      const filesChanged = Array.isArray(summaryObj.filesChanged) ? summaryObj.filesChanged.slice(0, 30) : [];
      const lines = [
        '# Workflow Handoff (latest)',
        '',
        `- Updated: ${summaryObj.completedAt || nowIso()}`,
        `- Project: ${summaryObj.project || '(unknown)'}`,
        `- Thread: ${summaryObj.threadId || ''}`,
        `- Task: ${summaryObj.taskId || ''}`,
        '',
        '## Summary',
        summary,
        '',
        '## Files / Diff',
        '```',
        diffStat,
        '```',
      ];
      if (filesChanged.length) {
        lines.push('', 'Changed files:', ...filesChanged.map((file) => `- ${String(file).slice(0, 300)}`));
      }
      lines.push('', '## Verification', verification);
      if (summaryObj.openQuestions) lines.push('', '## Open Questions', String(summaryObj.openQuestions).slice(0, 600));
      if (summaryObj.nextAction) lines.push('', '## Next Action', String(summaryObj.nextAction).slice(0, 600));
      const text = truncateUtf8(`${lines.join('\n')}\n`, 4096);
      atomicWriteFile(target, text);
      this.event('bridge.memory_synced', { target });
      return { ok: true, target, bytes: Buffer.byteLength(text, 'utf8') };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  recentMessages(limit = 50) {
    return this.state.messages.slice(-Math.max(1, limit)).map(clone);
  }

  compactThread(thread) {
    return {
      id: thread.id,
      threadId: thread.id,
      title: cleanThreadTitle(thread.title),
      displayName: threadDisplayName(thread),
      project: thread.project,
      projectRoot: thread.projectRoot,
      webChatPath: thread.webChatPath,
      agyConversationId: thread.agyConversationId,
      status: thread.status,
      roleAgreement: thread.roleAgreement || (thread.agyConversationId ? 'agreed' : 'pending'),
      roleBrief: buildRoleBrief(thread),
      charterHash: CHARTER_HASH,
      autoRelayCount: Number(thread.autoRelayCount) || 0,
      autoRelayLimitReached: Boolean(thread.autoRelayLimitReached),
      updatedAt: thread.updatedAt,
    };
  }

  recordWebActivity(now = Date.now(), persist = true) {
    this.state.quota = ensureDualQuota(this.state.quota || {});
    const list = pruneBurnTimestamps(this.state.quota.webBurnTimestamps, now);
    list.push(now);
    this.state.quota.webBurnTimestamps = pruneBurnTimestamps(list, now);
    if (persist) this.save();
  }

  recordWebBurn(now = Date.now(), persist = true) {
    this.state.quota = ensureDualQuota(this.state.quota || {});
    recordQuotaBurn(this.state.quota, 'web', '5h', Number(process.env.GWW_WEB_BURN_5H_PCT) || 1.5, now);
    recordQuotaBurn(this.state.quota, 'web', 'weekly', Number(process.env.GWW_WEB_BURN_WEEKLY_PCT) || 0.3, now);
    if (persist) this.save();
  }

  recordAgyTaskBurn(now = Date.now(), persist = true) {
    this.state.quota = ensureDualQuota(this.state.quota || {});
    if (this.state.quota.agy.source === 'agy_redux') return;
    if (this.agySnapshotFresh && this.state.quota.agy.lastSnapshotCostUsd !== null) return;
    recordQuotaBurn(this.state.quota, 'agy', '5h', Number(process.env.GWW_AGY_TASK_BURN_5H_PCT) || 1.5, now);
    recordQuotaBurn(this.state.quota, 'agy', 'weekly', Number(process.env.GWW_AGY_TASK_BURN_WEEKLY_PCT) || 0.3, now);
    if (persist) this.save();
  }

  recordAgyRateLimit({ retryAfterSec = 1800, reason = 'rate_limit', cleared = false } = {}, now = Date.now()) {
    this.state.quota = ensureDualQuota(this.state.quota || {});
    if (cleared) {
      this.state.quota.agyRateLimitedUntil = null;
      this.state.quota.agyRateLimitReason = '';
      this.state.quota.agy.rateLimitedUntil = null;
      this.state.quota.agy.pct5h = Number.isFinite(Number(this.state.quota.agy.preRateLimitPct5h))
        ? Number(this.state.quota.agy.preRateLimitPct5h)
        : 100;
      this.state.quota.agy.preRateLimitPct5h = null;
      this.state.quota.agy.calibratedAt = null;
      this.state.quota.agy.burn5h = [];
    } else {
      const sec = Math.min(7200, Math.max(60, Number(retryAfterSec) || 1800));
      const until = new Date(now + sec * 1000).toISOString();
      this.state.quota.agyRateLimitedUntil = until;
      this.state.quota.agyRateLimitReason = String(reason || 'rate_limit').slice(0, 200);
      this.state.quota.agy.rateLimitedUntil = until;
      this.state.quota.agy.preRateLimitPct5h = Number(this.state.quota.agy.pct5h);
      this.state.quota.agy.pct5h = 0;
      this.state.quota.agy.calibratedAt = nowIso();
      this.state.quota.agy.burn5h = [];
    }
    this.save();
    this.event('quota.agy_rate_limit', {
      cleared: Boolean(cleared),
      until: this.state.quota.agyRateLimitedUntil,
      reason: this.state.quota.agyRateLimitReason,
    });
    return this.getRouting(now);
  }

  getRouting(now = Date.now()) {
    this.state.quota = ensureDualQuota(this.state.quota || {});
    const snapshot = readAgyMonitorSnapshot(this.agySnapshotPath, now);
    this.agySnapshotFresh = Boolean(snapshot?.available && Number.isFinite(Number(snapshot.sessionCostUsd)));
    const before = JSON.stringify(this.state.quota.agy);
    applyAgySnapshotCost(this.state.quota, snapshot, now);
    if (JSON.stringify(this.state.quota.agy) !== before) this.save();
    const injectedUsage = typeof this.mcpUsage3h === 'function' ? this.mcpUsage3h(now) : this.mcpUsage3h;
    return evaluateRouting({
      quotaState: this.state.quota,
      snapshot,
      now,
      thresholds: this.routingThresholds,
      ...(injectedUsage !== null && injectedUsage !== undefined ? { mcpUsage3h: injectedUsage } : {}),
      ...(this.controlDbPath ? { controlDbPath: this.controlDbPath } : {}),
    });
  }

  calibrateQuota(patch = {}, now = Date.now()) {
    this.state.quota = ensureDualQuota(this.state.quota || {});
    for (const side of ['web', 'agy']) {
      const values = patch?.[side];
      if (!values || typeof values !== 'object') continue;
      const target = this.state.quota[side];
      for (const key of ['pct5h', 'pctWeekly']) {
        if (values[key] !== undefined) target[key] = Math.min(100, Math.max(0, Number(values[key])));
      }
      for (const key of ['reset5hAt', 'resetWeeklyAt']) {
        if (values[key] !== undefined) target[key] = values[key] || null;
      }
      if (values.source !== undefined && String(values.source || '').trim()) {
        target.source = String(values.source).trim();
      }
      if (side === 'agy') target.lastSnapshotCostUsd = null;
      target.calibratedAt = nowIso();
      target.burn5h = [];
      target.burnWeekly = [];
    }
    this.save();
    return this.getRouting(now);
  }

  compactStatusSnapshot(options = {}) {
    const activeLeases = this.activeLeases();
    const routing = this.getRouting();
    const to = options.to || 'agy';
    const hasWebFilter = typeof options.webChatPath === 'string' && options.webChatPath.trim() !== '';
    const explicitThreadId = String(options.threadId || options.thread_id || '').trim();
    let matchedThreadId = null;
    let isolatedThreadId = explicitThreadId || options.threadId;
    if (explicitThreadId) {
      matchedThreadId = this.state.threads.find((thread) => thread.id === explicitThreadId)?.id || null;
    } else if (to === 'web' && hasWebFilter) {
      const matches = this.getThreads({ webChatPath: options.webChatPath });
      matchedThreadId = matches[0]?.id || null;
      isolatedThreadId = matchedThreadId || '__web_path_no_match__';
    }
    const limit = Math.max(1, Math.min(50, Number(options.limit) || 5));
    const maxBodyChars = compactMaxBodyChars(options.maxBodyChars);
    const page = this.getInboxPage({
      to,
      threadId: isolatedThreadId,
      webChatPath: options.webChatPath,
      unreadOnly: true,
      limit,
    });
    const inbox = page.messages.map((message) => {
      const bodyLength = String(message.body || '').length;
      const truncated = maxBodyChars > 0 && bodyLength > maxBodyChars;
      return {
        id: message.id,
        threadId: message.threadId,
        from: message.from,
        to: message.to,
        kind: message.kind,
        title: message.title,
        body: truncated ? message.body.slice(0, maxBodyChars) : message.body,
        truncated,
        bodyLength,
        needsReply: message.needsReply,
        unread: message.unread,
        createdAt: message.createdAt,
      };
    });
    const status = {
      settings: clone(this.state.settings),
      emergencyStopped: Boolean(this.state.settings.emergencyStopped),
      hubOnline: true,
      roleCharter: DEFAULT_ROLE_CHARTER,
      charterHash: CHARTER_HASH,
      routing: compactStatusRouting(routing),
      lsConnected: Boolean(this.state.lsRegistration?.lsAddress),
      threads: prioritizeStatusThreads(
        this.state.threads.map(compactStatusThread).filter(Boolean),
        matchedThreadId,
      ),
      activeLeases: activeLeases.map(compactStatusLease),
      matchedThreadId,
      unreadCount: page.total,
      inbox,
    };
    return fitCompactStatus(
      status,
      COMPACT_STATUS_MAX_CHARS,
      Math.min(COMPACT_STATUS_MIN_BODY_CHARS, maxBodyChars),
    );
  }

  pruneRollovers(now = Date.now(), { persist = true } = {}) {
    if (!Array.isArray(this.state.rollovers)) this.state.rollovers = [];
    const before = this.state.rollovers.length;
    this.state.rollovers = this.state.rollovers.filter((rollover) => {
      const expiresAt = Date.parse(String(rollover?.expiresAt || ''));
      return Number.isFinite(expiresAt) && expiresAt > now;
    });
    if (persist && this.state.rollovers.length !== before) this.save();
    return this.state.rollovers;
  }

  startRollover({ threadId = '', fromWebChatPath = '', handoffBrief = '', ttlSeconds = 300, initiatedBy = 'web_ai' } = {}) {
    const now = Date.now();
    this.pruneRollovers(now, { persist: false });
    const thread = this.findThread({ threadId });
    if (!thread || (!thread.agyConversationId && !isActiveSlot(thread))) {
      throw { status: 404, message: 'Thread not found' };
    }
    const fromPath = normalizeWebChatPath(fromWebChatPath || thread.webChatPath);
    if (!fromPath) throw { status: 400, message: 'fromWebChatPath is required' };
    const ttl = Math.min(900, Math.max(30, Number(ttlSeconds) || 300));
    const fallbackBrief = `交接：${threadDisplayName(thread)}；项目：${thread.project || '未命名'}；原 AGY 会话：${thread.agyConversationId || '未绑定'}；请接入新 Gemini 对话并继续当前 workflow thread。`;
    const brief = String(handoffBrief || fallbackBrief).trim().slice(0, 1200) || fallbackBrief.slice(0, 1200);
    this.state.rollovers = this.state.rollovers.filter((rollover) => rollover.threadId !== thread.id);
    if (this.state.rollovers.length >= 10) this.state.rollovers = this.state.rollovers.slice(-9);
    const rollover = {
      id: randomUUID(),
      threadId: thread.id,
      fromWebChatPath: fromPath,
      handoffBrief: brief,
      token: randomBytes(8).toString('hex'),
      initiatedBy: initiatedBy === 'web_ui' ? 'web_ui' : 'web_ai',
      status: 'pending_navigate',
      sentAt: null,
      createdAt: nowIso(),
      expiresAt: new Date(now + ttl * 1000).toISOString(),
    };
    this.state.rollovers.push(rollover);
    this.save();
    this.event('rollover_started', {
      rolloverId: rollover.id,
      threadId: rollover.threadId,
      fromWebChatPath: rollover.fromWebChatPath,
      expiresAt: rollover.expiresAt,
    });
    return { rollover: clone(rollover) };
  }

  getRolloverByToken(token = '', now = Date.now()) {
    const wanted = String(token || '').trim();
    if (!wanted) {
      this.pruneRollovers(now);
      return null;
    }
    const rollovers = this.pruneRollovers(now);
    return rollovers.find((rollover) => rollover.token === wanted) || null;
  }

  markRolloverSent({ token = '' } = {}) {
    const rollover = this.getRolloverByToken(token, Date.now());
    if (!rollover) return { ok: false, status: 404, error: 'Rollover token not found or expired' };
    if (rollover.sentAt) return { ok: true, alreadySent: true, rollover: clone(rollover) };
    rollover.sentAt = nowIso();
    rollover.status = 'sending';
    this.save();
    this.event('rollover_sent', { rolloverId: rollover.id, threadId: rollover.threadId });
    return { ok: true, alreadySent: false, rollover: clone(rollover) };
  }

  cancelRollover({ token = '', threadId = '' } = {}) {
    this.pruneRollovers(Date.now(), { persist: false });
    const wantedToken = String(token || '').trim();
    const wantedThread = String(threadId || '').trim();
    const before = this.state.rollovers.length;
    this.state.rollovers = this.state.rollovers.filter((rollover) => {
      if (wantedToken && rollover.token === wantedToken) return false;
      if (wantedThread && rollover.threadId === wantedThread) return false;
      return true;
    });
    const count = before - this.state.rollovers.length;
    if (count > 0) {
      this.save();
      this.event('rollover_cancelled', { tokenUsed: Boolean(wantedToken), threadId: wantedThread, count });
    }
    return { cancelled: count > 0, count };
  }

  completeRollover({ token = '', newWebChatPath = '', newWebChatTitle = '' } = {}) {
    const now = Date.now();
    const rollover = this.getRolloverByToken(token, now);
    if (!rollover) return { ok: false, status: 404, error: 'Rollover token not found or expired' };
    const normalizedNewPath = normalizeWebChatPath(newWebChatPath);
    if (!isConcreteWebChatPath(normalizedNewPath)) {
      return { ok: false, status: 400, error: 'Invalid concrete Gemini chat path' };
    }
    if (normalizedNewPath.toLowerCase() === String(rollover.fromWebChatPath || '').toLowerCase()) {
      return { ok: false, status: 400, error: 'New chat path must differ from original path' };
    }
    const thread = this.findThread({ threadId: rollover.threadId });
    if (!thread) {
      this.state.rollovers = this.state.rollovers.filter((item) => item.token !== rollover.token);
      this.save();
      return { ok: false, status: 404, error: 'Thread not found' };
    }
    const conflict = this.state.threads.find((other) => (
      other.id !== thread.id
      && isActiveSlot(other)
      && Boolean(other.webChatPath)
      && normalizeWebChatPath(other.webChatPath).toLowerCase() === normalizedNewPath.toLowerCase()
    ));
    if (conflict) {
      return {
        ok: false,
        status: 409,
        error: 'New chat path is already bound to another active thread',
        conflict: true,
        existingThreadId: conflict.id,
        existingThreadTitle: threadDisplayName(conflict),
      };
    }
    const fromWebChatPath = rollover.fromWebChatPath;
    thread.webChatPath = normalizedNewPath;
    if (newWebChatTitle !== undefined && newWebChatTitle !== null && String(newWebChatTitle).trim()) {
      thread.webChatTitle = String(newWebChatTitle).trim().slice(0, 120);
    }
    thread.previousWebChatPath = fromWebChatPath;
    thread.rolledOverAt = nowIso();
    thread.updatedAt = nowIso();
    this.state.rollovers = this.state.rollovers.filter((item) => item.token !== rollover.token);
    this.save();
    this.event('rollover_completed', {
      rolloverId: rollover.id,
      threadId: thread.id,
      fromWebChatPath,
      newWebChatPath: normalizedNewPath,
    });
    return {
      ok: true,
      thread: publicThread(thread),
      fromWebChatPath,
      newWebChatPath: normalizedNewPath,
    };
  }

  snapshot(options = {}) {
    if (options.compactStatus) return this.compactStatusSnapshot(options);
    this.pruneRollovers(Date.now(), { persist: false });
    const rollovers = Array.isArray(this.state.rollovers) ? this.state.rollovers : [];
    const publicRollover = (rollover) => ({
      id: rollover.id,
      threadId: rollover.threadId,
      fromWebChatPath: rollover.fromWebChatPath,
      handoffBrief: rollover.handoffBrief,
      createdAt: rollover.createdAt,
      expiresAt: rollover.expiresAt,
    });
    const rolloverToken = String(options.rolloverToken || '').trim();
    const matchedRollover = rolloverToken
      ? rollovers.find((rollover) => rollover.token === rolloverToken) || null
      : null;
    const requestedWebPath = normalizeWebChatPath(options.webChatPath || '');
    const activeForPath = options.view === 'compact' && (options.to || 'agy') === 'web' && requestedWebPath
      ? rollovers.find((rollover) => (
        rollover.status === 'pending_navigate'
        && String(rollover.fromWebChatPath || '').toLowerCase() === requestedWebPath.toLowerCase()
      )) || null
      : undefined;
    const activeRolloverForPath = activeForPath === undefined
      ? undefined
      : activeForPath
        ? {
          id: activeForPath.id,
          threadId: activeForPath.threadId,
          token: activeForPath.token,
          fromWebChatPath: activeForPath.fromWebChatPath,
          handoffBrief: activeForPath.handoffBrief,
          initiatedBy: activeForPath.initiatedBy,
          status: activeForPath.status,
          expiresAt: activeForPath.expiresAt,
        }
        : null;
    const activeLeases = this.activeLeases();
    const routing = this.getRouting();
    const relayPolicy = buildRelayPolicy(routing);
    const webMountHash = computeWebMountHash(this.pluginRoot);
    const registration = this.state.lsRegistration ? {
      lsAddress: this.state.lsRegistration.lsAddress || '',
      csrfHash: this.state.lsRegistration.csrfHash || '',
      hasCsrfToken: Boolean(this.state.lsRegistration.hasCsrfToken),
      hubPid: Number(this.state.lsRegistration.hubPid) || 0,
      conversationId: this.state.lsRegistration.conversationId || '',
      updatedAt: this.state.lsRegistration.updatedAt || null,
    } : null;
    const result = {
      settings: clone(this.state.settings),
      emergencyStopped: Boolean(this.state.settings.emergencyStopped),
      hubOnline: true,
      roleCharter: DEFAULT_ROLE_CHARTER,
      charterHash: CHARTER_HASH,
      routing,
      relayPolicy,
      webMountHash,
      lsConnected: Boolean(this.state.lsRegistration?.lsAddress),
      lsRegistration: registration,
      threads: options.view === 'compact' ? this.state.threads.map((thread) => this.compactThread(thread)) : this.state.threads.map(publicThread),
      activeLeases,
      pendingRollovers: rollovers.map(publicRollover),
      pendingRolloverThreadIds: [...new Set(rollovers.map((rollover) => rollover.threadId))],
      hasPendingRollover: rollovers.length > 0,
      ...(matchedRollover ? { matchedRollover: clone(matchedRollover) } : {}),
      ...(activeRolloverForPath !== undefined ? { activeRolloverForPath } : {}),
    };
    if (options.view === 'compact') {
      const to = options.to || 'agy';
      const hasWebFilter = typeof options.webChatPath === 'string' && options.webChatPath.trim() !== '';
      const explicitThreadId = String(options.threadId || options.thread_id || '').trim();
      let matchedThreadId = null;
      let isolatedThreadId = explicitThreadId || options.threadId;
      if (explicitThreadId) {
        matchedThreadId = this.state.threads.find((thread) => thread.id === explicitThreadId)?.id || null;
      } else if (to === 'web' && hasWebFilter) {
        const matches = this.getThreads({ webChatPath: options.webChatPath });
        matchedThreadId = matches[0]?.id || null;
        // A non-matching web path must never fall back to all (or empty-path)
        // threads. The sentinel makes getInboxPage return an empty page.
        isolatedThreadId = matchedThreadId || '__web_path_no_match__';
      }
      result.matchedThreadId = matchedThreadId;
      result.threads = prioritizeStatusThreads(result.threads, matchedThreadId);
      const inboxFilter = {
        to,
        threadId: isolatedThreadId,
        webChatPath: options.webChatPath,
        unreadOnly: true,
      };
      const limit = Math.max(1, Math.min(50, Number(options.limit) || 5));
      const maxBodyChars = compactMaxBodyChars(options.maxBodyChars);
      const page = this.getInboxPage({ ...inboxFilter, limit });
      result.unreadCount = page.total;
      result.inbox = page.messages.map((message) => {
        const bodyLength = String(message.body || '').length;
        const truncated = maxBodyChars > 0 && bodyLength > maxBodyChars;
        return {
          ...message,
          body: truncated ? message.body.slice(0, maxBodyChars) : message.body,
          truncated,
          bodyLength,
          ...(inboxFilter.to === 'web' ? { renderedReceipt: renderReceipt(message) } : {}),
        };
      });
    } else if (options.verbose === true) {
      const cap = (value, limit = 1000) => String(value ?? '').slice(0, limit);
      result.recentMessages = this.recentMessages(15).map((message) => {
        const copy = clone(message);
        const body = String(copy.body ?? '');
        copy.bodyLength = body.length;
        copy.truncated = body.length > 1000;
        if (copy.truncated) copy.body = body.slice(0, 1000);
        return copy;
      });
      result.tasks = this.state.tasks.slice(-15).map((task) => {
        const copy = clone(task);
        copy.goal = cap(copy.goal);
        if (copy.result && typeof copy.result === 'object' && copy.result.summary) {
          copy.result.summary = cap(copy.result.summary);
        }
        return copy;
      });
      result.totalTasks = this.state.tasks.length;
      result.totalMessages = this.state.messages.length;
    } else {
      result.recentMessages = this.recentMessages(50);
      result.tasks = clone(this.state.tasks.slice(-30));
    }
    return result;
  }

  close() {
    try {
      const runtimePath = join(this.dataDir, 'hub-runtime.json');
      if (existsSync(runtimePath)) {
        const runtime = JSON.parse(readFileSync(runtimePath, 'utf-8'));
        if (runtime.pid === process.pid) rmSync(runtimePath, { force: true });
      }
    } catch {
      // best effort
    }
  }
}

export default WorkflowStore;
