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
export const DEFAULT_WEB_SCOPE = '负责架构设计、调研审阅、前端视觉与交互预览定稿（定稿源码落盘作唯一基准）及90%能力内自闭环（留~10%余量；常规改码、单测、文档规则、终审后commit/push与配置备份同步均须就地完成，严禁派小活）；改前占租约；派单给目标/红线/验收/锚点，遵循先删后加';
export const DEFAULT_AGY_SCOPE = '承接前端按定稿1:1工程落地（禁改构图配色，负责接真接口/全测/实机浏览器验收）及重型闭环（多轮改建调、重排障、并行重回归、服务重启与扩展/受限目录）；误派小活直接退回；拥施工前架构否决权（遇叠补丁/双真相源/只增不减/二次补丁未断根须先带减法方案打回）；主脑定模保缓存，子代理同域复用、污染即焚';
export const DEFAULT_ROLE_CHARTER = 'Web：架构审阅、前端视觉与交互预览定稿（定稿源码落盘作唯一基准）+90%能力内自闭环（留~10%余量；常规改码/单测/文档规则/终审后commit+push与配置备份同步均就地完成，严禁派小活）；派单给目标/验收/锚点，先删后加。AGY：前端按定稿1:1工程落地（禁改构图配色，接真接口/全测/实机截图验收）+重型闭环（多轮改建调/重排障/并行重回归/服务重启/扩展与受限目录），误派小活直接退回；拥施工前架构否决权（遇叠补丁/双真相源/只增不减须先带减法方案打回）；主脑定模保缓存，子代理污染即焚。错峰git；≤500/≤1500字；终态禁往返。';
export const RELAY_CHARTER_LINE = '[双端分工] Web：架构审阅、前端视觉/交互预览定稿+90%能力内自闭环（提交/推送/备份/状态核对/文档微调均就地完成，禁派小活）。AGY：前端按定稿1:1工程落地与实机验收、多轮排障/构建/重回归/服务重启；误派小活可退回，遇叠补丁/双真相源拥架构否决权。错峰git；≤500/≤1500字；终态禁往返。';
export const CHARTER_HASH = createHash('sha256').update(DEFAULT_ROLE_CHARTER).digest('hex').slice(0, 12);
export const NO_REPLY_KINDS = new Set(['fyi', 'ack', 'progress', 'closed']);

export function inferNeedsReply(kind, explicit) {
  if (typeof explicit === 'boolean') return explicit;
  return !NO_REPLY_KINDS.has(String(kind || '').toLowerCase());
}

export function buildRoleBrief(thread = {}) {
  const project = String(thread.project || '未命名').slice(0, 24);
  return `【${project}】Web:架构审阅/视觉与交互定稿+小活自闭环 | AGY:定稿1:1落地/实机验收+重活+架构否决 | 额度路由 | charter:${CHARTER_HASH}`.slice(0, 140);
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

const FORCE_AGY_RE = /(?:force[_-]?agy|\[force-agy\]|强制派\s*agy|强制交\s*agy|豁免小活|强制转派)/i;
const HEAVY_PATH_RE = /(^|[\\/])(web-mount|ui|extension-chromium|frontend)([\\/]|$)|(^|[\\/])capsule\.mjs$|\.(html|css|scss|tsx|jsx|vue|svelte)$/i;
const HEAVY_TEXT_RE = /(?:前端|视觉|样式|布局|交互|浮窗|弹窗|面板|扩展壳|浏览器验收|重回归|全量回归|多步排查|深度排查|根因排查|排障|重启|热重启|启动服务|构建|编译|打包|esbuild|npm\s+run\s+build|架构重构|架构重做|重构|重做|硬护栏|硬拦截|并行编排|受限目录|web-mount|workflow_relay|panel-app)/i;
const SMALL_TASK_RULES = [
  {
    category: 'git_commit_push',
    re: /(?:git\s+(?:commit|push|status|diff|pull|add)|提交并?推送|提交推送|推\s*github|推送\s*origin|推送远端|推库|推仓|终审放行.*提交|提交两仓|提交代码)/i,
  },
  {
    category: 'profile_backup_sync',
    re: /(?:agy-profile|配置备份|备份仓|一键迁移|迁移同步|sync-from-local)/i,
  },
  {
    category: 'status_check',
    re: /(?:核对状态|查状态|状态检查|状态核对|复核状态|看下状态|检查状态|工作区干净)/i,
  },
  {
    category: 'minor_doc_rule_tweak',
    re: /(?:规则微调|文档微调|微调文案|小改文档|更新文档|更新\s*readme|改下\s*readme|改一下文档|改下文案|文案微调|规则文档微调|微调规则)/i,
  },
];

function guardText(value) {
  if (Array.isArray(value)) return value.map((item) => guardText(item)).join('\n');
  if (value && typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value ?? '');
}

/**
 * Hard guardrail: Web must close small tasks locally instead of dispatching them to AGY.
 * Force overrides and genuine heavy/frontend work remain allowed.
 */
export function evaluateWebSmallTaskGuard({ from, to, kind, title, body, payload, ownedPaths } = {}) {
  const source = String(from || '').toLowerCase();
  const target = String(to || '').toLowerCase();
  const messageKind = String(kind || '').toLowerCase();
  const exemptKinds = new Set(['web_rollover', 'fyi', 'ack', 'closed']);
  if (source !== 'web' || target === 'web' || exemptKinds.has(messageKind)) {
    return { blocked: false };
  }
  const payloadText = guardText(payload);
  const forceText = [title, body, payloadText].map(guardText).join('\n');
  if (payload?.forceAgy === true || FORCE_AGY_RE.test(forceText)) {
    return { blocked: false, reason: 'force_override' };
  }
  const paths = Array.isArray(ownedPaths) ? ownedPaths.map(guardText) : [];
  if (paths.some((path) => HEAVY_PATH_RE.test(path))) {
    return { blocked: false };
  }
  const acceptance = Array.isArray(payload?.acceptance) ? payload.acceptance : [payload?.acceptance];
  const constraints = Array.isArray(payload?.constraints) ? payload.constraints : [payload?.constraints];
  const heavyText = [title, body, ...acceptance, ...constraints].map(guardText).join('\n');
  if (HEAVY_TEXT_RE.test(heavyText)) {
    return { blocked: false };
  }
  const smallText = [title, body].map(guardText).join('\n');
  for (const rule of SMALL_TASK_RULES) {
    if (rule.re.test(smallText)) {
      return {
        blocked: true,
        code: 'SMALL_TASK_BLOCKED',
        category: rule.category,
        reason: `检测到小活（${rule.category}）：提交/推送/备份/状态核对/文档微调请由 Web 就地自闭环，勿派 AGY；确需强制转派请加 [force-agy]。`,
      };
    }
  }
  return { blocked: false };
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
