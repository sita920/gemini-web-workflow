import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ROLE_CHARTER } from './protocol.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const DATA_DIR = resolve(process.env.GEMINI_WEB_WORKFLOW_DATA_DIR || join(PLUGIN_ROOT, '.data'));
const RUNTIME_FILE = join(DATA_DIR, 'hub-runtime.json');
const HUB_PORT = Number(process.env.GEMINI_WEB_WORKFLOW_PORT || 47665);
const RESOURCE_URI = 'ui://gemini-web-workflow/panel.html';
const SERVER_INFO = { name: 'gemini-web-workflow', version: '0.4.2' };

const FALLBACK_PANEL = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Gemini Web Workflow</title>
<style>body{font:14px/1.5 system-ui,sans-serif;background:#0c1018;color:#e9eef8;margin:0;padding:24px}
.card{max-width:680px;margin:auto;border:1px solid #2a3548;border-radius:14px;padding:20px;background:#121926}
code{background:#1c2636;padding:2px 6px;border-radius:5px}.muted{color:#9aa9bf}</style></head>
<body><div class="card"><h1>Gemini Web Workflow</h1>
<p>The panel UI has not been built yet. The Hub and MCP server are ready.</p>
<p class="muted">Build <code>ui/panel.html</code>, then reopen this panel. Runtime data: <code>${DATA_DIR}</code></p>
</div></body></html>`;

let hubReadyPromise = null;

function readRuntime() {
  try {
    if (!existsSync(RUNTIME_FILE)) return null;
    const runtime = JSON.parse(readFileSync(RUNTIME_FILE, 'utf-8'));
    if (!runtime || !runtime.port) return null;
    return runtime;
  } catch {
    return null;
  }
}

function hubUrl(runtime = readRuntime()) {
  return runtime ? `http://${runtime.host || '127.0.0.1'}:${runtime.port}` : '';
}

async function probeHub(runtime = readRuntime(), timeout = 350) {
  if (!runtime) return false;
  try {
    const response = await fetch(`${hubUrl(runtime)}/api/health`, { signal: AbortSignal.timeout(timeout) });
    return response.ok;
  } catch {
    return false;
  }
}

function spawnHub() {
  const child = spawn(process.execPath, [join(__dirname, 'hub-daemon.mjs')], {
    cwd: PLUGIN_ROOT,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      GEMINI_WEB_WORKFLOW_DATA_DIR: DATA_DIR,
      GEMINI_WEB_WORKFLOW_PORT: String(HUB_PORT),
      GEMINI_WEB_WORKFLOW_ROOT: PLUGIN_ROOT,
    },
  });
  child.unref();
}

async function ensureHub() {
  if (hubReadyPromise) return hubReadyPromise;
  hubReadyPromise = (async () => {
    const existing = readRuntime();
    if (existing && await probeHub(existing)) return existing;
    spawnHub();
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 120));
      const runtime = readRuntime();
      if (runtime && await probeHub(runtime, 250)) return runtime;
    }
    return readRuntime();
  })();
  return hubReadyPromise;
}

async function hubFetch(path, { method = 'GET', body, timeout = 4000 } = {}) {
  let runtime = readRuntime();
  if (!runtime || !(await probeHub(runtime))) runtime = await ensureHub();
  if (!runtime?.token) throw new Error('Workflow Hub is unavailable');
  const response = await fetch(`${hubUrl(runtime)}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Workflow-Token': runtime.token,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 409 && data?.conflict === true) {
      return { ok: false, status: 409, ...data, error: data.error || 'Binding conflict' };
    }
    const error = new Error(data?.error || `Hub HTTP ${response.status}`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

function pickConversationId(...sources) {
  const keys = ['conversationId', 'conversation_id', 'cascadeId', 'cascade_id', 'sessionId', 'session_id'];
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    for (const key of keys) {
      const value = source[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return null;
}

function extractRequestMeta(extra = {}, request = {}) {
  const params = asObject(request);
  const meta = asObject(params._meta);
  const paramsExtra = asObject(params.extra);
  const explicitExtra = asObject(extra);
  const conversationId = pickConversationId(explicitExtra, paramsExtra, meta, params);
  return { ...meta, ...paramsExtra, ...explicitExtra, conversationId };
}

function envConversationId() {
  return String(process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
}

async function resolveHookConversationId(fallback = '') {
  const envId = envConversationId();
  if (envId) return envId;
  const fallbackId = String(fallback || '').trim();
  if (fallbackId) return fallbackId;
  try {
    const current = await hubFetch('/api/state?view=compact');
    return String(current?.lsRegistration?.conversationId || current?.lastHookConversationId || '').trim();
  } catch {
    return '';
  }
}

async function ensureEnvLsRegistered(state) {
  if (state?.lsRegistration?.hasCsrfToken) return false;
  const address = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN || '').trim();
  if (!address || !csrfToken) return false;
  const existingHookId = String(state?.lsRegistration?.conversationId || state?.lastHookConversationId || '').trim();
  try {
    await hubFetch('/api/agy/register-ls', {
      method: 'POST',
      body: {
        lsAddress: address,
        csrfToken,
        conversationId: await resolveHookConversationId(existingHookId),
      },
    });
    return true;
  } catch {
    return false;
  }
}

function toolResult(value, { text, isError = false } = {}) {
  const structuredContent = value && typeof value === 'object' ? value : { ok: true, value };
  const summary = text || (isError
    ? `Error: ${structuredContent.error || 'request failed'}`
    : structuredContent.ok === false
      ? `Error: ${structuredContent.error || 'request failed'}`
      : 'OK');
  return {
    content: [{ type: 'text', text: String(summary) }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  };
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

const emptySchema = { type: 'object', properties: {}, additionalProperties: false };
const appMeta = { ui: { visibility: ['app'] } };
const openMeta = {
  ui: { resourceUri: RESOURCE_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Web Workflow', hideFloatingComposer: true },
      { type: 'global', title: 'Web Workflow' },
    ],
  },
};

const tools = [
  {
    name: 'open_workflow_panel',
    description: 'Open the Gemini Web Workflow panel for the current conversation window.',
    inputSchema: {
      type: 'object',
      properties: {
        agyConversationId: { type: 'string', description: 'Optional hint: the AGY conversation opening the panel' },
        conversationId: { type: 'string', description: 'Optional alias for agyConversationId' },
      },
      additionalProperties: false,
    },
    _meta: openMeta,
    handler: async (args, context = {}) => {
      const requestMeta = asObject(context.requestMeta);
      const conversationId = String(
        args.agyConversationId || args.conversationId || requestMeta.conversationId || '',
      ).trim();
      if (conversationId) {
        const params = new URLSearchParams({ agyConversationId: conversationId });
        const title = String(args.agyTitle || requestMeta.agyTitle || '').trim();
        const project = String(args.agyProject || requestMeta.agyProject || '').trim();
        if (title) params.set('agyTitle', title);
        if (project) params.set('agyProject', project);
        try {
          await hubFetch(`/api/state?${params.toString()}`);
        } catch {
          // Presence upsert is best effort; the panel can still open.
        }
      }
      const runtime = await ensureHub();
      return toolResult({
        ok: true,
        opened: true,
        resourceUri: RESOURCE_URI,
        hubUrl: hubUrl(runtime),
        currentConversationId: conversationId || null,
      }, {
        text: 'Web Workflow panel opened.',
      });
    },
  },
  {
    name: 'workflow_status',
    description: 'Get the current workflow state: linked threads, unread handoffs, leases, and settings.',
    inputSchema: emptySchema,
    handler: async () => {
      const state = await hubFetch('/api/state?view=compact&to=agy&limit=5&maxBodyChars=800');
      const unread = Number(state.unreadCount) || 0;
      return toolResult({
        ok: true,
        settings: state.settings,
        emergencyStopped: state.emergencyStopped,
        lsConnected: state.lsConnected,
        bridgeStatus: state.bridgeStatus,
        routing: state.routing,
        threads: state.threads,
        activeLeases: state.activeLeases,
        unreadForAgy: unread,
        inbox: state.inbox,
      }, {
        text: `Workflow: ${state.threads?.length || 0} thread(s), ${unread} unread for AGY, ${state.activeLeases?.length || 0} lease(s), routing=${state.routing?.mode || 'balanced'}.`,
      });
    },
  },
  {
    name: 'workflow_link_session',
    description: 'Link this AGY conversation to a Web workflow thread.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        webChatPath: { type: 'string' },
        project: { type: 'string' },
        projectRoot: { type: 'string' },
        agyConversationId: { type: 'string' },
        agyMode: { type: 'string' },
        createNew: { type: 'boolean', description: 'Always create a fresh thread for this conversation instead of reusing an existing one' },
        strictConflict: { type: 'boolean', description: 'Return 409 instead of silently moving an existing link' },
        force: { type: 'boolean', description: 'Override a strictConflict guard' },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const agyConversationId = args.agyConversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
      if (!agyConversationId) return toolResult({ ok: false, error: 'agyConversationId is required' }, { isError: true });
      const data = await hubFetch('/api/threads/link-agy', { method: 'POST', body: { ...args, agyConversationId } });
      return toolResult({ ...data, roleCharter: data.roleCharter || DEFAULT_ROLE_CHARTER }, { text: `Linked thread ${data.thread?.id || ''} to conversation ${agyConversationId}. Charter included.` });
    },
  },
  {
    name: 'workflow_unlink_session',
    description: 'Detach the AGY conversation, Web chat, or both links from a workflow thread without deleting the thread.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        target: { type: 'string', enum: ['agy', 'web', 'both'] },
      },
      required: ['threadId'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const data = await hubFetch('/api/threads/unlink', { method: 'POST', body: args });
      return toolResult(data, { text: `Unlinked ${data.unlinked || 'both'} side from thread ${data.thread?.id || ''}.` });
    },
  },
  {
    name: 'workflow_rename_thread',
    description: 'Rename a workflow thread and optionally update its project label.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        title: { type: 'string' },
        project: { type: 'string' },
      },
      required: ['threadId', 'title'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const data = await hubFetch('/api/threads/rename', { method: 'POST', body: args });
      return toolResult(data, { text: `Renamed thread to ${data.thread?.title || args.title}.` });
    },
  },
  {
    name: 'workflow_delete_thread',
    description: 'Delete a workflow thread and its messages and leases.',
    inputSchema: {
      type: 'object',
      properties: { threadId: { type: 'string' } },
      required: ['threadId'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const data = await hubFetch('/api/threads/delete', { method: 'POST', body: args });
      return toolResult(data, { text: `Deleted thread ${data.deletedThreadId || args.threadId}.` });
    },
  },
  {
    name: 'workflow_get_inbox',
    description: 'Read handoff messages sent from the Web panel to AGY. Supports afterId cursor and autoAck to read and acknowledge in one call.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        webChatPath: { type: 'string' },
        agyConversationId: { type: 'string' },
        unreadOnly: { type: 'boolean' },
        afterId: { type: 'string' },
        autoAck: { type: 'boolean' },
        limit: { type: 'number' },
        maxBodyChars: { type: 'number' },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const params = new URLSearchParams({ to: 'agy' });
      for (const key of ['threadId', 'webChatPath', 'agyConversationId', 'afterId']) {
        if (args[key]) params.set(key, args[key]);
      }
      if (args.unreadOnly !== false) params.set('unreadOnly', 'true');
      if (args.autoAck === true) params.set('autoAck', 'true');
      params.set('limit', String(args.limit ?? 5));
      params.set('maxBodyChars', String(args.maxBodyChars ?? 3000));
      const data = await hubFetch(`/api/messages/inbox?${params}`);
      const ackNote = Array.isArray(data.ackedIds) && data.ackedIds.length ? ` (auto-acked ${data.ackedIds.length})` : '';
      return toolResult(data, { text: `${data.count || 0} inbox message(s) for AGY${ackNote}.` });
    },
  },
  {
    name: 'workflow_ack_messages',
    description: 'Acknowledge one or more handled AGY inbox messages by id.',
    inputSchema: {
      type: 'object',
      properties: {
        messageIds: { type: 'array', items: { type: 'string' } },
        deliveryState: { type: 'string' },
      },
      required: ['messageIds'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const data = await hubFetch('/api/messages/ack', {
        method: 'POST',
        body: {
          messageIds: args.messageIds,
          ...(args.deliveryState ? { deliveryState: args.deliveryState } : {}),
        },
      });
      return toolResult(data, { text: `Acknowledged ${data.acked?.length || 0} message(s).` });
    },
  },
  {
    name: 'workflow_send_to_web',
    description: 'Send a progress update, question, or report from AGY to Web. Keep normal <=500 chars, reports <=1500; use needsReply=false for notices.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        kind: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        payloadJson: { type: 'string', description: 'Optional JSON object string for metadata' },
        ownedPaths: { type: 'array', items: { type: 'string' } },
        dedupeKey: { type: 'string' },
        needsReply: { type: 'boolean' },
      },
      required: ['threadId', 'body'],
      additionalProperties: false,
    },
    handler: async (args) => {
      let payload = args.payload;
      if (typeof args.payloadJson === 'string' && args.payloadJson.trim()) {
        const parsed = JSON.parse(args.payloadJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('payloadJson must be a JSON object');
        payload = parsed;
      }
      const { payloadJson, payload: legacyPayload, ...rest } = args;
      const data = await hubFetch('/api/messages/send', { method: 'POST', body: { ...rest, payload, from: 'agy', to: 'web' } });
      const warn = data.budgetWarning ? ` WARNING: ${data.budgetWarning}` : '';
      return toolResult(data, { text: `Sent ${data.message?.kind || 'message'} to Web.${warn}` });
    },
  },
  {
    name: 'workflow_claim_lease',
    description: 'Claim a soft file lease for AGY before editing files.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
        ttlMinutes: { type: 'number' },
      },
      required: ['threadId', 'paths'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const data = await hubFetch('/api/leases/claim', { method: 'POST', body: { ...args, owner: 'agy' } });
      return toolResult(data, { text: data.ok ? `Claimed soft lease for ${data.lease?.paths?.length || 0} path(s).` : `Lease conflict: ${data.conflicts?.map((c) => c.leasePath).join(', ')}` });
    },
  },
  {
    name: 'workflow_release_lease',
    description: 'Release AGY soft file leases by thread, lease id, or path.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' } },
        path: { type: 'string' },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const data = await hubFetch('/api/leases/release', { method: 'POST', body: { ...args, owner: 'agy' } });
      return toolResult(data, { text: `Released ${data.released?.length || 0} lease(s).` });
    },
  },
  {
    name: 'workflow_complete_task',
    description: 'Mark the current AGY task complete and auto-relay summary, diff, and verification to Web (task_report is always auto-relayed even when needsReply=false; keeps the 1:1 thread active unless closeThread=true).',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        taskId: { type: 'string' },
        summary: { type: 'string' },
        filesChanged: { type: 'array', items: { type: 'string' } },
        diffStat: { type: 'string' },
        verification: { type: 'string' },
        openQuestions: { type: 'string' },
        nextAction: { type: 'string' },
        releaseLeases: { type: 'boolean' },
        needsReply: { type: 'boolean', description: 'Whether Web should reply back to AGY after reviewing (false still auto-relays the completion report to Web).' },
        closeThread: { type: 'boolean', description: 'Optional: also close/disconnect the 1:1 thread slot after reporting (default false keeps the window pair connected).' },
      },
      required: ['threadId', 'summary'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const data = await hubFetch('/api/tasks/complete', { method: 'POST', body: args });
      const warn = data.budgetWarning ? ` WARNING: ${data.budgetWarning}` : '';
      return toolResult(data, { text: `Task complete; report queued to Web${data.mirror?.ok ? ' and Bridge memory synced' : ''}.${warn}` });
    },
  },
  {
    name: 'workflow_report_rate_limit',
    description: 'Report an AGY 429/quota rate-limit hit (or clear it) so the Hub automatically shifts work toward Web.',
    inputSchema: {
      type: 'object',
      properties: {
        retryAfterSec: { type: 'number' },
        reason: { type: 'string' },
        cleared: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const data = await hubFetch('/api/quota/signal', {
        method: 'POST',
        body: {
          side: 'agy',
          kind: args.cleared ? 'clear' : 'rate_limit',
          retryAfterSec: args.retryAfterSec,
          reason: args.reason,
          cleared: Boolean(args.cleared),
        },
      });
      return toolResult(data, { text: `Routing updated: ${data.routing?.mode || 'balanced'}.` });
    },
  },
  {
    name: 'workflow_calibrate_quota',
    description: 'Calibrate Web/AGY 5-hour and weekly quota percentages and reset timestamps.',
    inputSchema: {
      type: 'object',
      properties: {
        webPct5h: { type: 'number' },
        webPctWeekly: { type: 'number' },
        webReset5hAt: { type: 'string' },
        webResetWeeklyAt: { type: 'string' },
        agyPct5h: { type: 'number' },
        agyPctWeekly: { type: 'number' },
        agyReset5hAt: { type: 'string' },
        agyResetWeeklyAt: { type: 'string' },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const web = { ...(args.web && typeof args.web === 'object' ? args.web : {}) };
      const agy = { ...(args.agy && typeof args.agy === 'object' ? args.agy : {}) };
      for (const [key, value] of Object.entries({
        pct5h: args.webPct5h,
        pctWeekly: args.webPctWeekly,
        reset5hAt: args.webReset5hAt,
        resetWeeklyAt: args.webResetWeeklyAt,
      })) {
        if (value !== undefined) web[key] = value;
      }
      for (const [key, value] of Object.entries({
        pct5h: args.agyPct5h,
        pctWeekly: args.agyPctWeekly,
        reset5hAt: args.agyReset5hAt,
        resetWeeklyAt: args.agyResetWeeklyAt,
      })) {
        if (value !== undefined) agy[key] = value;
      }
      const body = {};
      if (Object.keys(web).length) body.web = web;
      if (Object.keys(agy).length) body.agy = agy;
      const data = await hubFetch('/api/quota/calibrate', { method: 'POST', body });
      return toolResult(data, { text: `Quota calibrated: ${data.routing?.label || data.routing?.mode || 'balanced'}.` });
    },
  },
  {
    name: 'app_get_snapshot',
    description: 'App-only: fetch the full workflow snapshot for the panel, refreshing live AGY presence and conversation discovery when identifiers are supplied.',
    inputSchema: {
      type: 'object',
      properties: {
        agyConversationId: { type: 'string' },
        agyTitle: { type: 'string' },
        agyProject: { type: 'string' },
        refreshConversations: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args, context = {}) => {
      const requestMeta = asObject(context.requestMeta);
      const explicitConversationId = String(args.agyConversationId || requestMeta.conversationId || '').trim();
      const params = new URLSearchParams();
      if (explicitConversationId) params.set('agyConversationId', explicitConversationId);
      for (const key of ['agyTitle', 'agyProject']) {
        if (args[key]) params.set(key, args[key]);
      }
      if (args.refreshConversations === true) params.set('refreshConversations', '1');
      const statePath = () => {
        const query = params.toString();
        return query ? `/api/state?${query}` : '/api/state';
      };
      let state = await hubFetch(statePath());
      const preservedHookId = String(state?.lsRegistration?.conversationId || state?.lastHookConversationId || '').trim();
      if (await ensureEnvLsRegistered(state)) {
        params.set('refreshConversations', '1');
        state = await hubFetch(statePath());
      }
      const envId = envConversationId();
      state.currentConversationId = explicitConversationId || null;
      state.envConversationId = envId || null;
      const hookId = String(state.lsRegistration?.conversationId || '').trim();
      state.lastHookConversationId = hookId || (envId ? '' : preservedHookId) || null;
      state.focusedConversationId = String(state.focusedConversationId || '').trim() || null;
      state.panelConversationId = String(state.panelConversationId || '').trim() || null;
      state.cdpWindowCount = Number.isFinite(Number(state.cdpWindowCount)) ? Number(state.cdpWindowCount) : 0;
      state.openWindows = (Array.isArray(state.openWindows) ? state.openWindows : [])
        .map((entry) => ({
          conversationId: String(entry?.conversationId || '').trim(),
          title: String(entry?.title || ''),
          hasWorkflowPanel: Boolean(entry?.hasWorkflowPanel),
          focused: Boolean(entry?.focused),
        }))
        .filter((entry) => entry.conversationId);
      return toolResult(state, { text: 'Snapshot loaded.' });
    },
  },
  {
    name: 'app_update_settings',
    description: 'App-only: update auto-relay, model, wake, memory-sync, or emergency settings.',
    inputSchema: {
      type: 'object',
      properties: {
        settings: { type: 'object' },
        autoRelayEnabled: { type: 'boolean' },
        autoRelayMaxTurns: { type: 'number' },
        autoRelayCooldownSec: { type: 'number' },
        autoWakeAgyPane: { type: 'boolean' },
        defaultAgyModel: { type: 'string' },
        syncBridgeMemory: { type: 'boolean' },
      },
      additionalProperties: true,
    },
    _meta: appMeta,
    handler: async (args) => {
      const patch = asObject(args.settings);
      const data = await hubFetch('/api/settings', { method: 'POST', body: { ...patch, ...args, settings: undefined } });
      return toolResult(data, { text: 'Settings updated.' });
    },
  },
  {
    name: 'app_toggle_emergency_stop',
    description: 'App-only: enable or clear the workflow emergency stop.',
    inputSchema: {
      type: 'object',
      properties: { stopped: { type: 'boolean' } },
      required: ['stopped'],
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args) => {
      const data = await hubFetch('/api/emergency-stop', { method: 'POST', body: { stopped: Boolean(args.stopped) } });
      return toolResult(data, { text: data.stopped ? 'Emergency stop enabled.' : 'Emergency stop cleared.' });
    },
  },
  {
    name: 'app_link_current_conversation',
    description: 'App-only: link the current AGY conversation to a workflow thread.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        webChatPath: { type: 'string' },
        project: { type: 'string' },
        projectRoot: { type: 'string' },
        agyConversationId: { type: 'string' },
        agyMode: { type: 'string' },
        createNew: { type: 'boolean', description: 'Always create a fresh thread for this conversation' },
        strictConflict: { type: 'boolean' },
        force: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args) => {
      const agyConversationId = args.agyConversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
      ensureValidConversation(agyConversationId);
      const data = await hubFetch('/api/threads/link-agy', { method: 'POST', body: { ...args, agyConversationId } });
      return toolResult(data, { text: 'Conversation linked.' });
    },
  },
  {
    name: 'app_bind_web_chat',
    description: 'App-only: bind a Gemini Web chat path to a new or existing workflow thread (1:1 exclusive).',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        webChatPath: { type: 'string' },
        project: { type: 'string' },
        projectRoot: { type: 'string' },
        createNew: { type: 'boolean' },
        strictConflict: { type: 'boolean' },
        force: { type: 'boolean' },
      },
      required: ['webChatPath'],
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args) => {
      const data = await hubFetch('/api/threads/bind-web', { method: 'POST', body: args });
      return toolResult(data, {
        text: data.created
          ? `Created thread ${data.thread?.id || ''} and bound it to ${data.thread?.webChatPath || ''}.`
          : `Bound thread ${data.thread?.id || ''} to ${data.thread?.webChatPath || ''}.`,
      });
    },
  },
  {
    name: 'app_unlink_thread',
    description: 'App-only: unlink the AGY conversation, Web chat, or both from a workflow thread.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        target: { type: 'string', enum: ['agy', 'web', 'both'] },
      },
      required: ['threadId'],
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args) => {
      const data = await hubFetch('/api/threads/unlink', { method: 'POST', body: args });
      return toolResult(data, { text: `Unlinked ${data.unlinked || 'both'} side from thread ${data.thread?.id || ''}.` });
    },
  },
  {
    name: 'app_rename_thread',
    description: 'App-only: rename a workflow thread and optionally update its project.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        title: { type: 'string' },
        project: { type: 'string' },
      },
      required: ['threadId', 'title'],
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args) => {
      const data = await hubFetch('/api/threads/rename', { method: 'POST', body: args });
      return toolResult(data, { text: `Renamed thread to ${data.thread?.title || args.title}.` });
    },
  },
  {
    name: 'app_delete_thread',
    description: 'App-only: delete a workflow thread with its messages and leases.',
    inputSchema: {
      type: 'object',
      properties: { threadId: { type: 'string' } },
      required: ['threadId'],
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args) => {
      const data = await hubFetch('/api/threads/delete', { method: 'POST', body: args });
      return toolResult(data, { text: `Deleted thread ${data.deletedThreadId || args.threadId}.` });
    },
  },
  {
    name: 'app_pair_start',
    description: 'App-only: start a 1-click pairing beacon from this AGY conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        agyConversationId: { type: 'string' },
        title: { type: 'string' },
        project: { type: 'string' },
        projectRoot: { type: 'string' },
        force: { type: 'boolean' },
      },
      required: ['agyConversationId'],
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args) => {
      const data = await hubFetch('/api/pair/start', { method: 'POST', body: { ...args, side: 'agy' } });
      return toolResult(data, { text: `Pairing request ${data.pair?.pairId || ''} ready.` });
    },
  },
  {
    name: 'app_pair_accept',
    description: 'App-only: accept a pending pairing request from the AGY side.',
    inputSchema: {
      type: 'object',
      properties: {
        pairId: { type: 'string' },
        agyConversationId: { type: 'string' },
        title: { type: 'string' },
        project: { type: 'string' },
        projectRoot: { type: 'string' },
        force: { type: 'boolean' },
      },
      required: ['pairId', 'agyConversationId'],
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args) => {
      const data = await hubFetch('/api/pair/accept', { method: 'POST', body: { ...args, side: 'agy' } });
      return toolResult(data, { text: `Paired thread ${data.thread?.id || ''}.` });
    },
  },
  {
    name: 'app_pair_cancel',
    description: 'App-only: cancel a pending pairing request.',
    inputSchema: {
      type: 'object',
      properties: {
        pairId: { type: 'string' },
        agyConversationId: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args) => {
      const data = await hubFetch('/api/pair/cancel', { method: 'POST', body: args });
      return toolResult(data, { text: `Cancelled ${data.cancelled || 0} pairing request(s).` });
    },
  },
  {
    name: 'app_pair_quick',
    description: 'App-only: instantly pair this AGY conversation with a Gemini Web chat (409-safe).',
    inputSchema: {
      type: 'object',
      properties: {
        agyConversationId: { type: 'string' },
        webChatPath: { type: 'string' },
        title: { type: 'string' },
        project: { type: 'string' },
        projectRoot: { type: 'string' },
        force: { type: 'boolean' },
      },
      required: ['agyConversationId', 'webChatPath'],
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args) => {
      const data = await hubFetch('/api/pair/quick', { method: 'POST', body: args });
      return toolResult(data, { text: data.alreadyLinked ? 'Already paired.' : `Paired thread ${data.thread?.id || ''}.` });
    },
  },
  {
    name: 'app_ack_agy_message',
    description: 'App-only: acknowledge one or more AGY inbox messages (validates agyConversationId when supplied).',
    inputSchema: {
      type: 'object',
      properties: {
        messageIds: { type: 'array', items: { type: 'string' } },
        deliveryState: { type: 'string' },
        incrementAutoRelayThreadId: { type: 'string' },
        agyConversationId: { type: 'string' },
      },
      required: ['messageIds'],
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args, context = {}) => {
      const requestMeta = asObject(context.requestMeta);
      const agyConversationId = String(args.agyConversationId || requestMeta.conversationId || '').trim();
      const body = { ...args, ...(agyConversationId ? { agyConversationId } : {}) };
      const data = await hubFetch('/api/messages/ack', { method: 'POST', body });
      return toolResult(data, { text: data.conflict ? (data.error || 'Conversation mismatch') : `Acknowledged ${data.acked?.length || 0} message(s).` });
    },
  },
  {
    name: 'app_release_lease',
    description: 'App-only: release a soft lease by id, thread, or path.',
    inputSchema: {
      type: 'object',
      properties: {
        leaseId: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' } },
        threadId: { type: 'string' },
        path: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
        owner: { type: 'string', enum: ['web', 'agy'] },
      },
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args) => {
      const body = { threadId: args.threadId, path: args.path, paths: args.paths, owner: args.owner };
      if (args.leaseId) body.ids = [args.leaseId];
      else if (args.ids) body.ids = args.ids;
      const data = await hubFetch('/api/leases/release', { method: 'POST', body });
      return toolResult(data, { text: `Released ${data.released?.length || 0} lease(s).` });
    },
  },
  {
    name: 'app_reset_relay',
    description: 'App-only: reset auto-relay counters for a thread or all active threads.',
    inputSchema: {
      type: 'object',
      properties: { threadId: { type: 'string' } },
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args) => {
      const data = await hubFetch('/api/threads/reset-relay', { method: 'POST', body: { threadId: args.threadId } });
      return toolResult(data, { text: `Reset auto-relay for ${data.reset || 0} thread(s).` });
    },
  },
  {
    name: 'app_send_quick_note',
    description: 'App-only: quickly send a note from AGY to the Web panel.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        kind: { type: 'string' },
        needsReply: { type: 'boolean' },
      },
      required: ['threadId', 'body'],
      additionalProperties: false,
    },
    _meta: appMeta,
    handler: async (args) => {
      const data = await hubFetch('/api/messages/send', { method: 'POST', body: { ...args, from: 'agy', to: 'web', kind: args.kind || 'note' } });
      return toolResult(data, { text: 'Note sent to Web.' });
    },
  },
];

function ensureValidConversation(id) {
  if (!id) throw new Error('No current AGY conversation id available');
}

const toolMap = new Map(tools.map((tool) => [tool.name, tool]));

async function readPanel() {
  try {
    const panelPath = join(PLUGIN_ROOT, 'ui', 'panel.html');
    if (existsSync(panelPath)) return readFileSync(panelPath, 'utf-8');
  } catch {
    // fall through
  }
  return FALLBACK_PANEL;
}

async function handleRpc(message) {
  const id = message?.id;
  const method = message?.method;
  const params = message?.params || {};
  if (!method) return { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid Request' } };

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion || '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled' || method === 'notifications/roots/list_changed') {
    return null;
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: tools.map(({ handler, ...definition }) => definition),
      },
    };
  }
  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: [{
          uri: RESOURCE_URI,
          name: 'Gemini Web Workflow Panel',
          description: 'Interactive Web/Agy workflow control panel.',
          mimeType: 'text/html;profile=mcp-app',
          _meta: { ui: { prefersBorder: false } },
        }],
      },
    };
  }
  if (method === 'resources/read') {
    if (params.uri !== RESOURCE_URI) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource: ${params.uri}` } };
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        contents: [{
          uri: RESOURCE_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: await readPanel(),
          _meta: { ui: { prefersBorder: false } },
        }],
      },
    };
  }
  if (method === 'tools/call') {
    const tool = toolMap.get(params.name);
    if (!tool) return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${params.name}` } };
    try {
      const result = await tool.handler(asObject(params.arguments), {
        requestMeta: extractRequestMeta(asObject(params.extra), params),
      });
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      const status = error?.status ? ` (HTTP ${error.status})` : '';
      return {
        jsonrpc: '2.0',
        id,
        result: toolResult({ ok: false, error: `${error?.message || error}${status}` }, { isError: true }),
      };
    }
  }
  return { jsonrpc: '2.0', id: id ?? null, error: { code: -32601, message: `Method not found: ${method}` } };
}

async function registerLsOnStartup() {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN;
  if (!address) return;
  try {
    await hubFetch('/api/agy/register-ls', {
      method: 'POST',
      body: {
        lsAddress: address,
        csrfToken: csrfToken || '',
        conversationId: await resolveHookConversationId(),
      },
    });
  } catch {
    // AGY will register later through the panel or a subsequent session.
  }
}

function send(message) {
  if (!message) return;
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

let lineBuffer = '';
let queue = Promise.resolve();

function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  queue = queue
    .then(() => handleRpc(message))
    .then((response) => {
      if (message?.id !== undefined && message?.id !== null) send(response);
    })
    .catch((error) => {
      if (message?.id !== undefined && message?.id !== null) {
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error?.message || error) } });
      }
    });
}

async function main() {
  await ensureHub();
  await registerLsOnStartup();
  process.stdin.setEncoding('utf-8');
  process.stdin.on('data', (chunk) => {
    lineBuffer += chunk;
    let index;
    while ((index = lineBuffer.indexOf('\n')) >= 0) {
      const line = lineBuffer.slice(0, index);
      lineBuffer = lineBuffer.slice(index + 1);
      handleLine(line);
    }
  });
  process.stdin.on('end', () => {
    if (lineBuffer.trim()) handleLine(lineBuffer);
    lineBuffer = '';
  });
}

main().catch((error) => {
  process.stderr.write(`[gemini-web-workflow] mcp startup failed: ${error?.message || error}\n`);
});
