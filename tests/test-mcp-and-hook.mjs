import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHubServer } from '../server/hub-daemon.mjs';
import { DEFAULT_ROLE_CHARTER, CHARTER_HASH, MAX_MESSAGE_BODY_CHARS } from '../server/protocol.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const TOKEN = 'c'.repeat(64);
process.env.GEMINI_WEB_WORKFLOW_CDP_PORT = '1';
const root = mkdtempSync(join(tmpdir(), 'gww-mcp-test-'));
const dataDir = join(root, 'data');
const TEST_CSRF = ['unit', 'test', 'csrf'].join('-');
process.env.GEMINI_WEB_WORKFLOW_AGY_SNAPSHOT = join(root, 'no-agy-snapshot.json');
mkdirSync(dataDir, { recursive: true });

const server = createHubServer({ dataDir, token: TOKEN });
await new Promise((resolvePromise, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolvePromise);
});
const port = server.address().port;
writeFileSync(join(dataDir, 'hub-runtime.json'), JSON.stringify({
  host: '127.0.0.1',
  port,
  token: TOKEN,
  pid: process.pid,
  startedAt: new Date().toISOString(),
}));

const base = `http://127.0.0.1:${port}`;
async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Workflow-Token': TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

function startRpcClient() {
  const child = spawn(process.execPath, [join(PLUGIN_ROOT, 'server', 'mcp-server.mjs')], {
    cwd: PLUGIN_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, GEMINI_WEB_WORKFLOW_DATA_DIR: dataDir },
  });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  const stderr = [];
  child.stderr.setEncoding('utf-8');
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  child.stdout.setEncoding('utf-8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id && pending.has(message.id)) {
        const { resolve: resolvePromise, reject, timer } = pending.get(message.id);
        clearTimeout(timer);
        pending.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolvePromise(message.result);
      }
    }
  });
  child.on('exit', (code) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error(`MCP exited ${code}: ${stderr.join('')}`));
    }
    pending.clear();
  });

  function request(method, params = {}, timeout = 10000) {
    const id = nextId++;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout waiting for ${method}; stderr=${stderr.join('')}`));
      }, timeout);
      pending.set(id, { resolve: resolvePromise, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  return {
    child,
    request,
    stderr: () => stderr.join(''),
    async close() {
      child.stdin.end();
      if (child.exitCode === null) {
        await new Promise((resolvePromise) => {
          const timer = setTimeout(() => {
            child.kill();
            resolvePromise();
          }, 1500);
          child.once('exit', () => {
            clearTimeout(timer);
            resolvePromise();
          });
        });
      }
    },
  };
}

function runHook(input, extraEnv = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [join(PLUGIN_ROOT, 'hooks', 'pre-invocation.mjs')], {
      cwd: PLUGIN_ROOT,
      windowsHide: true,
      env: { ...process.env, GEMINI_WEB_WORKFLOW_DATA_DIR: dataDir, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Hook timed out'));
    }, 5000);
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`Hook exit ${code}: ${err}`));
      try {
        resolvePromise(JSON.parse(out));
      } catch {
        reject(new Error(`Hook emitted invalid JSON: ${out}`));
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

function runPortableHook(input) {
  const config = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'hooks.json'), 'utf-8'));
  const command = config['gemini-web-workflow-inbox'].PreInvocation[0].command;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, {
      cwd: PLUGIN_ROOT,
      windowsHide: true,
      shell: true,
      env: { ...process.env, GEMINI_WEB_WORKFLOW_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Portable hook timed out')); }, 5000);
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`Portable hook exit ${code}: ${err}`));
      try {
        resolvePromise(JSON.parse(out));
      } catch {
        reject(new Error(`Portable hook invalid JSON: ${out}`));
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

let rpc;
try {
  const handshake = await api('/api/threads/handshake', {
    method: 'POST',
    body: { project: 'hook-demo', webChatPath: 'C:\\Web\\hook-chat', proposal: 'Hook test' },
  });
  assert.equal(handshake.status, 201);
  const threadId = handshake.json.thread.id;
  const linked = await api('/api/threads/link-agy', {
    method: 'POST',
    body: { threadId, agyConversationId: 'conv-hook-1', agyMode: 'linked_window' },
  });
  assert.equal(linked.status, 200);
  const sent = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'web', to: 'agy', kind: 'task', title: 'Hook task', body: 'Please review.' },
  });
  assert.equal(sent.status, 201);
  const messageId = sent.json.message.id;
  const claimed = await api('/api/leases/claim', {
    method: 'POST',
    body: { owner: 'web', threadId, paths: ['C:\\Repo\\Owned'] },
  });
  assert.equal(claimed.status, 200);

  const unlinked = await runHook({ conversationId: 'conv-unlinked', artifactDirectoryPath: root });
  assert.deepEqual(unlinked, {});
  const lsHook = await runHook(
    { conversationId: 'conv-unlinked', artifactDirectoryPath: root },
    { ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:59999', ANTIGRAVITY_CSRF_TOKEN: TEST_CSRF },
  );
  assert.deepEqual(lsHook, {});
  const registered = await api('/api/state');
  assert.equal(registered.json.lsConnected, true);
  assert.equal(registered.json.lsRegistration.lsAddress, 'http://127.0.0.1:59999');
  assert.equal(registered.json.lsRegistration.csrfToken, undefined);
  const firstHash = createHash('sha256').update(TEST_CSRF).digest('hex').slice(0, 16);
  assert.equal(registered.json.lsRegistration.csrfHash, firstHash);
  assert.equal(registered.json.lsRegistration.hubPid, process.pid);
  const firstUpdated = JSON.parse(readFileSync(join(dataDir, 'workflow-state.json'), 'utf-8')).lsRegistration.updatedAt;
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  await runHook(
    { conversationId: 'conv-unlinked', artifactDirectoryPath: root },
    { ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:59999', ANTIGRAVITY_CSRF_TOKEN: TEST_CSRF },
  );
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'workflow-state.json'), 'utf-8')).lsRegistration.updatedAt, firstUpdated);
  const changedCsrf = `${TEST_CSRF}-changed`;
  await runHook(
    { conversationId: 'conv-unlinked', artifactDirectoryPath: root },
    { ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:59999', ANTIGRAVITY_CSRF_TOKEN: changedCsrf },
  );
  const changedState = JSON.parse(readFileSync(join(dataDir, 'workflow-state.json'), 'utf-8'));
  assert.equal(changedState.lsRegistration.csrfHash, createHash('sha256').update(changedCsrf).digest('hex').slice(0, 16));
  assert.equal(JSON.stringify(changedState).includes('csrfToken'), false);
  const mutated = JSON.parse(readFileSync(join(dataDir, 'workflow-state.json'), 'utf-8'));
  mutated.lsRegistration.hubPid = 123;
  writeFileSync(join(dataDir, 'workflow-state.json'), JSON.stringify(mutated));
  await runHook(
    { conversationId: 'conv-unlinked', artifactDirectoryPath: root },
    { ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:59999', ANTIGRAVITY_CSRF_TOKEN: changedCsrf },
  );
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'workflow-state.json'), 'utf-8')).lsRegistration.hubPid, process.pid);
  const linkedHook = await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root });
  assert.ok(Array.isArray(linkedHook.injectSteps));
  assert.equal(linkedHook.injectSteps.length, 1);
  assert.match(linkedHook.injectSteps[0].systemMessage.systemMessage, /WEB-WORKFLOW CHARTER/);
  assert.match(linkedHook.injectSteps[0].systemMessage.systemMessage, /Unread handoff/);
  assert.match(linkedHook.injectSteps[0].systemMessage.systemMessage, /soft lease/i);
  assert.equal(linkedHook.terminationBehavior, '');
  const briefFile = join(dataDir, '.hook-brief-state.json');
  const briefEntry = JSON.parse(readFileSync(briefFile, 'utf-8'))['conv-hook-1'];
  assert.equal(typeof briefEntry === 'string' ? briefEntry : briefEntry?.charter, CHARTER_HASH);
  const linkedSecond = await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root });
  assert.doesNotMatch(linkedSecond.injectSteps[0].systemMessage.systemMessage, /WEB-WORKFLOW CHARTER/);
  assert.deepEqual(await runPortableHook({ conversationId: 'conv-unlinked', artifactDirectoryPath: root }), {});

  rpc = startRpcClient();
  const init = await rpc.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0.0' },
  });
  assert.deepEqual(init.capabilities, { tools: {}, resources: {} });
  assert.equal(init.serverInfo.name, 'gemini-web-workflow');

  const listed = await rpc.request('tools/list', {});
  const names = new Set(listed.tools.map((tool) => tool.name));
  for (const expected of [
    'open_workflow_panel',
    'workflow_status',
    'workflow_link_session',
    'workflow_get_inbox',
    'workflow_ack_messages',
    'workflow_send_to_web',
    'workflow_claim_lease',
    'workflow_release_lease',
    'workflow_complete_task',
    'workflow_report_rate_limit',
    'workflow_calibrate_quota',
    'app_get_snapshot',
    'app_update_settings',
    'app_toggle_emergency_stop',
    'app_link_current_conversation',
    'app_ack_agy_message',
    'app_release_lease',
    'app_reset_relay',
    'app_send_quick_note',
  ]) {
    assert.ok(names.has(expected), `missing MCP tool ${expected}`);
  }
  const openTool = listed.tools.find((tool) => tool.name === 'open_workflow_panel');
  assert.equal(openTool._meta.ui.resourceUri, 'ui://gemini-web-workflow/panel.html');
  assert.equal(openTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);
  const sendTool = listed.tools.find((tool) => tool.name === 'workflow_send_to_web');
  assert.equal(sendTool.inputSchema.properties.payload, undefined);
  assert.equal(sendTool.inputSchema.properties.payloadJson.type, 'string');
  const appTool = listed.tools.find((tool) => tool.name === 'app_get_snapshot');
  assert.deepEqual(appTool._meta.ui.visibility, ['app']);

  const linkResult = await rpc.request('tools/call', {
    name: 'workflow_link_session',
    arguments: { threadId, agyConversationId: 'conv-hook-1' },
  });
  assert.equal(linkResult.structuredContent.roleCharter, DEFAULT_ROLE_CHARTER);

  const resources = await rpc.request('resources/list', {});
  assert.equal(resources.resources[0].uri, 'ui://gemini-web-workflow/panel.html');
  assert.equal(resources.resources[0].mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(resources.resources[0]._meta.ui, { prefersBorder: false });

  const resource = await rpc.request('resources/read', { uri: 'ui://gemini-web-workflow/panel.html' });
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(resource.contents[0].text, /Gemini Web Workflow/);
  assert.ok(resource.contents[0].text.length > 100_000, 'resources/read must return the real bundled panel (>100KB)');

  const snapshot = await rpc.request('tools/call', { name: 'app_get_snapshot', arguments: {} });
  assert.equal(snapshot.structuredContent.hubOnline, true);
  assert.ok(snapshot.structuredContent.hubPort > 0);
  assert.ok(snapshot.structuredContent.threads.some((thread) => thread.threadId === threadId));
  assert.ok('currentConversationId' in snapshot.structuredContent);
  const leaseId = snapshot.structuredContent.activeLeases[0]?.leaseId;
  assert.ok(leaseId);

  const status = await rpc.request('tools/call', { name: 'workflow_status', arguments: {} });
  assert.ok(Array.isArray(status.content));
  assert.equal(status.content[0].type, 'text');
  assert.equal(status.structuredContent.ok, true);
  assert.equal(status.structuredContent.routing.mode, 'balanced');
  assert.ok(status.structuredContent.threads.some((thread) => thread.id === threadId));
  assert.equal(status.structuredContent.recentMessages, undefined);
  assert.equal(status.structuredContent.tasks, undefined);
  assert.ok('inbox' in status.structuredContent);

  const reported429 = await rpc.request('tools/call', {
    name: 'workflow_report_rate_limit',
    arguments: { retryAfterSec: 180, reason: '429 test' },
  });
  assert.equal(reported429.structuredContent.routing.mode, 'web_heavy');
  const cleared429 = await rpc.request('tools/call', {
    name: 'workflow_report_rate_limit',
    arguments: { cleared: true },
  });
  assert.equal(cleared429.structuredContent.routing.mode, 'balanced');

  const calibrated = await rpc.request('tools/call', {
    name: 'workflow_calibrate_quota',
    arguments: { webPct5h: 33, webPctWeekly: 57, agyPct5h: 67, agyPctWeekly: 67 },
  });
  assert.equal(calibrated.structuredContent.routing.mode, 'agy_heavy');
  assert.equal(calibrated.structuredContent.routing.webSharePct, 33);
  assert.equal(calibrated.structuredContent.routing.agySharePct, 67);
  assert.equal(calibrated.structuredContent.routing.label, 'AGY主力 W33/A67 (33:67)');
  const calibrateTool = listed.tools.find((tool) => tool.name === 'workflow_calibrate_quota');
  assert.equal(calibrateTool.inputSchema.properties.web, undefined);
  assert.equal(calibrateTool.inputSchema.properties.webPct5h.type, 'number');
  await rpc.request('tools/call', {
    name: 'workflow_calibrate_quota',
    arguments: { webPct5h: 100, webPctWeekly: 100, agyPct5h: 100, agyPctWeekly: 100 },
  });

  const bigBody = 'b'.repeat(5000);
  const bigSent = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'web', to: 'agy', body: bigBody, kind: 'task' },
  });
  assert.equal(bigSent.status, 201);
  const bigMessageId = bigSent.json.message.id;
  const inboxDefault = await rpc.request('tools/call', {
    name: 'workflow_get_inbox',
    arguments: { threadId, limit: 1 },
  });
  assert.equal(inboxDefault.structuredContent.messages[0].body.length, 3000);
  assert.equal(inboxDefault.structuredContent.messages[0].truncated, true);
  const inboxFull = await rpc.request('tools/call', {
    name: 'workflow_get_inbox',
    arguments: { threadId, limit: 1, maxBodyChars: 8000 },
  });
  assert.equal(inboxFull.structuredContent.messages[0].body.length, 5000);
  assert.equal(inboxFull.structuredContent.messages[0].truncated, false);
  const inboxTool = await rpc.request('tools/call', {
    name: 'workflow_get_inbox',
    arguments: { threadId, limit: 1, maxBodyChars: 2 },
  });
  assert.equal(inboxTool.structuredContent.messages[0].truncated, true);
  assert.equal(inboxTool.structuredContent.messages[0].bodyLength, 5000);
  assert.equal(inboxTool.structuredContent.messages[0].body.length, 2);

  const cursorMsg1 = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'web', to: 'agy', body: 'cursor-1', kind: 'chat' },
  });
  const cursorMsg2 = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'web', to: 'agy', body: 'cursor-2', kind: 'chat' },
  });
  const autoAckInbox = await rpc.request('tools/call', {
    name: 'workflow_get_inbox',
    arguments: { threadId, afterId: cursorMsg1.json.message.id, autoAck: true, limit: 5 },
  });
  assert.equal(autoAckInbox.structuredContent.count, 1);
  assert.equal(autoAckInbox.structuredContent.messages[0].id, cursorMsg2.json.message.id);
  assert.deepEqual(autoAckInbox.structuredContent.ackedIds, [cursorMsg2.json.message.id]);
  const modelAck = await rpc.request('tools/call', {
    name: 'workflow_ack_messages',
    arguments: { messageIds: [cursorMsg1.json.message.id] },
  });
  assert.deepEqual(modelAck.structuredContent.acked, [cursorMsg1.json.message.id]);

  const payloadSent = await rpc.request('tools/call', {
    name: 'workflow_send_to_web',
    arguments: { threadId, body: 'payload test', payloadJson: '{"source":"mcp"}', needsReply: false },
  });
  assert.equal(payloadSent.structuredContent.message.payload.source, 'mcp');
  assert.equal(payloadSent.structuredContent.message.needsReply, false);

  const resetRelay = await rpc.request('tools/call', { name: 'app_reset_relay', arguments: { threadId } });
  assert.equal(resetRelay.structuredContent.ok, true);

  const ack = await api('/api/messages/ack', { method: 'POST', body: { messageIds: [messageId, bigMessageId] } });
  assert.equal(ack.status, 200);
  const released = await rpc.request('tools/call', { name: 'app_release_lease', arguments: { leaseId } });
  assert.equal(released.structuredContent.released.length, 1);
  const clearedHook = await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root });
  assert.deepEqual(clearedHook, {});
  writeFileSync(briefFile, JSON.stringify({ 'conv-hook-1': 'old-hash' }));
  const reinjected = await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root });
  assert.match(reinjected.injectSteps[0].systemMessage.systemMessage, /WEB-WORKFLOW CHARTER/);
  assert.deepEqual(await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root }), {});
  await api('/api/quota/signal', { method: 'POST', body: { side: 'agy', kind: 'rate_limit', retryAfterSec: 300, reason: '429 hook test' } });
  const routingHook = await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root });
  assert.match(routingHook.injectSteps[0].systemMessage.systemMessage, /WEB-WORKFLOW ROUTING/);
  assert.match(routingHook.injectSteps[0].systemMessage.systemMessage, /web_heavy/);
  assert.deepEqual(await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root }), {});
  await api('/api/quota/signal', { method: 'POST', body: { side: 'agy', kind: 'clear', cleared: true } });

  console.log('test-mcp-and-hook: PASS');
} finally {
  if (rpc) await rpc.close();
  await new Promise((resolvePromise) => server.close(resolvePromise));
  rmSync(root, { recursive: true, force: true });
}
