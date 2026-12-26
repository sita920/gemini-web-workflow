import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHubServer } from '../server/hub-daemon.mjs';
import { WorkflowStore, DEFAULT_SETTINGS, normalizePath, normalizeWebChatPath, pathsOverlap, resolveLeasePath, atomicWriteFile } from '../server/store.mjs';
import { DEFAULT_ROLE_CHARTER, CHARTER_HASH, MAX_MESSAGE_BODY_CHARS, DEFAULT_WEB_SCOPE, DEFAULT_AGY_SCOPE, inferNeedsReply, buildRoleBrief, buildRelayPolicy, evaluateWebSmallTaskGuard, renderReceipt } from '../server/protocol.mjs';
import { evaluateRouting, readControlMcpUsage, resetControlUsageCache } from '../server/quota.mjs';
import { normalizeReduxQuota, readAgyReduxQuota, resetAgyQuotaReaderCache, maybeSyncAgyReduxQuota, parseAgyConversationFromUrl, readFocusedAgyWindow, discoverAgyLsSession, openAgyConversationWindow, buildAgyConversationUrl } from '../server/agy-quota-reader.mjs';
import { createAgyClient } from '../server/agy-client.mjs';

const TOKEN = 'a'.repeat(64);
process.env.GEMINI_WEB_WORKFLOW_CDP_PORT = '1';
const root = mkdtempSync(join(tmpdir(), 'gww-hub-test-'));
process.env.GEMINI_WEB_WORKFLOW_CONTROL_DB = join(root, 'no-control.sqlite3');
const dataDir = join(root, 'data');
const bridgeDir = join(root, 'bridge-memory');
mkdirSync(bridgeDir, { recursive: true });

assert.ok(DEFAULT_ROLE_CHARTER.length <= 320);
assert.equal(CHARTER_HASH.length, 12);
assert.ok(buildRoleBrief({ project: 'demo' }).length <= 140);
assert.equal(MAX_MESSAGE_BODY_CHARS, 8000);
assert.equal(inferNeedsReply('fyi'), false);
assert.equal(inferNeedsReply('ack'), false);
assert.equal(inferNeedsReply('progress'), false);
assert.equal(inferNeedsReply('closed'), false);
assert.equal(inferNeedsReply('question'), true);
assert.equal(inferNeedsReply('question', false), false);
assert.equal(inferNeedsReply('fyi', true), true);

const redux = normalizeReduxQuota({ groups: [
  { buckets: [
    { window: '5h', remainingFraction: 0.7, resetTime: '2026-01-01T00:00:00.000Z' },
    { window: 'weekly', remainingFraction: 0.8, resetTime: '2026-01-02T00:00:00.000Z' },
  ] },
  { buckets: [
    { window: '5h', remainingFraction: 0.5, resetTime: '2026-01-03T00:00:00.000Z' },
    { window: 'weekly', remainingFraction: 0.6, resetTime: '2026-01-04T00:00:00.000Z' },
    { window: 'weekly', remainingFraction: 0, resetTime: null },
  ] },
] });
assert.equal(redux.ok, true);
assert.equal(redux.pct5h, 50);
assert.equal(redux.pctWeekly, 60);
assert.equal(redux.reset5hAt, '2026-01-03T00:00:00.000Z');
assert.equal(redux.source, 'agy_redux');
const geminiPool = normalizeReduxQuota({ groups: [
  { displayName: 'Gemini Models', buckets: [
    { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.5691807, resetTime: '2026-01-05T00:00:00.000Z' },
    { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.63254213, resetTime: '2026-01-06T00:00:00.000Z' },
  ] },
  { displayName: 'Claude and GPT models', buckets: [
    { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: null },
    { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0, resetTime: '2026-01-07T00:00:00.000Z' },
  ] },
] });
assert.equal(geminiPool.pct5h, 56.9);
assert.equal(geminiPool.pctWeekly, 63.3);
assert.equal(normalizeReduxQuota({ groups: [] }).ok, false);
assert.equal(normalizeReduxQuota({ ok: false, reason: 'cold' }).ok, false);
resetAgyQuotaReaderCache();
const started = Date.now();
const unreachable = await readAgyReduxQuota({ port: 1, timeoutMs: 300 });
assert.equal(unreachable.ok, false);
assert.ok(Date.now() - started < 1500);
const readerDir = join(root, 'reader-data');
const readerStore = new WorkflowStore({ dataDir: readerDir });
let calibrateCalls = 0;
const originalCalibrate = readerStore.calibrateQuota.bind(readerStore);
readerStore.calibrateQuota = (patch, now) => { calibrateCalls += 1; return originalCalibrate(patch, now); };
const fakeQuota = async () => ({ ok: true, pct5h: 33, pctWeekly: 57, reset5hAt: '2026-02-01T00:00:00.000Z', resetWeeklyAt: '2026-02-02T00:00:00.000Z', source: 'agy_redux' });
const firstSync = await maybeSyncAgyReduxQuota(readerStore, fakeQuota);
assert.deepEqual(firstSync, { synced: true, changed: true });
assert.equal(readerStore.state.quota.agy.source, 'agy_redux');
assert.equal(calibrateCalls, 1);
const secondSync = await maybeSyncAgyReduxQuota(readerStore, fakeQuota);
assert.deepEqual(secondSync, { synced: true, changed: false });
assert.equal(calibrateCalls, 1);
readerStore.recordAgyTaskBurn(Date.now(), false);
assert.equal(readerStore.state.quota.agy.burn5h.length, 0);
readerStore.state.quota.agy.burn5h = [{ at: Date.now(), delta: 80 }];
const flushSync = await maybeSyncAgyReduxQuota(readerStore, fakeQuota);
assert.deepEqual(flushSync, { synced: true, changed: true });
assert.equal(readerStore.state.quota.agy.burn5h.length, 0);
assert.equal(calibrateCalls, 2);
const quotaNow = Date.now();
const calibratedAt = new Date(quotaNow).toISOString();
const dual = evaluateRouting({
  quotaState: {
    web: { pct5h: 33, pctWeekly: 57, calibratedAt, reset5hAt: null, resetWeeklyAt: null, burn5h: [], burnWeekly: [] },
    agy: { pct5h: 67, pctWeekly: 67, calibratedAt, reset5hAt: null, resetWeeklyAt: null, burn5h: [], burnWeekly: [] },
  },
  snapshot: { available: false },
  now: quotaNow,
});
assert.equal(dual.web.effectivePct, 33);
assert.equal(dual.agy.effectivePct, 67);
assert.equal(dual.web.bottleneck, '5h');
assert.equal(dual.agy.bottleneck, '5h');
assert.equal(dual.webSharePct, 33);
assert.equal(dual.agySharePct, 67);
assert.equal(dual.mode, 'agy_heavy');
assert.equal(dual.recommendedAgyModel, 'pro');
assert.equal(dual.label, 'AGY主力 W33/A67 (33:67)');
function dualMode(webPct, agyPct) {
  return evaluateRouting({
    quotaState: {
      web: { pct5h: webPct, pctWeekly: webPct, calibratedAt, burn5h: [], burnWeekly: [] },
      agy: { pct5h: agyPct, pctWeekly: agyPct, calibratedAt, burn5h: [], burnWeekly: [] },
    },
    snapshot: { available: false }, now: quotaNow,
  });
}
assert.equal(dualMode(10, 10).mode, 'conserve');
assert.equal(dualMode(80, 10).mode, 'web_heavy');
assert.equal(dualMode(33, 67).mode, 'agy_heavy');
assert.equal(dualMode(60, 60).mode, 'balanced');
assert.equal(dualMode(80, 30).recommendedAgyModel, 'flash');
const legacyBase = () => ({
  web: { pct5h: 100, pctWeekly: 100, burn5h: [], burnWeekly: [] },
  agy: { pct5h: 100, pctWeekly: 100, burn5h: [], burnWeekly: [] },
});
const legacyUsage = { calls3h: 0, estTokens3h: 0, heavy: false };
const legacyBalanced = evaluateRouting({ quotaState: legacyBase(), snapshot: { available: false }, now: quotaNow, mcpUsage3h: legacyUsage });
assert.equal(legacyBalanced.mode, 'balanced');
assert.equal(legacyBalanced.label, '均衡');
const legacyHeavy = evaluateRouting({ quotaState: legacyBase(), snapshot: { available: false }, now: quotaNow, mcpUsage3h: { calls3h: 90, estTokens3h: 9000, heavy: true } });
assert.equal(legacyHeavy.mode, 'agy_heavy');
assert.equal(legacyHeavy.label, 'AGY主力');
const legacyBusy = evaluateRouting({ quotaState: legacyBase(), snapshot: { available: true, runningCount: 2, anomalyCount: 0, usedPct: 10 }, now: quotaNow, mcpUsage3h: legacyUsage });
assert.equal(legacyBusy.mode, 'web_heavy');
assert.equal(legacyBusy.label, 'Web主力');
const legacyLimitedQuota = legacyBase();
legacyLimitedQuota.agyRateLimitedUntil = new Date(quotaNow + 10 * 60_000).toISOString();
legacyLimitedQuota.webBurnTimestamps = Array.from({ length: 24 }, (_, i) => quotaNow - i * 1000);
const legacyConserve = evaluateRouting({ quotaState: legacyLimitedQuota, snapshot: { available: false }, now: quotaNow, mcpUsage3h: legacyUsage });
assert.equal(legacyConserve.mode, 'conserve');
assert.equal(legacyConserve.label, '双端保守');
for (const legacyResult of [legacyBalanced, legacyHeavy, legacyBusy, legacyConserve]) {
  assert.match(legacyResult.hint, /额度倾斜只调重活分担，不打破小活就地收口底线；已绑定AGY主脑不中途切模/);
  assert.equal(legacyResult.hint.includes('能力驱动默认分工'), false);
}
const halfWindow = new Date(quotaNow - 2.5 * 3600_000).toISOString();
const rebound = evaluateRouting({
  quotaState: {
    web: { pct5h: 50, pctWeekly: 100, calibratedAt: halfWindow, burn5h: [{ at: quotaNow, delta: 10 }], burnWeekly: [] },
    agy: { pct5h: 100, pctWeekly: 100, calibratedAt: halfWindow, burn5h: [], burnWeekly: [] },
  }, snapshot: { available: false }, now: quotaNow,
});
assert.equal(rebound.web.effectivePct, 65);
const resetQuota = {
  web: { pct5h: 30, pctWeekly: 30, calibratedAt: halfWindow, reset5hAt: new Date(quotaNow - 1000).toISOString(), resetWeeklyAt: new Date(quotaNow - 1000).toISOString(), burn5h: [{ at: quotaNow - 2000, delta: 20 }], burnWeekly: [] },
  agy: { pct5h: 100, pctWeekly: 100, calibratedAt: halfWindow, burn5h: [], burnWeekly: [] },
};
const recovered = evaluateRouting({ quotaState: resetQuota, snapshot: { available: false }, now: quotaNow });
assert.equal(recovered.web.effectivePct, 100);
// Known future resetAt must NOT linearly inflate a depleted window before the step reset actually arrives.
const pendingResetQuota = {
  web: { pct5h: 49, pctWeekly: 59, calibratedAt: new Date(quotaNow - 2 * 3600_000).toISOString(), reset5hAt: new Date(quotaNow + 3 * 3600_000).toISOString(), resetWeeklyAt: new Date(quotaNow + 3 * 86400_000).toISOString(), burn5h: [], burnWeekly: [] },
  agy: { pct5h: 100, pctWeekly: 0, calibratedAt: new Date(quotaNow - 3 * 86400_000).toISOString(), reset5hAt: new Date(quotaNow + 2 * 3600_000).toISOString(), resetWeeklyAt: new Date(quotaNow + 180_000).toISOString(), burn5h: [], burnWeekly: [] },
};
const pendingReset = evaluateRouting({ quotaState: pendingResetQuota, snapshot: { available: false }, now: quotaNow });
assert.equal(pendingReset.agy.effectivePct, 0);
assert.equal(pendingReset.web.effectivePct, 49);
assert.equal(pendingReset.mode, 'web_heavy');
assert.equal(pendingReset.recommendedAgyModel, 'flash');
// Relative web_heavy with healthy AGY quota keeps recommendedAgyModel='pro' without contradicting hint text.
const relWebHeavy = dualMode(85, 55);
assert.equal(relWebHeavy.mode, 'web_heavy');
assert.equal(relWebHeavy.recommendedAgyModel, 'pro');
assert.doesNotMatch(relWebHeavy.hint, /降档flash/);
const expiredQuota = { web: { pct5h: 100, pctWeekly: 100, calibratedAt: new Date(quotaNow - 7 * 3600_000).toISOString(), burn5h: [{ at: quotaNow - 6 * 3600_000, delta: 50 }], burnWeekly: [] }, agy: { pct5h: 100, pctWeekly: 100, calibratedAt, burn5h: [], burnWeekly: [] } };
evaluateRouting({ quotaState: expiredQuota, snapshot: { available: false }, now: quotaNow });
assert.equal(expiredQuota.web.burn5h.length, 0);

// P1.4: MCP 3h activity + low Web weekly quota must route agy_heavy without breaking priority rules.
const mcpQuota = {
  web: { pct5h: 100, pctWeekly: 100, calibratedAt, burn5h: [], burnWeekly: [] },
  agy: { pct5h: 100, pctWeekly: 100, calibratedAt, burn5h: [], burnWeekly: [] },
};
const zeroMcp = { calls3h: 0, estTokens3h: 0, available: true };
assert.equal(evaluateRouting({ quotaState: mcpQuota, snapshot: { available: false }, now: quotaNow, mcpUsage3h: zeroMcp }).mode, 'balanced');
assert.equal(evaluateRouting({ quotaState: mcpQuota, snapshot: { available: false }, now: quotaNow, mcpUsage3h: { calls3h: 39, estTokens3h: 79999 } }).mode, 'balanced');
const callsHeavy = evaluateRouting({ quotaState: mcpQuota, snapshot: { available: false }, now: quotaNow, mcpUsage3h: { calls3h: 40, estTokens3h: 0 } });
assert.equal(callsHeavy.mode, 'agy_heavy');
assert.equal(callsHeavy.mcpCalls3h, 40);
const tokensHeavy = evaluateRouting({ quotaState: mcpQuota, snapshot: { available: false }, now: quotaNow, mcpUsage3h: { calls3h: 0, estTokens3h: 80000 } });
assert.equal(tokensHeavy.mode, 'agy_heavy');
assert.equal(tokensHeavy.mcpEstTokens3h, 80000);
const weeklyLowQuota = {
  web: { pct5h: 100, pctWeekly: 30, calibratedAt, burn5h: [], burnWeekly: [] },
  agy: { pct5h: 100, pctWeekly: 40, calibratedAt, burn5h: [], burnWeekly: [] },
};
assert.equal(evaluateRouting({ quotaState: weeklyLowQuota, snapshot: { available: false }, now: quotaNow, mcpUsage3h: zeroMcp }).mode, 'agy_heavy');
const limitedQuota = {
  ...mcpQuota,
  agyRateLimitedUntil: new Date(quotaNow + 600000).toISOString(),
  agy: { ...mcpQuota.agy, rateLimitedUntil: new Date(quotaNow + 600000).toISOString() },
};
assert.equal(evaluateRouting({ quotaState: limitedQuota, snapshot: { available: false }, now: quotaNow, mcpUsage3h: { calls3h: 100, estTokens3h: 200000 } }).mode, 'web_heavy');
const controlDbPath = join(root, 'control-test.sqlite3');
const controlDb = new DatabaseSync(controlDbPath);
controlDb.exec('CREATE TABLE activity(seq INTEGER PRIMARY KEY AUTOINCREMENT, created REAL, est_tokens INTEGER)');
const insertActivity = controlDb.prepare('INSERT INTO activity(created, est_tokens) VALUES (?, ?)');
const nowSec = Date.now() / 1000;
insertActivity.run(nowSec - 60, 1200);
insertActivity.run(nowSec - 3600, 800);
insertActivity.run(nowSec - 4 * 3600, 9999);
controlDb.close();
resetControlUsageCache();
const controlUsage = readControlMcpUsage({ dbPath: controlDbPath, now: Date.now(), force: true });
assert.equal(controlUsage.available, true);
assert.equal(controlUsage.calls3h, 2);
assert.equal(controlUsage.estTokens3h, 2000);
const missingUsage = readControlMcpUsage({ dbPath: join(root, 'missing-control.sqlite3'), now: Date.now(), force: true });
assert.equal(missingUsage.available, false);
assert.equal(missingUsage.calls3h, 0);

assert.equal(normalizePath('.\\Foo\\Bar\\'), 'foo/bar');
assert.equal(normalizePath('C:\\Repo\\Src\\'), 'c:/repo/src');
assert.ok(pathsOverlap('C:\\Repo\\Src', 'c:/repo/src/child/file.mjs'));
assert.ok(!pathsOverlap('C:\\Repo\\Src', 'C:\\Repo\\Src2\\file.mjs'));
for (const bad of ['', '.', '..', '/', 'c:', 'c:/']) {
  assert.throws(() => resolveLeasePath(bad, 'C:\\Repo'));
}
assert.equal(resolveLeasePath('src/App', 'C:\\Repo'), 'c:/repo/src/app');
assert.equal(normalizeWebChatPath(''), '');
assert.equal(normalizeWebChatPath('   '), '');
assert.equal(normalizeWebChatPath('/'), '');
assert.equal(normalizeWebChatPath('/app/abc///'), '/app/abc');
assert.equal(normalizeWebChatPath('/app/abc?tab=chat#latest'), '/app/abc');
assert.equal(normalizeWebChatPath('app/abc'), '/app/abc');
assert.equal(normalizeWebChatPath('https://gemini.google.com/app/abc/?tab=chat#latest'), '/app/abc');
assert.equal(normalizeWebChatPath('https://gemini.google.com/'), '');

const store = new WorkflowStore({ dataDir, bridgeMemoryDir: bridgeDir, agySnapshotPath: join(root, 'no-agy-snapshot.json') });
assert.equal(DEFAULT_SETTINGS.autoRelayEnabled, false, 'auto-wake default must stay off');
assert.equal(store.settings.autoRelayEnabled, false, 'fresh store must start with auto-wake off');
const idleStore = new WorkflowStore({ dataDir: join(root, 'idle-data'), bridgeMemoryDir: bridgeDir, agySnapshotPath: join(root, 'no-agy-snapshot.json') });
const idleCompact = idleStore.snapshot({ compactStatus: true, to: 'web' });
const idleCompactJson = JSON.stringify(idleCompact);
assert.ok(idleCompactJson.length <= 1500, `idle compact status is ${idleCompactJson.length} chars`);
assert.equal(idleCompact.inbox.length, 0);
assert.equal('leases' in idleCompact, false);
assert.equal('presence' in idleCompact, false);
assert.equal('openWindows' in idleCompact, false);
assert.equal('bridgeStatus' in idleCompact, false);
assert.equal(idleCompactJson.includes('renderedReceipt'), false);
let mockConversations = [];
let mockConversationsByLs = {};
let mockListCalls = 0;
let mockSeenLsAddresses = [];
const mockAgyClient = {
  async listConversations(options = {}) {
    mockListCalls += 1;
    if (options.lsAddress) mockSeenLsAddresses.push(options.lsAddress);
    const byAddress = options.lsAddress ? mockConversationsByLs[options.lsAddress] : undefined;
    return { ok: true, conversations: Array.isArray(byAddress) ? byAddress : mockConversations };
  },
  async createConversation() {
    return { ok: false, error: 'mock LS does not create conversations' };
  },
};
let focusedWindowFixture = { ok: false, focusedConversationId: null, panelConversationId: null, windowCount: 0, windows: [] };
const server = createHubServer({
  store,
  token: TOKEN,
  agyClient: mockAgyClient,
  readFocusedWindow: async () => focusedWindowFixture,
});
await new Promise((resolvePromise, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolvePromise);
});
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

async function api(path, { method = 'GET', body, token = TOKEN, origin = '' } = {}) {
  const headers = {};
  if (token) headers['X-Workflow-Token'] = token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (origin) headers.Origin = origin;
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: response.status,
    json: await response.json(),
    headers: response.headers,
  };
}

function rawHostRequest(host) {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path: '/api/health', method: 'GET', headers: { Host: host } }, (res) => {
      let text = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolvePromise({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function readPersistedState() {
  return JSON.parse(readFileSync(join(dataDir, 'workflow-state.json'), 'utf-8'));
}

try {
  const health = await api('/api/health', { token: '' });
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);

  const unauthorized = await api('/api/state', { token: '' });
  assert.equal(unauthorized.status, 401);
  const wrongToken = await api('/api/state', { token: 'b'.repeat(64) });
  assert.equal(wrongToken.status, 401);

  assert.equal((await rawHostRequest('evil.example')).status, 403);
  assert.equal((await rawHostRequest('127.0.0.1')).status, 200);
  const badOrigin = await api('/api/health', { token: '', origin: 'https://evil.example' });
  assert.equal(badOrigin.status, 403);
  const allowedOrigin = 'http://localhost:5173';
  const goodOrigin = await api('/api/health', { token: '', origin: allowedOrigin });
  assert.equal(goodOrigin.status, 200);
  assert.equal(goodOrigin.headers.get('access-control-allow-origin'), allowedOrigin);
  assert.match(goodOrigin.headers.get('vary') || '', /Origin/i);
  const noOrigin = await api('/api/health', { token: '' });
  assert.equal(noOrigin.headers.get('access-control-allow-origin'), null);

  const registration = await api('/api/agy/register-ls', {
    method: 'POST',
    body: { lsAddress: 'http://127.0.0.1:59999', csrfToken: 'top-secret-csrf', conversationId: 'conv-one' },
  });
  assert.equal(registration.status, 200);
  assert.equal(registration.json.registration.csrfToken, undefined);
  assert.equal(registration.json.registration.csrfHash.length, 16);
  assert.equal(registration.json.registration.hasCsrfToken, true);
  assert.equal(registration.json.registration.hubPid, process.pid);
  const persisted = await readPersistedState();
  assert.equal(JSON.stringify(persisted).includes('top-secret-csrf'), false);
  assert.equal(JSON.stringify(persisted).includes('csrfToken'), false);
  const stateAfterRegister = await api('/api/state');
  assert.equal(JSON.stringify(stateAfterRegister.json).includes('csrfToken'), false);

  const handshake = await api('/api/threads/handshake', {
    method: 'POST',
    body: { project: 'demo', projectRoot: 'C:\\Repo', webChatPath: 'C:\\Web\\chat-1', proposal: 'Implement feature' },
  });
  assert.equal(handshake.status, 201);
  const threadId = handshake.json.thread.id;
  assert.ok(threadId);
  assert.equal(handshake.json.thread.threadId, threadId);
  assert.equal(handshake.json.thread.roleAgreement, 'pending');
  assert.equal(handshake.json.thread.webScope, DEFAULT_WEB_SCOPE);
  assert.equal(handshake.json.thread.agyScope, DEFAULT_AGY_SCOPE);
  assert.equal(handshake.json.thread.charterHash, CHARTER_HASH);
  assert.ok(handshake.json.thread.roleBrief.length <= 140);
  assert.equal(handshake.json.roleCharter, DEFAULT_ROLE_CHARTER);

  const sent = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'web', to: 'agy', kind: 'task', title: 'Build it', body: 'Please implement.' },
  });
  assert.equal(sent.status, 201);
  assert.equal(sent.json.budget.overBudget, false);
  assert.equal(sent.json.budgetWarning, undefined);
  const messageId = sent.json.message.id;
  assert.equal((await api('/api/messages/inbox?to=agy&threadId=' + threadId + '&unreadOnly=true')).json.count, 1);
  assert.equal((await api('/api/messages/ack', { method: 'POST', body: { messageIds: [messageId] } })).status, 200);
  const overBudgetMsg = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'web', to: 'agy', kind: 'chat', title: 'Long', body: 'y'.repeat(505) },
  });
  assert.equal(overBudgetMsg.status, 201);
  assert.equal(overBudgetMsg.json.budget.overBudget, true);
  assert.equal(overBudgetMsg.json.budget.limit, 500);
  assert.match(overBudgetMsg.json.budgetWarning, /505.*500/);
  assert.equal((await api('/api/messages/ack', { method: 'POST', body: { messageIds: [overBudgetMsg.json.message.id] } })).status, 200);
  const tooLong = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'web', to: 'agy', body: 'x'.repeat(MAX_MESSAGE_BODY_CHARS + 1) },
  });
  assert.equal(tooLong.status, 400);
  const fyi = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'web', to: 'agy', kind: 'fyi', body: 'no reply needed' },
  });
  assert.equal(fyi.json.message.needsReply, false);
  const question = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'web', to: 'agy', kind: 'question', needsReply: false, body: 'explicit no reply' },
  });
  assert.equal(question.json.message.needsReply, false);
  const defaultQuestion = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'web', to: 'agy', kind: 'question', body: 'default reply' },
  });
  assert.equal(defaultQuestion.json.message.needsReply, true);
  const inboxBigBody = 'z'.repeat(4000);
  await api('/api/messages/send', { method: 'POST', body: { threadId, from: 'web', to: 'agy', body: inboxBigBody } });
  const defaultInbox = await api(`/api/messages/inbox?to=agy&threadId=${threadId}`);
  assert.ok(defaultInbox.json.count <= 5);
  assert.equal(defaultInbox.json.messages.at(-1).body.length, 3000);
  assert.equal(defaultInbox.json.messages.at(-1).truncated, true);

  // --- 3-layer anti-small-task guardrail: Web must not offload small tasks to AGY ---
  const guardTasksBefore = store.state.tasks.length;
  const guardMessagesBefore = store.state.messages.length;
  const guardQuotaSnapshot = structuredClone(store.state.quota);
  const blockedSmallTasks = [
    'git commit and push',
    '同步 agy-profile 配置备份仓',
    '核对状态 检查工作区干净',
    '规则微调 更新 README 文案',
    '按现有架构更新文档并提交',
  ];
  for (const smallText of blockedSmallTasks) {
    const blockedDispatch = await api('/api/tasks/dispatch-agy', {
      method: 'POST',
      body: { threadId, project: 'demo', title: smallText, goal: smallText },
    });
    assert.equal(blockedDispatch.status, 400, `dispatch must be blocked: ${smallText}`);
    assert.equal(blockedDispatch.json.ok, false);
    assert.equal(blockedDispatch.json.blocked, true);
    assert.equal(blockedDispatch.json.code, 'SMALL_TASK_BLOCKED');
    assert.equal(store.state.tasks.length, guardTasksBefore, `blocked dispatch must not enqueue a task: ${smallText}`);

    const blockedSend = await api('/api/messages/send', {
      method: 'POST',
      body: { threadId, from: 'web', to: 'agy', kind: 'task', title: smallText, body: smallText },
    });
    assert.equal(blockedSend.status, 400, `send must be blocked: ${smallText}`);
    assert.equal(blockedSend.json.ok, false);
    assert.equal(blockedSend.json.blocked, true);
    assert.equal(blockedSend.json.code, 'SMALL_TASK_BLOCKED');
    assert.equal(store.state.messages.length, guardMessagesBefore, `blocked send must not enqueue a message: ${smallText}`);
  }

  // Allowed: heavy frontend work (owned path => heavy) is dispatched normally.
  const heavyUiDispatch = await api('/api/tasks/dispatch-agy', {
    method: 'POST',
    body: { project: 'guard-heavy-ui', projectRoot: 'C:/Repo', title: '前端视觉修复', goal: '修复面板视觉样式', ownedPaths: ['C:/Repo/ui/panel.tsx'] },
  });
  assert.equal(heavyUiDispatch.status, 200);
  assert.equal(heavyUiDispatch.json.ok, true);
  await api('/api/leases/release', { method: 'POST', body: { threadId: heavyUiDispatch.json.thread.id, owner: 'agy' } });

  // Allowed: heavy regression/restart work (heavy text) is dispatched normally.
  const heavyRegressionDispatch = await api('/api/tasks/dispatch-agy', {
    method: 'POST',
    body: { project: 'guard-heavy-regression', projectRoot: 'C:/Repo', title: '服务重启与全量回归排障', goal: '重启服务并做全量回归排障' },
  });
  assert.equal(heavyRegressionDispatch.status, 200);
  assert.equal(heavyRegressionDispatch.json.ok, true);

  // Allowed: frontend/ path is heavy even without visual keywords; acceptance "工作区干净" alone is not a small task.
  const heavyFrontendDirDispatch = await api('/api/tasks/dispatch-agy', {
    method: 'POST',
    body: { project: 'guard-heavy-frontend', projectRoot: 'C:/Repo', title: '实现页面', goal: '按定稿实现页面', ownedPaths: ['C:/Repo/frontend/App.tsx'] },
  });
  assert.equal(heavyFrontendDirDispatch.status, 200);
  assert.equal(heavyFrontendDirDispatch.json.ok, true);
  await api('/api/leases/release', { method: 'POST', body: { threadId: heavyFrontendDirDispatch.json.thread.id, owner: 'agy' } });
  const acceptanceOnly = evaluateWebSmallTaskGuard({
    from: 'web', to: 'agy', kind: 'task_dispatch', title: '实现功能', body: '完成实现',
    payload: { acceptance: ['确认工作区干净'] },
  });
  assert.equal(acceptanceOnly.blocked, false);
  const architectureSmall = evaluateWebSmallTaskGuard({
    from: 'web', to: 'agy', kind: 'task_dispatch', title: '按现有架构更新文档并提交', body: '按现有架构更新文档并提交',
  });
  assert.equal(architectureSmall.blocked, true);
  assert.equal(architectureSmall.code, 'SMALL_TASK_BLOCKED');

  // Allowed: exempt message kinds pass even when body mentions commit/push.
  for (const exemptKind of ['web_rollover', 'fyi', 'ack', 'closed']) {
    const exemptSend = await api('/api/messages/send', {
      method: 'POST',
      body: { threadId, from: 'web', to: 'agy', kind: exemptKind, title: '交接', body: 'git commit and push 交接摘要' },
    });
    assert.equal(exemptSend.status, 201, `exempt kind ${exemptKind} must be allowed`);
    assert.equal(exemptSend.json.ok, true);
  }

  // Allowed: agy -> web traffic is never small-task guarded.
  const agyToWebSend = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'agy', to: 'web', kind: 'task_report', title: '回执', body: 'git commit and push 已完成' },
  });
  assert.equal(agyToWebSend.status, 201);
  assert.equal(agyToWebSend.json.ok, true);

  // Allowed: explicit force override bypasses the guard.
  const forcedDispatch = await api('/api/tasks/dispatch-agy', {
    method: 'POST',
    body: { threadId, project: 'demo', title: '[force-agy] git commit and push', goal: 'git commit and push', forceAgy: true },
  });
  assert.equal(forcedDispatch.status, 200);
  assert.equal(forcedDispatch.json.ok, true);

  // Restore quota so guardrail dispatches don't perturb later routing assertions.
  store.state.quota = guardQuotaSnapshot;

  const webClaim = await api('/api/leases/claim', {
    method: 'POST',
    body: { owner: 'web', threadId, paths: ['src/App'] },
  });
  assert.equal(webClaim.status, 200);
  assert.equal(webClaim.json.lease.paths[0], 'c:/repo/src/app');
  const excludedClaim = await api('/api/leases/claim', {
    method: 'POST',
    body: { owner: 'agy', threadId, paths: ['C:\\Repo\\src\\App\\file.ts'], excludeOwner: 'web' },
  });
  assert.equal(excludedClaim.status, 409);
  const excludedCheck = await api('/api/leases/check', {
    method: 'POST',
    body: { owner: 'agy', paths: ['C:\\Repo\\src\\App\\file.ts'], excludeOwner: 'web' },
  });
  assert.equal(excludedCheck.status, 200);
  assert.equal(excludedCheck.json.ok, true);
  for (const bad of ['/', 'c:/', '.', '..', '']) {
    assert.equal((await api('/api/leases/check', { method: 'POST', body: { owner: 'agy', paths: [bad] } })).status, 400);
  }
  await api('/api/leases/release', { method: 'POST', body: { threadId, owner: 'web' } });
  const agyClaim = await api('/api/leases/claim', {
    method: 'POST',
    body: { owner: 'agy', threadId, paths: ['C:\\Repo\\src\\App', 'C:\\Repo\\docs'] },
  });
  assert.equal(agyClaim.status, 200);
  assert.equal(agyClaim.json.lease.paths.length, 2);

  await api('/api/leases/release', { method: 'POST', body: { threadId, owner: 'agy' } });
  const relClaim = await api('/api/leases/claim', {
    method: 'POST',
    body: { owner: 'agy', threadId, paths: ['src/app.py'], projectRoot: 'C:/repo' },
  });
  assert.equal(relClaim.status, 200);
  const relRelease = await api('/api/leases/release', {
    method: 'POST',
    body: { owner: 'agy', paths: ['src/app.py'], projectRoot: 'C:/repo' },
  });
  assert.equal(relRelease.json.released.length, 1);
  assert.equal((await api('/api/state')).json.activeLeases.length, 0);

  assert.equal((await api('/api/leases/claim', {
    method: 'POST',
    body: { owner: 'agy', threadId, paths: ['src/app.py'] },
  })).status, 200);
  const relReleaseThread = await api('/api/leases/release', {
    method: 'POST',
    body: { owner: 'agy', threadId, paths: ['src/app.py'] },
  });
  assert.equal(relReleaseThread.json.released.length, 1);
  assert.equal((await api('/api/state')).json.activeLeases.length, 0);

  const threadB = await api('/api/threads/handshake', {
    method: 'POST',
    body: { project: 'demo-b', projectRoot: 'C:/repo', webChatPath: 'C:\\Web\\chat-b', proposal: 'parallel AGY' },
  });
  const threadBId = threadB.json.thread.id;
  assert.equal((await api('/api/leases/claim', {
    method: 'POST',
    body: { owner: 'agy', threadId, paths: ['C:/repo/src/x.ts'] },
  })).status, 200);
  assert.equal((await api('/api/leases/claim', {
    method: 'POST',
    body: { owner: 'agy', threadId: threadBId, paths: ['C:/repo/src/x.ts'] },
  })).status, 409);
  assert.equal((await api('/api/leases/claim', {
    method: 'POST',
    body: { owner: 'agy', threadId, paths: ['C:/repo/src/x.ts'] },
  })).status, 200);
  await api('/api/leases/release', { method: 'POST', body: { owner: 'agy', threadId } });
  assert.equal((await api('/api/state')).json.activeLeases.length, 0);

  const clamped = await api('/api/settings', {
    method: 'POST',
    body: { autoRelayMaxTurns: 999, autoRelayCooldownSec: 0, leaseTtlMinutes: 999, defaultAgyModel: 'bad' },
  });
  assert.equal(clamped.json.settings.autoRelayMaxTurns, 20);
  assert.equal(clamped.json.settings.autoRelayCooldownSec, 5);
  assert.equal(clamped.json.settings.leaseTtlMinutes, 180);
  assert.equal(clamped.json.settings.defaultAgyModel, 'pro');
  await api('/api/settings', { method: 'POST', body: { autoRelayMaxTurns: 2, autoRelayCooldownSec: 5, leaseTtlMinutes: 30 } });
  await api('/api/messages/ack', { method: 'POST', body: { messageIds: [], incrementAutoRelayThreadId: threadId } });
  const relay2 = await api('/api/messages/ack', { method: 'POST', body: { messageIds: [], incrementAutoRelayThreadId: threadId } });
  assert.equal(relay2.json.thread.autoRelayCount, 2);
  assert.equal(relay2.json.thread.autoRelayLimitReached, true);
  const resetMsg = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'web', to: 'agy', kind: 'chat', body: 'Reset by web send.' },
  });
  assert.equal((await api('/api/threads?threadId=' + threadId)).json.threads[0].autoRelayCount, 0);
  await api('/api/messages/ack', { method: 'POST', body: { messageIds: [], incrementAutoRelayThreadId: threadId } });
  assert.equal((await api('/api/threads/reset-relay', { method: 'POST', body: { threadId } })).status, 200);
  assert.equal((await api('/api/threads?threadId=' + threadId)).json.threads[0].autoRelayCount, 0);
  await api('/api/messages/ack', { method: 'POST', body: { messageIds: [], incrementAutoRelayThreadId: threadId } });
  await api('/api/settings', { method: 'POST', body: { autoRelayEnabled: true } });
  assert.equal((await api('/api/threads?threadId=' + threadId)).json.threads[0].autoRelayCount, 0);
  await api('/api/settings', { method: 'POST', body: { autoRelayEnabled: false } });

  await api('/api/emergency-stop', { method: 'POST', body: { stopped: true } });
  const blocked = [
    ['/api/tasks/dispatch-agy', { threadId, project: 'demo', title: 'Blocked', goal: 'blocked' }],
    ['/api/messages/send', { threadId, from: 'web', to: 'agy', body: 'blocked' }],
    ['/api/leases/claim', { owner: 'agy', threadId, paths: ['C:\\Repo\\blocked'] }],
    ['/api/tasks/complete', { threadId, summary: 'blocked' }],
  ];
  for (const [path, body] of blocked) assert.equal((await api(path, { method: 'POST', body })).status, 423);
  const emergencyBind = await api('/api/threads/bind-web', {
    method: 'POST',
    body: { webChatPath: '/app/emergency-bind', project: 'emergency-bind', createNew: true },
  });
  assert.equal(emergencyBind.status, 201);
  assert.equal((await api('/api/threads/link-agy', {
    method: 'POST',
    body: { threadId: emergencyBind.json.thread.id, agyConversationId: 'conv-emergency-bind' },
  })).status, 200);
  assert.equal((await api('/api/threads/unlink', {
    method: 'POST',
    body: { threadId: emergencyBind.json.thread.id, target: 'both' },
  })).status, 200);
  assert.equal((await api('/api/leases/release', { method: 'POST', body: { threadId, owner: 'agy' } })).status, 200);
  assert.equal((await api('/api/messages/ack', { method: 'POST', body: { messageIds: [] } })).status, 200);
  assert.equal((await api('/api/settings', { method: 'POST', body: { autoRelayMaxTurns: 2 } })).status, 200);
  await api('/api/emergency-stop', { method: 'POST', body: { stopped: false } });

  const dispatch = await api('/api/tasks/dispatch-agy', {
    method: 'POST',
    body: {
      threadId,
      project: 'demo',
      projectRoot: 'C:\\Repo',
      title: 'Feature implementation',
      goal: 'Implement the feature and verify it.',
      mode: 'auto',
      ownedPaths: ['C:\\Repo\\src\\feature'],
      acceptance: ['tests pass'],
    },
  });
  assert.equal(dispatch.status, 200);
  assert.equal(dispatch.json.mode, 'dedicated_session');
  assert.equal(dispatch.json.pending, true);
  assert.equal(dispatch.json.task.status, 'pending_inbox');
  assert.equal(dispatch.json.contract.ok, true);
  assert.equal(dispatch.json.contractWarning, undefined);
  assert.equal(dispatch.json.ls.ok, false);

  const largeSummary = '完成'.repeat(2500);
  const complete = await api('/api/tasks/complete', {
    method: 'POST',
    body: {
      threadId,
      summary: largeSummary,
      filesChanged: Array.from({ length: 35 }, (_, i) => `src/feature/${i}.mjs`),
      diffStat: 'x'.repeat(2000),
      verification: '验证'.repeat(500),
      nextAction: 'Review',
      needsReply: false,
    },
  });
  assert.equal(complete.status, 200);
  assert.equal(complete.json.task.status, 'completed');
  assert.equal(complete.json.thread.status, 'active');
  assert.equal(complete.json.message.to, 'web');
  assert.equal(complete.json.message.needsReply, false);
  assert.equal(complete.json.budget.overBudget, true);
  assert.equal(complete.json.budget.bucket, 'report');
  assert.match(complete.json.budgetWarning, /1500/);
  assert.equal(complete.json.mirror.ok, true);
  const mirrorPath = join(bridgeDir, 'workflow_handoff_latest.md');
  const mirrorBytes = Buffer.byteLength(readFileSync(mirrorPath, 'utf8'), 'utf8');
  assert.ok(mirrorBytes <= 4096, `mirror is ${mirrorBytes} bytes`);
  assert.match(readFileSync(mirrorPath, 'utf8'), /truncated/);
  const afterComplete = await api('/api/state');
  assert.equal(afterComplete.json.activeLeases.length, 0);
  assert.equal(afterComplete.json.hubOnline, true);
  assert.ok(afterComplete.json.hubPort > 0);
  assert.equal('leases' in afterComplete.json, false, 'duplicate leases field must be removed');
  assert.ok(Array.isArray(afterComplete.json.activeLeases));
  assert.ok(afterComplete.json.threads.some((thread) => thread.threadId === threadId));

  await api('/api/messages/ack', { method: 'POST', body: { messageIds: [], incrementAutoRelayThreadId: threadId } });
  assert.equal((await api('/api/threads?threadId=' + threadId)).json.threads[0].autoRelayCount, 1);
  await api('/api/settings', { method: 'POST', body: { autoRelayEnabled: true } });
  const completedAfterToggle = (await api('/api/threads?threadId=' + threadId)).json.threads[0];
  assert.equal(completedAfterToggle.status, 'active');
  assert.equal(completedAfterToggle.autoRelayCount, 0);
  await api('/api/settings', { method: 'POST', body: { autoRelayEnabled: false } });

  const compact = await api('/api/state?view=compact&to=web');
  assert.equal(compact.status, 200);
  assert.equal(compact.json.recentMessages, undefined);
  assert.equal(compact.json.tasks, undefined);
  assert.equal(compact.json.roleCharter, DEFAULT_ROLE_CHARTER);
  assert.equal(compact.json.charterHash, CHARTER_HASH);
  assert.equal(typeof compact.json.webMountHash, 'string');
  assert.equal(compact.json.webMountHash.length, 12);
  assert.equal(compact.json.relayPolicy.charterHash, CHARTER_HASH);
  assert.ok(Array.isArray(compact.json.relayPolicy.noReplyKinds));
  assert.equal(compact.json.relayPolicy.idleMs, 2500);
  assert.equal(compact.json.routing.mode, 'balanced');
  assert.equal(JSON.stringify(compact.json).includes('csrfToken'), false);
  assert.equal(compact.json.threads[0].proposal, undefined);
  assert.equal(compact.json.threads[0].charterHash, CHARTER_HASH);
  assert.ok(Array.isArray(compact.json.inbox));
  assert.ok(compact.json.inbox.length <= 5);
  assert.ok(compact.json.unreadCount >= 1);
  const bigInboxItem = compact.json.inbox.find((message) => message.bodyLength === largeSummary.length);
  assert.ok(bigInboxItem);
  assert.equal(bigInboxItem.truncated, true);
  assert.equal(bigInboxItem.body.length, 1600);
  assert.equal(typeof bigInboxItem.renderedReceipt, 'string');
  assert.ok(bigInboxItem.renderedReceipt.length <= 2400);
  assert.match(bigInboxItem.renderedReceipt, /\[Antigravity 回执\]/);

  const reportBody = 'R'.repeat(1500);
  const reportSend = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'agy', to: 'web', kind: 'task_report', title: '1500 report', body: reportBody },
  });
  assert.equal(reportSend.status, 201);
  const statusWithReport = await api('/api/status?view=compact&to=web');
  assert.equal(statusWithReport.status, 200);
  const reportItem = statusWithReport.json.inbox.find((message) => message.id === reportSend.json.message.id);
  assert.ok(reportItem);
  assert.equal(reportItem.bodyLength, 1500);
  assert.equal(reportItem.body, reportBody);
  assert.equal(reportItem.truncated, false);
  assert.equal('renderedReceipt' in reportItem, false);
  assert.equal('leases' in statusWithReport.json, false);
  assert.equal('presence' in statusWithReport.json, false);
  assert.equal('openWindows' in statusWithReport.json, false);
  assert.equal('bridgeStatus' in statusWithReport.json, false);

  // Compact status keeps unread bodies readable while trimming secondary metadata first.
  const slimStatus = await api('/api/status?view=compact&to=web&limit=5&maxBodyChars=800');
  assert.equal(slimStatus.status, 200);
  assert.equal('leases' in slimStatus.json, false);
  assert.equal('presence' in slimStatus.json, false);
  assert.equal('openWindows' in slimStatus.json, false);
  assert.equal('bridgeStatus' in slimStatus.json, false);
  assert.equal(slimStatus.json.threads.every((thread) => !('roleBrief' in thread)), true);
  assert.equal(slimStatus.json.inbox.every((message) => !('renderedReceipt' in message)), true);
  assert.ok(slimStatus.json.inbox.every((message) => message.body.length <= 800));
  assert.ok(slimStatus.json.inbox.some((message) => message.body.length >= 240), 'explicit maxBodyChars=800 must not be crushed to tiny text');
  assert.ok(JSON.stringify(slimStatus.json).length <= 5380, `compact status is ${JSON.stringify(slimStatus.json).length} chars`);
  const savedTasks = store.state.tasks;
  const savedMessages = store.state.messages;
  const nowStamp = new Date().toISOString();
  store.state.tasks = Array.from({ length: 20 }, (_, i) => ({
    id: `verbose-task-${i}`, threadId, status: 'completed', goal: `g${i}`.repeat(1500), createdAt: nowStamp,
    result: { summary: `s${i}`.repeat(1500) },
  }));
  store.state.messages = Array.from({ length: 20 }, (_, i) => ({
    id: `verbose-msg-${i}`, threadId, to: 'web', from: 'agy', kind: 'chat', body: `v${i}`.repeat(1500), createdAt: nowStamp, unread: false,
  }));
  store.save();
  const verboseStatus = await api('/api/status?verbose=1&view=compact&to=web');
  assert.equal(verboseStatus.status, 200);
  assert.equal('leases' in verboseStatus.json, false);
  assert.equal(typeof verboseStatus.json.bridgeStatus, 'object');
  assert.ok(Array.isArray(verboseStatus.json.openWindows));
  assert.equal(typeof verboseStatus.json.presence, 'object');
  assert.ok(verboseStatus.json.threads.every((thread) => typeof thread.roleBrief === 'string'));
  assert.equal(verboseStatus.json.tasks.length, 15);
  assert.equal(verboseStatus.json.recentMessages.length, 15);
  assert.equal(verboseStatus.json.totalTasks, 20);
  assert.equal(verboseStatus.json.totalMessages, 20);
  assert.ok(verboseStatus.json.tasks.every((task) => task.goal.length <= 1000));
  assert.ok(verboseStatus.json.recentMessages.every((message) => message.body.length <= 1000 && message.truncated === true));
  store.state.tasks = savedTasks;
  store.state.messages = savedMessages;
  store.save();

  // Explicit threadId/thread_id in compact mode keeps the target thread and matches it.
  const focusedStatus = await api(`/api/status?view=compact&to=web&threadId=${threadId}`);
  assert.equal(focusedStatus.status, 200);
  assert.equal(focusedStatus.json.matchedThreadId, threadId);
  assert.ok(focusedStatus.json.threads.some((thread) => thread.id === threadId));
  assert.equal(focusedStatus.json.threads.filter((thread) => thread.id === threadId).length, 1);
  assert.ok(JSON.stringify(focusedStatus.json).length <= 9380);
  assert.equal('presence' in focusedStatus.json, false);
  assert.equal('openWindows' in focusedStatus.json, false);
  assert.equal('bridgeStatus' in focusedStatus.json, false);
  const focusedAlias = await api(`/api/status?view=compact&to=web&thread_id=${threadId}`);
  assert.equal(focusedAlias.status, 200);
  assert.equal(focusedAlias.json.matchedThreadId, threadId);
  assert.ok(focusedAlias.json.threads.some((thread) => thread.id === threadId));
  const focusedStateCompact = await api(`/api/state?view=compact&to=web&threadId=${threadId}`);
  assert.equal(focusedStateCompact.status, 200);
  assert.equal(focusedStateCompact.json.matchedThreadId, threadId);
  assert.ok(focusedStateCompact.json.threads.some((thread) => thread.id === threadId));
  assert.equal(focusedStateCompact.json.threads.filter((thread) => thread.id === threadId).length, 1);

  const quotaInitial = await api('/api/quota');
  assert.equal(quotaInitial.status, 200);
  assert.equal(quotaInitial.json.routing.mode, 'balanced');
  assert.ok(quotaInitial.json.quota.web.burn5h.length > 0);
  assert.ok(quotaInitial.json.quota.web.burnWeekly.length > 0);
  const rateLimited = await api('/api/quota/signal', {
    method: 'POST',
    body: { side: 'agy', kind: 'rate_limit', retryAfterSec: 300, reason: 'HTTP 429 RESOURCE_EXHAUSTED' },
  });
  assert.equal(rateLimited.status, 200);
  assert.equal(rateLimited.json.routing.mode, 'web_heavy');
  assert.equal(rateLimited.json.routing.recommendedAgyModel, 'flash');
  const limitedQuota = await api('/api/quota');
  assert.equal(limitedQuota.json.quota.agy.pct5h, 0);
  assert.equal(limitedQuota.json.quota.agy.burn5h.length, 0);
  const clearedLimit = await api('/api/quota/signal', {
    method: 'POST',
    body: { side: 'agy', kind: 'clear', cleared: true },
  });
  assert.equal(clearedLimit.status, 200);
  assert.equal(clearedLimit.json.routing.mode, 'balanced');
  const calibration = await api('/api/quota/calibrate', {
    method: 'POST',
    body: {
      web: { pct5h: 33, pctWeekly: 57 },
      agy: { pct5h: 67, pctWeekly: 67 },
    },
  });
  assert.equal(calibration.status, 200);
  assert.equal(calibration.json.routing.label, 'AGY主力 W33/A67 (33:67)');
  assert.equal(buildRelayPolicy(calibration.json.routing).routingLabel, 'AGY主力 W33/A67 (33:67)');
  assert.equal((await api('/api/quota/calibrate', { method: 'POST', body: { web: { pct5h: 101 } } })).status, 400);
  assert.equal((await api('/api/quota/calibrate', { method: 'POST', body: {} })).status, 400);


  const snapPath = join(root, 'agy-snapshot.json');
  writeFileSync(snapPath, JSON.stringify({
    updatedAtMs: Date.now(),
    runningCount: 0,
    activeConversation: { cascadeId: 'c1', usedPct: 82.5, sessionCostUsd: 4.2, sessionAnomalyCount: 1 },
  }));
  const quotaStore = new WorkflowStore({
    dataDir: join(root, 'quota-data'),
    agySnapshotPath: snapPath,
    routingThresholds: { web3hLimit: 2, web24hLimit: 10, agyHighContextPct: 75 },
  });
  const highCtxRouting = quotaStore.getRouting();
  assert.equal(highCtxRouting.agy.usedPct, 82.5);
  assert.match(highCtxRouting.highContextWarning, /82\.5%/);
  writeFileSync(snapPath, JSON.stringify({
    updatedAtMs: Date.now(),
    runningCount: 0,
    activeConversation: { cascadeId: 'c1', usedPct: 30, sessionCostUsd: 1.0, sessionAnomalyCount: 0 },
  }));
  quotaStore.recordWebActivity();
  quotaStore.recordWebActivity();
  assert.equal(quotaStore.getRouting().mode, 'agy_heavy');
  quotaStore.recordAgyRateLimit({ retryAfterSec: 600, reason: '429' });
  assert.equal(quotaStore.getRouting().mode, 'conserve');

  const costSnap = join(root, 'agy-cost-snapshot.json');
  const costStore = new WorkflowStore({ dataDir: join(root, 'cost-data'), agySnapshotPath: costSnap });
  costStore.calibrateQuota({ agy: { pct5h: 67, pctWeekly: 67, source: 'manual' } });
  assert.equal(costStore.state.quota.agy.lastSnapshotCostUsd, null);
  writeFileSync(costSnap, JSON.stringify({ updatedAtMs: Date.now(), activeConversation: { cascadeId: 'sess-a', sessionCostUsd: 50 } }));
  const firstCost = costStore.getRouting();
  assert.equal(firstCost.agy.effectivePct, 67);
  assert.equal(costStore.state.quota.agy.burn5h.length, 0);
  writeFileSync(costSnap, JSON.stringify({ updatedAtMs: Date.now(), activeConversation: { cascadeId: 'sess-a', sessionCostUsd: 52 } }));
  const secondCost = costStore.getRouting();
  assert.equal(secondCost.agy.pct5h, 67);
  assert.equal(secondCost.agy.pctWeekly, 67);
  assert.equal(secondCost.agy.effectivePct, 62);
  writeFileSync(costSnap, JSON.stringify({ updatedAtMs: Date.now(), activeConversation: { cascadeId: 'sess-b', sessionCostUsd: 180 } }));
  const switchedSession = costStore.getRouting();
  assert.equal(switchedSession.agy.effectivePct, 62);
  assert.equal(switchedSession.agy.lastSnapshotCascadeId ?? costStore.state.quota.agy.lastSnapshotCascadeId, 'sess-b');
  costStore.calibrateQuota({ agy: { pct5h: 96, pctWeekly: 62.3, source: 'agy_redux' } });
  writeFileSync(costSnap, JSON.stringify({ updatedAtMs: Date.now(), activeConversation: { cascadeId: 'sess-b', sessionCostUsd: 260 } }));
  const reduxProtected = costStore.getRouting();
  assert.equal(reduxProtected.agy.pct5h, 96);
  assert.equal(reduxProtected.agy.pctWeekly, 62.3);
  assert.equal(reduxProtected.agy.effectivePct, 62.3);

  const rollThreadRes = await api('/api/threads/handshake', {
    method: 'POST',
    body: { project: 'rollover', webChatPath: '/app/rollover-old', agyConversationId: 'conv-rollover-1', proposal: 'rollover test' },
  });
  assert.equal(rollThreadRes.status, 201);
  const rollThreadId = rollThreadRes.json.thread.id;
  const rollStart = await api('/api/rollovers/start', {
    method: 'POST',
    body: { threadId: rollThreadId, fromWebChatPath: '/app/rollover-old', handoffBrief: 'continue in new chat', ttlSeconds: 300 },
  });
  assert.equal(rollStart.status, 200);
  const rollToken = rollStart.json.rollover.token;
  assert.equal(rollStart.json.rollover.token.length, 16);
  assert.equal(rollStart.json.rollover.status, 'pending_navigate');
  assert.equal(rollStart.json.rollover.initiatedBy, 'web_ai');
  assert.equal((await api('/api/threads?threadId=' + rollThreadId)).json.threads[0].webChatPath, '/app/rollover-old');
  const rollMatched = await api(`/api/state?rolloverToken=${rollToken}`);
  assert.equal(rollMatched.json.matchedRollover.token, rollToken);
  const activeRoll = await api('/api/state?view=compact&to=web&webChatPath=/app/rollover-old');
  assert.equal(activeRoll.json.activeRolloverForPath.token, rollToken);
  assert.equal(activeRoll.json.activeRolloverForPath.status, 'pending_navigate');
  const unrelatedBefore = await api('/api/state?view=compact&to=web&webChatPath=/u/1/app/unrelated123');
  assert.equal(unrelatedBefore.json.activeRolloverForPath, null);
  assert.equal(unrelatedBefore.json.matchedRollover, undefined);
  assert.equal(JSON.stringify(unrelatedBefore.json).includes(rollToken), false);
  const sentFirst = await api('/api/rollovers/mark-sent', { method: 'POST', body: { token: rollToken } });
  assert.equal(sentFirst.status, 200);
  assert.equal(sentFirst.json.alreadySent, false);
  assert.equal(sentFirst.json.rollover.status, 'sending');
  const sentSecond = await api('/api/rollovers/mark-sent', { method: 'POST', body: { token: rollToken } });
  assert.equal(sentSecond.status, 200);
  assert.equal(sentSecond.json.alreadySent, true);
  const rollComplete = await api('/api/rollovers/complete', {
    method: 'POST',
    body: { token: rollToken, newWebChatPath: '/app/rollover-new', newWebChatTitle: 'New chat' },
  });
  assert.equal(rollComplete.status, 200);
  assert.equal(rollComplete.json.thread.webChatPath, '/app/rollover-new');
  assert.equal(rollComplete.json.thread.agyConversationId, 'conv-rollover-1');
  assert.equal(rollComplete.json.fromWebChatPath, '/app/rollover-old');
  assert.equal(rollComplete.json.newWebChatPath, '/app/rollover-new');
  assert.equal((await api(`/api/state?rolloverToken=${rollToken}`)).json.matchedRollover, undefined);
  const oldTab = await api('/api/state?view=compact&to=web&webChatPath=/app/rollover-old');
  assert.equal(oldTab.json.matchedThreadId, null);
  assert.equal(oldTab.json.activeRolloverForPath, null);
  assert.deepEqual(oldTab.json.inbox, []);
  const unrelatedChat = await api('/api/state?view=compact&to=web&webChatPath=/u/1/app/unrelated123');
  assert.equal(unrelatedChat.json.matchedThreadId, null);
  assert.equal(unrelatedChat.json.activeRolloverForPath, null);
  assert.equal(unrelatedChat.json.matchedRollover, undefined);
  assert.equal(JSON.stringify(unrelatedChat.json).includes(rollToken), false);

  const rollStart2 = await api('/api/rollovers/start', {
    method: 'POST',
    body: { threadId: rollThreadId, fromWebChatPath: '/app/rollover-new' },
  });
  const rollToken2 = rollStart2.json.rollover.token;
  for (const invalidPath of ['/app', '/u/1/app', '/app/rollover-new']) {
    const invalid = await api('/api/rollovers/complete', {
      method: 'POST',
      body: { token: rollToken2, newWebChatPath: invalidPath },
    });
    assert.equal(invalid.status, 400);
  }
  assert.equal((await api(`/api/state?rolloverToken=${rollToken2}`)).json.matchedRollover.token, rollToken2);
  const conflictThread = await api('/api/threads/handshake', {
    method: 'POST',
    body: { project: 'rollover-b', webChatPath: '/app/rollover-conflict', agyConversationId: 'conv-rollover-2', proposal: 'conflict' },
  });
  assert.equal(conflictThread.status, 201);
  const conflictComplete = await api('/api/rollovers/complete', {
    method: 'POST',
    body: { token: rollToken2, newWebChatPath: '/app/rollover-conflict' },
  });
  assert.equal(conflictComplete.status, 409);
  assert.equal((await api('/api/threads?threadId=' + rollThreadId)).json.threads[0].webChatPath, '/app/rollover-new');
  assert.equal((await api(`/api/state?rolloverToken=${rollToken2}`)).json.matchedRollover.token, rollToken2);

  const cancel = await api('/api/rollovers/cancel', { method: 'POST', body: { token: rollToken2 } });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.json.cancelled, true);
  assert.equal((await api(`/api/state?rolloverToken=${rollToken2}`)).json.matchedRollover, undefined);
  assert.equal((await api('/api/threads?threadId=' + rollThreadId)).json.threads[0].webChatPath, '/app/rollover-new');

  const ttlStart = await api('/api/rollovers/start', {
    method: 'POST',
    body: { threadId: rollThreadId, fromWebChatPath: '/app/rollover-new', ttlSeconds: 30 },
  });
  const ttlToken = ttlStart.json.rollover.token;
  const expired = store.state.rollovers.find((item) => item.token === ttlToken);
  expired.expiresAt = new Date(Date.now() - 1000).toISOString();
  store.save();
  const expiredComplete = await api('/api/rollovers/complete', {
    method: 'POST',
    body: { token: ttlToken, newWebChatPath: '/app/rollover-expired-new' },
  });
  assert.equal(expiredComplete.status, 404);
  assert.equal((await api('/api/threads?threadId=' + rollThreadId)).json.threads[0].webChatPath, '/app/rollover-new');
  const cancelAgain = await api('/api/rollovers/cancel', { method: 'POST', body: { threadId: rollThreadId } });
  assert.equal(cancelAgain.json.cancelled, false);

  const linkedHandshake = await api('/api/threads/handshake', {
    method: 'POST',
    body: { project: 'linked', webChatPath: 'C:\\Web\\chat-2', agyConversationId: 'conv-linked', proposal: 'linked mode' },
  });
  const linkedId = linkedHandshake.json.thread.id;
  const linkedDispatch = await api('/api/tasks/dispatch-agy', {
    method: 'POST',
    body: { threadId: linkedId, project: 'linked', title: 'Linked work', goal: 'Use linked window', mode: 'auto' },
  });
  assert.equal(linkedDispatch.status, 200);
  assert.equal(linkedDispatch.json.mode, 'linked_window');
  assert.equal(linkedDispatch.json.pending, false);

  // Messaging optimizations: receipt overlap dedupe + field cap, send idempotency, inbox afterId/autoAck, ack single-save, dispatch model=auto
  const receiptDeduped = renderReceipt({
    kind: 'task_report',
    title: 'Task completed',
    body: '已完成全部验证：4/4 套件全绿（test-hub-and-leases PASS），无额外风险。\n下一步：直接原地闭环无需回复。',
    payload: {
      verification: '4/4 套件全绿 - test-hub-and-leases PASS，无额外风险',
      nextAction: '直接原地闭环，无需回复',
      diffStat: 'a'.repeat(400),
    },
  });
  assert.equal(receiptDeduped.includes('\n验证：'), false);
  assert.equal(receiptDeduped.split('下一步：').length - 1, 1);
  assert.match(receiptDeduped, /\n变更统计：a{319}…/);
  const receiptTerminal = renderReceipt({ kind: 'task_report', title: 'Done', body: '已部署并验证完成。', needsReply: false });
  assert.match(receiptTerminal, /\[终态回执：验收 PASS 请原地闭环，无需再向 AGY 往返回复\]$/);
  const receiptTerminalWithHint = renderReceipt({ kind: 'task_report', title: 'Done', body: '已完成，无需往返。', needsReply: false });
  assert.equal(receiptTerminalWithHint.includes('[终态回执：'), false);
  const receiptNonTerminal = renderReceipt({ kind: 'task_report', title: 'Need review', body: '请审阅改动。', needsReply: true });
  assert.equal(receiptNonTerminal.includes('[终态回执：'), false);
  const receiptTerminalTruncated = renderReceipt({
    kind: 'task_report',
    title: 'Long done',
    body: 'b'.repeat(2600),
    needsReply: false,
    payload: { nextAction: '原地闭环无需回复' },
  });
  assert.ok(receiptTerminalTruncated.length <= 2400);
  assert.match(receiptTerminalTruncated, /…\[已截断，完整内容请查本地记忆锚点\/日志\]\n\[终态回执：验收 PASS 请原地闭环，无需再向 AGY 往返回复\]$/);
  const receiptTerminalTruncatedWithEarlyHint = renderReceipt({
    kind: 'task_report',
    title: 'Long done with hint',
    body: '验收通过，无需回复。' + 'c'.repeat(2600),
    needsReply: false,
  });
  assert.ok(receiptTerminalTruncatedWithEarlyHint.length <= 2400);
  assert.equal(receiptTerminalTruncatedWithEarlyHint.includes('[终态回执：'), false);

  const optThread = (await api('/api/threads/handshake', {
    method: 'POST',
    body: { project: 'opt-msg', webChatPath: 'C:\\Web\\opt-msg', proposal: 'messaging optimization' },
  })).json.thread.id;
  const burnBefore = (await api('/api/quota')).json.quota.web.burn5h.length;
  const firstKeyed = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId: optThread, from: 'web', to: 'agy', kind: 'chat', title: 'Sync', body: 'Hello dedupe', dedupeKey: 'k-1' },
  });
  assert.equal(firstKeyed.status, 201);
  assert.equal(firstKeyed.json.deduplicated, false);
  const dupKeyed = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId: optThread, from: 'web', to: 'agy', kind: 'chat', title: 'Sync', body: 'Different text same key', dedupeKey: 'k-1' },
  });
  assert.equal(dupKeyed.status, 200);
  assert.equal(dupKeyed.json.deduplicated, true);
  assert.equal(dupKeyed.json.message.id, firstKeyed.json.message.id);
  const dupRecent = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId: optThread, from: 'web', to: 'agy', kind: 'chat', title: 'Sync', body: 'Hello dedupe' },
  });
  assert.equal(dupRecent.status, 200);
  assert.equal(dupRecent.json.deduplicated, true);
  assert.equal(dupRecent.json.message.id, firstKeyed.json.message.id);
  assert.equal((await api('/api/quota')).json.quota.web.burn5h.length, burnBefore + 1);

  const secondMsg = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId: optThread, from: 'web', to: 'agy', kind: 'chat', body: 'Second cursor msg' },
  });
  assert.equal(secondMsg.status, 201);
  const afterCursor = await api(`/api/messages/inbox?to=agy&threadId=${optThread}&unreadOnly=true&afterId=${firstKeyed.json.message.id}&autoAck=true`);
  assert.equal(afterCursor.status, 200);
  assert.equal(afterCursor.json.count, 1);
  assert.equal(afterCursor.json.messages[0].id, secondMsg.json.message.id);
  assert.deepEqual(afterCursor.json.ackedIds, [secondMsg.json.message.id]);
  const repeatAck = await api('/api/messages/ack', {
    method: 'POST',
    body: { messageIds: [secondMsg.json.message.id], deliveryState: 'acknowledged' },
  });
  assert.equal(repeatAck.status, 200);
  assert.deepEqual(repeatAck.json.acked, []);
  const singleSaveStore = new WorkflowStore({ dataDir: join(root, 'ack-single-save') });
  const ssThread = singleSaveStore.upsertThread({ project: 'ss', webChatPath: 'C:\\Web\\ss' }).thread;
  const ssMsg = singleSaveStore.sendMessage({ threadId: ssThread.id, from: 'agy', to: 'web', body: 'ack once' });
  let saveCount = 0;
  const origSave = singleSaveStore.save.bind(singleSaveStore);
  singleSaveStore.save = () => { saveCount += 1; return origSave(); };
  assert.deepEqual(singleSaveStore.ackMessages([ssMsg.id], 'acknowledged'), [ssMsg.id]);
  assert.equal(saveCount, 1);
  assert.deepEqual(singleSaveStore.ackMessages([ssMsg.id], 'acknowledged'), []);
  assert.equal(saveCount, 1);

  await api('/api/quota/signal', { method: 'POST', body: { side: 'agy', kind: 'rate_limit', retryAfterSec: 300, reason: 'auto model test' } });
  const autoModelDispatch = await api('/api/tasks/dispatch-agy', {
    method: 'POST',
    body: { threadId: optThread, project: 'opt-msg', title: 'Adaptive model', goal: 'Downgrade on web_heavy', model: 'auto' },
  });
  assert.equal(autoModelDispatch.status, 200);
  assert.equal(autoModelDispatch.json.task.model, 'flash');
  assert.equal(autoModelDispatch.json.contract.ok, false);
  assert.deepEqual(autoModelDispatch.json.contract.missing, ['acceptance', 'ownedPaths']);
  const linkedNoDowngrade = await api('/api/tasks/dispatch-agy', {
    method: 'POST',
    body: {
      threadId: linkedId, project: 'linked', mode: 'linked_window',
      title: '前端1:1工程落地与实机验收', goal: '按定稿完成前端1:1工程落地并实机验收',
    },
  });
  assert.equal(linkedNoDowngrade.status, 200);
  assert.equal(linkedNoDowngrade.json.mode, 'linked_window');
  assert.notEqual(linkedNoDowngrade.json.task.model, 'flash');
  assert.equal(linkedNoDowngrade.json.task.model, store.settings.defaultAgyModel);
  assert.match(autoModelDispatch.json.contractWarning, /acceptance.*ownedPaths/);
  const explicitModelDispatch = await api('/api/tasks/dispatch-agy', {
    method: 'POST',
    body: { threadId: optThread, project: 'opt-msg', title: 'Explicit model', goal: 'Keep pro', model: 'pro' },
  });
  assert.equal(explicitModelDispatch.status, 200);
  assert.equal(explicitModelDispatch.json.task.model, 'pro');
  await api('/api/quota/signal', { method: 'POST', body: { side: 'agy', kind: 'clear', cleared: true } });

  // Multi-conversation 1:1 linking: strict Web path isolation and binding.
  const emptyWebThread = await api('/api/threads/handshake', {
    method: 'POST',
    body: { project: 'isolation-empty', proposal: 'no web chat yet' },
  });
  assert.equal(emptyWebThread.status, 201);
  const emptyWebThreadId = emptyWebThread.json.thread.id;
  assert.equal(emptyWebThread.json.thread.webChatPath, '');
  await api('/api/messages/send', {
    method: 'POST',
    body: { threadId: emptyWebThreadId, from: 'agy', to: 'web', kind: 'note', body: 'must-not-leak-across-web-paths' },
  });
  const isolatedCompact = await api('/api/state?view=compact&to=web&webChatPath=/app/new-chat');
  assert.equal(isolatedCompact.status, 200);
  assert.equal(isolatedCompact.json.inbox.length, 0);
  assert.equal(isolatedCompact.json.unreadCount, 0);
  assert.equal(isolatedCompact.json.matchedThreadId, null);
  assert.ok(isolatedCompact.json.threads.some((thread) => thread.id === emptyWebThreadId));
  assert.equal(isolatedCompact.json.threads.find((thread) => thread.id === emptyWebThreadId).webChatPath, '');
  const isolatedInbox = await api('/api/messages/inbox?to=web&webChatPath=/app/new-chat');
  assert.equal(isolatedInbox.status, 200);
  assert.equal(isolatedInbox.json.count, 0);
  assert.equal(isolatedInbox.json.total, 0);

  const bindCreated = await api('/api/threads/bind-web', {
    method: 'POST',
    body: {
      webChatPath: 'https://gemini.google.com/app/new-chat/?tab=chat#latest',
      project: 'bind-new',
      projectRoot: 'C:\\BindNew',
    },
  });
  assert.equal(bindCreated.status, 201);
  assert.equal(bindCreated.json.ok, true);
  assert.equal(bindCreated.json.created, true);
  assert.equal(bindCreated.json.thread.webChatPath, '/app/new-chat');
  assert.equal(bindCreated.json.thread.project, 'bind-new');
  assert.equal(bindCreated.json.thread.projectRoot, 'C:\\BindNew');
  assert.equal(bindCreated.json.roleCharter, DEFAULT_ROLE_CHARTER);
  assert.equal(bindCreated.json.charterHash, CHARTER_HASH);
  const boundThreadId = bindCreated.json.thread.id;
  await api('/api/messages/send', {
    method: 'POST',
    body: { threadId: boundThreadId, from: 'agy', to: 'web', kind: 'task_report', body: 'bound-only-message' },
  });
  const matchedCompact = await api('/api/state?view=compact&to=web&webChatPath=https://gemini.google.com/app/new-chat');
  assert.equal(matchedCompact.status, 200);
  assert.equal(matchedCompact.json.matchedThreadId, boundThreadId);
  assert.equal(matchedCompact.json.unreadCount, 1);
  assert.equal(matchedCompact.json.inbox.length, 1);
  assert.equal(matchedCompact.json.inbox[0].threadId, boundThreadId);
  assert.match(matchedCompact.json.inbox[0].body, /bound-only-message/);
  const matchedInbox = await api('/api/messages/inbox?to=web&webChatPath=/app/new-chat/');
  assert.equal(matchedInbox.status, 200);
  assert.equal(matchedInbox.json.count, 1);
  assert.equal(matchedInbox.json.messages[0].threadId, boundThreadId);

  const bindExisting = await api('/api/threads/bind-web', {
    method: 'POST',
    body: {
      threadId: emptyWebThreadId,
      webChatPath: '/app/existing-chat/',
      project: 'should-not-overwrite',
      projectRoot: 'C:\\ExistingRoot',
    },
  });
  assert.equal(bindExisting.status, 200);
  assert.equal(bindExisting.json.created, false);
  assert.equal(bindExisting.json.thread.id, emptyWebThreadId);
  assert.equal(bindExisting.json.thread.webChatPath, '/app/existing-chat');
  assert.equal(bindExisting.json.thread.project, 'isolation-empty');
  assert.equal(bindExisting.json.thread.projectRoot, 'C:\\ExistingRoot');

  assert.equal((await api('/api/threads/bind-web', {
    method: 'POST',
    body: { threadId: 'missing-thread', webChatPath: '/app/missing' },
  })).status, 404);
  for (const invalidPath of ['', '/', 'https://evil.example/app/nope', 'https://gemini.google.com/']) {
    assert.equal((await api('/api/threads/bind-web', {
      method: 'POST',
      body: { webChatPath: invalidPath },
    })).status, 400);
  }
  assert.equal((await api('/api/threads?webChatPath=/app/nope')).json.threads.length, 0);

  const exclusiveOne = await api('/api/threads/bind-web', {
    method: 'POST',
    body: { webChatPath: '/app/a', project: 'exclusive-one', createNew: true },
  });
  const exclusiveOneId = exclusiveOne.json.thread.id;
  assert.equal(exclusiveOne.status, 201);
  const exclusiveTwo = await api('/api/threads/bind-web', {
    method: 'POST',
    body: { webChatPath: '/app/b', project: 'exclusive-two', createNew: true },
  });
  const exclusiveTwoId = exclusiveTwo.json.thread.id;
  assert.equal(exclusiveTwo.status, 201);
  assert.notEqual(exclusiveOneId, exclusiveTwoId);
  const reboundWeb = await api('/api/threads/bind-web', {
    method: 'POST',
    body: { threadId: exclusiveTwoId, webChatPath: 'https://gemini.google.com/app/a/' },
  });
  assert.equal(reboundWeb.status, 200);
  assert.equal(reboundWeb.json.created, false);
  assert.equal(reboundWeb.json.thread.id, exclusiveTwoId);
  const exclusiveOneAfter = await api(`/api/threads?threadId=${exclusiveOneId}`);
  assert.equal(exclusiveOneAfter.json.threads[0].webChatPath, '');
  assert.equal((await api(`/api/threads?threadId=${exclusiveTwoId}`)).json.threads[0].webChatPath, '/app/a');
  const exclusiveThree = await api('/api/threads/bind-web', {
    method: 'POST',
    body: { webChatPath: '/app/a', project: 'exclusive-three', createNew: true },
  });
  assert.equal(exclusiveThree.status, 201);
  assert.notEqual(exclusiveThree.json.thread.id, exclusiveTwoId);
  assert.equal((await api(`/api/threads?threadId=${exclusiveTwoId}`)).json.threads[0].webChatPath, '');
  assert.equal((await api(`/api/threads?threadId=${exclusiveThree.json.thread.id}`)).json.threads[0].webChatPath, '/app/a');

  // Each AGY conversation can own an independent thread, and links stay exclusive.
  const convA = await api('/api/threads/link-agy', {
    method: 'POST',
    body: { agyConversationId: 'conv-multi-a', project: 'multi-a', projectRoot: 'C:/MultiA', createNew: true },
  });
  assert.equal(convA.status, 200);
  assert.equal(convA.json.created, true);
  const convAThreadId = convA.json.thread.id;
  assert.equal(convA.json.thread.agyConversationId, 'conv-multi-a');
  assert.equal(convA.json.thread.projectRoot, 'C:/MultiA');
  assert.equal(convA.json.thread.webChatPath, '');
  const convB = await api('/api/threads/link-agy', {
    method: 'POST',
    body: { agyConversationId: 'conv-multi-b', project: 'multi-b', createNew: true },
  });
  assert.equal(convB.status, 200);
  assert.equal(convB.json.created, true);
  const convBThreadId = convB.json.thread.id;
  assert.notEqual(convBThreadId, convAThreadId);
  assert.equal(convB.json.thread.agyConversationId, 'conv-multi-b');
  assert.equal((await api('/api/threads?agyConversationId=conv-multi-a')).json.threads.length, 1);
  assert.equal((await api('/api/threads?agyConversationId=conv-multi-a')).json.threads[0].id, convAThreadId);
  const convBRebind = await api('/api/threads/link-agy', {
    method: 'POST',
    body: { threadId: convAThreadId, agyConversationId: 'conv-multi-b' },
  });
  assert.equal(convBRebind.status, 200);
  assert.equal(convBRebind.json.thread.id, convAThreadId);
  assert.equal(convBRebind.json.thread.agyConversationId, 'conv-multi-b');
  const oldConvBThread = await api(`/api/threads?threadId=${convBThreadId}`);
  assert.equal(oldConvBThread.json.threads[0].agyConversationId, '');
  assert.equal(oldConvBThread.json.threads[0].linkedAt, null);
  assert.equal((await api('/api/threads?agyConversationId=conv-multi-a')).json.threads.length, 0);
  assert.equal((await api('/api/threads?agyConversationId=conv-multi-b')).json.threads.length, 1);

  // Unlink independently clears AGY, Web, or both sides.
  const unlinkBound = await api('/api/threads/bind-web', {
    method: 'POST',
    body: { webChatPath: '/app/unlink-start', project: 'unlink-demo', createNew: true },
  });
  const unlinkThreadId = unlinkBound.json.thread.id;
  assert.equal(unlinkBound.status, 201);
  assert.equal((await api('/api/threads/link-agy', {
    method: 'POST',
    body: { threadId: unlinkThreadId, agyConversationId: 'conv-unlink-a' },
  })).status, 200);
  const unlinkWeb = await api('/api/threads/unlink', {
    method: 'POST',
    body: { threadId: unlinkThreadId, target: 'web' },
  });
  assert.equal(unlinkWeb.status, 200);
  assert.equal(unlinkWeb.json.unlinked, 'web');
  assert.equal(unlinkWeb.json.thread.webChatPath, '');
  assert.equal(unlinkWeb.json.thread.agyConversationId, 'conv-unlink-a');
  assert.ok(unlinkWeb.json.thread.linkedAt);
  const unlinkAgy = await api('/api/threads/unlink', {
    method: 'POST',
    body: { threadId: unlinkThreadId, target: 'agy' },
  });
  assert.equal(unlinkAgy.status, 200);
  assert.equal(unlinkAgy.json.unlinked, 'agy');
  assert.equal(unlinkAgy.json.thread.agyConversationId, '');
  assert.equal(unlinkAgy.json.thread.linkedAt, null);
  assert.equal((await api('/api/threads/bind-web', {
    method: 'POST',
    body: { threadId: unlinkThreadId, webChatPath: '/app/unlink-both' },
  })).status, 200);
  assert.equal((await api('/api/threads/link-agy', {
    method: 'POST',
    body: { threadId: unlinkThreadId, agyConversationId: 'conv-unlink-b' },
  })).status, 200);
  const unlinkBoth = await api('/api/threads/unlink', {
    method: 'POST',
    body: { threadId: unlinkThreadId, target: 'both' },
  });
  assert.equal(unlinkBoth.status, 200);
  assert.equal(unlinkBoth.json.unlinked, 'both');
  assert.equal(unlinkBoth.json.thread.webChatPath, '');
  assert.equal(unlinkBoth.json.thread.agyConversationId, '');
  assert.equal(unlinkBoth.json.thread.linkedAt, null);
  assert.equal((await api('/api/threads/unlink', {
    method: 'POST',
    body: { threadId: unlinkThreadId, target: 'nope' },
  })).status, 400);
  assert.equal((await api('/api/threads/unlink', {
    method: 'POST',
    body: { threadId: 'missing-thread', target: 'both' },
  })).status, 404);
  assert.equal((await api('/api/threads/unlink', {
    method: 'POST',
    body: { target: 'both' },
  })).status, 400);

  // v0.4.1: live presence, pairing beacon, conflict guard, rename/delete.
  const presenceState = await api('/api/state?webChatPath=/app/new-chat&webChatTitle=My%20Chat%20-%20Google%20Gemini&agyConversationId=conv-multi-b&agyTitle=AGY%20Live&agyProject=presence-project');
  assert.equal(presenceState.status, 200);
  assert.equal(presenceState.json.presence.webTabs[0].webChatPath, '/app/new-chat');
  assert.equal(presenceState.json.presence.webTabs[0].title, 'My Chat');
  assert.equal(presenceState.json.presence.webTabs[0].boundThreadId, boundThreadId);
  assert.equal(presenceState.json.presence.webTabs[0].boundThreadTitle, 'bind-new');
  assert.equal(presenceState.json.presence.agySessions[0].conversationId, 'conv-multi-b');
  assert.equal(presenceState.json.presence.agySessions[0].title, 'AGY Live');
  assert.equal(presenceState.json.presence.agySessions[0].boundThreadId, convAThreadId);
  const compactPresence = await api('/api/state?view=compact&to=web&webChatPath=/app/new-chat&webChatTitle=Compact%20Tab');
  assert.equal(compactPresence.status, 200);
  assert.ok(Array.isArray(compactPresence.json.presence.webTabs));
  assert.ok(Array.isArray(compactPresence.json.pendingPairs));
  assert.ok(compactPresence.json.presence.webTabs.some((tab) => tab.title === 'Compact Tab'));
  const heartbeatWeb = await api('/api/presence/heartbeat', {
    method: 'POST',
    body: { side: 'web', webChatPath: '/app/heartbeat', title: 'Heartbeat | Google Gemini' },
  });
  assert.equal(heartbeatWeb.status, 200);
  assert.equal(heartbeatWeb.json.presence.webTabs[0].title, 'Heartbeat');
  const heartbeatAgy = await api('/api/presence/heartbeat', {
    method: 'POST',
    body: { side: 'agy', agyConversationId: 'conv-heartbeat', title: 'Beat AGY', project: 'beat-project' },
  });
  assert.equal(heartbeatAgy.status, 200);
  assert.ok(heartbeatAgy.json.presence.agySessions.some((entry) => entry.conversationId === 'conv-heartbeat'));
  assert.equal((await api('/api/presence/heartbeat', { method: 'POST', body: { side: 'web', webChatPath: '/' } })).status, 400);

  mockConversations = [
    { conversationId: 'conv-multi-b', title: 'Live Multi B', runState: 'idle', updatedAt: '2026-12-15T12:20:00.000Z' },
    { conversationId: 'conv-live-new', title: 'Live New', runState: 'running', updatedAt: '2026-12-15T12:21:00.000Z' },
    { conversationId: 'conv-heartbeat', title: 'Live Heartbeat', runState: 'idle', updatedAt: '2026-12-15T12:19:00.000Z' },
  ];
  mockListCalls = 0;
  const discovered = await api('/api/state?refreshConversations=1');
  assert.equal(discovered.status, 200);
  const discoveredById = new Map(discovered.json.presence.agySessions.map((entry) => [entry.conversationId, entry]));
  assert.equal(discoveredById.get('conv-multi-b').title, 'Live Multi B');
  assert.equal(discoveredById.get('conv-multi-b').boundThreadId, convAThreadId);
  assert.equal(discoveredById.get('conv-multi-b').boundThreadTitle, 'multi-a');
  assert.equal(discoveredById.get('conv-live-new').title, 'Live New');
  assert.equal(discoveredById.get('conv-live-new').runState, 'running');
  assert.equal(discoveredById.get('conv-live-new').boundThreadId, null);
  assert.equal(discoveredById.get('conv-heartbeat').title, 'Live Heartbeat');
  assert.equal(mockListCalls, 1);
  const cachedDiscovery = await api('/api/state?view=compact&to=web');
  assert.equal(cachedDiscovery.status, 200);
  assert.equal(mockListCalls, 1, '10s conversation cache should avoid a second LS query');

  // Multi-LS registry, dedupe merge, >25 retention and max(updatedAt, lastSeenAt) sorting.
  const multiLsA = await api('/api/agy/register-ls', {
    method: 'POST',
    body: { lsAddress: 'http://127.0.0.1:60001', csrfToken: ['multi', 'ls', 'a'].join('-'), conversationId: 'conv-ls-a' },
  });
  assert.equal(multiLsA.status, 200);
  assert.equal(multiLsA.json.registration.csrfToken, undefined);
  const multiLsB = await api('/api/agy/register-ls', {
    method: 'POST',
    body: { lsAddress: 'http://127.0.0.1:60002', csrfToken: ['multi', 'ls', 'b'].join('-'), conversationId: 'conv-ls-b' },
  });
  assert.equal(multiLsB.status, 200);
  const pinnedThread = await api('/api/threads/handshake', {
    method: 'POST',
    body: { project: 'presence-pin', webChatPath: '/app/presence-pin', agyConversationId: 'conv-pinned-bound', title: 'Pinned Bound' },
  });
  assert.equal(pinnedThread.status, 201);
  const fillerConversations = Array.from({ length: 30 }, (_, index) => ({
    conversationId: `conv-filler-${String(index).padStart(2, '0')}`,
    title: `Filler ${index}`,
    runState: 'idle',
    updatedAt: new Date(Date.UTC(2026, 2, 1, 0, index)).toISOString(),
  }));
  mockConversations = [];
  mockConversationsByLs = {
    'http://127.0.0.1:60001': [
      { conversationId: 'conv-shared', title: 'Old Shared', runState: 'idle', updatedAt: '2026-04-01T00:00:00.000Z' },
      { conversationId: 'conv-ls-a', title: 'LS A', runState: 'idle', updatedAt: '2026-01-03T00:00:00.000Z' },
    ],
    'http://127.0.0.1:60002': [
      { conversationId: 'conv-shared', title: 'New Shared', runState: 'running', updatedAt: '2026-04-02T00:00:00.000Z' },
      { conversationId: 'conv-ls-b', title: 'LS B', runState: 'idle', updatedAt: '2026-01-04T00:00:00.000Z' },
      ...fillerConversations,
    ],
  };
  mockSeenLsAddresses = [];
  const multiLsState = await api('/api/state?refreshConversations=1');
  assert.equal(multiLsState.status, 200);
  assert.ok(mockSeenLsAddresses.includes('http://127.0.0.1:60001'));
  assert.ok(mockSeenLsAddresses.includes('http://127.0.0.1:60002'));
  const multiLsById = new Map(multiLsState.json.presence.agySessions.map((entry) => [entry.conversationId, entry]));
  assert.equal(multiLsById.get('conv-shared').title, 'New Shared');
  assert.equal(multiLsById.get('conv-shared').runState, 'running');
  assert.equal(multiLsState.json.lastHookConversationId, 'conv-ls-b');
  assert.ok(multiLsById.has('conv-ls-b'), 'lastHook conversation must survive >25 session truncation');
  assert.ok(multiLsById.has('conv-pinned-bound'), 'bound thread conversation must survive >25 session truncation');
  assert.ok(multiLsById.has('conv-filler-29'));
  const freshHook = await api('/api/agy/register-ls', {
    method: 'POST',
    body: { lsAddress: 'http://127.0.0.1:60001', csrfToken: ['multi', 'ls', 'a'].join('-'), conversationId: 'conv-fresh-hook' },
  });
  assert.equal(freshHook.status, 200);
  mockConversationsByLs['http://127.0.0.1:60001'] = [
    { conversationId: 'conv-fresh-hook', title: 'Fresh Hook Lane', runState: 'idle', updatedAt: '2026-01-01T00:00:00.000Z' },
    { conversationId: 'conv-shared', title: 'New Shared', runState: 'running', updatedAt: '2026-04-02T00:00:00.000Z' },
  ];
  const freshHookState = await api('/api/state?refreshConversations=1');
  assert.equal(freshHookState.status, 200);
  const freshSessions = freshHookState.json.presence.agySessions;
  assert.equal(freshHookState.json.lastHookConversationId, 'conv-fresh-hook');
  assert.equal(freshSessions[0].conversationId, 'conv-fresh-hook', 'fresh hook lastSeenAt must beat stale LS updatedAt');
  assert.equal(freshSessions[0].title, 'Fresh Hook Lane');
  assert.ok(Number(freshSessions[0].lastHookAt) > 0);
  assert.equal(freshSessions[0].source, 'hook');
  const freshIndex = freshSessions.findIndex((entry) => entry.conversationId === 'conv-fresh-hook');
  const sharedIndex = freshSessions.findIndex((entry) => entry.conversationId === 'conv-shared');
  assert.ok(freshIndex >= 0 && sharedIndex >= 0 && freshIndex < sharedIndex);
  mockConversationsByLs = {};

  const windowA = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-window-a', webChatPath: '/app/window-a', title: 'Window A' },
  });
  const windowB = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-window-b', webChatPath: '/app/window-b', title: 'Window B' },
  });
  assert.equal(windowA.status, 201);
  assert.equal(windowB.status, 201);
  assert.notEqual(windowA.json.thread.id, windowB.json.thread.id);
  assert.equal(windowA.json.thread.agyConversationId, 'conv-window-a');
  assert.equal(windowB.json.thread.agyConversationId, 'conv-window-b');

  const renamed = await api('/api/threads/rename', {
    method: 'POST',
    body: { threadId: boundThreadId, title: 'Renamed Chat', project: 'renamed-project' },
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.thread.title, 'Renamed Chat');
  assert.equal(renamed.json.thread.displayName, 'Renamed Chat');
  assert.equal(renamed.json.thread.project, 'renamed-project');
  const renamedCompact = await api(`/api/state?view=compact&to=web&threadId=${boundThreadId}`);
  const renamedCompactThread = renamedCompact.json.threads.find((thread) => thread.id === boundThreadId);
  assert.equal(renamedCompactThread.title, 'Renamed Chat');
  assert.equal(renamedCompactThread.displayName, 'Renamed Chat');
  assert.equal((await api('/api/threads/rename', { method: 'POST', body: { threadId: boundThreadId, title: '   ' } })).status, 400);
  assert.equal((await api('/api/threads/rename', { method: 'POST', body: { threadId: 'missing-thread', title: 'x' } })).status, 404);

  const guardA = await api('/api/threads/bind-web', {
    method: 'POST',
    body: { webChatPath: '/app/guard', project: 'guard-a', createNew: true },
  });
  const guardAId = guardA.json.thread.id;
  const guardB = await api('/api/threads/bind-web', {
    method: 'POST',
    body: { webChatPath: '/app/guard-b', project: 'guard-b', createNew: true },
  });
  const guardBId = guardB.json.thread.id;
  const guardAConv = await api('/api/threads/link-agy', {
    method: 'POST',
    body: { threadId: guardAId, agyConversationId: 'conv-guard-a' },
  });
  assert.equal(guardAConv.status, 200);
  const guardC = await api('/api/threads/link-agy', {
    method: 'POST',
    body: { agyConversationId: 'conv-guard-c', project: 'guard-c', createNew: true },
  });
  const guardCId = guardC.json.thread.id;
  const strictWebConflict = await api('/api/threads/bind-web', {
    method: 'POST',
    body: { threadId: guardBId, webChatPath: '/app/guard', strictConflict: true },
  });
  assert.equal(strictWebConflict.status, 409);
  assert.equal(strictWebConflict.json.conflict, true);
  assert.equal(strictWebConflict.json.conflictSide, 'web');
  assert.equal(strictWebConflict.json.existingThreadId, guardAId);
  assert.equal((await api(`/api/threads?threadId=${guardBId}`)).json.threads[0].webChatPath, '/app/guard-b');
  assert.equal((await api(`/api/threads?threadId=${guardAId}`)).json.threads[0].webChatPath, '/app/guard');
  const forcedWeb = await api('/api/threads/bind-web', {
    method: 'POST',
    body: { threadId: guardBId, webChatPath: '/app/guard', strictConflict: true, force: true },
  });
  assert.equal(forcedWeb.status, 200);
  assert.equal(forcedWeb.json.thread.id, guardBId);
  assert.equal((await api(`/api/threads?threadId=${guardAId}`)).json.threads[0].webChatPath, '');
  assert.equal((await api(`/api/threads?threadId=${guardBId}`)).json.threads[0].webChatPath, '/app/guard');
  const strictAgyConflict = await api('/api/threads/link-agy', {
    method: 'POST',
    body: { threadId: guardCId, agyConversationId: 'conv-guard-a', strictConflict: true },
  });
  assert.equal(strictAgyConflict.status, 409);
  assert.equal(strictAgyConflict.json.conflict, true);
  assert.equal(strictAgyConflict.json.conflictSide, 'agy');
  assert.equal(strictAgyConflict.json.existingThreadId, guardAId);
  assert.equal((await api(`/api/threads?threadId=${guardCId}`)).json.threads[0].agyConversationId, 'conv-guard-c');
  assert.equal((await api('/api/threads/link-agy', {
    method: 'POST',
    body: { threadId: guardCId, agyConversationId: 'conv-guard-a', strictConflict: true, force: true },
  })).status, 200);
  assert.equal((await api(`/api/threads?threadId=${guardAId}`)).json.threads[0].agyConversationId, '');
  assert.equal((await api(`/api/threads?threadId=${guardCId}`)).json.threads[0].agyConversationId, 'conv-guard-a');

  const pairAgy = await api('/api/pair/start', {
    method: 'POST',
    body: { side: 'agy', agyConversationId: 'conv-pair-agy', title: 'Pair AGY', project: 'pair-project', projectRoot: 'C:/Pair' },
  });
  assert.equal(pairAgy.status, 201);
  assert.equal(pairAgy.json.pair.side, 'agy');
  assert.equal(pairAgy.json.pendingPairs.length, 1);
  const pairAgyId = pairAgy.json.pair.pairId;
  assert.ok((await api('/api/state')).json.pendingPairs.some((pair) => pair.pairId === pairAgyId));
  const pairAcceptWeb = await api('/api/pair/accept', {
    method: 'POST',
    body: { pairId: pairAgyId, side: 'web', webChatPath: '/app/pair-web', title: 'Web Pair Title' },
  });
  assert.equal(pairAcceptWeb.status, 200);
  assert.equal(pairAcceptWeb.json.thread.agyConversationId, 'conv-pair-agy');
  assert.equal(pairAcceptWeb.json.thread.webChatPath, '/app/pair-web');
  assert.equal(pairAcceptWeb.json.thread.title, 'Web Pair Title');
  assert.equal(pairAcceptWeb.json.thread.project, 'pair-project');
  assert.equal(pairAcceptWeb.json.pendingPairs.length, 0);

  const pairWeb = await api('/api/pair/start', {
    method: 'POST',
    body: { side: 'web', webChatPath: '/app/pair-web-2', title: 'Web Beacon' },
  });
  assert.equal(pairWeb.status, 201);
  const pairWebId = pairWeb.json.pair.pairId;
  assert.equal((await api('/api/pair/accept', {
    method: 'POST',
    body: { pairId: pairWebId, side: 'agy', agyConversationId: 'conv-pair-agy-2', project: 'agy-project' },
  })).status, 200);
  const pairWebThread = (await api('/api/threads?agyConversationId=conv-pair-agy-2')).json.threads[0];
  assert.equal(pairWebThread.webChatPath, '/app/pair-web-2');
  assert.equal(pairWebThread.title, 'Web Beacon');
  assert.equal(pairWebThread.project, 'agy-project');
  const pairCancel = await api('/api/pair/start', {
    method: 'POST',
    body: { side: 'agy', agyConversationId: 'conv-pair-cancel', title: 'Cancel Me' },
  });
  const cancelResult = await api('/api/pair/cancel', {
    method: 'POST',
    body: { pairId: pairCancel.json.pair.pairId },
  });
  assert.equal(cancelResult.status, 200);
  assert.equal(cancelResult.json.cancelled, 1);
  assert.equal(cancelResult.json.pendingPairs.length, 0);

  const quick = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-quick', webChatPath: '/app/quick', title: 'Quick Title', project: 'quick-project' },
  });
  assert.equal(quick.status, 201);
  const quickThreadId = quick.json.thread.id;
  assert.equal(quick.json.thread.agyConversationId, 'conv-quick');
  assert.equal(quick.json.thread.webChatPath, '/app/quick');
  assert.equal(quick.json.thread.title, 'Quick Title');
  const quickRepeat = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-quick', webChatPath: '/app/quick' },
  });
  assert.equal(quickRepeat.status, 200);
  assert.equal(quickRepeat.json.alreadyLinked, true);
  assert.equal(quickRepeat.json.thread.id, quickThreadId);
  const quickConflict = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-quick-2', webChatPath: '/app/quick' },
  });
  assert.equal(quickConflict.status, 409);
  assert.equal(quickConflict.json.conflict, true);
  assert.equal(quickConflict.json.conflictSide, 'web');
  assert.equal(quickConflict.json.existingThreadId, quickThreadId);
  assert.ok(quickConflict.json.existingThreadTitle);
  const quickForced = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-quick-2', webChatPath: '/app/quick', force: true },
  });
  assert.equal(quickForced.status, 201);
  assert.notEqual(quickForced.json.thread.id, quickThreadId);
  assert.equal((await api(`/api/threads?threadId=${quickThreadId}`)).json.threads[0].webChatPath, '');
  assert.equal(quickForced.json.thread.webChatPath, '/app/quick');

  // Multi-window active slots stay strictly isolated, including cross-side 409s.
  const slotA = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-slot-a', webChatPath: '/app/slot-a', title: 'Slot A' },
  });
  const slotB = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-slot-b', webChatPath: '/app/slot-b', title: 'Slot B' },
  });
  assert.equal(slotA.status, 201);
  assert.equal(slotB.status, 201);
  const slotAId = slotA.json.thread.id;
  const slotBId = slotB.json.thread.id;
  assert.notEqual(slotAId, slotBId);
  const crossQuick = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-slot-a', webChatPath: '/app/slot-b' },
  });
  assert.equal(crossQuick.status, 409);
  assert.equal(crossQuick.json.conflictSide, 'both');
  assert.equal(crossQuick.json.existingThreadId, slotAId);
  const crossAgy = await api('/api/threads/link-agy', {
    method: 'POST',
    body: { threadId: slotBId, agyConversationId: 'conv-slot-a', strictConflict: true },
  });
  assert.equal(crossAgy.status, 409);
  assert.equal(crossAgy.json.conflictSide, 'agy');
  assert.equal(crossAgy.json.existingThreadId, slotAId);
  const crossWeb = await api('/api/threads/bind-web', {
    method: 'POST',
    body: { threadId: slotAId, webChatPath: '/app/slot-b', strictConflict: true },
  });
  assert.equal(crossWeb.status, 409);
  assert.equal(crossWeb.json.conflictSide, 'web');
  assert.equal(crossWeb.json.existingThreadId, slotBId);
  assert.equal((await api('/api/pair/start', {
    method: 'POST',
    body: { side: 'agy', agyConversationId: 'conv-slot-a' },
  })).status, 409);
  assert.equal((await api('/api/pair/start', {
    method: 'POST',
    body: { side: 'web', webChatPath: '/app/slot-b' },
  })).status, 409);
  const parallelState = await api('/api/state');
  const parallelWebA = parallelState.json.presence.webTabs.find((tab) => tab.webChatPath === '/app/slot-a');
  const parallelWebB = parallelState.json.presence.webTabs.find((tab) => tab.webChatPath === '/app/slot-b');
  const parallelAgyA = parallelState.json.presence.agySessions.find((entry) => entry.conversationId === 'conv-slot-a');
  const parallelAgyB = parallelState.json.presence.agySessions.find((entry) => entry.conversationId === 'conv-slot-b');
  assert.equal(parallelWebA.boundThreadId, slotAId);
  assert.equal(parallelWebB.boundThreadId, slotBId);
  assert.equal(parallelAgyA.boundThreadId, slotAId);
  assert.equal(parallelAgyB.boundThreadId, slotBId);

  // Default completeTask keeps the 1:1 window pair connected for follow-up tasks (no phantom reconnect).
  const slotStayBound = await api('/api/tasks/complete', {
    method: 'POST',
    body: { threadId: slotAId, summary: 'slot-a stay-bound report', needsReply: false },
  });
  assert.equal(slotStayBound.status, 200);
  assert.equal(slotStayBound.json.thread.status, 'active');
  const stayBoundState = await api('/api/state');
  assert.equal(stayBoundState.json.presence.webTabs.find((tab) => tab.webChatPath === '/app/slot-a').boundThreadId, slotAId);
  assert.equal(stayBoundState.json.presence.agySessions.find((entry) => entry.conversationId === 'conv-slot-a').boundThreadId, slotAId);

  // Explicitly closing a slot (closeThread: true) makes it unbound and reusable, while newest active slots win lookups.
  const slotComplete = await api('/api/tasks/complete', {
    method: 'POST',
    body: { threadId: slotAId, summary: 'slot-a completion report', needsReply: false, closeThread: true },
  });
  assert.equal(slotComplete.status, 200);
  assert.equal(store.findThread({ webChatPath: '/app/slot-a' }).id, slotAId);
  assert.equal(store.findThread({ agyConversationId: 'conv-slot-a' }).id, slotAId);
  const completedState = await api('/api/state');
  const completedWebA = completedState.json.presence.webTabs.find((tab) => tab.webChatPath === '/app/slot-a');
  const completedAgyA = completedState.json.presence.agySessions.find((entry) => entry.conversationId === 'conv-slot-a');
  assert.equal(completedWebA.boundThreadId, null);
  assert.equal(completedAgyA.boundThreadId, null);
  assert.equal(completedState.json.presence.webTabs.find((tab) => tab.webChatPath === '/app/slot-b').boundThreadId, slotBId);
  assert.equal(completedState.json.presence.agySessions.find((entry) => entry.conversationId === 'conv-slot-b').boundThreadId, slotBId);
  const reportCompact = await api('/api/state?view=compact&to=web&webChatPath=/app/slot-a');
  assert.equal(reportCompact.json.matchedThreadId, slotAId);
  assert.ok(reportCompact.json.inbox.some((message) => message.kind === 'task_report'
    && message.body.includes('slot-a completion report')));

  const slotC = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-slot-a', webChatPath: '/app/slot-c', title: 'Slot C' },
  });
  assert.equal(slotC.status, 201);
  const slotCId = slotC.json.thread.id;
  assert.notEqual(slotCId, slotAId);
  assert.equal(store.findThread({ agyConversationId: 'conv-slot-a' }).id, slotCId);
  const agySlotThreads = store.getThreads({ agyConversationId: 'conv-slot-a' });
  assert.equal(agySlotThreads[0].id, slotCId);
  assert.ok(agySlotThreads.some((thread) => thread.id === slotAId && thread.status === 'completed'));
  const slotD = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-slot-d', webChatPath: '/app/slot-a', title: 'Slot D' },
  });
  assert.equal(slotD.status, 201);
  const slotDId = slotD.json.thread.id;
  assert.notEqual(slotDId, slotAId);
  assert.equal(store.findThread({ webChatPath: '/app/slot-a' }).id, slotDId);
  const webSlotThreads = store.getThreads({ webChatPath: '/app/slot-a' });
  assert.equal(webSlotThreads[0].id, slotDId);
  assert.ok(webSlotThreads.some((thread) => thread.id === slotAId && thread.status === 'completed'));
  const newCompact = await api('/api/state?view=compact&to=web&webChatPath=/app/slot-a');
  assert.equal(newCompact.json.matchedThreadId, slotDId);
  assert.equal(newCompact.json.inbox.some((message) => message.kind === 'task_report'), false);
  const completedA = store.state.threads.find((thread) => thread.id === slotAId);
  assert.equal(completedA.status, 'completed');
  assert.equal(completedA.agyConversationId, 'conv-slot-a');
  assert.equal(completedA.webChatPath, '/app/slot-a');
  const unchangedB = await api(`/api/threads?threadId=${slotBId}`);
  assert.equal(unchangedB.json.threads[0].status, 'active');
  assert.equal(unchangedB.json.threads[0].agyConversationId, 'conv-slot-b');
  assert.equal(unchangedB.json.threads[0].webChatPath, '/app/slot-b');

  // Explicit threadId cleanly reactivates a completed slot.
  const slotE = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-slot-e', webChatPath: '/app/slot-e', title: 'Slot E' },
  });
  const slotEId = slotE.json.thread.id;
  await api('/api/tasks/complete', {
    method: 'POST',
    body: { threadId: slotEId, summary: 'slot-e complete', needsReply: false, closeThread: true },
  });
  const reactivated = await api('/api/threads/link-agy', {
    method: 'POST',
    body: { threadId: slotEId, agyConversationId: 'conv-slot-e2' },
  });
  assert.equal(reactivated.status, 200);
  assert.equal(reactivated.json.thread.id, slotEId);
  assert.equal(reactivated.json.thread.status, 'active');
  assert.equal(reactivated.json.thread.agyConversationId, 'conv-slot-e2');

  // A plain link with no explicit threadId creates a fresh slot instead of hijacking a completed one.
  const slotF = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-slot-f', webChatPath: '/app/slot-f', title: 'Slot F' },
  });
  const slotFId = slotF.json.thread.id;
  await api('/api/tasks/complete', {
    method: 'POST',
    body: { threadId: slotFId, summary: 'slot-f complete', needsReply: false, closeThread: true },
  });
  const freshAgy = await api('/api/threads/link-agy', {
    method: 'POST',
    body: { agyConversationId: 'conv-slot-f' },
  });
  assert.equal(freshAgy.status, 200);
  assert.equal(freshAgy.json.created, true);
  assert.notEqual(freshAgy.json.thread.id, slotFId);
  assert.equal(freshAgy.json.thread.status, 'active');
  assert.equal(store.findThread({ agyConversationId: 'conv-slot-f' }).id, freshAgy.json.thread.id);
  assert.equal(store.state.threads.find((thread) => thread.id === slotFId).agyConversationId, 'conv-slot-f');
  const slotG = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-slot-g', webChatPath: '/app/slot-g', title: 'Slot G' },
  });
  const slotGId = slotG.json.thread.id;
  await api('/api/tasks/complete', {
    method: 'POST',
    body: { threadId: slotGId, summary: 'slot-g complete', needsReply: false, closeThread: true },
  });
  const freshWeb = await api('/api/threads/bind-web', {
    method: 'POST',
    body: { webChatPath: '/app/slot-g' },
  });
  assert.equal(freshWeb.status, 201);
  assert.equal(freshWeb.json.created, true);
  assert.notEqual(freshWeb.json.thread.id, slotGId);
  assert.equal(freshWeb.json.thread.status, 'active');
  assert.equal(store.findThread({ webChatPath: '/app/slot-g' }).id, freshWeb.json.thread.id);
  assert.equal(store.state.threads.find((thread) => thread.id === slotGId).webChatPath, '/app/slot-g');

  const deleteThread = await api('/api/threads/handshake', {
    method: 'POST',
    body: { project: 'delete-demo', webChatPath: '/app/delete-me', title: 'Delete Me' },
  });
  const deleteThreadId = deleteThread.json.thread.id;
  await api('/api/messages/send', {
    method: 'POST',
    body: { threadId: deleteThreadId, from: 'web', to: 'agy', body: 'delete cascade' },
  });
  await api('/api/leases/claim', {
    method: 'POST',
    body: { owner: 'web', threadId: deleteThreadId, paths: ['src/delete-me'] },
  });
  assert.ok((await api('/api/state')).json.activeLeases.some((lease) => lease.threadId === deleteThreadId));
  const deleted = await api('/api/threads/delete', {
    method: 'POST',
    body: { threadId: deleteThreadId },
  });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.json.deletedThreadId, deleteThreadId);
  assert.ok(deleted.json.removedMessages >= 1);
  assert.ok(deleted.json.releasedLeases >= 1);
  assert.equal((await api('/api/threads?threadId=' + deleteThreadId)).json.threads.length, 0);
  assert.equal((await api('/api/messages/inbox?to=agy&threadId=' + deleteThreadId)).json.count, 0);
  assert.ok(!(await api('/api/state')).json.activeLeases.some((lease) => lease.threadId === deleteThreadId));
  assert.equal((await api('/api/threads/delete', { method: 'POST', body: { threadId: 'missing-thread' } })).status, 404);
  assert.equal((await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-conflict-2', webChatPath: '/app/guard' },
  })).status, 409);
  assert.equal((await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-conflict-2', webChatPath: '/app/guard', force: true },
  })).status, 201);

  const bulkDir = join(root, 'bulk');
  const bulk = new WorkflowStore({ dataDir: bulkDir, bridgeMemoryDir: bridgeDir });
  bulk.state.threads = Array.from({ length: 55 }, (_, i) => ({ id: `t${i}`, status: i < 5 ? 'active' : 'inactive', updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(), autoRelayCount: 0 }));
  bulk.state.messages = Array.from({ length: 220 }, (_, i) => ({ id: `m${i}`, unread: i < 190, createdAt: new Date().toISOString(), body: 'x', to: 'agy', threadId: 't0' }));
  bulk.state.tasks = Array.from({ length: 110 }, (_, i) => ({ id: `k${i}`, status: i < 10 ? 'pending' : 'completed', createdAt: new Date().toISOString() }));
  bulk.save();
  const reloaded = new WorkflowStore({ dataDir: bulkDir, bridgeMemoryDir: bridgeDir });
  assert.ok(reloaded.state.messages.length <= 200);
  assert.ok(reloaded.state.messages.filter((m) => m.unread).length <= 200);
  assert.ok(reloaded.state.tasks.length <= 100);
  assert.ok(reloaded.state.threads.length <= 50);
  writeFileSync(bulk.eventsFile, `${'event\n'.repeat(200000)}`);
  bulk.rotateEventsIfNeeded();
  assert.ok(readFileSync(bulk.eventsFile, 'utf-8').split(/\r?\n/).filter(Boolean).length <= 500);

  const corruptDir = join(root, 'corrupt');
  mkdirSync(corruptDir, { recursive: true });
  writeFileSync(join(corruptDir, 'workflow-state.json'), '{not-json');
  const corruptStore = new WorkflowStore({ dataDir: corruptDir });
  assert.equal(corruptStore.state.threads.length, 0);
  assert.ok(readdirSync(corruptDir).some((name) => name.startsWith('workflow-state.corrupt.')));

  assert.equal(existsSync(join(dataDir, 'workflow-state.json')), true);
  assert.match(readFileSync(join(dataDir, 'events.jsonl'), 'utf-8'), /task\.completed/);
  assert.equal(existsSync(join(dataDir, 'hub-runtime.json')), false);

  const atomicTarget = join(root, 'atomic.txt');
  atomicWriteFile(atomicTarget, 'ok');
  assert.equal(readFileSync(atomicTarget, 'utf-8'), 'ok');

  // CDP window detection URL parsing + single/multi-window focus selection.
  const winConvA = '11111111-2222-3333-4444-555555555555';
  const winConvB = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  assert.deepEqual(
    parseAgyConversationFromUrl(`https://antigravity.google/c/${winConvA}?tab=mcp_app__gemini-web-workflow`),
    { conversationId: winConvA, hasWorkflowPanel: true },
  );
  assert.deepEqual(parseAgyConversationFromUrl(`https://antigravity.google/c/${winConvB}`), { conversationId: winConvB, hasWorkflowPanel: false });
  assert.equal(parseAgyConversationFromUrl('https://antigravity.google/c/'), null);
  assert.equal(parseAgyConversationFromUrl('not-a-url'), null);

  const singleTargets = [{
    type: 'page',
    url: `https://antigravity.google/c/${winConvA}?tab=mcp_app__gemini-web-workflow&project=Demo`,
    title: 'Workflow Window - Antigravity',
  }];
  let singleFocusCalls = 0;
  const singleWindow = await readFocusedAgyWindow({
    port: 9222,
    evalFocusImpl: () => { singleFocusCalls += 1; return 2; },
    fetchImpl: async () => ({ ok: true, json: async () => singleTargets }),
  });
  assert.equal(singleFocusCalls, 0, 'single window must use zero-WS fast path');
  assert.equal(singleWindow.windowCount, 1);
  assert.equal(singleWindow.focusedConversationId, winConvA);
  assert.equal(singleWindow.panelConversationId, winConvA);
  assert.deepEqual(singleWindow.windows, [{
    conversationId: winConvA, title: 'Workflow Window', hasWorkflowPanel: true, focused: true,
  }]);

  const multiTargets = [
    {
      type: 'page',
      url: `https://antigravity.google/c/${winConvA}?tab=mcp_app__gemini-web-workflow`,
      title: 'Window A',
      webSocketDebuggerUrl: 'ws://window-a',
    },
    {
      type: 'page',
      url: `https://antigravity.google/c/${winConvB}`,
      title: 'Window B',
      webSocketDebuggerUrl: 'ws://window-b',
    },
  ];
  const multiFetch = async () => ({ ok: true, json: async () => multiTargets });
  const focusedA = await readFocusedAgyWindow({
    port: 9222,
    fetchImpl: multiFetch,
    evalFocusImpl: (target) => (String(target) === 'ws://window-a' ? 2 : 1),
  });
  assert.equal(focusedA.windowCount, 2);
  assert.equal(focusedA.focusedConversationId, winConvA);
  assert.equal(focusedA.panelConversationId, winConvA);
  assert.deepEqual(focusedA.windows.map((w) => [w.conversationId, w.focused]), [[winConvA, true], [winConvB, false]]);
  const focusedB = await readFocusedAgyWindow({
    port: 9222,
    fetchImpl: multiFetch,
    evalFocusImpl: (target) => (String(target) === 'ws://window-b' ? 2 : 1),
  });
  assert.equal(focusedB.focusedConversationId, winConvB);
  assert.equal(focusedB.panelConversationId, winConvA, 'sole panel window remains panelConversationId');
  assert.deepEqual(focusedB.windows.map((w) => [w.conversationId, w.focused]), [[winConvA, false], [winConvB, true]]);

  // Hub /api/state forwards live window fields and merges windows into presence.
  focusedWindowFixture = {
    ok: true,
    focusedConversationId: winConvA,
    panelConversationId: winConvA,
    windowCount: 2,
    windows: [
      { conversationId: winConvA, title: 'Window A', hasWorkflowPanel: true, focused: true },
      { conversationId: winConvB, title: 'Window B', hasWorkflowPanel: false, focused: false },
    ],
  };
  const stateA = await api('/api/state');
  assert.equal(stateA.json.focusedConversationId, winConvA);
  assert.equal(stateA.json.panelConversationId, winConvA);
  assert.equal(stateA.json.cdpWindowCount, 2);
  assert.equal(stateA.json.openWindows.length, 2);
  assert.equal(stateA.json.openWindows[0].conversationId, winConvA);
  const sessionA = stateA.json.presence.agySessions.find((s) => s.conversationId === winConvA);
  const sessionB = stateA.json.presence.agySessions.find((s) => s.conversationId === winConvB);
  assert.equal(sessionA.focused, true);
  assert.equal(sessionA.hasWorkflowPanel, true);
  assert.equal(sessionB.focused, false);
  assert.equal(sessionB.hasWorkflowPanel, false);

  focusedWindowFixture = {
    ok: true,
    focusedConversationId: winConvB,
    panelConversationId: winConvA,
    windowCount: 2,
    windows: [
      { conversationId: winConvA, title: 'Window A', hasWorkflowPanel: true, focused: false },
      { conversationId: winConvB, title: 'Window B', hasWorkflowPanel: false, focused: true },
    ],
  };
  const stateB = await api('/api/state');
  assert.equal(stateB.json.focusedConversationId, winConvB);
  assert.equal(stateB.json.panelConversationId, winConvA);
  assert.equal(stateB.json.presence.agySessions.find((s) => s.conversationId === winConvB).focused, true);
  assert.equal(stateB.json.presence.agySessions.find((s) => s.conversationId === winConvA).focused, false);
  focusedWindowFixture = { ok: false, focusedConversationId: null, panelConversationId: null, windowCount: 0, windows: [] };

  // Server-side AGY ack guard rejects cross-window conversationId mismatch with 409.
  const ackGuardThread = await api('/api/pair/quick', {
    method: 'POST',
    body: { agyConversationId: 'conv-ack-owner', webChatPath: '/app/ack-owner', title: 'Ack Owner' },
  });
  assert.equal(ackGuardThread.status, 201);
  const ackGuardMsg = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId: ackGuardThread.json.thread.id, from: 'web', to: 'agy', kind: 'task_dispatch', title: 'Owner Task', body: 'Only conv-ack-owner may ack' },
  });
  assert.equal(ackGuardMsg.status, 201);
  const ackGuardMsgId = ackGuardMsg.json.message.id;
  const wrongAck = await api('/api/messages/ack', {
    method: 'POST',
    body: { messageIds: [ackGuardMsgId], agyConversationId: 'conv-other-window' },
  });
  assert.equal(wrongAck.status, 409);
  assert.equal(wrongAck.json.conflict, true);
  assert.equal(wrongAck.json.expectedAgyConversationId, 'conv-ack-owner');
  assert.equal((await api(`/api/messages/inbox?to=agy&threadId=${ackGuardThread.json.thread.id}&unreadOnly=true`)).json.count, 1);
  const rightAck = await api('/api/messages/ack', {
    method: 'POST',
    body: { messageIds: [ackGuardMsgId], agyConversationId: 'conv-ack-owner' },
  });
  assert.equal(rightAck.status, 200);
  assert.deepEqual(rightAck.json.acked, [ackGuardMsgId]);
  assert.equal((await api(`/api/messages/inbox?to=agy&threadId=${ackGuardThread.json.thread.id}&unreadOnly=true`)).json.count, 0);

  // createAgyClient: repeated Content prompt array, 404 unknown projectId fallback, and 401 CDP refresh retry.
  const seenRequests = [];
  let refreshedTimes = 0;
  let lsAddr = 'http://127.0.0.1:11111';
  let lsCsrf = 'stale-csrf';
  const unitClient = createAgyClient({
    getLsAddress: () => lsAddr,
    getCsrfToken: () => lsCsrf,
    refreshConnection: async () => {
      refreshedTimes += 1;
      lsAddr = 'http://127.0.0.1:54753';
      lsCsrf = 'fresh-csrf-token-36-chars';
      return { lsAddress: lsAddr, csrfToken: lsCsrf };
    },
    fetchImpl: async (url, init) => {
      const payload = JSON.parse(init.body);
      seenRequests.push({ url, csrf: init.headers['x-antigravity-csrf-token'], payload });
      if (init.headers['x-antigravity-csrf-token'] === 'stale-csrf') {
        return { ok: false, status: 401, text: async () => JSON.stringify({ code: 'unauthenticated', message: 'missing CSRF token' }) };
      }
      if (payload.projectId === 'unknown-bridge-project') {
        return { ok: false, status: 404, text: async () => JSON.stringify({ code: 'not_found', message: 'project "unknown-bridge-project" not found' }) };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          conversation: {
            id: 'conv-created-via-client',
            metadata: { projectId: 'outside-of-project' },
            state: { runState: 'RUN_STATE_RUNNING' },
          },
        }),
      };
    },
  });
  const createdConv = await unitClient.createConversation({
    title: 'Auto start plan',
    model: 'pro',
    tags: ['gemini-web-workflow', 'th-1'],
    prompt: 'Execute the approved plan',
    projectId: 'unknown-bridge-project',
  });
  assert.equal(createdConv.ok, true);
  assert.equal(createdConv.data.conversation.id, 'conv-created-via-client');
  assert.equal(refreshedTimes, 1);
  assert.equal(seenRequests.length, 3);
  assert.deepEqual(seenRequests[0].payload.prompt, [{ text: 'Execute the approved plan' }]);
  assert.equal(seenRequests[1].url, 'http://127.0.0.1:54753/product.v1.ConversationService/CreateConversation');
  assert.equal(seenRequests[1].payload.projectId, 'unknown-bridge-project');
  assert.equal(seenRequests[2].payload.projectId, undefined, '404 unknown projectId must retry without projectId');
  assert.deepEqual(seenRequests[2].payload.prompt, [{ text: 'Execute the approved plan' }]);

  // CDP session discovery & automatic new AGY window launch + navigation (and alreadyOpen idempotency).
  const discoveredLs = await discoverAgyLsSession({
    port: 9222,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ([
        { id: 'splash', type: 'page', url: 'data:text/html,loading' },
        { id: 'main-1', type: 'page', url: 'http://127.0.0.1:54753/c/existing?project=outside-of-project', webSocketDebuggerUrl: 'ws://main-1' },
      ]),
    }),
    evalExpressionImpl: async () => 'discovered-csrf-token',
  });
  assert.equal(discoveredLs.ok, true);
  assert.equal(discoveredLs.lsAddress, 'http://127.0.0.1:54753');
  assert.equal(discoveredLs.csrfToken, 'discovered-csrf-token');

  const expectedNavUrl = buildAgyConversationUrl('http://127.0.0.1:54753', 'conv-new-win', { projectId: 'outside-of-project', openWorkflowPanel: true });
  assert.equal(
    expectedNavUrl,
    'http://127.0.0.1:54753/c/conv-new-win?project=outside-of-project&tab=mcp_app__gemini-web-workflow%255Fhub__open%255Fworkflow%255Fpanel',
  );
  let pollCount = 0;
  const cdpInvocations = [];
  const openedWin = await openAgyConversationWindow('conv-new-win', {
    port: 9222,
    pollIntervalMs: 20,
    maxWaitMs: 500,
    fetchImpl: async () => {
      pollCount += 1;
      const baseList = [
        { id: 'main-1', type: 'page', url: 'http://127.0.0.1:54753/c/existing?project=outside-of-project', webSocketDebuggerUrl: 'ws://main-1' },
      ];
      if (pollCount >= 2) {
        baseList.push({ id: 'new-2', type: 'page', url: 'http://127.0.0.1:54753/#t=fresh', webSocketDebuggerUrl: 'ws://new-2' });
      }
      return { ok: true, json: async () => baseList };
    },
    cdpSendImpl: async (wsUrl, calls) => {
      cdpInvocations.push({ wsUrl, calls });
      return { ok: true, results: calls.map(() => ({})) };
    },
  });
  assert.equal(openedWin.ok, true);
  assert.equal(openedWin.alreadyOpen, false);
  assert.equal(openedWin.targetId, 'new-2');
  assert.equal(openedWin.url, expectedNavUrl);
  assert.equal(cdpInvocations.length, 2);
  assert.equal(cdpInvocations[0].wsUrl, 'ws://main-1');
  assert.equal(cdpInvocations[0].calls[0].method, 'Input.dispatchKeyEvent');
  assert.equal(cdpInvocations[1].wsUrl, 'ws://new-2');
  assert.equal(cdpInvocations[1].calls[0].method, 'Page.navigate');
  assert.equal(cdpInvocations[1].calls[0].params.url, expectedNavUrl);

  const alreadyOpenWin = await openAgyConversationWindow('conv-new-win', {
    port: 9222,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ([
        { id: 'new-2', type: 'page', url: expectedNavUrl, webSocketDebuggerUrl: 'ws://new-2' },
      ]),
    }),
    cdpSendImpl: async () => {
      throw new Error('must not trigger new window when conversation is already open');
    },
  });
  assert.equal(alreadyOpenWin.ok, true);
  assert.equal(alreadyOpenWin.alreadyOpen, true);
  assert.equal(alreadyOpenWin.targetId, 'new-2');

  // Dual-path dispatch-agy: unbound Web tab auto-spawns + binds + opens AGY window; manually linked window stays linked_window.
  const dualStore = new WorkflowStore({ dataDir: join(root, 'dual-data'), bridgeMemoryDir: bridgeDir, agySnapshotPath: join(root, 'no-agy-snapshot.json') });
  const dualCreateCalls = [];
  const dualWindowCalls = [];
  const dualServer = createHubServer({
    store: dualStore,
    token: TOKEN,
    disableCdpWindowProbe: true,
    agyClient: {
      async listConversations() { return { ok: true, conversations: [] }; },
      async createConversation(args) {
        dualCreateCalls.push(args);
        return {
          ok: true,
          data: {
            conversation: {
              id: 'conv-auto-launched-001',
              metadata: { projectId: 'outside-of-project' },
              state: { runState: 'RUN_STATE_RUNNING' },
            },
          },
        };
      },
    },
    openAgyWindow: async (conversationId, opts) => {
      dualWindowCalls.push({ conversationId, opts });
      return { ok: true, alreadyOpen: false, targetId: 'win-auto-1', url: buildAgyConversationUrl('http://127.0.0.1:54753', conversationId, opts) };
    },
  });
  await new Promise((resolvePromise, reject) => {
    dualServer.once('error', reject);
    dualServer.listen(0, '127.0.0.1', resolvePromise);
  });
  const dualBase = `http://127.0.0.1:${dualServer.address().port}`;
  const dualApi = async (path, { method = 'GET', body } = {}) => {
    const response = await fetch(`${dualBase}${path}`, {
      method,
      headers: { 'X-Workflow-Token': TOKEN, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() };
  };
  try {
    // Register an unbound Gemini Web tab via compact state polling.
    const tabPoll = await dualApi('/api/state?view=compact&to=web&webChatPath=/u/1/app/fresh-plan&webChatTitle=New+Plan');
    assert.equal(tabPoll.status, 200);
    assert.equal(tabPoll.json.matchedThreadId, null);

    // 1) Unbound Web tab dispatches without threadId or webChatPath -> auto-binds tab, creates AGY conversation, opens window.
    const autoDispatch = await dualApi('/api/tasks/dispatch-agy', {
      method: 'POST',
      body: {
        project: 'new-proj',
        title: 'Bootstrap New Project',
        goal: 'Execute approved architecture plan',
        ownedPaths: ['src/index.mjs'],
        acceptance: ['node tests/run.mjs PASS'],
      },
    });
    assert.equal(autoDispatch.status, 200);
    assert.equal(autoDispatch.json.mode, 'dedicated_session');
    assert.equal(autoDispatch.json.pending, false);
    assert.equal(autoDispatch.json.autoBoundWebChatPath, true);
    assert.equal(autoDispatch.json.thread.webChatPath, '/u/1/app/fresh-plan');
    assert.equal(autoDispatch.json.thread.agyConversationId, 'conv-auto-launched-001');
    assert.equal(autoDispatch.json.message.unread, false);
    assert.equal(autoDispatch.json.message.deliveryState, 'delivered');
    assert.equal(autoDispatch.json.window.ok, true);
    assert.equal(dualCreateCalls.length, 1);
    assert.equal(dualCreateCalls[0].projectId, undefined, 'Bridge project name must not be forwarded as LS projectId');
    assert.equal(dualWindowCalls.length, 1);
    assert.equal(dualWindowCalls[0].conversationId, 'conv-auto-launched-001');
    assert.equal(dualWindowCalls[0].opts.openWorkflowPanel, true);

    // Subsequent Web capsule poll on that tab immediately sees itself linked to the new thread.
    const tabPollAfter = await dualApi('/api/state?view=compact&to=web&webChatPath=/u/1/app/fresh-plan');
    assert.equal(tabPollAfter.json.matchedThreadId, autoDispatch.json.thread.id);

    // 2) Manually linked (or already linked) tab dispatches with mode=auto -> linked_window, no new conversation, no new window.
    const linkedFollowup = await dualApi('/api/tasks/dispatch-agy', {
      method: 'POST',
      body: {
        webChatPath: '/u/1/app/fresh-plan',
        project: 'new-proj',
        title: 'Follow-up on linked window',
        goal: 'Continue in the same AGY window',
        ownedPaths: ['src/index.mjs'],
        acceptance: ['node tests/run.mjs PASS'],
      },
    });
    assert.equal(linkedFollowup.status, 200);
    assert.equal(linkedFollowup.json.mode, 'linked_window');
    assert.equal(linkedFollowup.json.pending, false);
    assert.equal(linkedFollowup.json.window.skipped, true);
    assert.equal(linkedFollowup.json.window.reason, 'linked_window');
    assert.equal(linkedFollowup.json.message.unread, true);
    assert.equal(linkedFollowup.json.message.deliveryState, 'pending');
    assert.equal(dualCreateCalls.length, 1, 'linked_window must not create a new AGY conversation');
    assert.equal(dualWindowCalls.length, 1, 'linked_window must not open a new AGY window');
  } finally {
    await new Promise((resolvePromise) => dualServer.close(resolvePromise));
  }

  console.log('test-hub-and-leases: PASS');
} finally {
  await new Promise((resolvePromise) => server.close(resolvePromise));
  rmSync(root, { recursive: true, force: true });
}
