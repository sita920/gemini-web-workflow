import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const THREE_HOURS_MS = 3 * 3600_000;
const FIVE_HOURS_MS = 5 * 3600_000;
const DAY_MS = 24 * 3600_000;
const WEEK_MS = 7 * DAY_MS;
const SNAPSHOT_STALE_MS = 10 * 60_000;
const MCP_CALLS_3H_LIMIT = 40;
const MCP_EST_TOKENS_3H_LIMIT = 80000;
const WEB_WEEKLY_LOW_PCT = 30;
const CONTROL_USAGE_CACHE_MS = 20_000;
const RATE_LIMIT_RE = /\b429\b|RESOURCE_EXHAUSTED|quota\s*(?:reached|exceeded)|rate[-_\s]?limit/i;
let controlUsageCache = { key: '', at: 0, value: null };

export function defaultControlDbPath() {
  const explicit = String(process.env.GEMINI_WEB_WORKFLOW_CONTROL_DB || '').trim();
  if (explicit) return explicit;
  const local = process.env.LOCALAPPDATA || join(process.env.USERPROFILE || homedir(), 'AppData', 'Local');
  return join(local, 'GeminiBridge', 'control.sqlite3');
}

export function resetControlUsageCache() {
  controlUsageCache = { key: '', at: 0, value: null };
}

export function readControlMcpUsage({ dbPath = '', now = Date.now(), cacheMs = CONTROL_USAGE_CACHE_MS, force = false } = {}) {
  const target = String(dbPath || defaultControlDbPath()).trim();
  const ttl = Math.max(0, Number(cacheMs) || 0);
  if (!force && ttl > 0 && controlUsageCache.value && controlUsageCache.key === target
    && now - controlUsageCache.at >= 0 && now - controlUsageCache.at < ttl) {
    return { ...controlUsageCache.value };
  }
  let value;
  if (!target || !existsSync(target)) {
    value = { available: false, reason: 'missing', calls3h: 0, estTokens3h: 0 };
  } else {
    let db = null;
    try {
      const { DatabaseSync } = require('node:sqlite');
      db = new DatabaseSync(target, { readOnly: true });
      const cutoffSec = (now - THREE_HOURS_MS) / 1000;
      const row = db.prepare(
        'SELECT COUNT(*) AS calls, COALESCE(SUM(est_tokens), 0) AS tokens FROM activity WHERE created >= ?',
      ).get(cutoffSec);
      value = {
        available: true,
        calls3h: Math.max(0, Number(row?.calls) || 0),
        estTokens3h: Math.max(0, Number(row?.tokens) || 0),
      };
    } catch (error) {
      value = {
        available: false,
        reason: 'unreadable',
        error: error instanceof Error ? error.message : String(error),
        calls3h: 0,
        estTokens3h: 0,
      };
    } finally {
      try { db?.close?.(); } catch { /* best effort */ }
    }
  }
  controlUsageCache = { key: target, at: now, value };
  return { ...value };
}

function normalizeMcpUsage(value) {
  const calls3h = Math.max(0, Number(value?.calls3h ?? value?.mcpCalls3h ?? 0) || 0);
  const estTokens3h = Math.max(0, Number(value?.estTokens3h ?? value?.mcpEstTokens3h ?? 0) || 0);
  return {
    calls3h,
    estTokens3h,
    available: Boolean(value?.available),
    heavy: calls3h >= MCP_CALLS_3H_LIMIT || estTokens3h >= MCP_EST_TOKENS_3H_LIMIT,
  };
}

export function defaultAgySnapshotPath() {
  return join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agy-monitor', 'panel', 'data', 'cli-status-snapshot.json');
}

export function isRateLimitText(value) {
  return RATE_LIMIT_RE.test(String(value || ''));
}

export function pruneBurnTimestamps(list, now = Date.now()) {
  if (!Array.isArray(list)) return [];
  const cutoff = now - DAY_MS;
  return list
    .map((item) => Number(item))
    .filter((ts) => Number.isFinite(ts) && ts >= cutoff && ts <= now + 60_000)
    .slice(-300);
}

export function readAgyMonitorSnapshot(explicitPath = '', now = Date.now()) {
  const candidate = String(explicitPath || process.env.GEMINI_WEB_WORKFLOW_AGY_SNAPSHOT || defaultAgySnapshotPath()).trim();
  if (!candidate || !existsSync(candidate)) return { available: false, reason: 'missing' };
  try {
    const raw = JSON.parse(readFileSync(candidate, 'utf-8'));
    const updatedAtMs = Number(raw?.updatedAtMs || 0);
    if (updatedAtMs > 0 && now - updatedAtMs > SNAPSHOT_STALE_MS) return { available: false, reason: 'stale', updatedAtMs };
    const active = raw?.activeConversation && typeof raw.activeConversation === 'object' ? raw.activeConversation : {};
    return {
      available: true,
      updatedAtMs,
      runningCount: Number(raw?.runningCount) || 0,
      runningSubCount: Number(raw?.runningSubCount) || 0,
      cascadeId: String(active.cascadeId || ''),
      usedPct: Number.isFinite(Number(active.usedPct)) ? Number(active.usedPct) : null,
      sessionCostUsd: Number.isFinite(Number(active.sessionCostUsd)) ? Number(active.sessionCostUsd) : null,
      anomalyCount: Number(active.sessionAnomalyCount) || 0,
    };
  } catch {
    return { available: false, reason: 'unreadable' };
  }
}

export function defaultDualQuota() {
  return {
    web: { pct5h: 100, pctWeekly: 100, calibratedAt: null, reset5hAt: null, resetWeeklyAt: null, burn5h: [], burnWeekly: [], source: null },
    agy: { pct5h: 100, pctWeekly: 100, calibratedAt: null, reset5hAt: null, resetWeeklyAt: null, burn5h: [], burnWeekly: [], lastSnapshotCostUsd: null, rateLimitedUntil: null, source: null },
  };
}

export function ensureDualQuota(quota) {
  const target = quota && typeof quota === 'object' ? quota : {};
  const defaults = defaultDualQuota();
  for (const side of ['web', 'agy']) {
    const current = target[side] && typeof target[side] === 'object' ? target[side] : {};
    const merged = { ...defaults[side], ...current };
    for (const key of ['pct5h', 'pctWeekly']) {
      const value = Number(merged[key]);
      merged[key] = Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 100;
    }
    merged.burn5h = Array.isArray(merged.burn5h) ? merged.burn5h : [];
    merged.burnWeekly = Array.isArray(merged.burnWeekly) ? merged.burnWeekly : [];
    target[side] = merged;
  }
  if (!Array.isArray(target.webBurnTimestamps)) target.webBurnTimestamps = [];
  if (!('agyRateLimitedUntil' in target)) target.agyRateLimitedUntil = null;
  if (!('agyRateLimitReason' in target)) target.agyRateLimitReason = '';
  return target;
}

function normalizeBurnList(list, windowMs, now) {
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => ({ at: Number(item?.at ?? item), delta: Number(item?.delta ?? 0) }))
    .filter((item) => Number.isFinite(item.at) && Number.isFinite(item.delta) && item.at >= now - windowMs && item.at <= now + 60_000)
    .slice(-500);
}

export function recordQuotaBurn(quota, side, window, delta, now = Date.now()) {
  ensureDualQuota(quota);
  const target = quota[side];
  const key = window === 'weekly' ? 'burnWeekly' : 'burn5h';
  const windowMs = window === 'weekly' ? WEEK_MS : FIVE_HOURS_MS;
  const amount = Number(delta);
  if (!Number.isFinite(amount) || amount <= 0) return quota;
  target[key] = normalizeBurnList([...target[key], { at: now, delta: amount }], windowMs, now);
  return quota;
}

function round1(value) {
  return Math.round(Number(value) * 10) / 10;
}

function evaluateSideWindow(sideQuota, window, now) {
  const isWeekly = window === 'weekly';
  const anchorPct = Number(sideQuota[isWeekly ? 'pctWeekly' : 'pct5h']);
  const resetField = isWeekly ? 'resetWeeklyAt' : 'reset5hAt';
  const burnField = isWeekly ? 'burnWeekly' : 'burn5h';
  const windowMs = isWeekly ? WEEK_MS : FIVE_HOURS_MS;
  const calibratedAtMs = sideQuota.calibratedAt ? Date.parse(sideQuota.calibratedAt) : 0;
  const resetAtMs = sideQuota[resetField] ? Date.parse(sideQuota[resetField]) : 0;
  const burns = normalizeBurnList(sideQuota[burnField], windowMs, now);
  sideQuota[burnField] = burns;
  let recovered;
  let activeSince = Number.isFinite(calibratedAtMs) ? Math.max(0, calibratedAtMs) : 0;
  const hasKnownReset = Number.isFinite(resetAtMs) && resetAtMs > 0;
  const anchor = Math.min(100, Math.max(0, Number.isFinite(anchorPct) ? anchorPct : 100));
  if (hasKnownReset && now >= resetAtMs) {
    recovered = 100;
    activeSince = Math.max(activeSince, resetAtMs);
  } else if (hasKnownReset) {
    recovered = anchor;
  } else if (Number.isFinite(calibratedAtMs) && calibratedAtMs > 0) {
    const progress = Math.min(1, Math.max(0, (now - calibratedAtMs) / windowMs));
    recovered = Math.min(100, anchor + (100 - anchor) * progress);
  } else {
    recovered = anchor;
  }
  const activeBurn = burns.filter((item) => item.at >= activeSince).reduce((sum, item) => sum + item.delta, 0);
  return {
    pct: Number.isFinite(anchorPct) ? anchorPct : 100,
    current: Math.min(100, Math.max(0, round1(recovered - activeBurn))),
    resetAt: sideQuota[resetField] || null,
    burns,
  };
}

function modeLabel(mode) {
  return { balanced: '均衡', web_heavy: 'Web主力', agy_heavy: 'AGY主力', conserve: '双端保守' }[mode] || '均衡';
}

function modeHint(mode, recommendedModel = 'pro') {
  return {
    conserve: '双端额度均紧张：仅处理P0阻塞，合并批处理，新会话可降档flash并减少往返。',
    web_heavy: recommendedModel === 'flash'
      ? 'AGY额度紧张/限流：Web主力承接；已绑定AGY主脑不中途切模保缓存，新独立会话降档flash。'
      : 'AGY相对偏紧：Web优先承接(含前端视觉定稿与轻量微调)，AGY聚焦前端工程落地实机测与必要重活（主脑定模保缓存，重活交子代理）。',
    agy_heavy: 'Web额度紧张：成块重活与批处理整包交AGY，查状态/微调/常规提交等1-2步小活仍由Web就地收口。',
    balanced: '双端额度均衡：按能力边界正常分工（Web自评90%能力内自闭环+前端视觉定稿/轻量微调，AGY接前端1:1落地实机测与重活+架构否决）。',
  }[mode];
}

function evaluateDualRouting(quotaState, now, usage = null) {
  const quota = quotaState && quotaState.web && quotaState.agy ? quotaState : ensureDualQuota({ ...(quotaState || {}) });
  const web5h = evaluateSideWindow(quota.web, '5h', now);
  const webWeek = evaluateSideWindow(quota.web, 'weekly', now);
  const agy5h = evaluateSideWindow(quota.agy, '5h', now);
  const agyWeek = evaluateSideWindow(quota.agy, 'weekly', now);
  const webEffRaw = Math.min(web5h.current, webWeek.current);
  const agyEffRaw = Math.min(agy5h.current, agyWeek.current);
  const webBottleneck = web5h.current <= webWeek.current ? '5h' : 'weekly';
  const agyBottleneck = agy5h.current <= agyWeek.current ? '5h' : 'weekly';
  const webSpendable = webEffRaw;
  const agySpendable = agyEffRaw;
  const totalEff = webEffRaw + agyEffRaw;
  const webSharePct = totalEff > 0 ? Math.round((webEffRaw / totalEff) * 100) : 50;
  const agySharePct = totalEff > 0 ? 100 - webSharePct : 50;
  const agyRateLimited = Boolean(quota.agy.rateLimitedUntil && Date.parse(quota.agy.rateLimitedUntil) > now);
  const mcpHeavy = Boolean(usage?.heavy);
  const webWeeklyLow = Number(quota.web?.pctWeekly ?? 100) <= WEB_WEEKLY_LOW_PCT;
  let mode;
  if (webEffRaw <= 15 && agyEffRaw <= 15) mode = 'conserve';
  else if (agyRateLimited || agyEffRaw <= 20 || agyEffRaw + 15 <= webEffRaw) mode = 'web_heavy';
  else if (webEffRaw <= 20 || webEffRaw + 15 <= agyEffRaw || mcpHeavy || webWeeklyLow) mode = 'agy_heavy';
  else mode = 'balanced';
  const recommendedAgyModel = (agyRateLimited || mode === 'conserve' || agyEffRaw < 40) ? 'flash' : 'pro';
  const label = `${modeLabel(mode)} W${Math.round(webEffRaw)}/A${Math.round(agyEffRaw)} (${webSharePct}:${agySharePct})`;
  return {
    mode,
    label,
    hint: modeHint(mode, recommendedAgyModel),
    recommendedAgyModel,
    webSharePct,
    agySharePct,
    web: {
      pct5h: web5h.pct,
      pctWeekly: webWeek.pct,
      effectivePct: webEffRaw,
      spendablePct: webSpendable,
      bottleneck: webBottleneck,
      reset5hAt: web5h.resetAt,
      resetWeeklyAt: webWeek.resetAt,
      source: quota.web.source || null,
    },
    agy: {
      pct5h: agy5h.pct,
      pctWeekly: agyWeek.pct,
      effectivePct: agyEffRaw,
      spendablePct: agySpendable,
      bottleneck: agyBottleneck,
      usedPct: null,
      rateLimited: agyRateLimited,
      reset5hAt: agy5h.resetAt,
      resetWeeklyAt: agyWeek.resetAt,
      source: quota.agy.source || null,
    },
  };
}

function evaluateLegacyRouting({ quotaState = {}, snapshot = { available: false }, now = Date.now(), thresholds = null, usage = null, webPctWeekly = 100 } = {}) {
  const web3hLimit = Number(thresholds?.web3hLimit ?? process.env.GEMINI_WEB_WORKFLOW_WEB_3H_THRESHOLD ?? 24) || 24;
  const web24hLimit = Number(thresholds?.web24hLimit ?? process.env.GEMINI_WEB_WORKFLOW_WEB_24H_THRESHOLD ?? 80) || 80;
  const agyHighContextPct = Number(thresholds?.agyHighContextPct ?? 75) || 75;
  const limitedUntilMs = quotaState?.agyRateLimitedUntil ? Date.parse(String(quotaState.agyRateLimitedUntil)) : 0;
  const agyRateLimited = Number.isFinite(limitedUntilMs) && limitedUntilMs > now;
  const agyBusy = Boolean(snapshot?.available) && ((Number(snapshot.runningCount) || 0) >= 2 || (Number(snapshot.anomalyCount) || 0) >= 12);
  const agyHighContext = Boolean(snapshot?.available) && snapshot.usedPct !== null && Number(snapshot.usedPct) >= agyHighContextPct;
  const stamps = pruneBurnTimestamps(quotaState?.webBurnTimestamps, now);
  const webBurn3h = stamps.filter((ts) => ts >= now - THREE_HOURS_MS).length;
  const webBurn24h = stamps.length;
  const webHeavyBurn = webBurn3h >= web3hLimit || webBurn24h >= web24hLimit;
  const mcpHeavy = Boolean(usage?.heavy);
  const webWeeklyLow = Number(webPctWeekly) <= WEB_WEEKLY_LOW_PCT;
  let mode = 'balanced';
  let label = '均衡';
  let hint = '能力驱动默认分工：Web主力开发(留10%冗余)，AGY专攻排障/构建/并行/受限目录';
  let recommendedAgyModel = 'pro';
  if (agyRateLimited && webHeavyBurn) {
    mode = 'conserve'; label = '双端省流'; hint = 'AGY限流且Web高强度消耗：仅处理P0阻塞，合并批处理，AGY优先降档flash/dsh'; recommendedAgyModel = 'flash';
  } else if (agyRateLimited || agyBusy) {
    mode = 'web_heavy'; label = 'Web主力'; hint = agyRateLimited ? 'AGY近期触发限流：Web主动承接更多顺手编码与重构，AGY仅做构建/受限目录并降档flash' : 'AGY高并发/高异常负载：Web优先承接顺手开发，减少AGY队列积压'; recommendedAgyModel = 'flash';
  } else if (mcpHeavy || webWeeklyLow || (webHeavyBurn && (!snapshot?.available || (!agyHighContext && (Number(snapshot.runningCount) || 0) === 0)))) {
    mode = 'agy_heavy'; label = 'AGY分担'; hint = mcpHeavy ? '近3h MCP调用/令牌消耗偏高：成块重活与批处理分摊给AGY，1-2步小活仍由Web就地收口' : 'Web近3h高强度消耗且AGY空闲：Web单轮打包指令省轮次，可批处理编码/单测分摊给AGY'; recommendedAgyModel = 'pro';
  }
  return { mode, label, hint, recommendedAgyModel, agyRateLimited, agyBusy, agyHighContext, webBurn3h, webBurn24h, webHeavyBurn };
}

export function evaluateRouting({
  quotaState = {},
  snapshot = { available: false },
  now = Date.now(),
  thresholds = null,
  mcpUsage3h = undefined,
  controlDbPath = '',
} = {}) {
  const usageRaw = mcpUsage3h === undefined || mcpUsage3h === null
    ? readControlMcpUsage({ dbPath: controlDbPath, now })
    : mcpUsage3h;
  const usage = normalizeMcpUsage(usageRaw);
  const q = quotaState && typeof quotaState === 'object' ? quotaState : {};
  const webPctWeekly = Number(q.web?.pctWeekly ?? 100);
  const dual = evaluateDualRouting(quotaState, now, usage);
  const legacy = evaluateLegacyRouting({ quotaState, snapshot, now, thresholds, usage, webPctWeekly });
  const agyHighContextPct = Number(thresholds?.agyHighContextPct ?? 75) || 75;
  const highContextWarning = Boolean(snapshot?.available)
    && snapshot.usedPct !== null
    && Number(snapshot.usedPct) >= agyHighContextPct
    ? `当前AGY窗口上下文已达${snapshot.usedPct}%，重型任务建议新开dedicated_session或先/compact`
    : '';
  const dualSignals = Boolean(q.web && q.agy) && (
    Boolean(q.web.calibratedAt || q.agy.calibratedAt)
    || (Array.isArray(q.web.burn5h) && q.web.burn5h.length > 0)
    || (Array.isArray(q.web.burnWeekly) && q.web.burnWeekly.length > 0)
    || (Array.isArray(q.agy.burn5h) && q.agy.burn5h.length > 0)
    || (Array.isArray(q.agy.burnWeekly) && q.agy.burnWeekly.length > 0)
    || Number(q.web.pct5h) !== 100 || Number(q.web.pctWeekly) !== 100
    || Number(q.agy.pct5h) !== 100 || Number(q.agy.pctWeekly) !== 100
  );
  const useLegacy = (legacy.agyRateLimited && legacy.webHeavyBurn)
    || ((legacy.webHeavyBurn)
      && !q.web?.calibratedAt && !q.agy?.calibratedAt
      && Number(q.web?.pct5h ?? 100) === 100 && Number(q.agy?.pct5h ?? 100) === 100)
    || (!dualSignals && !legacy.agyRateLimited);
  const selected = useLegacy ? legacy : dual;
  const agyRateLimited = legacy.agyRateLimited || dual.agy.rateLimited;
  return {
    mode: selected.mode,
    label: selected.label,
    hint: selected.hint,
    recommendedAgyModel: selected.recommendedAgyModel,
    highContextWarning,
    webSharePct: dual.webSharePct,
    agySharePct: dual.agySharePct,
    mcpCalls3h: usage.calls3h,
    mcpEstTokens3h: usage.estTokens3h,
    mcpHeavy: usage.heavy,
    mcpUsageAvailable: usage.available,
    agy: {
      ...dual.agy,
      rateLimited: agyRateLimited,
      rateLimitedUntil: agyRateLimited ? (q.agyRateLimitedUntil || q.agy?.rateLimitedUntil || null) : null,
      available: Boolean(snapshot?.available),
      usedPct: snapshot?.available ? snapshot.usedPct : null,
      runningCount: snapshot?.available ? snapshot.runningCount : 0,
      sessionCostUsd: snapshot?.available ? snapshot.sessionCostUsd : null,
      anomalyCount: snapshot?.available ? snapshot.anomalyCount : 0,
      cascadeId: snapshot?.available ? snapshot.cascadeId : '',
    },
    web: {
      burn3h: legacy.webBurn3h,
      burn24h: legacy.webBurn24h,
      heavyBurn: legacy.webHeavyBurn,
      ...dual.web,
    },
    updatedAt: new Date(now).toISOString(),
  };
}

export function applyAgySnapshotCost(quota, snapshot, now = Date.now()) {
  ensureDualQuota(quota);
  if (!snapshot?.available || !Number.isFinite(Number(snapshot.sessionCostUsd))) return false;
  const current = Number(snapshot.sessionCostUsd);
  const cascadeId = String(snapshot.cascadeId || '').trim();
  const prevCascadeId = String(quota.agy.lastSnapshotCascadeId || '').trim();
  const last = quota.agy.lastSnapshotCostUsd;
  const lastNumber = last === null || last === undefined ? null : Number(last);
  const sameSession = !cascadeId || !prevCascadeId || cascadeId === prevCascadeId;
  // Anchor baseline without charging when switching conversations or observing the first/reset value.
  // Also skip synthetic cost-delta burn once agy_redux provides direct quota percentages.
  const delta = sameSession && lastNumber !== null && current >= lastNumber ? current - lastNumber : 0;
  if (delta > 0 && quota.agy.source !== 'agy_redux') {
    const rate5h = Number(process.env.GWW_AGY_COST_BURN_5H_PCT) || 2.5;
    const rateWeekly = Number(process.env.GWW_AGY_COST_BURN_WEEKLY_PCT) || 0.5;
    recordQuotaBurn(quota, 'agy', '5h', Math.min(25, delta * rate5h), now);
    recordQuotaBurn(quota, 'agy', 'weekly', Math.min(10, delta * rateWeekly), now);
  }
  quota.agy.lastSnapshotCostUsd = current;
  if (cascadeId) quota.agy.lastSnapshotCascadeId = cascadeId;
  return true;
}

let cachedMount = { sig: '', hash: '' };
export function computeWebMountHash(pluginRoot) {
  try {
    const relayPath = join(pluginRoot, 'web-mount', 'workflow_relay.js');
    const bgPath = join(pluginRoot, 'web-mount', 'workflow_bg_bridge.js');
    if (!existsSync(relayPath) || !existsSync(bgPath)) return '';
    const s1 = statSync(relayPath);
    const s2 = statSync(bgPath);
    const sig = `${s1.mtimeMs}:${s1.size}|${s2.mtimeMs}:${s2.size}`;
    if (cachedMount.sig === sig && cachedMount.hash) return cachedMount.hash;
    const norm = (text) => text.replace(/\r\n/g, '\n');
    const combined = `${norm(readFileSync(relayPath, 'utf-8'))}\n${norm(readFileSync(bgPath, 'utf-8'))}`;
    const hash = createHash('sha256').update(combined, 'utf8').digest('hex').slice(0, 12);
    cachedMount = { sig, hash };
    return hash;
  } catch {
    return '';
  }
}
