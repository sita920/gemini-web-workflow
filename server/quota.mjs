import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const THREE_HOURS_MS = 3 * 3600_000;
const DAY_MS = 24 * 3600_000;
const SNAPSHOT_STALE_MS = 10 * 60_000;
const RATE_LIMIT_RE = /\b429\b|RESOURCE_EXHAUSTED|quota\s*(?:reached|exceeded)|rate[-_\s]?limit/i;

export function defaultAgySnapshotPath() {
  return join(
    homedir(),
    '.gemini',
    'antigravity',
    'sidecar_data',
    'agy-monitor',
    'panel',
    'data',
    'cli-status-snapshot.json',
  );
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
  if (!candidate || !existsSync(candidate)) {
    return { available: false, reason: 'missing' };
  }
  try {
    const raw = JSON.parse(readFileSync(candidate, 'utf-8'));
    const updatedAtMs = Number(raw?.updatedAtMs || 0);
    if (updatedAtMs > 0 && now - updatedAtMs > SNAPSHOT_STALE_MS) {
      return { available: false, reason: 'stale', updatedAtMs };
    }
    const active = raw?.activeConversation && typeof raw.activeConversation === 'object'
      ? raw.activeConversation
      : {};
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

export function evaluateRouting({ quotaState = {}, snapshot = { available: false }, now = Date.now(), thresholds = null } = {}) {
  const web3hLimit = Number(thresholds?.web3hLimit ?? process.env.GEMINI_WEB_WORKFLOW_WEB_3H_THRESHOLD ?? 24) || 24;
  const web24hLimit = Number(thresholds?.web24hLimit ?? process.env.GEMINI_WEB_WORKFLOW_WEB_24H_THRESHOLD ?? 80) || 80;
  const agyHighContextPct = Number(thresholds?.agyHighContextPct ?? 75) || 75;

  const limitedUntilMs = quotaState?.agyRateLimitedUntil ? Date.parse(String(quotaState.agyRateLimitedUntil)) : 0;
  const agyRateLimited = Number.isFinite(limitedUntilMs) && limitedUntilMs > now;
  const agyBusy = Boolean(snapshot?.available) && (
    (Number(snapshot.runningCount) || 0) >= 2
    || (Number(snapshot.anomalyCount) || 0) >= 12
  );
  const agyHighContext = Boolean(snapshot?.available)
    && snapshot.usedPct !== null
    && Number(snapshot.usedPct) >= agyHighContextPct;

  const stamps = pruneBurnTimestamps(quotaState?.webBurnTimestamps, now);
  const webBurn3h = stamps.filter((ts) => ts >= now - THREE_HOURS_MS).length;
  const webBurn24h = stamps.length;
  const webHeavyBurn = webBurn3h >= web3hLimit || webBurn24h >= web24hLimit;

  let mode = 'balanced';
  let label = '均衡';
  let hint = '能力驱动默认分工：Web主力开发(留10%冗余)，AGY专攻排障/构建/并行/受限目录';
  let recommendedAgyModel = 'pro';

  if (agyRateLimited && webHeavyBurn) {
    mode = 'conserve';
    label = '双端省流';
    hint = 'AGY限流且Web高强度消耗：仅处理P0阻塞，合并批处理，AGY优先降档flash/dsh';
    recommendedAgyModel = 'flash';
  } else if (agyRateLimited || agyBusy) {
    mode = 'web_heavy';
    label = 'Web主力';
    hint = agyRateLimited
      ? 'AGY近期触发限流：Web主动承接更多顺手编码与重构，AGY仅做构建/受限目录并降档flash'
      : 'AGY高并发/高异常负载：Web优先承接顺手开发，减少AGY队列积压';
    recommendedAgyModel = 'flash';
  } else if (webHeavyBurn && (!snapshot?.available || (!agyHighContext && (Number(snapshot.runningCount) || 0) === 0))) {
    mode = 'agy_heavy';
    label = 'AGY分担';
    hint = 'Web近3h高强度消耗且AGY空闲：Web单轮打包指令省轮次，可批处理编码/单测分摊给AGY';
    recommendedAgyModel = 'pro';
  }

  const highContextWarning = agyHighContext
    ? `当前AGY窗口上下文已达${snapshot.usedPct}%，重型任务建议新开dedicated_session或先/compact`
    : '';

  return {
    mode,
    label,
    hint,
    recommendedAgyModel,
    highContextWarning,
    agy: {
      rateLimited: agyRateLimited,
      rateLimitedUntil: agyRateLimited ? quotaState.agyRateLimitedUntil : null,
      available: Boolean(snapshot?.available),
      usedPct: snapshot?.available ? snapshot.usedPct : null,
      runningCount: snapshot?.available ? snapshot.runningCount : 0,
      sessionCostUsd: snapshot?.available ? snapshot.sessionCostUsd : null,
      anomalyCount: snapshot?.available ? snapshot.anomalyCount : 0,
      cascadeId: snapshot?.available ? snapshot.cascadeId : '',
    },
    web: {
      burn3h: webBurn3h,
      burn24h: webBurn24h,
      heavyBurn: webHeavyBurn,
    },
    updatedAt: new Date(now).toISOString(),
  };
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
