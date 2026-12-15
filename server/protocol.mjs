import { createHash } from 'node:crypto';

export const MAX_MESSAGE_BODY_CHARS = 8000;
export const RECEIPT_MAX_CHARS = 2400;
export const DEFAULT_IDLE_MS = 2500;
export const DEFAULT_WEB_SCOPE = '架构/调研/审阅 + 自估能力90%安全区内优先自己改码(严禁拿小活/文档/单测/轻补丁派AGY，留~10%余量，改前check+claim_lease)';
export const DEFAULT_AGY_SCOPE = '仅接Web能力之外重活/本机闭环(多轮试错排障/依赖与构建打包/全量回归/多节点并行/IDE与受限目录，改前claim_lease，完成complete_task释放)';
export const DEFAULT_ROLE_CHARTER = 'Web:架构/审阅+90%能力内自己改码(严禁小活/文档/单测/轻补丁派AGY，留~10%余量，改前check+claim_lease)。AGY:仅接Web能力之外重活(多轮排障/依赖构建/全量回归/多节点/IDE受限目录，改前claim_lease，完成complete_task释放)。不设死板行数，双端自判边界；额度仅作负载倾斜。普通≤500字/报告≤1500字，日志给路径。回传:阻塞/退回/终交付；禁回传:needsReply=false/终审PASS/礼貌/碎步。';
export const RELAY_CHARTER_LINE = '[分工与路由] Web 90%能力内自己改码(禁小活派AGY,留~10%余量); AGY仅接排障/构建/并行/受限目录; 随额度/负载倾斜。正文≤500字(报告≤1500字); 终态/needsReply=false/礼貌应答禁往返。';
export const CHARTER_HASH = createHash('sha256').update(DEFAULT_ROLE_CHARTER).digest('hex').slice(0, 12);
export const NO_REPLY_KINDS = new Set(['fyi', 'ack', 'progress', 'closed']);

export function inferNeedsReply(kind, explicit) {
  if (typeof explicit === 'boolean') return explicit;
  return !NO_REPLY_KINDS.has(String(kind || '').toLowerCase());
}

export function buildRoleBrief(thread = {}) {
  const project = String(thread.project || '未命名').slice(0, 24);
  return `【${project}】Web:架构/主力开发(留10%冗余) | AGY:排障/构建/并行/受限目录 | 额度动态路由 | charter:${CHARTER_HASH}`.slice(0, 140);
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
