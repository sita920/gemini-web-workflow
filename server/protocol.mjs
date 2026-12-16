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
  return { bucket, limit, actual, overBudget: actual > limit };
}
export const DEFAULT_WEB_SCOPE = '架构/调研/审阅 + 自估能力90%安全区内自闭环开发(文档/配置/可控改码与单测/常规commit与push，留~10%余量，禁派小活，改前check+claim_lease，重活交接附目标/验收/锚点)';
export const DEFAULT_AGY_SCOPE = '仅接通用3问速判重活(多轮改建调排障/跨模块并行或重型回归/长驻服务重启与受限本地环境，遇误派小活可退回，改前claim_lease，完成complete_task释放)';
export const DEFAULT_ROLE_CHARTER = 'Web:架构/调研/审阅+90%能力安全区内自闭环开发(文档/配置/可控改码与单测/常规commit与push,留~10%余量,禁派小活,改前占租约,重活交接附目标/验收/锚点)。AGY:仅接通用3问速判重活(多轮改建调排障/跨模块并行或重型回归/长驻服务重启与受限本地环境),遇误派小活可退回。双端错峰commit/push；额度仅作整包倾斜。≤500/≤1500字；禁终态/礼貌往返。';
export const RELAY_CHARTER_LINE = '[分工与路由] Web 90%能力内自闭环(禁派小活,留~10%余量); AGY接通用重活(多轮改建调排障/跨模块并行重回归/长驻服务与受限环境,误派可退回); 错峰commit/push。≤500/≤1500字; 禁终态/礼貌往返。';
export const CHARTER_HASH = createHash('sha256').update(DEFAULT_ROLE_CHARTER).digest('hex').slice(0, 12);
export const NO_REPLY_KINDS = new Set(['fyi', 'ack', 'progress', 'closed']);

export function inferNeedsReply(kind, explicit) {
  if (typeof explicit === 'boolean') return explicit;
  return !NO_REPLY_KINDS.has(String(kind || '').toLowerCase());
}

export function buildRoleBrief(thread = {}) {
  const project = String(thread.project || '未命名').slice(0, 24);
  return `【${project}】Web:架构/90%内自闭环(留10%余量) | AGY:排障/构建回归/并行/受限环境 | 额度动态路由 | charter:${CHARTER_HASH}`.slice(0, 140);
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

export function renderReceipt(message, { maxChars = RECEIPT_MAX_CHARS } = {}) {
  const title = String(message?.title || message?.kind || 'Antigravity 回执');
  const rawBody = message?.body ?? message?.message ?? message?.payload?.summary ?? message?.payload?.text;
  const body = (typeof rawBody === 'string' ? rawBody.trim() : rawBody !== undefined ? JSON.stringify(rawBody) : '') || '(无正文)';
  const normBody = normalizeForOverlap(body);
  const lines = [`[Antigravity 回执] ${title}`, body];
  if (String(message?.kind || '').toLowerCase() === 'task_report' && message?.payload && typeof message.payload === 'object') {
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
  const joined = lines.join('\n');
  const limit = Math.max(200, Number(maxChars) || RECEIPT_MAX_CHARS);
  if (joined.length <= limit) return joined;
  const suffix = '\n…[已截断，完整内容请查本地记忆锚点/日志]';
  return joined.slice(0, Math.max(0, limit - suffix.length - 1)).replace(/\s+$/, '') + suffix;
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
