#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_MESSAGE_BODY_CHARS, MESSAGE_BUDGETS, NO_REPLY_KINDS, RECEIPT_MAX_CHARS, evaluateMessageBudget, evaluateDispatchContract } from '../server/protocol.mjs';
import { DEFAULT_SETTINGS } from '../server/store.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];
const check = (cond, msg) => { if (!cond) errors.push(msg); };

// 1. Byte budgets for always-on rule & skills
const budgets = [
  ['rules/AGENTS.md', 650],
  ['skills/web-link/SKILL.md', 1600],
  ['skills/web-handoff/SKILL.md', 1100],
];
const mcpSrc = readFileSync(join(ROOT, 'server', 'mcp-server.mjs'), 'utf8');
const registeredTools = new Set([...mcpSrc.matchAll(/name:\s*'((?:workflow|app|open)_[a-z_]+)'/g)].map((m) => m[1]));
const sizes = {};

for (const [rel, maxBytes] of budgets) {
  const buf = readFileSync(join(ROOT, rel));
  sizes[rel] = buf.length;
  check(buf.length <= maxBytes, `${rel} exceeds budget: ${buf.length}B > ${maxBytes}B`);
  const txt = buf.toString('utf8');
  for (const m of txt.matchAll(/`((?:workflow|app|open)_[a-z_]+)`/g)) {
    check(registeredTools.has(m[1]), `${rel} references unknown MCP tool: ${m[1]}`);
  }
}

// 2. Always-on AGENTS.md must not duplicate the full 3-question charter (injected on demand by pre-invocation.mjs)
const agentsText = readFileSync(join(ROOT, 'rules', 'AGENTS.md'), 'utf8');
check(!agentsText.includes('3-question fast triage'), 'rules/AGENTS.md duplicates charter prose already injected on demand by hook');

// 3. Version parity between plugin.json and server/mcp-server.mjs
const pluginJson = JSON.parse(readFileSync(join(ROOT, 'plugin.json'), 'utf8'));
check(mcpSrc.includes(`version: '${pluginJson.version}'`), `server/mcp-server.mjs SERVER_INFO.version != plugin.json ${pluginJson.version}`);

// 4. Schema contract parity with protocol.mjs & store.mjs
const schema = JSON.parse(readFileSync(join(ROOT, 'schemas', 'workflow-protocol.schema.json'), 'utf8'));
check(schema.properties.messageBudgets.properties.normal.const === MESSAGE_BUDGETS.normal, 'schema normal budget mismatch');
check(schema.properties.messageBudgets.properties.report.const === MESSAGE_BUDGETS.report, 'schema report budget mismatch');
check(schema.properties.messageBudgets.properties.maxBodyChars.const === MAX_MESSAGE_BODY_CHARS, 'schema maxBodyChars mismatch');
check(schema.properties.messageBudgets.properties.receiptMaxChars.const === RECEIPT_MAX_CHARS, 'schema receiptMaxChars mismatch');
for (const k of NO_REPLY_KINDS) {
  check(schema.properties.noReplyKinds.items.enum.includes(k), `schema missing noReplyKind "${k}"`);
}
for (const k of Object.keys(DEFAULT_SETTINGS)) {
  check(Boolean(schema.properties.settings.properties?.[k]), `schema missing setting "${k}"`);
}
const overNormal = evaluateMessageBudget('chat', 'x'.repeat(501));
check(overNormal.overBudget === true && overNormal.warning.includes('500'), 'evaluateMessageBudget normal check failed');
check(evaluateMessageBudget('chat', 'ok').warning === '', 'evaluateMessageBudget ok check failed');
check(evaluateMessageBudget('task_report', 'x'.repeat(1200)).overBudget === false, 'evaluateMessageBudget report check failed');
const missingContract = evaluateDispatchContract({});
check(missingContract.ok === false && missingContract.missing.includes('acceptance') && missingContract.missing.includes('ownedPaths'), 'evaluateDispatchContract missing check failed');
check(evaluateDispatchContract({ acceptance: ['pass'], ownedPaths: ['src/a.mjs'] }).ok === true, 'evaluateDispatchContract valid check failed');

if (errors.length > 0) {
  process.stderr.write(`WEB_WORKFLOW_AI_CONTRACT_LINT_FAILED (${errors.length}):\n- ${errors.join('\n- ')}\n`);
  process.exit(1);
}
console.log(`WEB_WORKFLOW_AI_CONTRACT_LINT_PASSED (${Object.entries(sizes).map(([k, v]) => `${k}=${v}B`).join(', ')}, tools=${registeredTools.size})`);
