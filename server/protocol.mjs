import { createHash } from 'node:crypto';

export const MAX_MESSAGE_BODY_CHARS = 8000;
export const DEFAULT_WEB_SCOPE = '架构/调研/审阅/验收 + 快修(<=3文件且<=150行，不含新依赖/跨模块重构)；改前必 check+claim_lease';
export const DEFAULT_AGY_SCOPE = '重度执行(>3文件或>150行)/脚手架/构建测试/排障/多节点编排；改前 claim_lease，完成 complete_task 释放';
export const DEFAULT_ROLE_CHARTER = 'Web:架构/调研/审阅/验收+快修(≤3文件≤150行，无新依赖/跨模块重构)，改前check+claim_lease。AGY:重度执行(>3文件或>150行)/脚手架/构建测试/排障/多节点编排，改前claim_lease，完成complete_task释放。普通≤500字/报告≤1500字，日志给路径禁贴整文件。需回传:阻塞/退回/终交付；禁回传:needsReply=false/终审PASS闭环/纯礼貌应答/中间单步进度。';
export const CHARTER_HASH = createHash('sha256').update(DEFAULT_ROLE_CHARTER).digest('hex').slice(0, 12);
export const NO_REPLY_KINDS = new Set(['fyi', 'ack', 'progress', 'closed']);

export function inferNeedsReply(kind, explicit) {
  if (typeof explicit === 'boolean') return explicit;
  return !NO_REPLY_KINDS.has(String(kind || '').toLowerCase());
}

export function buildRoleBrief(thread = {}) {
  const project = String(thread.project || '未命名').slice(0, 24);
  return `【${project}】Web:架构/审阅/快修 | AGY:重度执行/构建/排障 | 普通≤500字/报告≤1500字 | charter:${CHARTER_HASH}`.slice(0, 140);
}
