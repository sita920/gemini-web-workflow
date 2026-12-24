import { createHash } from 'node:crypto';

export const MAX_MESSAGE_BODY_CHARS = 8000;
export const RECEIPT_MAX_CHARS = 2400;
export const DEFAULT_IDLE_MS = 2500;
export const MESSAGE_BUDGETS = Object.freeze({ normal: 500, report: 1500 });
export const REPORT_MESSAGE_KINDS = new Set(['task_report', 'review']);

/**
 * @typedef {{ bucket: 'normal'|'report', limit: number, actual: number, overBudget: boolean }} MessageBudgetResult
 */

/**
 * Evaluate message length against protocol budgets (single source of truth
 * replacing duplicated prose limits across AGENTS.md and SKILL.md files).
 * @param {string} kind
 * @param {string} body
 * @returns {MessageBudgetResult}
 */
export function evaluateMessageBudget(kind, body) {
  const bucket = REPORT_MESSAGE_KINDS.has(String(kind || '').toLowerCase()) ? 'report' : 'normal';
  const limit = MESSAGE_BUDGETS[bucket];
  const actual = String(body || '').length;
  const overBudget = actual > limit;
  const warning = overBudget
    ? `消息正文 ${actual} 字超出 ${bucket} 预算上限 ${limit} 字，建议精简摘要并将长日志改为本地路径引用。`
    : '';
  return { bucket, limit, actual, overBudget, warning };
}

/**
 * Evaluate task_dispatch handoff completeness against the codified handoff schema
 * (acceptance criteria + scoped ownedPaths). Non-blocking: surfaces structured warnings
 * so legacy callers stay compatible while callers and logs enforce contract visibility.
 * @param {{ acceptance?: unknown, ownedPaths?: unknown }} input
 * @returns {{ ok: boolean, missing: string[], warning: string }}
 */
export function evaluateDispatchContract({ acceptance, ownedPaths } = {}) {
  const hasValue = (v) => {
    if (Array.isArray(v)) return v.some((item) => String(item ?? '').trim().length > 0);
    if (typeof v === 'string') return v.trim().length > 0;
    return Boolean(v && typeof v === 'object' && Object.keys(v).length > 0);
  };
  const missing = [];
  if (!hasValue(acceptance)) missing.push('acceptance');
  if (!hasValue(ownedPaths)) missing.push('ownedPaths');
  return {
    ok: missing.length === 0,
    missing,
    warning: missing.length
      ? `派单契约缺失字段（${missing.join(', ')}）；建议补齐验收条件（acceptance）与作用域路径（ownedPaths）。`
      : '',
  };
}
export const DEFAULT_WEB_SCOPE = '后端架构/审阅+90%能力内自闭环(文档/配置/可控改码单测/终审后常规commit+push与profile同步等收尾小活,留~10%余量,禁派小活与收尾推仓,禁主导前端视觉;改前占租约;派单给目标/红线/验收/锚点且先删后加)';
export const DEFAULT_AGY_SCOPE = '主导前端视觉与3问重活(多轮改建调/并行重回归/服务重启受限环境),误派小活可退回;拥施工前架构否决权(遇叠补丁/双真相源/只增不减/二次补丁未断根须暂停带减法方案打回);主脑定模保缓存,子代理同域复用/跨域污染即焚';
export const DEFAULT_ROLE_CHARTER = 'Web:后端架构/审阅+90%能力内自闭环(留~10%余量,终审后常规commit/push/同步profile等收尾小活必须就地自闭环,禁派小活,禁主导前端视觉;派单给目标/红线/验收/锚点,先删后加)。AGY:接前端视觉+3问重活(改建调/并行重回归/重启受限),误派小活可退回;拥施工前架构否决权(遇叠补丁/双真相源/只增不减/二次补丁须带减法方案打回);主脑定模保缓存,子代理同域复用/跨域污染即焚。错峰git;≤500/≤1500字;禁终态往返。';
export const RELAY_CHARTER_LINE = '[分工与路由] Web自评90%能力内(留10%余量)自闭环(禁派小活/禁主导前端视觉,先删后加); AGY接前端视觉与重活并拥施工前架构否决权(禁叠补丁,主脑定模保缓存,子代理污染即焚); 错峰git。≤500/≤1500字; 禁终态往返。';
export const CHARTER_HASH = createHash('sha256').update(DEFAULT_ROLE_CHARTER).digest('hex').slice(0, 12);
export const NO_REPLY_KINDS = new Set(['fyi', 'ack', 'progress', 'closed']);

export function inferNeedsReply(kind, explicit) {
  if (typeof explicit === 'boolean') return explicit;
  return !NO_REPLY_KINDS.has(String(kind || '').toLowerCase());
}

export function buildRoleBrief(thread = {}) {
  const project = String(thread.project || '未命名').slice(0, 24);
  return `【${project}】Web:自评90%能力内自闭环(留10%余量) | AGY:前端视觉/重活+架构否决(禁叠补丁) | 额度路由 | charter:${CHARTER_HASH}`.slice(0, 140);
}

function compactFilesLine(value) {
  const files = Array.isArray(value)
    ? value.map((item) => String(item || '').trim()).filter(Boolean)
    : typeof value === 'string'
      ? value.split(/[,\n]/).map((item) => item.trim()).filter(Boolean)
      : [];
  if (!files.length) return '';
  const shown = files.slice(0, 3).join(', ');
  return `变更(${files.length} files): ${shown}${files.length > 3 ? ` (+${files.length - 3})` : ''}`;
}

function normalizeForOverlap(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\s:：\-–—•·|()（）[\]【】,.，。;；"'`]+/g, '');
}

function overlapsBody(normBody, fieldText) {
  const normField = normalizeForOverlap(fieldText);
  if (!normField) return true;
  if (normBody.includes(normField)) return true;
  if (normField.length >= 24 && normBody.includes(normField.slice(0, 24))) return true;
  return false;
}

const TERMINAL_RECEIPT_NOTE = '[终态回执：验收 PASS 请原地闭环，无需再向 AGY 往返回复]';
const TERMINAL_HINT_RE = /无需回复|原地闭环|无需往返/;

export function renderReceipt(message, { maxChars = RECEIPT_MAX_CHARS } = {}) {
  const title = String(message?.title || message?.kind || 'Antigravity 回执');
  const rawBody = message?.body ?? message?.message ?? message?.payload?.summary ?? message?.payload?.text;
  const body = (typeof rawBody === 'string' ? rawBody.trim() : rawBody !== undefined ? JSON.stringify(rawBody) : '') || '(无正文)';
  const normBody = normalizeForOverlap(body);
  const lines = [`[Antigravity 回执] ${title}`, body];
  const isTaskReport = String(message?.kind || '').toLowerCase() === 'task_report';
  if (isTaskReport && message?.payload && typeof message.payload === 'object') {
    const payload = message.payload;
    const filesLine = compactFilesLine(payload.filesChanged);
    if (filesLine && !overlapsBody(normBody, filesLine)) lines.push(filesLine);
    for (const [key, label] of [['diffStat', '变更统计'], ['verification', '验证'], ['nextAction', '下一步']]) {
      const value = payload[key];
      if (value === undefined || value === null || value === '') continue;
      const rawRendered = (typeof value === 'string' ? value : JSON.stringify(value)).trim();
      if (!rawRendered || overlapsBody(normBody, rawRendered)) continue;
      const rendered = rawRendered.length > 320 ? `${rawRendered.slice(0, 319).trimEnd()}…` : rawRendered;
      lines.push(`${label}：${rendered}`);
    }
  }
  const terminalReport = isTaskReport && message?.needsReply === false;
  const joined = lines.join('\n');
  const full = terminalReport && !TERMINAL_HINT_RE.test(joined) ? `${joined}\n${TERMINAL_RECEIPT_NOTE}` : joined;
  const limit = Math.max(200, Number(maxChars) || RECEIPT_MAX_CHARS);
  if (full.length <= limit) return full;
  const baseSuffix = '\n…[已截断，完整内容请查本地记忆锚点/日志]';
  let head = joined.slice(0, Math.max(0, limit - baseSuffix.length)).replace(/\s+$/, '');
  if (!terminalReport || TERMINAL_HINT_RE.test(head)) return head + baseSuffix;
  const suffixWithNote = `${baseSuffix}\n${TERMINAL_RECEIPT_NOTE}`;
  head = joined.slice(0, Math.max(0, limit - suffixWithNote.length)).replace(/\s+$/, '');
  return head + suffixWithNote;
}

export function buildRelayPolicy(routing = null) {
  return {
    charterLine: RELAY_CHARTER_LINE,
    charterHash: CHARTER_HASH,
    noReplyKinds: [...NO_REPLY_KINDS],
    idleMs: DEFAULT_IDLE_MS,
    receiptMaxChars: RECEIPT_MAX_CHARS,
    routingMode: routing?.mode || 'balanced',
    routingLabel: routing?.label || '均衡',
    routingHint: routing?.hint || '',
    highContextWarning: routing?.highContextWarning || '',
  };
}
