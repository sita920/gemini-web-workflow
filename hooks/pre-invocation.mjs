import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ROLE_CHARTER, CHARTER_HASH } from '../server/protocol.mjs';
import { readAgyMonitorSnapshot, evaluateRouting } from '../server/quota.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const DATA_DIR = resolve(process.env.GEMINI_WEB_WORKFLOW_DATA_DIR || join(PLUGIN_ROOT, '.data'));
const STATE_FILE = join(DATA_DIR, 'workflow-state.json');
const RUNTIME_FILE = join(DATA_DIR, 'hub-runtime.json');
const BRIEF_FILE = join(DATA_DIR, '.hook-brief-state.json');

function readBriefState() {
  try {
    if (!existsSync(BRIEF_FILE)) return {};
    const parsed = JSON.parse(readFileSync(BRIEF_FILE, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveBriefState(state) {
  try {
    const entries = Object.entries(state).slice(-200);
    writeFileSync(BRIEF_FILE, JSON.stringify(Object.fromEntries(entries)), 'utf-8');
  } catch {
    // Brief tracking is best effort.
  }
}

function readStdin() {
  return new Promise((resolvePromise) => {
    let buffer = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => { buffer += chunk; });
    process.stdin.on('end', () => resolvePromise(buffer));
    process.stdin.on('error', () => resolvePromise(''));
  });
}

function output(value) {
  process.stdout.write(JSON.stringify(value));
}

async function syncLsRegistration(state, conversationId) {
  const lsAddress = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN || '').trim();
  if (!lsAddress || !csrfToken || !existsSync(RUNTIME_FILE)) return;
  try {
    const runtime = JSON.parse(readFileSync(RUNTIME_FILE, 'utf-8'));
    const csrfHash = createHash('sha256').update(csrfToken).digest('hex').slice(0, 16);
    const registration = state?.lsRegistration;
    const effectiveConversationId = String(conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
    if (registration?.lsAddress === lsAddress
      && registration?.csrfHash === csrfHash
      && Number(registration?.hubPid) === Number(runtime?.pid)
      && String(registration?.conversationId || '') === effectiveConversationId) return;
    const port = Number(runtime?.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !runtime?.token) return;
    await fetch(`http://127.0.0.1:${port}/api/agy/register-ls`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Workflow-Token': String(runtime.token),
      },
      body: JSON.stringify({ lsAddress, csrfToken, conversationId: effectiveConversationId }),
      signal: AbortSignal.timeout(400),
    });
  } catch {
    // Registration is opportunistic; the hook must stay fast and non-fatal.
  }
}

async function main(input) {
  if (!input || typeof input !== 'object') return output({});
  const conversationId = typeof input.conversationId === 'string' ? input.conversationId.trim() : '';
  let state = null;
  if (existsSync(STATE_FILE)) {
    try {
      state = JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
    } catch {
      state = null;
    }
  }

  await syncLsRegistration(state, conversationId);
  if (!conversationId || !state) return output({});

  const activeMatches = (state.threads || [])
    .filter((item) => item.agyConversationId === conversationId
      && String(item?.status || 'active').toLowerCase() !== 'completed')
    .sort((a, b) => (Date.parse(b.updatedAt || b.createdAt || '') || 0) - (Date.parse(a.updatedAt || a.createdAt || '') || 0));
  const thread = activeMatches[0] || null;
  if (!thread) return output({});

  const briefState = readBriefState();
  const prevEntry = briefState[conversationId];
  const prevCharter = typeof prevEntry === 'string' ? prevEntry : prevEntry?.charter || '';
  const prevRouting = typeof prevEntry === 'object' && prevEntry ? String(prevEntry.routing || 'balanced') : 'balanced';
  const prevThreadId = typeof prevEntry === 'object' && prevEntry ? String(prevEntry.threadId || '') : '';
  const prevWebPath = typeof prevEntry === 'object' && prevEntry ? String(prevEntry.webChatPath || '') : '';
  const prevUnreadSig = typeof prevEntry === 'object' && prevEntry ? String(prevEntry.unreadSig || '') : '';
  const prevLeaseSig = typeof prevEntry === 'object' && prevEntry ? String(prevEntry.leaseSig || '') : '';
  const prevEmergencySig = typeof prevEntry === 'object' && prevEntry ? String(prevEntry.emergencySig || '0') : '0';
  const prevTurns = typeof prevEntry === 'object' && prevEntry ? (Number(prevEntry.turnsSinceBrief) || 0) : 0;
  const prevBriefAt = typeof prevEntry === 'object' && prevEntry ? (Number(prevEntry.lastBriefAt) || 0) : 0;
  const currentWebPath = String(thread.webChatPath || '').trim();
  const routing = evaluateRouting({
    quotaState: state.quota || {},
    snapshot: readAgyMonitorSnapshot(),
  });
  const pairingChanged = Boolean(currentWebPath) && (prevThreadId !== thread.id || prevWebPath !== currentWebPath);
  const needsCharter = prevCharter !== CHARTER_HASH || pairingChanged;
  const routingChanged = routing.mode !== prevRouting && routing.mode !== 'balanced';

  const unread = (state.messages || []).filter((message) => (
    message.threadId === thread.id
    && message.to === 'agy'
    && message.unread
  ));
  const now = Date.now();
  const webLeases = (state.leases || []).filter((lease) => (
    lease.threadId === thread.id
    && lease.owner === 'web'
    && new Date(lease.expiresAt).getTime() > now
  ));

  const rawRemindTurns = Number(process.env.GEMINI_WEB_WORKFLOW_BRIEF_REMIND_TURNS);
  const rawRemindMs = Number(process.env.GEMINI_WEB_WORKFLOW_BRIEF_REMIND_MS);
  const remindTurns = Number.isFinite(rawRemindTurns) && rawRemindTurns > 0 ? Math.max(2, rawRemindTurns) : 0;
  const remindMs = Number.isFinite(rawRemindMs) && rawRemindMs > 0 ? Math.max(60_000, rawRemindMs) : 0;
  const nextTurns = prevTurns + 1;
  const periodicRemind = Boolean(currentWebPath)
    && !needsCharter
    && ((remindTurns > 0 && nextTurns >= remindTurns) || (remindMs > 0 && prevBriefAt > 0 && now - prevBriefAt >= remindMs));

  const hasPendingWork = Boolean(unread.length || webLeases.length);
  const needsRoleBrief = Boolean(currentWebPath) && (
    needsCharter
    || periodicRemind
    || (hasPendingWork && (prevThreadId !== thread.id || prevWebPath !== currentWebPath))
  );

  const unreadSig = unread.map((m) => String(m.id || '')).sort().join(',');
  const leaseSig = webLeases
    .map((l) => `${String(l.id || '')}:${[...new Set(l.paths || [])].sort().join(',')}`)
    .sort()
    .join('|');
  const emergencySig = state.settings?.emergencyStopped ? '1' : '0';

  const unreadChanged = Boolean(unreadSig) && unreadSig !== prevUnreadSig;
  const leaseChanged = Boolean(leaseSig) && leaseSig !== prevLeaseSig;
  const emergencyChanged = emergencySig === '1' && emergencySig !== prevEmergencySig;

  const didBrief = needsCharter || needsRoleBrief;
  briefState[conversationId] = {
    charter: CHARTER_HASH,
    routing: routing.mode,
    threadId: thread.id,
    webChatPath: currentWebPath,
    unreadSig,
    leaseSig,
    emergencySig,
    turnsSinceBrief: didBrief ? 0 : nextTurns,
    lastBriefAt: didBrief ? now : (prevBriefAt || now),
  };
  saveBriefState(briefState);

  if (!needsCharter && !needsRoleBrief && !routingChanged && !unreadChanged && !leaseChanged && !emergencyChanged) return output({});

  const parts = [];
  if (needsCharter) {
    parts.push(`[WEB-WORKFLOW CHARTER] ${DEFAULT_ROLE_CHARTER}`);
  }
  if (needsRoleBrief) {
    parts.push(periodicRemind && !needsCharter
      ? `[WEB-WORKFLOW PAIRED] Reminder: paired 1:1 with Gemini Web (${currentWebPath}, thread ${thread.id}). Apply the active workflow charter (incl. pre-flight veto) and report via workflow_complete_task or workflow_send_to_web.`
      : `[WEB-WORKFLOW PAIRED] Paired 1:1 with Gemini Web (${currentWebPath}, thread ${thread.id}). Apply [WEB-WORKFLOW CHARTER] above (including pre-flight architecture veto) and report via workflow_complete_task or workflow_send_to_web (plain text is NOT auto-relayed to Web).`);
  }
  if (routingChanged || (routing.mode !== 'balanced' && unreadChanged)) {
    parts.push(`[WEB-WORKFLOW ROUTING] [${routing.mode}] ${routing.hint}`);
  }
  if (routing.highContextWarning && (unreadChanged || routingChanged)) {
    parts.push(`[WEB-WORKFLOW CONTEXT] ${routing.highContextWarning}`);
  }
  if (unreadChanged || leaseChanged) parts.push('[WEB-WORKFLOW] A linked Web panel has pending work for this conversation.');
  if (unreadChanged) {
    const samples = unread.slice(-3).map((message) => `- [${String(message.id || '').slice(0, 8)}] ${message.kind}: ${message.title || String(message.body || '').slice(0, 100)}`);
    parts.push(`Unread handoff(s): ${unread.length}`, ...samples, 'Call workflow_get_inbox (use autoAck: true to read & ack in one step) or workflow_ack_messages.');
  }
  if (leaseChanged) {
    const paths = [...new Set(webLeases.flatMap((lease) => lease.paths || []))].slice(0, 8);
    parts.push(`Active Web soft lease(s) on: ${paths.join(', ')}. Do not edit these paths unless the lease is released or explicitly handed off.`);
  }
  if (emergencyChanged) {
    parts.push('Emergency stop is active. Do not start new edits.');
  }
  parts.push(`Thread: ${thread.id}`);

  output({
    injectSteps: [{ systemMessage: { systemMessage: parts.join('\n') } }],
    terminationBehavior: '',
  });
}

const raw = await readStdin();
let parsed = null;
try {
  parsed = raw.trim() ? JSON.parse(raw) : null;
} catch {
  parsed = null;
}
main(parsed).catch(() => output({}));
