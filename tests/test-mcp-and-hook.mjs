import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
process.env.GEMINI_WEB_WORKFLOW_CONTROL_DB = join(root, 'no-control.sqlite3');
const dataDir = join(root, 'data');
const TEST_CSRF = ['unit', 'test', 'csrf'].join('-');
process.env.GEMINI_WEB_WORKFLOW_AGY_SNAPSHOT = join(root, 'no-agy-snapshot.json');
mkdirSync(dataDir, { recursive: true });

const focusedWindowFixture = {
  ok: true,
  focusedConversationId: 'conv-focused-window-a',
  panelConversationId: 'conv-focused-window-a',
  windowCount: 2,
  windows: [
    { conversationId: 'conv-focused-window-a', title: 'Focused Window A', hasWorkflowPanel: true, focused: true },
    { conversationId: 'conv-focused-window-b', title: 'Background Window B', hasWorkflowPanel: false, focused: false },
  ],
};
const server = createHubServer({
  dataDir,
  token: TOKEN,
  readFocusedWindow: async () => focusedWindowFixture,
});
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

function childEnv(extraEnv = {}) {
  const env = { ...process.env, GEMINI_WEB_WORKFLOW_DATA_DIR: dataDir, ...extraEnv };
  for (const key of ['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN', 'ANTIGRAVITY_SERVER_CSRF_TOKEN', 'ANTIGRAVITY_CONVERSATION_ID']) {
    if (!Object.prototype.hasOwnProperty.call(extraEnv, key)) delete env[key];
  }
  return env;
}

let spawnSeq = 0;

/**
 * Sandbox-safe child stdio: the Windows job used by the test runner rejects
 * named-pipe stdio, so pass regular files as the child's stdin/stdout/stderr.
 * This still exercises the real child entrypoint and JSON stdio protocol.
 */
function spawnWithFiles(scriptPath, args = [], { input = '', env = {}, timeout = 10000, shell = false } = {}) {
  const spawnDir = join(root, 'spawn');
  mkdirSync(spawnDir, { recursive: true });
  const id = `${process.pid}-${++spawnSeq}`;
  const inputPath = join(spawnDir, `${id}.in`);
  const outputPath = join(spawnDir, `${id}.out`);
  const errorPath = join(spawnDir, `${id}.err`);
  writeFileSync(inputPath, input);
  const inputFd = openSync(inputPath, 'r');
  const outputFd = openSync(outputPath, 'w');
  const errorFd = openSync(errorPath, 'w');
  let child;
  try {
    child = shell
      ? spawn(scriptPath, {
        cwd: PLUGIN_ROOT,
        windowsHide: true,
        shell: true,
        env,
        stdio: [inputFd, outputFd, errorFd],
      })
      : spawn(process.execPath, [scriptPath, ...args], {
        cwd: PLUGIN_ROOT,
        windowsHide: true,
        env,
        stdio: [inputFd, outputFd, errorFd],
      });
  } catch (error) {
    for (const fd of [inputFd, outputFd, errorFd]) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    throw error;
  }
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const closeFiles = () => {
      for (const fd of [inputFd, outputFd, errorFd]) {
        try { closeSync(fd); } catch { /* best effort */ }
      }
    };
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeFiles();
      let out = '';
      let err = '';
      try { out = readFileSync(outputPath, 'utf-8'); } catch { /* best effort */ }
      try { err = readFileSync(errorPath, 'utf-8'); } catch { /* best effort */ }
      resolvePromise({ code, signal, out, err });
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(null, 'timeout');
    }, timeout);
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeFiles();
      reject(error);
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

function startRpcClient(extraEnv = {}) {
  const env = childEnv({ ANTIGRAVITY_LS_ADDRESS: '', ...extraEnv });
  let nextId = 1;

  async function request(method, params = {}, timeout = 10000) {
    const id = nextId++;
    const result = await spawnWithFiles(join(PLUGIN_ROOT, 'server', 'mcp-server.mjs'), [], {
      input: `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
      env,
      timeout,
    });
    for (const line of result.out.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== id) continue;
      if (message.error) throw new Error(JSON.stringify(message.error));
      return message.result;
    }
    throw new Error(`MCP exited ${result.code ?? result.signal} waiting for ${method}; stderr=${result.err.trim()}; stdout=${result.out.slice(-600)}`);
  }

  return {
    request,
    stderr: () => '',
    async close() {},
  };
}

async function runHook(input, extraEnv = {}) {
  const result = await spawnWithFiles(join(PLUGIN_ROOT, 'hooks', 'pre-invocation.mjs'), [], {
    input: JSON.stringify(input),
    env: childEnv(extraEnv),
    timeout: 5000,
  });
  if (result.code !== 0) throw new Error(`Hook exit ${result.code ?? result.signal}: ${result.err}`);
  try {
    return JSON.parse(result.out);
  } catch {
    throw new Error(`Hook emitted invalid JSON: ${result.out}`);
  }
}

async function runPortableHook(input) {
  const config = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'hooks.json'), 'utf-8'));
  const command = config['gemini-web-workflow-inbox'].PreInvocation[0].command;
  const result = await spawnWithFiles(command, [], {
    input: JSON.stringify(input),
    env: childEnv(),
    timeout: 5000,
    shell: true,
  });
  if (result.code !== 0) throw new Error(`Portable hook exit ${result.code ?? result.signal}: ${result.err}`);
  try {
    return JSON.parse(result.out);
  } catch {
    throw new Error(`Portable hook invalid JSON: ${result.out}`);
  }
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
  assert.match(linkedHook.injectSteps[0].systemMessage.systemMessage, /WEB-WORKFLOW PAIRED/);
  assert.match(linkedHook.injectSteps[0].systemMessage.systemMessage, /\[WEB-WORKFLOW PAIRED\] Paired 1:1 with Gemini Web/);
  assert.doesNotMatch(linkedHook.injectSteps[0].systemMessage.systemMessage, /Apply \[WEB-WORKFLOW CHARTER\]/);
  assert.match(linkedHook.injectSteps[0].systemMessage.systemMessage, /Unread handoff/);
  assert.match(linkedHook.injectSteps[0].systemMessage.systemMessage, /soft lease/i);
  assert.equal(linkedHook.terminationBehavior, '');
  const briefFile = join(dataDir, '.hook-brief-state.json');
  const briefEntry = JSON.parse(readFileSync(briefFile, 'utf-8'))['conv-hook-1'];
  assert.equal(typeof briefEntry === 'string' ? briefEntry : briefEntry?.charter, CHARTER_HASH);
  const linkedSecond = await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root });
  assert.deepEqual(linkedSecond, {}, 'unchanged unread/lease signatures must not re-inject on subsequent turns');
  const secondMsgRes = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'web', to: 'agy', kind: 'chat', title: 'Delta update', body: 'New delta message.' },
  });
  assert.equal(secondMsgRes.status, 201);
  const secondMsgId = secondMsgRes.json.message.id;
  const linkedDelta = await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root });
  assert.doesNotMatch(linkedDelta.injectSteps[0].systemMessage.systemMessage, /WEB-WORKFLOW CHARTER/);
  assert.match(linkedDelta.injectSteps[0].systemMessage.systemMessage, /Delta update/);
  assert.doesNotMatch(linkedDelta.injectSteps[0].systemMessage.systemMessage, /soft lease/i);
  await api('/api/messages/ack', { method: 'POST', body: { messageIds: [secondMsgId] } });
  await api('/api/threads/bind-web', {
    method: 'POST',
    body: { threadId, webChatPath: '/app/repaired-web-tab', force: true },
  });
  const linkedAfterRebind = await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root });
  assert.match(linkedAfterRebind.injectSteps[0].systemMessage.systemMessage, /WEB-WORKFLOW CHARTER/);
  assert.match(linkedAfterRebind.injectSteps[0].systemMessage.systemMessage, /WEB-WORKFLOW PAIRED/);
  assert.match(linkedAfterRebind.injectSteps[0].systemMessage.systemMessage, /\/app\/repaired-web-tab/);

  // Explicit env opt-in still enables periodic anti-amnesia reminders after threshold turns.
  const quietTurn1 = await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root }, { GEMINI_WEB_WORKFLOW_BRIEF_REMIND_TURNS: '3' });
  assert.deepEqual(quietTurn1, {});
  const quietTurn2 = await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root }, { GEMINI_WEB_WORKFLOW_BRIEF_REMIND_TURNS: '3' });
  assert.deepEqual(quietTurn2, {});
  const remindTurn3 = await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root }, { GEMINI_WEB_WORKFLOW_BRIEF_REMIND_TURNS: '3' });
  assert.match(remindTurn3.injectSteps[0].systemMessage.systemMessage, /WEB-WORKFLOW PAIRED/);
  assert.match(remindTurn3.injectSteps[0].systemMessage.systemMessage, /Reminder:/);
  assert.doesNotMatch(remindTurn3.injectSteps[0].systemMessage.systemMessage, /WEB-WORKFLOW CHARTER/);

  // Default mode disables periodic blind reminders to preserve AGY KV cache across quiet turns.
  for (let i = 0; i < 12; i += 1) {
    assert.deepEqual(await runHook({ conversationId: 'conv-hook-1', artifactDirectoryPath: root }), {});
  }

  // Completed historical thread on the same conversationId must NOT hijack a newer active thread.
  const hijackState = JSON.parse(readFileSync(join(dataDir, 'workflow-state.json'), 'utf-8'));
  hijackState.threads.unshift({
    id: 'completed-old-thread',
    title: 'Old Completed',
    project: 'old',
    webChatPath: '/app/old-completed',
    agyConversationId: 'conv-hook-hijack',
    status: 'completed',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  hijackState.threads.push({
    id: 'active-new-thread',
    title: 'New Active',
    project: 'new',
    webChatPath: '/app/new-active',
    agyConversationId: 'conv-hook-hijack',
    status: 'active',
    updatedAt: '2026-12-16T00:00:00.000Z',
  });
  writeFileSync(join(dataDir, 'workflow-state.json'), JSON.stringify(hijackState));
  const activeHook = await runHook({ conversationId: 'conv-hook-hijack', artifactDirectoryPath: root });
  assert.match(activeHook.injectSteps[0].systemMessage.systemMessage, /\/app\/new-active/);
  assert.match(activeHook.injectSteps[0].systemMessage.systemMessage, /Thread: active-new-thread/);
  assert.doesNotMatch(activeHook.injectSteps[0].systemMessage.systemMessage, /\/app\/old-completed/);

  assert.deepEqual(await runPortableHook({ conversationId: 'conv-unlinked', artifactDirectoryPath: root }), {});

  rpc = startRpcClient({ ANTIGRAVITY_CONVERSATION_ID: 'conv-host-mcp' });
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
    'workflow_unlink_session',
    'workflow_rename_thread',
    'workflow_delete_thread',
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
    'app_bind_web_chat',
    'app_unlink_thread',
    'app_rename_thread',
    'app_delete_thread',
    'app_pair_start',
    'app_pair_accept',
    'app_pair_cancel',
    'app_pair_quick',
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
  assert.equal(openTool.inputSchema.properties.agyConversationId.type, 'string');
  const sendTool = listed.tools.find((tool) => tool.name === 'workflow_send_to_web');
  assert.equal(sendTool.inputSchema.properties.payload, undefined);
  assert.equal(sendTool.inputSchema.properties.payloadJson.type, 'string');
  const appTool = listed.tools.find((tool) => tool.name === 'app_get_snapshot');
  assert.deepEqual(appTool._meta.ui.visibility, ['app']);
  assert.equal(appTool.inputSchema.properties.refreshConversations.type, 'boolean');
  const linkTool = listed.tools.find((tool) => tool.name === 'workflow_link_session');
  assert.equal(linkTool.inputSchema.properties.createNew.type, 'boolean');
  assert.equal(linkTool.inputSchema.properties.projectRoot.type, 'string');
  const unlinkTool = listed.tools.find((tool) => tool.name === 'workflow_unlink_session');
  assert.deepEqual(unlinkTool.inputSchema.properties.target.enum, ['agy', 'web', 'both']);
  assert.deepEqual(unlinkTool.inputSchema.required, ['threadId']);
  const appBindTool = listed.tools.find((tool) => tool.name === 'app_bind_web_chat');
  assert.deepEqual(appBindTool._meta.ui.visibility, ['app']);
  assert.deepEqual(appBindTool.inputSchema.required, ['webChatPath']);
  assert.equal(appBindTool.inputSchema.properties.createNew.type, 'boolean');
  const appUnlinkTool = listed.tools.find((tool) => tool.name === 'app_unlink_thread');
  assert.deepEqual(appUnlinkTool._meta.ui.visibility, ['app']);
  assert.deepEqual(appUnlinkTool.inputSchema.properties.target.enum, ['agy', 'web', 'both']);
  const appLinkTool = listed.tools.find((tool) => tool.name === 'app_link_current_conversation');
  assert.equal(appLinkTool.inputSchema.properties.createNew.type, 'boolean');
  assert.equal(appLinkTool.inputSchema.properties.projectRoot.type, 'string');
  assert.equal(appLinkTool.inputSchema.properties.strictConflict.type, 'boolean');
  assert.equal(appBindTool.inputSchema.properties.force.type, 'boolean');
  assert.equal(appTool.inputSchema.properties.agyConversationId.type, 'string');
  assert.equal(appTool.inputSchema.properties.agyTitle.type, 'string');
  assert.equal(appTool.inputSchema.properties.agyProject.type, 'string');
  const renameTool = listed.tools.find((tool) => tool.name === 'workflow_rename_thread');
  assert.deepEqual(renameTool.inputSchema.required, ['threadId', 'title']);
  const deleteTool = listed.tools.find((tool) => tool.name === 'workflow_delete_thread');
  assert.deepEqual(deleteTool.inputSchema.required, ['threadId']);
  for (const name of ['app_rename_thread', 'app_delete_thread', 'app_pair_start', 'app_pair_accept', 'app_pair_cancel', 'app_pair_quick']) {
    const appPairTool = listed.tools.find((tool) => tool.name === name);
    assert.deepEqual(appPairTool._meta.ui.visibility, ['app'], `${name} must be app-only`);
  }
  const quickTool = listed.tools.find((tool) => tool.name === 'app_pair_quick');
  assert.deepEqual(quickTool.inputSchema.required, ['agyConversationId', 'webChatPath']);
  assert.equal(quickTool.inputSchema.properties.force.type, 'boolean');

  const linkResult = await rpc.request('tools/call', {
    name: 'workflow_link_session',
    arguments: { threadId, agyConversationId: 'conv-hook-1' },
  });
  assert.equal(linkResult.structuredContent.roleCharter, DEFAULT_ROLE_CHARTER);

  const multiLinked = await rpc.request('tools/call', {
    name: 'workflow_link_session',
    arguments: {
      agyConversationId: 'conv-mcp-new',
      project: 'mcp-multi',
      projectRoot: 'C:/McpRoot',
      createNew: true,
    },
  });
  const multiThread = multiLinked.structuredContent.thread;
  assert.equal(multiLinked.structuredContent.created, true);
  assert.notEqual(multiThread.id, threadId);
  assert.equal(multiThread.agyConversationId, 'conv-mcp-new');
  assert.equal(multiThread.projectRoot, 'C:/McpRoot');
  const originalThreadStillLinked = await api(`/api/threads?threadId=${threadId}`);
  assert.equal(originalThreadStillLinked.json.threads[0].agyConversationId, 'conv-hook-1');
  const multiUnlinked = await rpc.request('tools/call', {
    name: 'workflow_unlink_session',
    arguments: { threadId: multiThread.id, target: 'agy' },
  });
  assert.equal(multiUnlinked.structuredContent.unlinked, 'agy');
  assert.equal(multiUnlinked.structuredContent.thread.agyConversationId, '');
  assert.equal(multiUnlinked.structuredContent.thread.linkedAt, null);

  const appLinked = await rpc.request('tools/call', {
    name: 'app_link_current_conversation',
    arguments: { agyConversationId: 'conv-app-new', project: 'app-multi', createNew: true },
  });
  assert.equal(appLinked.structuredContent.created, true);
  assert.equal(appLinked.structuredContent.thread.agyConversationId, 'conv-app-new');
  assert.notEqual(appLinked.structuredContent.thread.id, multiThread.id);

  const appBound = await rpc.request('tools/call', {
    name: 'app_bind_web_chat',
    arguments: {
      webChatPath: 'https://gemini.google.com/app/mcp-bound/?tab=chat#latest',
      project: 'mcp-bound-project',
      projectRoot: 'C:/McpBound',
    },
  });
  assert.equal(appBound.structuredContent.created, true);
  assert.equal(appBound.structuredContent.thread.webChatPath, '/app/mcp-bound');
  assert.equal(appBound.structuredContent.thread.project, 'mcp-bound-project');
  const appBoundId = appBound.structuredContent.thread.id;
  const appBoundAgain = await rpc.request('tools/call', {
    name: 'app_bind_web_chat',
    arguments: { webChatPath: '/app/mcp-bound/' },
  });
  assert.equal(appBoundAgain.structuredContent.created, false);
  assert.equal(appBoundAgain.structuredContent.thread.id, appBoundId);
  const appUnlinkedWeb = await rpc.request('tools/call', {
    name: 'app_unlink_thread',
    arguments: { threadId: appBoundId, target: 'web' },
  });
  assert.equal(appUnlinkedWeb.structuredContent.unlinked, 'web');
  assert.equal(appUnlinkedWeb.structuredContent.thread.webChatPath, '');
  const appUnlinkedBoth = await rpc.request('tools/call', {
    name: 'app_unlink_thread',
    arguments: { threadId: appLinked.structuredContent.thread.id, target: 'both' },
  });
  assert.equal(appUnlinkedBoth.structuredContent.unlinked, 'both');
  assert.equal(appUnlinkedBoth.structuredContent.thread.agyConversationId, '');

  const renamedMcp = await rpc.request('tools/call', {
    name: 'workflow_rename_thread',
    arguments: { threadId, title: 'MCP Renamed', project: 'mcp-renamed' },
  });
  assert.equal(renamedMcp.structuredContent.thread.title, 'MCP Renamed');
  assert.equal(renamedMcp.structuredContent.thread.displayName, 'MCP Renamed');
  assert.equal(renamedMcp.structuredContent.thread.project, 'mcp-renamed');
  const renamedApp = await rpc.request('tools/call', {
    name: 'app_rename_thread',
    arguments: { threadId: appLinked.structuredContent.thread.id, title: 'App Renamed' },
  });
  assert.equal(renamedApp.structuredContent.thread.displayName, 'App Renamed');

  const pairStarted = await rpc.request('tools/call', {
    name: 'app_pair_start',
    arguments: { agyConversationId: 'conv-mcp-pair-a', title: 'MCP AGY Pair', project: 'mcp-pair-a' },
  });
  const pairStartedId = pairStarted.structuredContent.pair.pairId;
  assert.ok(pairStartedId);
  const pairAcceptedWeb = await api('/api/pair/accept', {
    method: 'POST',
    body: { pairId: pairStartedId, side: 'web', webChatPath: '/app/mcp-pair-a', title: 'MCP Web Accept' },
  });
  assert.equal(pairAcceptedWeb.status, 200);
  assert.equal(pairAcceptedWeb.json.thread.agyConversationId, 'conv-mcp-pair-a');
  assert.equal(pairAcceptedWeb.json.thread.webChatPath, '/app/mcp-pair-a');
  assert.equal(pairAcceptedWeb.json.thread.title, 'MCP Web Accept');

  const webPairStart = await api('/api/pair/start', {
    method: 'POST',
    body: { side: 'web', webChatPath: '/app/mcp-pair-b', title: 'MCP Web Start' },
  });
  const pairAcceptedAgy = await rpc.request('tools/call', {
    name: 'app_pair_accept',
    arguments: {
      pairId: webPairStart.json.pair.pairId,
      agyConversationId: 'conv-mcp-pair-b',
      project: 'mcp-pair-b',
    },
  });
  assert.equal(pairAcceptedAgy.structuredContent.thread.webChatPath, '/app/mcp-pair-b');
  assert.equal(pairAcceptedAgy.structuredContent.thread.title, 'MCP Web Start');
  assert.equal(pairAcceptedAgy.structuredContent.thread.project, 'mcp-pair-b');

  const cancelStart = await rpc.request('tools/call', {
    name: 'app_pair_start',
    arguments: { agyConversationId: 'conv-mcp-cancel', title: 'Cancel MCP' },
  });
  const cancelledPair = await rpc.request('tools/call', {
    name: 'app_pair_cancel',
    arguments: { pairId: cancelStart.structuredContent.pair.pairId },
  });
  assert.equal(cancelledPair.structuredContent.cancelled, 1);

  const mcpQuick = await rpc.request('tools/call', {
    name: 'app_pair_quick',
    arguments: { agyConversationId: 'conv-mcp-quick', webChatPath: '/app/mcp-quick', title: 'MCP Quick', project: 'mcp-quick' },
  });
  assert.equal(mcpQuick.structuredContent.thread.agyConversationId, 'conv-mcp-quick');
  assert.equal(mcpQuick.structuredContent.thread.webChatPath, '/app/mcp-quick');
  const mcpQuickConflict = await rpc.request('tools/call', {
    name: 'app_pair_quick',
    arguments: { agyConversationId: 'conv-mcp-quick-2', webChatPath: '/app/mcp-quick' },
  });
  assert.equal(mcpQuickConflict.structuredContent.conflict, true);
  assert.equal(mcpQuickConflict.structuredContent.status, 409);
  assert.equal(mcpQuickConflict.structuredContent.existingThreadId, mcpQuick.structuredContent.thread.id);
  const mcpQuickForced = await rpc.request('tools/call', {
    name: 'app_pair_quick',
    arguments: { agyConversationId: 'conv-mcp-quick-2', webChatPath: '/app/mcp-quick', force: true },
  });
  assert.notEqual(mcpQuickForced.structuredContent.thread.id, mcpQuick.structuredContent.thread.id);
  assert.equal(mcpQuickForced.structuredContent.thread.webChatPath, '/app/mcp-quick');

  const mcpSlotA = await rpc.request('tools/call', {
    name: 'app_pair_quick',
    arguments: { agyConversationId: 'conv-mcp-win-a', webChatPath: '/app/mcp-win-a', title: 'MCP Slot A' },
  });
  const mcpSlotB = await rpc.request('tools/call', {
    name: 'app_pair_quick',
    arguments: { agyConversationId: 'conv-mcp-win-b', webChatPath: '/app/mcp-win-b', title: 'MCP Slot B' },
  });
  const mcpSlotAId = mcpSlotA.structuredContent.thread.id;
  const mcpSlotBId = mcpSlotB.structuredContent.thread.id;
  assert.notEqual(mcpSlotAId, mcpSlotBId);
  const mcpCross = await rpc.request('tools/call', {
    name: 'app_pair_quick',
    arguments: { agyConversationId: 'conv-mcp-win-a', webChatPath: '/app/mcp-win-b' },
  });
  assert.equal(mcpCross.structuredContent.status, 409);
  assert.equal(mcpCross.structuredContent.conflict, true);
  assert.equal(mcpCross.structuredContent.conflictSide, 'both');
  const mcpStayBound = await rpc.request('tools/call', {
    name: 'workflow_complete_task',
    arguments: { threadId: mcpSlotAId, summary: 'mcp slot A keep-bound report', needsReply: false },
  });
  assert.equal(mcpStayBound.structuredContent.thread.status, 'active');
  const mcpStayState = await api('/api/state');
  assert.equal(mcpStayState.json.presence.webTabs.find((tab) => tab.webChatPath === '/app/mcp-win-a').boundThreadId, mcpSlotAId);
  assert.equal(mcpStayState.json.presence.agySessions.find((entry) => entry.conversationId === 'conv-mcp-win-a').boundThreadId, mcpSlotAId);
  await rpc.request('tools/call', {
    name: 'workflow_complete_task',
    arguments: { threadId: mcpSlotAId, summary: 'mcp slot A report', needsReply: false, closeThread: true },
  });
  const mcpSlotState = await api('/api/state');
  assert.equal(mcpSlotState.json.presence.webTabs.find((tab) => tab.webChatPath === '/app/mcp-win-a').boundThreadId, null);
  assert.equal(mcpSlotState.json.presence.agySessions.find((entry) => entry.conversationId === 'conv-mcp-win-a').boundThreadId, null);
  assert.equal(mcpSlotState.json.presence.webTabs.find((tab) => tab.webChatPath === '/app/mcp-win-b').boundThreadId, mcpSlotBId);
  assert.equal(mcpSlotState.json.presence.agySessions.find((entry) => entry.conversationId === 'conv-mcp-win-b').boundThreadId, mcpSlotBId);
  const mcpReport = await api('/api/state?view=compact&to=web&webChatPath=/app/mcp-win-a');
  assert.equal(mcpReport.json.matchedThreadId, mcpSlotAId);
  assert.ok(mcpReport.json.inbox.some((message) => message.kind === 'task_report' && message.body.includes('mcp slot A report')));
  const mcpSlotC = await rpc.request('tools/call', {
    name: 'app_pair_quick',
    arguments: { agyConversationId: 'conv-mcp-win-a', webChatPath: '/app/mcp-win-c', title: 'MCP Slot C' },
  });
  const mcpSlotCId = mcpSlotC.structuredContent.thread.id;
  assert.notEqual(mcpSlotCId, mcpSlotAId);
  const mcpSlotD = await rpc.request('tools/call', {
    name: 'app_pair_quick',
    arguments: { agyConversationId: 'conv-mcp-win-d', webChatPath: '/app/mcp-win-a', title: 'MCP Slot D' },
  });
  const mcpSlotDId = mcpSlotD.structuredContent.thread.id;
  assert.notEqual(mcpSlotDId, mcpSlotAId);
  const mcpNewCompact = await api('/api/state?view=compact&to=web&webChatPath=/app/mcp-win-a');
  assert.equal(mcpNewCompact.json.matchedThreadId, mcpSlotDId);
  assert.equal(mcpNewCompact.json.inbox.some((message) => message.kind === 'task_report'), false);
  const mcpAgyThreads = await api('/api/threads?agyConversationId=conv-mcp-win-a');
  assert.equal(mcpAgyThreads.json.threads[0].id, mcpSlotCId);
  assert.ok(mcpAgyThreads.json.threads.some((thread) => thread.id === mcpSlotAId && thread.status === 'completed'));
  const mcpUnchangedB = await api(`/api/threads?threadId=${mcpSlotBId}`);
  assert.equal(mcpUnchangedB.json.threads[0].status, 'active');
  assert.equal(mcpUnchangedB.json.threads[0].webChatPath, '/app/mcp-win-b');

  const deleteSource = await api('/api/threads/handshake', {
    method: 'POST',
    body: { project: 'mcp-delete', webChatPath: '/app/mcp-delete', title: 'MCP Delete' },
  });
  await api('/api/messages/send', {
    method: 'POST',
    body: { threadId: deleteSource.json.thread.id, from: 'web', to: 'agy', body: 'delete via MCP' },
  });
  const deletedMcp = await rpc.request('tools/call', {
    name: 'workflow_delete_thread',
    arguments: { threadId: deleteSource.json.thread.id },
  });
  assert.equal(deletedMcp.structuredContent.deletedThreadId, deleteSource.json.thread.id);
  assert.ok(deletedMcp.structuredContent.removedMessages >= 1);
  assert.equal((await api('/api/messages/inbox?to=agy&threadId=' + deleteSource.json.thread.id)).json.count, 0);
  const appDeleteSource = await api('/api/threads/handshake', {
    method: 'POST',
    body: { project: 'app-delete', webChatPath: '/app/app-delete' },
  });
  const deletedApp = await rpc.request('tools/call', {
    name: 'app_delete_thread',
    arguments: { threadId: appDeleteSource.json.thread.id },
  });
  assert.equal(deletedApp.structuredContent.deletedThreadId, appDeleteSource.json.thread.id);

  const resources = await rpc.request('resources/list', {});
  assert.equal(resources.resources[0].uri, 'ui://gemini-web-workflow/panel.html');
  assert.equal(resources.resources[0].mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(resources.resources[0]._meta.ui, { prefersBorder: false });

  const resource = await rpc.request('resources/read', { uri: 'ui://gemini-web-workflow/panel.html' });
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(resource.contents[0].text, /Gemini Web Workflow/);
  assert.ok(resource.contents[0].text.length > 100_000, 'resources/read must return the real bundled panel (>100KB)');
  const panelBundle = resource.contents[0].text;
  for (const needle of [
    'hostContextConvId',
    'windowIdentitySource',
    '该消息属于其他 AGY 窗口',
    '📍 当前窗口 · ',
    '⚡ 最近活跃 · ',
    '已锁定当前窗口',
    '手动指定',
    '跟随最近活跃',
    '📍 本窗口',
    '⚡ 跟随最近活跃',
    '🎯 手动指定',
    '跟随活跃',
    '切换窗口',
  ]) {
    assert.ok(panelBundle.includes(needle), `panel bundle missing ${needle}`);
  }
  assert.equal(
    /![\w$]+\.boundThreadId\)return/.test(panelBundle),
    false,
    'panel bundle must not skip bound lastHook sessions',
  );

  const anonymousSnapshot = await rpc.request('tools/call', { name: 'app_get_snapshot', arguments: {} });
  assert.equal(anonymousSnapshot.structuredContent.currentConversationId, null);
  assert.equal(anonymousSnapshot.structuredContent.envConversationId, 'conv-host-mcp');
  assert.equal(anonymousSnapshot.structuredContent.lastHookConversationId, 'conv-unlinked');
  const snapshot = await rpc.request('tools/call', {
    name: 'app_get_snapshot',
    arguments: { agyConversationId: 'conv-snapshot-live', agyTitle: 'Snapshot AGY', agyProject: 'snap-project' },
  });
  assert.equal(snapshot.structuredContent.hubOnline, true);
  assert.ok(snapshot.structuredContent.hubPort > 0);
  assert.ok(snapshot.structuredContent.threads.some((thread) => thread.threadId === threadId));
  assert.equal(snapshot.structuredContent.currentConversationId, 'conv-snapshot-live');
  assert.equal(snapshot.structuredContent.envConversationId, 'conv-host-mcp');
  assert.equal(snapshot.structuredContent.lastHookConversationId, 'conv-unlinked');
  assert.equal(snapshot.structuredContent.focusedConversationId, 'conv-focused-window-a');
  assert.equal(snapshot.structuredContent.panelConversationId, 'conv-focused-window-a');
  assert.equal(snapshot.structuredContent.cdpWindowCount, 2);
  assert.deepEqual(snapshot.structuredContent.openWindows.map((w) => [w.conversationId, w.focused, w.hasWorkflowPanel]), [
    ['conv-focused-window-a', true, true],
    ['conv-focused-window-b', false, false],
  ]);
  assert.equal(snapshot.structuredContent.lsRegistration.conversationId, 'conv-unlinked');
  const liveAgy = snapshot.structuredContent.presence.agySessions.find((entry) => entry.conversationId === 'conv-snapshot-live');
  assert.ok(liveAgy);
  assert.equal(liveAgy.title, 'Snapshot AGY');
  assert.equal(liveAgy.project, 'snap-project');
  const metaSnapshot = await rpc.request('tools/call', {
    name: 'app_get_snapshot',
    arguments: {},
    _meta: { conversationId: 'conv-meta-panel' },
  });
  assert.equal(metaSnapshot.structuredContent.currentConversationId, 'conv-meta-panel');
  const openPanel = await rpc.request('tools/call', {
    name: 'open_workflow_panel',
    arguments: { agyConversationId: 'conv-open-panel' },
  });
  assert.equal(openPanel.structuredContent.currentConversationId, 'conv-open-panel');
  const openPanelState = await api('/api/state');
  const openPanelPresence = openPanelState.json.presence.agySessions.find((entry) => entry.conversationId === 'conv-open-panel');
  assert.ok(openPanelPresence, 'open_workflow_panel must upsert AGY presence');
  const openPanelMeta = await rpc.request('tools/call', {
    name: 'open_workflow_panel',
    arguments: {},
    _meta: { cascadeId: 'conv-open-cascade' },
  });
  assert.equal(openPanelMeta.structuredContent.currentConversationId, 'conv-open-cascade');
  const openPanelAnonymous = await rpc.request('tools/call', { name: 'open_workflow_panel', arguments: {} });
  assert.equal(openPanelAnonymous.structuredContent.currentConversationId, null);
  const anonymousAgain = await rpc.request('tools/call', { name: 'app_get_snapshot', arguments: {} });
  assert.equal(anonymousAgain.structuredContent.currentConversationId, null);
  await runHook(
    { conversationId: 'conv-hook-1', artifactDirectoryPath: root },
    { ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:59999', ANTIGRAVITY_CSRF_TOKEN: changedCsrf },
  );
  const switchedState = await api('/api/state');
  assert.equal(switchedState.json.lsRegistration.conversationId, 'conv-hook-1');
  const switchedUpdated = switchedState.json.lsRegistration.updatedAt;
  await runHook(
    { conversationId: 'conv-hook-1', artifactDirectoryPath: root },
    { ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:59999', ANTIGRAVITY_CSRF_TOKEN: changedCsrf },
  );
  assert.equal((await api('/api/state')).json.lsRegistration.updatedAt, switchedUpdated);
  const startupNoEnvConv = await spawnWithFiles(join(PLUGIN_ROOT, 'server', 'mcp-server.mjs'), [], {
    input: '',
    env: childEnv({ ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:59999', ANTIGRAVITY_CSRF_TOKEN: changedCsrf }),
    timeout: 8000,
  });
  assert.equal(startupNoEnvConv.code, 0, `startup mcp failed: ${startupNoEnvConv.err}`);
  const afterStartupState = await api('/api/state');
  assert.equal(afterStartupState.json.lsRegistration.conversationId, 'conv-hook-1', 'startup env LS registration must keep existing hook conversation');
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
  const mcpAckGuardMsg = await api('/api/messages/send', {
    method: 'POST',
    body: { threadId, from: 'web', to: 'agy', kind: 'task_dispatch', title: 'MCP Ack Guard', body: 'Check app_ack_agy_message guard' },
  });
  assert.equal(mcpAckGuardMsg.status, 201);
  const mcpWrongAck = await rpc.request('tools/call', {
    name: 'app_ack_agy_message',
    arguments: { messageIds: [mcpAckGuardMsg.json.message.id], agyConversationId: 'conv-wrong-window' },
  });
  assert.equal(mcpWrongAck.structuredContent.conflict, true);
  assert.equal(mcpWrongAck.structuredContent.status, 409);
  const mcpRightAck = await rpc.request('tools/call', {
    name: 'app_ack_agy_message',
    arguments: { messageIds: [mcpAckGuardMsg.json.message.id], agyConversationId: 'conv-hook-1' },
  });
  assert.equal(mcpRightAck.structuredContent.ok, true);
  assert.deepEqual(mcpRightAck.structuredContent.acked, [mcpAckGuardMsg.json.message.id]);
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
