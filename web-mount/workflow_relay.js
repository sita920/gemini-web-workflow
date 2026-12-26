// Gemini Web Workflow relay: a small Shadow-DOM capsule for the Antigravity handoff.
const WORKFLOW_CHANNEL = "gemini-web-workflow-v1";
const ext = globalThis.browser ?? globalThis.chrome;
const HOST_ID = "gemini-web-workflow-relay";
const DEFAULT_SETTINGS = {
  autoRelayEnabled: false,
  emergencyStopped: false,
  autoRelayMaxTurns: 6,
  autoRelayCooldownSec: 15,
  autoWakeAgyPane: true,
  defaultAgyModel: "pro",
  leaseTtlMinutes: 30,
};

const USAGE_PATH_RE = /settings|usage|quota|plan|billing|limits|subscriptions?/i;
const USAGE_HEADING_RE = /用量限额|用量限額|用量设置|当前用量|每周限额|Usage\s+limits?|Current\s+usage|Weekly\s+limit/i;
const USAGE_KEYWORD_RE = /用量|限额|限額|额度|當前用量|当前用量|5\s*小时|每周|本周|Usage|Current\s+usage|5[\s-]*hour|Weekly/i;
const USAGE_RESET_RE = /重置|刷新|恢复|恢復|reset|refresh/i;
const USAGE_BREAK_RE = /额外用量|額外用量|用量设置|用量設定|升级|升級|AI\s*Ultra|Extra\s+usage|Usage\s+settings|Upgrade/i;
const USAGE_CONTEXT_NOISE_RE = /\b\d+(?:\.\d+)?\s*[kKmM]\s*[·•|/]\s*\d{1,3}(?:\.\d+)?\s*%/;
const USAGE_SYNC_COOLDOWN_MS = 60000;
const ROLLOVER_STORAGE_KEY = "gemini-web-workflow-rollover-v1";
const ROLLOVER_MIN_IDLE_MS = 1200;
const CONCRETE_GEMINI_CHAT_RE = /^\/(?:u\/\d+\/)?(?:app|gem\/[^/]+)\/[a-zA-Z0-9_-]+$/;
const LONG_CONTEXT_TURNS_THRESHOLD = 30;
const LONG_CONTEXT_CHARS_THRESHOLD = 80000;
const LONG_CONTEXT_SNOOZE_TURNS = 10;
const LONG_CONTEXT_SNOOZE_KEY = "gww_long_context_snooze_v1";
const ROLLOVER_INTENT_RE = /切新窗|换新窗|开新窗|换新对话|切到新对话|原地切窗|\brollover\b/i;

function buildWebRolloverDirective(thread) {
  const tid = String(thread?.threadId || thread?.id || "").trim();
  if (!tid) return "";
  return `[工作流切窗指令：请整理精简交接摘要并立即调用 agy_workflow_send(thread_id="${tid}", kind="web_rollover", message="<交接摘要>")，切勿只贴交接文档；调用后简短回复即可，扩展会自动原地切新对话并换绑原 AGY 窗口]`;
}
const EN_MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function normalizePath(value) {
  try {
    return new URL(String(value || ""), location.origin).pathname.replace(/\/+$/, "") || "/";
  } catch {
    return String(value || "").replace(/\/+$/, "");
  }
}

function isConcreteGeminiChatPath(rawPath) {
  const clean = normalizePath(rawPath);
  return Boolean(clean && CONCRETE_GEMINI_CHAT_RE.test(clean));
}

function extractRolloverTokenFromHash(hash) {
  const match = /(?:^|[#&])wf_rollover=([a-f0-9]{8,64})(?:&|$)/i.exec(String(hash || "").trim());
  return match ? match[1] : "";
}

function estimateWebContextMetrics({ turns = 0, chars = 0 } = {}) {
  const safeTurns = Math.max(0, Math.round(Number(turns) || 0));
  const safeChars = Math.max(0, Math.round(Number(chars) || 0));
  const longContext = safeTurns >= LONG_CONTEXT_TURNS_THRESHOLD || safeChars >= LONG_CONTEXT_CHARS_THRESHOLD;
  const kChars = safeChars >= 1000 ? `${(safeChars / 1000).toFixed(1)}k` : `${safeChars}`;
  const hint = longContext
    ? `上下文较长（约 ${safeTurns} 轮 / ${kChars} 字），可告知网页端 AI「切新窗续聊」由其自动写摘要并原地换绑`
    : "";
  return { turns: safeTurns, chars: safeChars, longContext, hint };
}

function nextLongContextSnoozeTurns(currentTurns = 0) {
  return Math.max(0, Math.round(Number(currentTurns) || 0)) + LONG_CONTEXT_SNOOZE_TURNS;
}

function isLongContextSnoozed({ path = "", turns = 0, snoozeMap = null } = {}) {
  if (!snoozeMap || typeof snoozeMap !== "object") return false;
  const key = normalizePath(path);
  if (!key) return false;
  const untilTurns = Number(snoozeMap[key] || 0);
  const safeTurns = Math.max(0, Math.round(Number(turns) || 0));
  return Number.isFinite(untilTurns) && untilTurns > 0 && safeTurns < untilTurns;
}

const CONTEXT_SKIP_TAGS = new Set([
  "BUTTON",
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "SVG",
  "MAT-ICON",
  "HEADER",
  "FOOTER",
  "NAV",
  "TEMPLATE",
]);
const CONTEXT_SKIP_ROLES = new Set(["button", "toolbar", "menu", "menubar", "tablist", "tooltip"]);

function isContextNodeVisible(node) {
  if (!node) return false;
  if (node.hidden) return false;
  if (String(node.getAttribute?.("aria-hidden") || "").toLowerCase() === "true") return false;
  const inlineDisplay = String(node.style?.display || "").toLowerCase();
  const inlineVisibility = String(node.style?.visibility || "").toLowerCase();
  if (inlineDisplay === "none" || inlineVisibility === "hidden" || inlineVisibility === "collapse") return false;
  if (typeof getComputedStyle === "function" && typeof Element !== "undefined" && node instanceof Element) {
    try {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    } catch { /* ignore */ }
  }
  if (typeof node.getBoundingClientRect === "function") {
    try {
      const rect = node.getBoundingClientRect();
      if (rect && Number(rect.width) === 0 && Number(rect.height) === 0) return false;
    } catch { /* ignore */ }
  }
  return true;
}

function isContextNodeExcluded(node) {
  if (!node) return true;
  if (typeof node.closest === "function" && node.closest(`[data-gemini-bridge-host], [data-gemini-workflow-host], #${HOST_ID}`)) {
    return true;
  }
  const tag = String(node.tagName || "").toUpperCase();
  if (CONTEXT_SKIP_TAGS.has(tag)) return true;
  if (tag === "DETAILS" && !node.open && node.getAttribute?.("open") === null) return true;
  const role = String(node.getAttribute?.("role") || "").toLowerCase();
  if (CONTEXT_SKIP_ROLES.has(role)) return true;
  return !isContextNodeVisible(node);
}

function extractVisibleMessageText(node) {
  if (!node || isContextNodeExcluded(node)) return "";
  const children = node.childNodes;
  if (children && typeof children.length === "number" && children.length > 0) {
    const parts = [];
    for (const child of children) {
      if (!child) continue;
      if (child.nodeType === 3) {
        const text = String(child.nodeValue ?? child.textContent ?? "").trim();
        if (text) parts.push(text);
      } else if (child.nodeType === 1 || child.tagName) {
        const sub = extractVisibleMessageText(child);
        if (sub) parts.push(sub);
      }
    }
    return parts.join(" ").replace(/\s+/g, " ").trim();
  }
  return String(node.innerText ?? node.textContent ?? "").replace(/\s+/g, " ").trim();
}

function dedupeTopLevelNodes(nodes) {
  const list = [...(nodes || [])].filter((node) => node && !isContextNodeExcluded(node));
  return list.filter((node) => !list.some((other) => other !== node && typeof other.contains === "function" && other.contains(node)));
}

function collectWebContextStats(root) {
  if (!root || typeof root.querySelectorAll !== "function") return { turns: 0, chars: 0 };
  const userNodes = dedupeTopLevelNodes(root.querySelectorAll("user-query, [data-test-id='user-query']"));
  const modelNodes = dedupeTopLevelNodes(root.querySelectorAll("model-response, [data-test-id='model-response']"));
  let turns = 0;
  let bodyNodes = [];
  if (userNodes.length > 0 || modelNodes.length > 0) {
    turns = Math.max(userNodes.length, modelNodes.length);
    bodyNodes = dedupeTopLevelNodes([...userNodes, ...modelNodes]);
  } else {
    const containers = dedupeTopLevelNodes(root.querySelectorAll(".conversation-container"));
    turns = containers.length;
    bodyNodes = containers;
  }
  let chars = 0;
  for (const node of bodyNodes) {
    chars += extractVisibleMessageText(node).length;
  }
  return { turns, chars };
}

const NON_GENERATING_STOP_RE = /listen|read|speak|audio|voice|mic|record|dictat|live|video|share|朗读|播放|语音|录音|麦克风|听写/i;
const GENERATING_STOP_RE = /stop\s*(?:generat|respons|answer|stream)|停止(?:生成|回复|回答)/i;

function shouldTriggerInTabRollover({
  rollover,
  currentPath = "",
  idle = false,
  idleElapsedMs = 0,
  minIdleMs = ROLLOVER_MIN_IDLE_MS,
  emergencyStopped = false,
  alreadyNavigatingId = "",
} = {}) {
  if (!rollover || emergencyStopped || !idle) return false;
  if (String(rollover.status || "") !== "pending_navigate") return false;
  if (!rollover.token || !rollover.id) return false;
  if (alreadyNavigatingId && alreadyNavigatingId === rollover.id) return false;
  if (idleElapsedMs < minIdleMs) return false;
  const fromPath = normalizePath(rollover.fromWebChatPath || "").toLowerCase();
  const cur = normalizePath(currentPath).toLowerCase();
  return Boolean(fromPath && cur && fromPath === cur);
}

function adjustMeridiemHour(hour, meridiem) {
  const tag = String(meridiem || "").trim().toLowerCase();
  if ((tag === "pm" || tag === "下午") && hour < 12) return hour + 12;
  if ((tag === "am" || tag === "上午") && hour === 12) return 0;
  return hour;
}

function parseWebResetTime(segment, nowMs = Date.now()) {
  const isoMatch = segment.match(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/);
  if (isoMatch && Number.isFinite(Date.parse(isoMatch[0]))) return isoMatch[0];
  if (!USAGE_RESET_RE.test(segment)) return "";
  const base = new Date(nowMs);
  const zhDate = segment.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(上午|下午|AM|PM)?\s*(\d{1,2}):(\d{2})/i);
  if (zhDate) {
    const month = Number(zhDate[1]);
    const day = Number(zhDate[2]);
    const hour = adjustMeridiemHour(Number(zhDate[4]), zhDate[3]);
    const minute = Number(zhDate[5]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      let candidate = new Date(base.getFullYear(), month - 1, day, hour, minute, 0, 0);
      if (candidate.getTime() < nowMs - 180 * 86400_000) {
        candidate = new Date(base.getFullYear() + 1, month - 1, day, hour, minute, 0, 0);
      }
      if (Number.isFinite(candidate.getTime())) return candidate.toISOString();
    }
  }
  const enDate = segment.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:,?\s*(?:at\s*)?(\d{1,2}):(\d{2})\s*(AM|PM)?)?/i);
  if (enDate) {
    const month = EN_MONTHS[enDate[1].slice(0, 3).toLowerCase()];
    const day = Number(enDate[2]);
    const year = enDate[3] ? Number(enDate[3]) : base.getFullYear();
    const hour = enDate[4] !== undefined ? adjustMeridiemHour(Number(enDate[4]), enDate[6]) : 0;
    const minute = enDate[5] !== undefined ? Number(enDate[5]) : 0;
    if (month !== undefined && day >= 1 && day <= 31 && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      let candidate = new Date(year, month, day, hour, minute, 0, 0);
      if (!enDate[3] && candidate.getTime() < nowMs - 180 * 86400_000) {
        candidate = new Date(year + 1, month, day, hour, minute, 0, 0);
      }
      if (Number.isFinite(candidate.getTime())) return candidate.toISOString();
    }
  }
  const timeOnly = segment.match(/(上午|下午)?\s*(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (timeOnly) {
    const hour = adjustMeridiemHour(Number(timeOnly[2]), timeOnly[1] || timeOnly[4]);
    const minute = Number(timeOnly[3]);
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      let candidate = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hour, minute, 0, 0);
      if (candidate.getTime() <= nowMs - 60_000) {
        candidate = new Date(candidate.getTime() + 86400_000);
      }
      if (Number.isFinite(candidate.getTime())) return candidate.toISOString();
    }
  }
  return "";
}

function parseWebUsageText(text, nowMs = Date.now()) {
  const source = String(text || "");
  if (!source.trim()) return null;
  const segments = source.split(/[\n\r，;；。|]+|,(?!\s*(?:at\s*)?\d{1,2}:\d{2}|\s*\d{4}\b)/i).map((part) => part.trim()).filter(Boolean);
  let pct5h = null;
  let pctWeekly = null;
  let reset5hAt = "";
  let resetWeeklyAt = "";
  let activeWindow = null;
  let linesSinceWindow = 0;
  for (const segment of segments) {
    if (USAGE_BREAK_RE.test(segment)) {
      activeWindow = null;
      linesSinceWindow = 0;
      continue;
    }
    const lower = segment.toLowerCase();
    let explicitWindow = null;
    if (
      /(^|[^0-9])5\s*(?:小时|小時|hours?|hrs?|h(?![a-z0-9]))/.test(lower)
      || /5[\s-]*hour/.test(lower)
      || /当前用量|當前用量|当前限额|current\s*(?:usage|limit)|session\s*(?:usage|limit)/i.test(segment)
    ) {
      explicitWindow = "h";
    } else if (/每周|每週|本周限额|本週限額|周限额|週限額|weekly|7\s*(?:天|days?)|\bweek\b/.test(lower)) {
      explicitWindow = "w";
    }
    if (explicitWindow) {
      activeWindow = explicitWindow;
      linesSinceWindow = 0;
    } else if (activeWindow) {
      linesSinceWindow += 1;
      if (linesSinceWindow > 5) {
        activeWindow = null;
        continue;
      }
    } else {
      continue;
    }
    const windowKind = activeWindow;
    const resetAt = parseWebResetTime(segment, nowMs);
    if (windowKind === "h" && resetAt && !reset5hAt) reset5hAt = resetAt;
    if (windowKind === "w" && resetAt && !resetWeeklyAt) resetWeeklyAt = resetAt;
    if (USAGE_CONTEXT_NOISE_RE.test(segment)) continue;
    const match = segment.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
    if (!match) continue;
    let pct = Number(match[1]);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) continue;
    const used = /(已用|已使用|使用率|used|consumed)/i.test(segment);
    const remaining = /(剩余|剩餘|可用|left|remaining|available)/i.test(segment);
    if (used && !remaining) pct = 100 - pct;
    pct = Math.round(Math.min(100, Math.max(0, pct)) * 10) / 10;
    if (windowKind === "h") {
      if (pct5h === null) pct5h = pct;
    } else {
      if (pctWeekly === null) pctWeekly = pct;
    }
  }
  if (pct5h === null && pctWeekly === null) return null;
  const result = { pct5h, pctWeekly };
  if (reset5hAt) result.reset5hAt = reset5hAt;
  if (resetWeeklyAt) result.resetWeeklyAt = resetWeeklyAt;
  return result;
}

globalThis.parseWebUsageText = parseWebUsageText;

function cleanChatTitle(value) {
  let title = String(value || "").replace(/\s+/g, " ").trim();
  title = title.replace(/\s*[-–—|]\s*(Google\s*)?Gemini\s*$/i, "");
  title = title.replace(/^(Google\s*)?Gemini\s*[-–—|]\s*/i, "");
  title = title.trim();
  if (!title || /^(google\s*)?gemini$/i.test(title)) return "";
  return title.slice(0, 60);
}

function getCurrentChatTitle() {
  try {
    const selectors = [
      '[aria-current="page"]',
      ".selected .conversation-title",
      ".conversation.selected .conversation-title",
      '[data-test-id="conversation-title"]',
      ".conversation-title.selected",
    ];
    for (const selector of selectors) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        const title = cleanChatTitle(node?.getAttribute?.("aria-label") || node?.textContent);
        if (title) return title;
      }
    }
    return cleanChatTitle(document.title);
  } catch {
    return "";
  }
}

globalThis.getCurrentChatTitle = getCurrentChatTitle;

if (!globalThis.__GEMINI_WEB_WORKFLOW_RELAY__) {
  globalThis.__GEMINI_WEB_WORKFLOW_RELAY__ = true;
  let mounted = false;

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function runtimeSend(payload) {
    function replyError(reply) {
      const error = Object.assign(new Error(reply?.error?.message || reply?.message || "工作流中继失败"), {
        code: reply?.error?.code || reply?.code || (reply?.status === 409 ? "conflict" : "transport"),
        status: Number(reply?.status) || undefined,
        conflict: Boolean(reply?.conflict),
      });
      error.data = reply;
      return error;
    }
    return new Promise((resolve, reject) => {
      try {
        const maybe = ext.runtime.sendMessage(payload, (reply) => {
          const error = ext.runtime.lastError;
          if (error) {
            reject(Object.assign(new Error(error.message || "扩展后台通信失败"), { code: "transport" }));
            return;
          }
          if (!reply?.ok) {
            reject(replyError(reply));
            return;
          }
          resolve(reply.data);
        });
        if (maybe?.then) {
          maybe.then((reply) => {
            if (!reply?.ok) {
              reject(replyError(reply));
              return;
            }
            resolve(reply.data);
          }, reject);
        }
      } catch (error) {
        reject(error);
      }
    });
  }

  function visible(element) {
    if (!(element instanceof Element)) return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    if (element.closest("[hidden],[aria-hidden=\"true\"]")) return false;
    if (document.hidden) return true;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isGeneratingNodeVisible(element) {
    if (!element || typeof element.getAttribute !== "function") return false;
    if (element.disabled) return false;
    if (String(element.getAttribute("aria-disabled") || "").toLowerCase() === "true") return false;
    if (typeof element.closest === "function" && element.closest('[hidden],[aria-hidden="true"],.ng-hide')) return false;
    if (typeof getComputedStyle === "function") {
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      if (document.hidden && (style.width === "0px" || style.height === "0px")) return false;
    }
    if (typeof element.getBoundingClientRect === "function") {
      const rect = element.getBoundingClientRect();
      if (!document.hidden) return rect.width >= 8 && rect.height >= 8;
      if (rect.width === 0 && rect.height === 0 && element.offsetParent === null) return false;
    }
    return true;
  }

  function inspectGeminiIdle(doc = document) {
    if (!doc || typeof doc.querySelectorAll !== "function") return { idle: true, reason: "" };
    const stopButtons = [...doc.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="停止"]')];
    for (const btn of stopButtons) {
      if (!isGeneratingNodeVisible(btn)) continue;
      const label = String(btn.getAttribute("aria-label") || btn.textContent || "").trim();
      if (NON_GENERATING_STOP_RE.test(label)) continue;
      const inComposer = typeof btn.closest === "function" && Boolean(
        btn.closest("input-container, .input-area, .input-area-container, .text-input-field, [class*='input-buttons'], [class*='send-button']"),
      );
      if (GENERATING_STOP_RE.test(label) || inComposer) {
        return { idle: false, reason: "等待 Gemini 完成本轮回复（生成中）" };
      }
    }
    const responses = [...doc.querySelectorAll("model-response")];
    const latestResponse = responses.length ? responses[responses.length - 1] : null;
    if (
      latestResponse
      && String(latestResponse.getAttribute("aria-busy") || "").toLowerCase() === "true"
      && isGeneratingNodeVisible(latestResponse)
    ) {
      return { idle: false, reason: "等待 Gemini 完成本轮回复（响应输出中）" };
    }
    return { idle: true, reason: "" };
  }

  function isGeminiIdle() {
    return inspectGeminiIdle(document).idle;
  }

  function findComposer() {
    const selectors = [
      'rich-textarea [contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
      "textarea",
    ];
    for (const selector of selectors) {
      for (const element of document.querySelectorAll(selector)) {
        if (!visible(element)) continue;
        if (element.closest(`[data-gemini-bridge-host], [data-gemini-workflow-host], #${HOST_ID}`)) continue;
        return element;
      }
    }
    return null;
  }

  function stripComposerMentionPrefix(value) {
    let text = String(value || "")
      .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
      .replace(/\u00a0/g, " ")
      .trim();
    const mentionRe = /^(?:@\s*)?gemini\s+bridge(?:\s*[:：,-])?(?:\s+|$)/i;
    while (mentionRe.test(text)) {
      text = text.replace(mentionRe, "").trim();
    }
    return text;
  }

  function normalizeComposerCompare(value) {
    return stripComposerMentionPrefix(value)
      .replace(/\s+/g, " ")
      .trim();
  }

  function isSameComposerText(left, right) {
    const a = normalizeComposerCompare(left);
    const b = normalizeComposerCompare(right);
    return Boolean(a && b && a === b);
  }

  function composerContainsText(haystack, needle) {
    const a = normalizeComposerCompare(haystack);
    const b = normalizeComposerCompare(needle);
    if (!a || !b) return false;
    if (a === b || a.includes(b)) return true;
    const probe = b.slice(0, Math.min(32, b.length));
    return probe.length >= 8 && a.includes(probe);
  }

  function nudgeComposer(composer, text = "") {
    if (!composer) return;
    try { composer.focus(); } catch { /* ignore */ }
    try { composer.classList?.remove?.("ql-blank"); } catch { /* ignore */ }
    try {
      composer.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: text || null,
      }));
    } catch {
      composer.dispatchEvent(new Event("input", { bubbles: true }));
    }
    composer.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function insertComposer(text) {
    const composer = findComposer();
    if (!composer) return false;
    composer.focus();
    if (composer instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (setter) setter.call(composer, text);
      else composer.value = text;
      composer.dispatchEvent(new InputEvent("input", {
        bubbles: true, inputType: "insertText", data: text,
      }));
      composer.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    const selection = window.getSelection();
    if (!selection) return false;
    const range = document.createRange();
    range.selectNodeContents(composer);
    selection.removeAllRanges();
    selection.addRange(range);
    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text);
    } catch {
      inserted = false;
    }
    const applied = inserted && isSameComposerText(composerText(composer), text);
    if (!applied) {
      const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
      composer.innerHTML = "";
      for (const line of lines) {
        const p = document.createElement("p");
        if (line) p.textContent = line;
        else p.appendChild(document.createElement("br"));
        composer.appendChild(p);
      }
      nudgeComposer(composer, text);
    } else if (composer.classList?.contains?.("ql-blank")) {
      nudgeComposer(composer, text);
    }
    if (!isSameComposerText(composerText(composer), text)) {
      try {
        composer.textContent = text;
        composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      } catch { /* ignore */ }
    }
    return true;
  }

  function appendComposerText(text) {
    const composer = findComposer();
    if (!composer) return false;
    const existing = composerText(composer).trim();
    const hasChip = Boolean(
      !(composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement)
      && (existing || composer.querySelector?.('[contenteditable="false"], [data-mention], .mention-chip')),
    );
    if (!hasChip) return insertComposer(text);
    composer.focus();
    const payload = `\n${String(text || "")}`;
    let appended = false;
    try {
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(composer);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
        appended = document.execCommand("insertText", false, payload);
      }
    } catch {
      appended = false;
    }
    if (!appended) {
      for (const line of String(text || "").replace(/\r\n/g, "\n").split("\n")) {
        const p = document.createElement("p");
        if (line) p.textContent = line;
        else p.appendChild(document.createElement("br"));
        composer.appendChild(p);
      }
    }
    nudgeComposer(composer, payload);
    return true;
  }

  function findNewChatButton(doc = document) {
    if (!doc || typeof doc.querySelectorAll !== "function") return null;
    const selectors = [
      'a[aria-label="发起新对话"]',
      'a[aria-label="New chat" i]',
      'button[aria-label="发起新对话"]',
      'button[aria-label="New chat" i]',
      'a[href="/app"]',
      'a[href^="/u/"][href$="/app"]',
      '[data-test-id="new-chat-button"] a',
      '[data-test-id="new-chat-button"] button',
      '[data-test-id="new-chat-button"]',
      'a[aria-label*="新对话"]',
      'button[aria-label*="新对话"]',
      'a[aria-label*="新對話"]',
      'button[aria-label*="新對話"]',
      'a[aria-label*="New chat" i]',
      'button[aria-label*="New chat" i]',
    ];
    for (const selector of selectors) {
      for (const el of doc.querySelectorAll(selector)) {
        if (!el || typeof el.click !== "function") continue;
        if (el.getAttribute?.("data-test-id") === "side-nav-sparkle-button") continue;
        const href = String(el.getAttribute?.("href") || "").trim();
        if (href === "/") continue;
        if (el.disabled || String(el.getAttribute?.("aria-disabled") || "").toLowerCase() === "true") continue;
        if (typeof el.closest === "function" && el.closest(`[data-gemini-bridge-host], [data-gemini-workflow-host], #${HOST_ID}`)) continue;
        if (typeof Element !== "undefined" && el instanceof Element && !visible(el)) continue;
        if (!(typeof Element !== "undefined" && el instanceof Element) && !isGeneratingNodeVisible(el)) continue;
        return el;
      }
    }
    return null;
  }

  function findBridgeActivateButton() {
    const direct = document.querySelector?.('button[data-action="activate-connector"]');
    if (direct) return direct;
    const hosts = document.querySelectorAll?.("[data-gemini-bridge-host], #gemini-bridge-root, div") || [];
    for (const host of hosts) {
      const root = host?.shadowRoot;
      if (!root) continue;
      const btn = root.querySelector?.('button[data-action="activate-connector"]');
      if (btn) return btn;
    }
    return null;
  }

  async function tryActivateGeminiBridgeConnector(timeoutMs = 1200) {
    try {
      const btn = findBridgeActivateButton();
      if (!btn) return false;
      if (btn.getAttribute("data-activated") === "true") return true;
      if (btn.disabled) return false;
      btn.click();
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        const cur = findBridgeActivateButton();
        if (cur?.getAttribute("data-activated") === "true") return true;
      }
    } catch { /* fail-silent */ }
    return false;
  }

  function isSendButtonUsable(button) {
    if (!button) return false;
    if (button.disabled) return false;
    if (String(button.getAttribute?.("aria-disabled") || "").toLowerCase() === "true") return false;
    if (String(button.getAttribute?.("data-disabled") || "").toLowerCase() === "true") return false;
    if (button.classList?.contains?.("stop") || button.classList?.contains?.("disabled")) return false;
    if (typeof button.closest === "function" && button.closest(`[data-gemini-bridge-host], [data-gemini-workflow-host], #${HOST_ID}`)) {
      return false;
    }
    const label = [
      button.getAttribute?.("aria-label") || "",
      button.getAttribute?.("title") || "",
      button.textContent || "",
    ].join(" ");
    if (/\bstop\b|停止|中止/i.test(label)) return false;
    return true;
  }

  function isNearbySendCandidate(button) {
    if (!button || !visible(button) || !isSendButtonUsable(button)) return false;
    const type = String(button.getAttribute?.("type") || button.type || "").toLowerCase();
    const meta = [
      button.getAttribute?.("aria-label") || "",
      button.getAttribute?.("title") || "",
      button.getAttribute?.("data-test-id") || "",
      typeof button.className === "string" ? button.className : "",
      button.textContent || "",
      button.querySelector?.("mat-icon, [fonticon]")?.getAttribute?.("fonticon") || "",
      button.querySelector?.("mat-icon, [fonticon]")?.textContent || "",
    ].join(" ");
    if (/\b(stop|mic|microphone|voice|audio|upload|attach|add|plus|menu|more|tool|canvas|search|deep|model|mode|close|cancel|clear)\b|停止|中止|麦克风|语音|上传|添加|附件|菜单|工具|模型|模式|取消|关闭/i.test(meta)) {
      return false;
    }
    if (type === "submit") return true;
    return /\b(send|submit|arrow_upward|send_spark)\b|发送|傳送|送信/i.test(meta);
  }

  function findNearbySendButton(composerHint = null) {
    const composer = composerHint || findComposer();
    if (!composer) return null;
    const scopes = [];
    const matchedContainer = typeof composer.closest === "function"
      ? composer.closest("input-container, .input-area, .input-area-container, .text-input-field, form, [class*='input-area'], [class*='composer']")
      : null;
    if (matchedContainer) scopes.push(matchedContainer);
    let node = composer.parentElement;
    for (let depth = 0; node && depth < 5; depth += 1, node = node.parentElement) {
      if (!scopes.includes(node)) scopes.push(node);
    }
    for (const scope of scopes) {
      if (typeof scope.querySelectorAll !== "function") continue;
      const candidates = scope.querySelectorAll('button, [role="button"]');
      for (const button of candidates) {
        if (isNearbySendCandidate(button)) return button;
      }
    }
    return null;
  }

  function sendButton(composerHint = null) {
    const selectors = [
      '[data-test-id="send-button-container"] button',
      "gem-icon-button.send-button button",
      'button[aria-label*="Send" i]',
      'button[aria-label*="发送"]',
      'button[aria-label*="傳送"]',
      'button[aria-label*="送信"]',
      'button[data-test-id*="send" i]',
      "button.send-button",
      "button.submit",
    ];
    for (const selector of selectors) {
      for (const button of document.querySelectorAll(selector)) {
        if (!visible(button) || !isSendButtonUsable(button)) continue;
        return button;
      }
    }
    return findNearbySendButton(composerHint);
  }

  function clickSend(composerHint = null) {
    const button = sendButton(composerHint);
    if (!button) return false;
    try { button.focus?.(); } catch { /* ignore */ }
    const mouseInit = { bubbles: true, cancelable: true, view: typeof window !== "undefined" ? window : undefined };
    try {
      if (typeof PointerEvent === "function") {
        button.dispatchEvent(new PointerEvent("pointerdown", { ...mouseInit, pointerId: 1, pointerType: "mouse", isPrimary: true }));
      }
      button.dispatchEvent(new MouseEvent("mousedown", mouseInit));
      if (typeof PointerEvent === "function") {
        button.dispatchEvent(new PointerEvent("pointerup", { ...mouseInit, pointerId: 1, pointerType: "mouse", isPrimary: true }));
      }
      button.dispatchEvent(new MouseEvent("mouseup", mouseInit));
    } catch { /* fall back to direct click */ }
    button.click();
    return true;
  }

  function pressEnterSend() {
    const composer = findComposer();
    if (!composer) return false;
    try { composer.focus(); } catch { /* ignore */ }
    const init = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    };
    composer.dispatchEvent(new KeyboardEvent("keydown", init));
    composer.dispatchEvent(new KeyboardEvent("keypress", init));
    composer.dispatchEvent(new KeyboardEvent("keyup", init));
    return true;
  }

  function normalize(data, keys) {
    if (Array.isArray(data)) return data;
    for (const key of keys) {
      if (Array.isArray(data?.[key])) return data[key];
    }
    return [];
  }

  function textOf(message) {
    const body = message?.body ?? message?.message ?? message?.payload?.summary ?? message?.payload?.text;
    if (typeof body === "string") return body.trim();
    if (body !== undefined) {
      try {
        return JSON.stringify(body);
      } catch {
        return String(body);
      }
    }
    return "";
  }

  const BRIEFED_PATHS_KEY = "gww_briefed_paths_v1";
  const NO_REPLY_KINDS = new Set(["fyi", "ack", "progress", "closed"]);
  const CHARTER_LINE = "[双端分工] Web：架构审阅、前端视觉/交互预览定稿+90%能力内自闭环（禁派提交/推送/备份/微调等小活）。AGY：前端按定稿1:1工程落地与实机验收、多轮排障/构建/重回归/服务重启；误派小活可退回，遇叠补丁/双真相源拥架构否决权。错峰git；≤500/≤1500字；终态禁往返。";

  function isNoReply(message, policy = null) {
    if (message?.needsReply === false) return true;
    const kinds = Array.isArray(policy?.noReplyKinds) && policy.noReplyKinds.length
      ? policy.noReplyKinds
      : [...NO_REPLY_KINDS];
    return kinds.includes(String(message?.kind || "").toLowerCase());
  }

  function shouldAutoRelay(message, policy = null) {
    if (!message || typeof message !== "object") return false;
    const kind = String(message.kind || "").toLowerCase();
    // Terminal task_report (needsReply=false) stays unread for the badge/manual relay
    // instead of consuming a Gemini Web chat turn automatically.
    if (kind === "task_report") return message.needsReply !== false;
    return !isNoReply(message, policy);
  }

  function getAutoRelayStatusReason({
    autoRelayEnabled = false,
    emergencyStopped = false,
    latest = null,
    autoLatest = null,
    pauseReason = "",
    relayPolicy = null,
  } = {}) {
    if (!autoRelayEnabled || emergencyStopped) return "";
    if (pauseReason === "manual_draft") return "未自动发送：检测到手动草稿暂停";
    if (pauseReason === "send_button_not_ready") return "未自动发送：发送按钮未就绪";
    if (!autoLatest && latest && latest.unread !== false && !shouldAutoRelay(latest, relayPolicy)) {
      const kind = String(latest.kind || "").toLowerCase();
      return kind === "task_report"
        ? "未自动发送：完工汇报待手动确认"
        : "未自动发送：该消息无需自动回复";
    }
    return "";
  }

  function briefStorage() {
    try {
      if (typeof localStorage !== "undefined" && localStorage) return localStorage;
    } catch { /* fall back */ }
    try {
      if (typeof sessionStorage !== "undefined" && sessionStorage) return sessionStorage;
    } catch { /* unavailable */ }
    return null;
  }

  const BRIEF_REMIND_TURNS = 15;
  const BRIEF_REMIND_MS = 2 * 60 * 60 * 1000;

  function loadLongContextSnooze() {
    try {
      const storage = briefStorage();
      const raw = storage ? storage.getItem(LONG_CONTEXT_SNOOZE_KEY) : null;
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const clean = {};
      for (const [key, val] of Object.entries(parsed)) {
        const until = Number(val);
        if (key && Number.isFinite(until) && until > 0) clean[key] = Math.round(until);
      }
      return clean;
    } catch {
      return {};
    }
  }

  function saveLongContextSnooze(map) {
    try {
      const storage = briefStorage();
      if (!storage) return;
      const entries = Object.entries(map || {});
      const trimmed = entries.length > 60 ? entries.slice(-30) : entries;
      storage.setItem(LONG_CONTEXT_SNOOZE_KEY, JSON.stringify(Object.fromEntries(trimmed)));
    } catch { /* ignore */ }
  }

  function loadBriefState(now = Date.now()) {
    try {
      const storage = briefStorage();
      const raw = storage ? storage.getItem(BRIEFED_PATHS_KEY) : null;
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const migrated = {};
        for (const key of parsed) {
          if (typeof key === "string" && key) migrated[key] = { turns: 0, lastAt: now };
        }
        return migrated;
      }
      if (parsed && typeof parsed === "object") {
        const clean = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === "object") {
            clean[k] = { turns: Number(v.turns) || 0, lastAt: Number(v.lastAt) || 0 };
          }
        }
        return clean;
      }
      return {};
    } catch {
      return {};
    }
  }

  function saveBriefState(map) {
    try {
      const storage = briefStorage();
      if (!storage) return;
      const entries = Object.entries(map || {});
      const trimmed = entries.length > 60
        ? entries.sort((a, b) => (Number(a[1]?.lastAt) || 0) - (Number(b[1]?.lastAt) || 0)).slice(-30)
        : entries;
      storage.setItem(BRIEFED_PATHS_KEY, JSON.stringify(Object.fromEntries(trimmed)));
    } catch {
      /* storage unavailable */
    }
  }

  function shouldInjectWebBrief(entry, { now = Date.now(), maxTurns = BRIEF_REMIND_TURNS, maxAgeMs = BRIEF_REMIND_MS } = {}) {
    if (!entry || typeof entry !== "object" || !Number(entry.lastAt)) return true;
    if ((Number(entry.turns) || 0) >= maxTurns) return true;
    if (now - Number(entry.lastAt) >= maxAgeMs) return true;
    return false;
  }

  function toMs(value) {
    if (typeof value === "number") return value;
    return Date.parse(String(value || "")) || 0;
  }

  function isActiveSlot(thread) {
    return String(thread?.status || "active").toLowerCase() !== "completed";
  }

  function chooseThreadForPage(threads, options = {}) {
    const list = Array.isArray(threads) ? threads : [];
    const currentPath = normalizePath(options.currentPath ?? location.pathname);
    const idOf = (thread) => String(thread?.threadId || thread?.id || "");
    const matchesPath = (thread) =>
      Boolean(String(thread?.webChatPath || "").trim()) && normalizePath(thread.webChatPath) === currentPath;
    const newest = (items) =>
      [...items].sort((a, b) => toMs(b?.updatedAt ?? b?.createdAt) - toMs(a?.updatedAt ?? a?.createdAt))[0] || null;
    const matchedId = String(options.matchedThreadId || "").trim();
    const matched = matchedId
      ? list.find((thread) => idOf(thread) === matchedId && matchesPath(thread)) || null
      : null;
    const onPath = list.filter(matchesPath);
    const active = onPath.filter(isActiveSlot);
    if (active.length) {
      if (matched && isActiveSlot(matched)) return matched;
      return newest(active);
    }
    const completed = newest(onPath.filter((thread) => !isActiveSlot(thread)));
    if (!completed) return null;
    if (matched && !isActiveSlot(matched)) return matched;
    const unreadIds = options.unreadThreadIds;
    if (unreadIds && typeof unreadIds.has === "function") {
      const unreadCompleted = newest(
        onPath.filter((thread) => !isActiveSlot(thread) && unreadIds.has(idOf(thread))),
      );
      if (unreadCompleted) return unreadCompleted;
    }
    if (options.hasUnread === true) return completed;
    return null;
  }

  function composerText(composer) {
    if (!composer) return "";
    if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) return composer.value || "";
    return composer.innerText ?? composer.textContent ?? "";
  }

  function composerIsEmpty() {
    const composer = findComposer();
    return Boolean(composer) && composerText(composer).trim().length === 0;
  }

  function mount() {
    if (mounted || document.getElementById(HOST_ID)) return;
    mounted = true;
    const host = document.createElement("div");
    host.id = HOST_ID;
    host.dataset.geminiWorkflowHost = "true";
    host.style.cssText = "all:initial;position:fixed;right:14px;bottom:104px;z-index:2147483001;pointer-events:none;";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        :host{all:initial}
        *{box-sizing:border-box;font-family:ui-sans-serif,-apple-system,"Segoe UI",sans-serif}
        .wrap{pointer-events:auto;width:min(360px,calc(100vw - 24px));color:#e9eef7}
        .capsule{display:flex;align-items:center;gap:9px;min-height:38px;padding:8px 12px;border:1px solid rgba(130,170,255,.35);border-radius:14px;background:linear-gradient(135deg,rgba(21,29,48,.96),rgba(12,17,30,.96));box-shadow:0 8px 28px rgba(0,0,0,.38);cursor:pointer;backdrop-filter:blur(12px)}
        .dot{width:8px;height:8px;border-radius:50%;background:#f59e0b;box-shadow:0 0 0 3px rgba(245,158,11,.13);flex:0 0 auto}
        .dot.online{background:#34d399;box-shadow:0 0 0 3px rgba(52,211,153,.14)}
        .dot.pending{background:#f59e0b;box-shadow:0 0 0 3px rgba(245,158,11,.16)}
        .dot.offline{background:#ef4444;box-shadow:0 0 0 3px rgba(239,68,68,.13)}
        .label{font-size:12px;font-weight:700;letter-spacing:.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .badge{margin-left:auto;font-size:10px;line-height:18px;padding:0 7px;border-radius:9px;background:rgba(120,150,220,.22);color:#cfe0ff;white-space:nowrap}
        .drawer{display:none;margin-top:8px;max-height:min(62vh,560px);overflow:auto;padding:13px;border:1px solid rgba(130,170,255,.28);border-radius:16px;background:rgba(12,17,30,.97);box-shadow:0 18px 48px rgba(0,0,0,.45)}
        .wrap.open .drawer{display:block}
        .row{display:flex;align-items:center;gap:8px;margin:0 0 9px}
        .title{font-size:12px;font-weight:800;color:#f8fbff}
        .muted{font-size:10px;color:#91a0bb;line-height:1.45}
        .thread{font-size:10px;color:#b9c8e3;word-break:break-all}
        .card{margin:10px 0;padding:10px;border:1px solid rgba(130,170,255,.2);border-radius:11px;background:rgba(32,44,70,.55)}
        .card h4{margin:0 0 5px;font-size:11px;color:#dce8ff}
        .card p{margin:0;max-height:150px;overflow:auto;white-space:pre-wrap;font-size:11px;line-height:1.5;color:#c6d3ea}
        .actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
        button{appearance:none;border:1px solid rgba(130,170,255,.3);border-radius:9px;background:rgba(53,74,115,.55);color:#eaf2ff;padding:6px 9px;font-size:10px;font-weight:700;cursor:pointer}
        button:hover{background:rgba(70,100,155,.7)}
        button.primary{background:#3b6fe8;border-color:#5b8cff}
        button.danger{background:rgba(180,45,55,.7);border-color:rgba(255,120,130,.5)}
        button.active{background:#247a57;border-color:#38b985}
        .meta{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0;font-size:10px;color:#9fb0cb}
        .lease{font-family:ui-monospace,Consolas,monospace;font-size:10px;color:#c9d7ef;margin:2px 0;word-break:break-all}
        .owner{display:inline-block;margin-right:5px;padding:0 5px;border-radius:6px;background:rgba(120,150,220,.25);color:#d7e4ff;font-family:ui-sans-serif,sans-serif;font-weight:700}
        .owner.agy{background:rgba(52,211,153,.2);color:#a7f3d0}
        .err{font-size:10px;color:#ffb4b4;margin-top:6px}
        .no-reply{display:inline-block;margin-left:5px;padding:0 6px;border-radius:8px;background:rgba(148,163,184,.28);color:#dbe3f0;font-size:9px;font-weight:700}
        .no-reply::before{content:"· "}
        .bind-box{display:none;flex-direction:column;gap:6px;margin:8px 0;padding:9px;border:1px dashed rgba(245,158,11,.38);border-radius:10px;background:rgba(245,158,11,.06)}
        .bind-box .bind-line{display:flex;gap:6px;align-items:center}
        .bind-box select,.bind-box input{flex:1 1 auto;min-width:0;background:rgba(8,12,22,.72);border:1px solid rgba(130,170,255,.28);border-radius:8px;color:#e9eef7;padding:5px 7px;font-size:10px}
        .bind-box button{flex:0 0 auto}
        .bound-actions{display:none;gap:6px;margin:-2px 0 8px;flex-wrap:wrap}
        .inline-box{display:none;gap:6px;align-items:center;flex-wrap:wrap;margin:0 0 8px;padding:7px;border:1px solid rgba(130,170,255,.28);border-radius:9px;background:rgba(32,44,70,.6)}
        .inline-box input{flex:1 1 140px;min-width:0;background:rgba(8,12,22,.72);border:1px solid rgba(130,170,255,.28);border-radius:8px;color:#e9eef7;padding:5px 7px;font-size:10px}
        .danger-box{border-color:rgba(255,120,130,.4);background:rgba(180,45,55,.12)}
        .pair-alert{display:none;padding:8px;border:1px solid rgba(52,211,153,.45);border-radius:9px;background:rgba(52,211,153,.12);color:#b8f5d8;font-size:10.5px;margin-bottom:7px}
        .rollover-banner{display:none;flex-direction:column;gap:6px;margin:0 0 8px;padding:8px 9px;border:1px solid rgba(52,211,153,.42);border-radius:9px;background:rgba(52,211,153,.1);color:#c8f7e0;font-size:10.5px;line-height:1.4}
        .rollover-banner.warn{border-color:rgba(245,158,11,.45);background:rgba(245,158,11,.1);color:#fde68a}
        .rollover-banner .actions{margin-top:0}
        .pair-item{display:flex;align-items:center;gap:6px;margin:4px 0;padding:5px 7px;border:1px solid rgba(130,170,255,.2);border-radius:8px;background:rgba(32,44,70,.5)}
        .pair-item .pair-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;color:#dce8ff}
        .pair-item .muted{white-space:nowrap}
        .manual-bind{margin-top:7px;border-top:1px dashed rgba(130,170,255,.2);padding-top:6px}
        .manual-bind summary{cursor:pointer;font-size:10px;color:#91a0bb;outline:none}
        .manual-bind .bind-line{margin-top:5px}
        .relay-status{display:none;margin:6px 0 2px;padding:5px 8px;border-radius:7px;font-size:10.5px;line-height:1.4;color:#fde68a;background:rgba(245,158,11,.14);border:1px solid rgba(245,158,11,.32)}
        .relay-status.show{display:block}
        .thread b{color:#f8fbff}
      </style>
      <div class="wrap" id="wrap">
        <div class="capsule" id="capsule">
          <span class="dot" id="dot"></span>
          <span class="label" id="label">Antigravity Workflow</span>
          <span class="badge" id="badge">0 未读</span>
        </div>
        <div class="drawer">
          <div class="row"><span class="title">Gemini Web ↔ Antigravity</span><span class="muted" id="conn">连接中…</span></div>
          <div class="thread" id="thread">尚未握手</div>
          <div class="rollover-banner" id="rollover-banner"></div>
          <div class="bound-actions" id="bound-actions">
            <button data-action="rollover-ask" id="btn-rollover-ask">🔄 切新窗</button>
            <button data-action="rename-toggle">✏️ 改名</button>
            <button data-action="unlink-web">解绑此页</button>
            <button class="danger" data-action="delete-toggle">🗑️ 删除</button>
          </div>
          <div class="inline-box" id="rename-box">
            <input id="rename-input" placeholder="链接名称" aria-label="链接名称">
            <button class="primary" data-action="rename-save">保存</button>
            <button data-action="rename-cancel">取消</button>
          </div>
          <div class="inline-box danger-box" id="delete-box">
            <span id="delete-text"></span>
            <button class="danger" data-action="delete-confirm">确认删除</button>
            <button data-action="delete-cancel">取消</button>
          </div>
          <div class="bind-box" id="bind-box">
            <div class="pair-alert" id="pair-alert"></div>
            <div id="pair-agy-list"></div>
            <div id="pair-primary"></div>
            <div class="inline-box danger-box" id="conflict-box"></div>
            <details class="manual-bind">
              <summary>手动绑定已有链接</summary>
              <div class="bind-line">
                <select id="bind-select" aria-label="选择已有线程"></select>
                <button data-action="bind-existing">绑定此页</button>
              </div>
              <div class="bind-line">
                <input id="bind-project" placeholder="项目名（如 antigravity）" aria-label="新项目名">
                <button class="primary" data-action="bind-new">新建并绑定</button>
              </div>
            </details>
          </div>
          <div class="meta" id="meta"></div>
          <div class="relay-status" id="relay-status"></div>
          <div id="leases"></div>
          <div id="card"></div>
          <div class="actions">
            <button data-action="fill">填入输入框</button>
            <button class="primary" data-action="send">填入并发送</button>
            <button data-action="auto">全自动接力：关</button>
            <button class="danger" data-action="stop">熔断</button>
            <button data-action="reload" id="btn-reload" style="display:none">更新壳·重载扩展</button>
          </div>
          <div class="err" id="error"></div>
        </div>
      </div>`;
    (document.documentElement || document.body).appendChild(host);

    const $ = (id) => shadow.getElementById(id);
    const state = {
      disconnectStreak: 0,
      lastHealthyAt: 0,
      connected: false,
      stateData: null,
      inbox: [],
      thread: null,
      threadId: "",
      matchedThreadId: "",
      threads: [],
      lastPath: normalizePath(location.pathname),
      presence: { webTabs: [], agySessions: [] },
      pendingPairs: [],
      conflict: null,
      renaming: false,
      deleting: false,
      settings: { ...DEFAULT_SETTINGS },
      leases: [],
      latest: null,
      error: "",
      idleSince: Date.now(),
      lastAutoSendAt: 0,
      lastDispatchedHash: "",
      dispatchedIds: new Set(),
      pendingAutoSend: null,
      autoRelayPauseReason: "",
      autoSending: false,
      polling: false,
      repollRequested: false,
      relayPolicy: null,
      routing: null,
      webMountHash: "",
      loadedShellHash: "",
      briefedMap: loadBriefState(),
      lastUsageSyncAt: 0,
      lastUsageSig: "",
      rolloverToken: "",
      matchedRollover: null,
      activeRolloverForPath: null,
      pendingRolloverThreadIds: [],
      rolloverIdleSince: 0,
      rolloverIdleReason: "",
      rolloverNavigatingId: "",
      rolloverSendingId: "",
      rolloverSendFailedId: "",
      rolloverSentIds: new Set(),
      rolloverCompleting: false,
      lastContextCheckAt: 0,
      contextMetrics: { turns: 0, chars: 0, longContext: false, hint: "" },
      longContextSnoozeMap: loadLongContextSnooze(),
    };

    function loadSavedRollover() {
      try {
        const raw = sessionStorage.getItem(ROLLOVER_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed?.expiresAt && Number(parsed.expiresAt) <= Date.now()) {
          sessionStorage.removeItem(ROLLOVER_STORAGE_KEY);
          return null;
        }
        return parsed && parsed.token ? parsed : null;
      } catch {
        return null;
      }
    }

    function saveRolloverState(token, { id = "", expiresAt = Date.now() + 300_000, sent = false } = {}) {
      const clean = String(token || "").trim();
      state.rolloverToken = clean;
      try {
        if (!clean) {
          sessionStorage.removeItem(ROLLOVER_STORAGE_KEY);
        } else {
          const prev = loadSavedRollover();
          const nextSent = Boolean(sent || (prev?.token === clean && prev?.sent));
          sessionStorage.setItem(ROLLOVER_STORAGE_KEY, JSON.stringify({
            token: clean,
            id: id || prev?.id || "",
            expiresAt,
            sent: nextSent,
          }));
        }
      } catch { /* ignore */ }
    }

    function initRolloverTokenFromLocation() {
      const fromHash = extractRolloverTokenFromHash(location.hash);
      if (fromHash) {
        saveRolloverState(fromHash);
        try {
          history.replaceState(null, "", `${location.pathname || ""}${location.search || ""}`);
        } catch { /* ignore */ }
        return;
      }
      const saved = loadSavedRollover();
      state.rolloverToken = String(saved?.token || "").trim();
      if (saved?.sent && saved?.id) state.rolloverSentIds.add(saved.id);
    }
    initRolloverTokenFromLocation();

    function measureWebContext(now = Date.now()) {
      if (now - state.lastContextCheckAt < 10000) return state.contextMetrics;
      state.lastContextCheckAt = now;
      try {
        const mainEl = document.querySelector("main, [role='main']") || document.body;
        if (!mainEl) return state.contextMetrics;
        const { turns, chars } = collectWebContextStats(mainEl);
        state.contextMetrics = estimateWebContextMetrics({ turns, chars });
      } catch { /* ignore */ }
      return state.contextMetrics;
    }

    function snoozeLongContextReminder() {
      const key = normalizePath(location.pathname);
      if (!key) return;
      const nextUntil = nextLongContextSnoozeTurns(state.contextMetrics?.turns || 0);
      state.longContextSnoozeMap = { ...state.longContextSnoozeMap, [key]: nextUntil };
      saveLongContextSnooze(state.longContextSnoozeMap);
      render();
    }

    const esc = escapeHtml;
    const threadIdOf = (thread) => String(thread?.threadId || thread?.id || "");
    const autoCountOf = (thread) => Number(thread?.autoRelayCount || 0);
    const autoMaxOf = () => Math.max(0, Number(state.settings.autoRelayMaxTurns || 0));
    const cooldownMs = () => Math.max(5, Number(state.settings.autoRelayCooldownSec || 15)) * 1000;

    function usageSurfaceText() {
      const path = `${location.pathname || ""}${location.hash || ""}`;
      const mainEl = document.querySelector("main, [role='main']");
      const mainVisible = mainEl && visible(mainEl) ? mainEl : null;
      if (USAGE_PATH_RE.test(path)) {
        const mainText = mainVisible ? (mainVisible.innerText || mainVisible.textContent || "") : "";
        if (USAGE_KEYWORD_RE.test(mainText)) return mainText;
        return document.body ? (document.body.innerText || document.body.textContent || "") : "";
      }
      const candidates = document.querySelectorAll('[role="dialog"], mat-dialog-container, [aria-modal="true"]');
      for (const element of candidates) {
        if (!visible(element)) continue;
        const text = element.innerText || element.textContent || "";
        if (USAGE_KEYWORD_RE.test(text)) return text;
      }
      const headings = document.querySelectorAll('h1, h2, h3, [role="heading"]');
      for (const heading of headings) {
        if (!visible(heading)) continue;
        if (heading.closest('message-content, model-response, user-query, .markdown, .conversation-container')) continue;
        const hText = (heading.innerText || heading.textContent || "").trim();
        if (!hText || hText.length > 60 || !USAGE_HEADING_RE.test(hText)) continue;
        const container = mainVisible || heading.closest("section, article") || document.body;
        const text = container ? (container.innerText || container.textContent || "") : "";
        if (USAGE_KEYWORD_RE.test(text)) return text;
      }
      return "";
    }

    function maybeSyncWebUsage() {
      try {
        if (!state.connected) return;
        const text = usageSurfaceText();
        if (!text) return;
        const parsed = parseWebUsageText(text);
        if (!parsed) return;
        const signature = `${parsed.pct5h}|${parsed.pctWeekly}|${parsed.reset5hAt || ""}|${parsed.resetWeeklyAt || ""}`;
        if (signature === state.lastUsageSig) return;
        const now = Date.now();
        if (now - state.lastUsageSyncAt < USAGE_SYNC_COOLDOWN_MS) return;
        state.lastUsageSyncAt = now;
        state.lastUsageSig = signature;
        const web = { source: "web_usage_dom" };
        if (parsed.pct5h !== null) web.pct5h = parsed.pct5h;
        if (parsed.pctWeekly !== null) web.pctWeekly = parsed.pctWeekly;
        if (parsed.reset5hAt) web.reset5hAt = parsed.reset5hAt;
        if (parsed.resetWeeklyAt) web.resetWeeklyAt = parsed.resetWeeklyAt;
        runtimeSend({ channel: WORKFLOW_CHANNEL, op: "calibrate_quota", web }).catch(() => {
          state.lastUsageSig = "";
          state.lastUsageSyncAt = 0;
        });
      } catch {
        /* passive usage sync must never break the capsule */
      }
    }
    const idleMs = () => Math.max(1000, Number(state.relayPolicy?.idleMs || 2500));

    function briefKey() {
      const path = normalizePath(location.pathname || "/");
      const tid = String(state.threadId || "").trim();
      return `${path}#${tid}`;
    }

    function pageAlreadyBriefed(tid) {
      try {
        const queries = document.querySelectorAll("user-query");
        for (const node of queries) {
          const t = node.textContent || "";
          if (t.includes(`[AGY已联`) || t.includes(`[已结对 AGY`) || (tid && t.includes(`thread:${tid}`))) {
            return true;
          }
        }
      } catch { /* ignore */ }
      return false;
    }

    function briefPrefix() {
      const line = String(state.relayPolicy?.charterLine || CHARTER_LINE).trim();
      if (!line) return "";
      const key = briefKey();
      return shouldInjectWebBrief(state.briefedMap[key]) ? `${line}\n` : "";
    }

    function markBriefed(now = Date.now()) {
      const key = briefKey();
      state.briefedMap[key] = { turns: 0, lastAt: now };
      saveBriefState(state.briefedMap);
    }

    function bumpBriefTurn(now = Date.now()) {
      const key = briefKey();
      const prev = state.briefedMap[key] || { turns: 0, lastAt: now };
      state.briefedMap[key] = { turns: (Number(prev.turns) || 0) + 1, lastAt: Number(prev.lastAt) || now };
      saveBriefState(state.briefedMap);
    }

    function insertReceipt(message, prebuiltText = "") {
      const content = prebuiltText || receiptText(message);
      const inserted = insertComposer(content);
      if (inserted) markBriefed();
      return inserted;
    }

    function capReceipt(value, max) {
      if (value.length <= max) return value;
      const suffix = "\n…[已截断，完整内容请查本地记忆锚点/日志]";
      return value.slice(0, Math.max(0, max - suffix.length - 1)).replace(/\s+$/, "") + suffix;
    }

    function receiptText(message) {
      const maxChars = Math.max(200, Number(state.relayPolicy?.receiptMaxChars || 2400));
      const serverRendered = typeof message?.renderedReceipt === "string" ? message.renderedReceipt.trim() : "";
      const base = serverRendered || `[Antigravity 回执] ${String(message?.title || message?.kind || "Antigravity 回执")}\n${textOf(message) || "(无正文)"}`;
      return `${briefPrefix()}${capReceipt(base, maxChars)}`;
    }

    function fingerprint(message) {
      const basis = [state.threadId, String(message?.kind || ""), String(message?.title || ""), textOf(message)].join("|");
      let hash = 2166136261;
      for (let i = 0; i < basis.length; i += 1) {
        hash ^= basis.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      return `${(hash >>> 0).toString(16)}:${basis.length}`;
    }

    function displayNameOf(thread) {
      return String(thread?.displayName || thread?.title || thread?.project || threadIdOf(thread).slice(0, 8) || "未命名链接").trim();
    }

    function threadLabel(thread) {
      const web = String(thread?.webChatPath || "").trim() ? "已绑网页" : "未绑网页";
      const agy = String(thread?.agyConversationId || "").trim() ? "AGY已联" : "待AGY";
      const slot = isActiveSlot(thread) ? "" : "[已完成] ";
      return `${slot}${displayNameOf(thread)} · ${web} · ${agy}`;
    }

    function activePairs() {
      const now = Date.now();
      return (Array.isArray(state.pendingPairs) ? state.pendingPairs : []).filter((pair) => {
        const expires = Date.parse(String(pair?.expiresAt || ""));
        return !Number.isFinite(expires) || expires > now;
      });
    }

    function isConflictError(error) {
      return Boolean(error?.conflict || error?.status === 409 || error?.data?.conflict === true);
    }

    function showConflict(message, retry) {
      state.conflict = { message, retry };
      state.error = "";
      render();
    }

    function clearConflict() {
      state.conflict = null;
    }

    function conflictTitle(error) {
      return String(error?.data?.existingThreadTitle || error?.data?.thread?.displayName || "其他链接");
    }

    async function bindExistingThread(force = false) {
      const select = $("bind-select");
      const threadId = String(select?.value || "").trim();
      if (!threadId) {
        state.error = "请选择要绑定的已有链接。";
        render();
        return;
      }
      try {
        await runtimeSend({
          channel: WORKFLOW_CHANNEL,
          op: "bind_web",
          threadId,
          webChatPath: location.pathname,
          strictConflict: true,
          force: Boolean(force),
        });
        state.error = "";
        clearConflict();
        await poll();
      } catch (error) {
        if (isConflictError(error)) {
          showConflict(`此网页已绑定「${conflictTitle(error)}」，确认改绑？`, () => bindExistingThread(true));
          return;
        }
        state.error = error?.message || String(error);
        render();
      }
    }

    async function bindNewThread(force = false) {
      const project = String($("bind-project")?.value || "").trim();
      if (!project) {
        state.error = "请输入项目名后再新建。";
        render();
        return;
      }
      try {
        await runtimeSend({
          channel: WORKFLOW_CHANNEL,
          op: "bind_web",
          createNew: true,
          project,
          webChatPath: location.pathname,
          strictConflict: true,
          force: Boolean(force),
        });
        state.error = "";
        clearConflict();
        const input = $("bind-project");
        if (input) input.value = "";
        await poll();
      } catch (error) {
        if (isConflictError(error)) {
          showConflict(`此网页已绑定「${conflictTitle(error)}」，确认改绑并新建？`, () => bindNewThread(true));
          return;
        }
        state.error = error?.message || String(error);
        render();
      }
    }

    async function pairStart(force = false) {
      try {
        await runtimeSend({
          channel: WORKFLOW_CHANNEL,
          op: "pair_start",
          webChatPath: location.pathname,
          title: getCurrentChatTitle(),
          force: Boolean(force),
        });
        state.error = "";
        clearConflict();
        await poll();
      } catch (error) {
        if (isConflictError(error)) {
          showConflict(`此网页已绑定「${conflictTitle(error)}」，确认改绑并发起配对？`, () => pairStart(true));
          return;
        }
        state.error = error?.message || String(error);
        render();
      }
    }

    async function pairAccept(pair, force = false) {
      const pairId = String(pair?.pairId || "");
      if (!pairId) return;
      try {
        await runtimeSend({
          channel: WORKFLOW_CHANNEL,
          op: "pair_accept",
          pairId,
          webChatPath: location.pathname,
          title: getCurrentChatTitle(),
          force: Boolean(force),
        });
        state.error = "";
        clearConflict();
        await poll();
      } catch (error) {
        if (isConflictError(error)) {
          showConflict(`此网页已绑定「${conflictTitle(error)}」，确认改绑并接通？`, () => pairAccept(pair, true));
          return;
        }
        state.error = error?.message || String(error);
        render();
      }
    }

    async function pairQuick(agyConversationId, title, force = false) {
      if (!agyConversationId) return;
      try {
        await runtimeSend({
          channel: WORKFLOW_CHANNEL,
          op: "pair_quick",
          agyConversationId,
          webChatPath: location.pathname,
          title: title || getCurrentChatTitle(),
          force: Boolean(force),
        });
        state.error = "";
        clearConflict();
        await poll();
      } catch (error) {
        if (isConflictError(error)) {
          const side = String(error?.data?.conflictSide || "");
          const message = side === "agy"
            ? `该 AGY 对话已绑定「${conflictTitle(error)}」，请选择其他未绑定的 AGY 对话或确认改绑`
            : `此网页已绑定「${conflictTitle(error)}」，确认改绑到该 AGY 对话？`;
          showConflict(message, () => pairQuick(agyConversationId, title, true));
          return;
        }
        state.error = error?.message || String(error);
        render();
      }
    }

    async function pairCancel() {
      const webPair = activePairs().find((pair) =>
        pair?.side === "web" && normalizePath(pair?.webChatPath || "") === normalizePath(location.pathname));
      try {
        await runtimeSend({
          channel: WORKFLOW_CHANNEL,
          op: "pair_cancel",
          ...(webPair?.pairId ? { pairId: webPair.pairId } : {}),
          webChatPath: location.pathname,
        });
        state.error = "";
        clearConflict();
        await poll();
      } catch (error) {
        state.error = error?.message || String(error);
        render();
      }
    }

    async function renameThread() {
      const input = $("rename-input");
      const title = String(input?.value || "").trim();
      if (!state.threadId || !title) {
        state.error = "请输入新的链接名称。";
        render();
        return;
      }
      try {
        await runtimeSend({ channel: WORKFLOW_CHANNEL, op: "rename_thread", threadId: state.threadId, title });
        state.renaming = false;
        state.error = "";
        await poll();
      } catch (error) {
        state.error = error?.message || String(error);
        render();
      }
    }

    async function deleteThread() {
      if (!state.threadId) return;
      try {
        await runtimeSend({ channel: WORKFLOW_CHANNEL, op: "delete_thread", threadId: state.threadId });
        state.deleting = false;
        state.renaming = false;
        state.thread = null;
        state.threadId = "";
        state.inbox = [];
        state.latest = null;
        state.error = "";
        await poll();
      } catch (error) {
        state.error = error?.message || String(error);
        render();
      }
    }

    async function unlinkWebPage() {
      if (!state.threadId) return;
      try {
        await runtimeSend({
          channel: WORKFLOW_CHANNEL,
          op: "unlink",
          threadId: state.threadId,
          target: "web",
        });
        state.error = "";
        await poll();
      } catch (error) {
        state.error = error?.message || String(error);
        render();
      }
    }

    function render() {
      const wrap = $("wrap");
      const dot = $("dot");
      const hasThread = Boolean(state.thread && threadIdOf(state.thread));
      const displayName = hasThread ? displayNameOf(state.thread) : "";
      const pairs = activePairs();
      const agyPair = pairs.find((pair) => pair?.side === "agy") || null;
      const webPair = pairs.find((pair) =>
        pair?.side === "web" && normalizePath(pair?.webChatPath || "") === normalizePath(location.pathname)) || null;
      dot.className = `dot ${state.connected ? (hasThread ? "online" : "pending") : "offline"}`;
      $("conn").textContent = state.connected ? "Hub 在线" : "Hub 离线";
      $("label").textContent = hasThread
        ? `Workflow · ${displayName}`
        : state.connected ? "Workflow · 未绑定此页" : "Antigravity Workflow";
      if (state.matchedRollover) {
        const alreadySent = Boolean(state.matchedRollover.sentAt || state.rolloverSentIds.has(state.matchedRollover.id));
        if (state.rolloverSendFailedId === state.matchedRollover.id) {
          $("badge").textContent = "切窗待发送";
        } else if (state.rolloverCompleting) {
          $("badge").textContent = "自动换绑中…";
        } else if (alreadySent) {
          $("badge").textContent = "等新网址换绑…";
        } else {
          $("badge").textContent = "自动发交接…";
        }
      } else if (state.activeRolloverForPath) {
        if (state.rolloverNavigatingId === state.activeRolloverForPath.id) {
          $("badge").textContent = "切窗跳转中…";
        } else if (state.rolloverIdleReason) {
          $("badge").textContent = "等回复完切窗";
        } else if (state.rolloverIdleSince) {
          const left = Math.max(0, Math.ceil((ROLLOVER_MIN_IDLE_MS - (Date.now() - state.rolloverIdleSince)) / 1000));
          $("badge").textContent = left > 0 ? `切窗 ${left}s` : "切窗就绪";
        } else {
          $("badge").textContent = "待切新窗…";
        }
      } else {
        const longContextActive = Boolean(
          hasThread
          && String(state.thread?.agyConversationId || "").trim()
          && state.contextMetrics?.longContext
          && !isLongContextSnoozed({
            path: location.pathname,
            turns: state.contextMetrics?.turns,
            snoozeMap: state.longContextSnoozeMap,
          }),
        );
        const suggestRollover = Boolean(longContextActive && state.inbox.length === 0);
        $("badge").textContent = hasThread
          ? (suggestRollover ? "💡 建议切窗" : `${state.inbox.length} 未读`)
          : agyPair ? "⚡ AGY 等待配对" : "未绑定";
      }
      const slotLabel = !isActiveSlot(state.thread)
        ? "[已完成]"
        : state.thread?.agyConversationId ? "AGY已联" : "待AGY联通";
      $("thread").innerHTML = hasThread
        ? `<b>${esc(displayName)}</b> · ${esc(state.thread?.project || "未命名项目")} · ${esc(slotLabel)}`
        : state.connected ? "此页尚未绑定：一键配对，或手动绑定已有链接" : "尚未握手：请在 Bridge 面板创建/连接工作流线程";
      const bindBox = $("bind-box");
      bindBox.style.display = state.connected && !hasThread ? "flex" : "none";
      const boundActions = $("bound-actions");
      boundActions.style.display = hasThread ? "flex" : "none";
      const askRolloverBtn = $("btn-rollover-ask");
      if (askRolloverBtn) {
        const canAskRollover = Boolean(
          hasThread
          && String(state.thread?.agyConversationId || "").trim()
          && !state.activeRolloverForPath
          && !state.matchedRollover,
        );
        askRolloverBtn.style.display = canAskRollover ? "" : "none";
      }
      const rolloverBanner = $("rollover-banner");
      if (rolloverBanner) {
        const pendingForCurrent = Boolean(
          state.activeRolloverForPath
          || (hasThread && state.pendingRolloverThreadIds.includes(state.threadId)),
        );
        if (state.matchedRollover) {
          const targetName = String(state.matchedRollover.title || state.matchedRollover.project || "原 AGY 对话");
          const sendFailed = state.rolloverSendFailedId === state.matchedRollover.id;
          const alreadySent = Boolean(state.matchedRollover.sentAt || state.rolloverSentIds.has(state.matchedRollover.id));
          let statusText = `🔄 正在新对话中填入并发送交接摘要（目标：${targetName}）…`;
          if (state.rolloverCompleting) {
            statusText = `🔄 新对话路径已生成，正在自动换绑回「${targetName}」…`;
          } else if (sendFailed) {
            statusText = `⚠️ 交接摘要未自动触发发送（目标：${targetName}），可点「重试发送」或手动发送后自动换绑`;
          } else if (alreadySent) {
            statusText = `🔄 交接摘要已发送，等待新对话路径生成后自动换绑回「${targetName}」…`;
          }
          rolloverBanner.className = sendFailed ? "rollover-banner warn" : "rollover-banner";
          rolloverBanner.style.display = "flex";
          rolloverBanner.innerHTML = `<span>${esc(statusText)}</span>
            <div class="actions">
              ${sendFailed ? '<button class="primary" data-action="rollover-retry-send">重试发送</button>' : ""}
              <button data-action="rollover-cancel">取消切窗</button>
            </div>`;
        } else if (pendingForCurrent) {
          const pending = state.activeRolloverForPath;
          let statusLine = "🔄 网页端 AI 已发起原地切新窗，等待当前页空闲后自动跳转…";
          if (pending && state.rolloverNavigatingId === pending.id) {
            statusLine = "🔄 正在原地切换至新对话…";
          } else if (state.settings.emergencyStopped) {
            statusLine = "⚠️ 熔断已开启，自动切窗已暂停（可点「立即切窗」手动继续）";
          } else if (pending && state.rolloverIdleReason) {
            statusLine = `⏳ 切窗等待中：${state.rolloverIdleReason}`;
          } else if (pending && state.rolloverIdleSince) {
            const left = Math.max(0, Math.ceil((ROLLOVER_MIN_IDLE_MS - (Date.now() - state.rolloverIdleSince)) / 1000));
            statusLine = left > 0
              ? `🔄 切新窗倒计时 ${left}s 后自动原地切换…`
              : "🔄 空闲确认完成，正在触发原地切新窗…";
          }
          rolloverBanner.className = "rollover-banner warn";
          rolloverBanner.style.display = "flex";
          rolloverBanner.innerHTML = `<span>${esc(statusLine)}</span>
            <div class="actions">
              ${pending ? '<button class="primary" data-action="rollover-now">立即切窗</button>' : ""}
              <button data-action="rollover-cancel">取消</button>
            </div>`;
        } else if (
          hasThread
          && String(state.thread?.agyConversationId || "").trim()
          && state.contextMetrics?.longContext
          && !isLongContextSnoozed({
            path: location.pathname,
            turns: state.contextMetrics?.turns,
            snoozeMap: state.longContextSnoozeMap,
          })
        ) {
          rolloverBanner.className = "rollover-banner warn";
          rolloverBanner.style.display = "flex";
          rolloverBanner.innerHTML = `<span>💡 ${esc(state.contextMetrics.hint)}</span>
            <div class="actions"><button class="primary" data-action="rollover-ask">🔄 让 AI 写摘要并切新窗</button><button data-action="rollover-snooze">暂不提醒</button></div>`;
        } else if (!isConcreteGeminiChatPath(location.pathname) && state.pendingRolloverThreadIds.length > 0) {
          rolloverBanner.className = "rollover-banner warn";
          rolloverBanner.style.display = "flex";
          rolloverBanner.innerHTML = `<span>ℹ️ 检测到其他标签页有待切窗任务；请在原对话标签页等待自动切换或点「立即切窗」，勿在无关新标签页手动开启。</span>`;
        } else {
          rolloverBanner.style.display = "none";
          rolloverBanner.innerHTML = "";
        }
      }
      const renameBox = $("rename-box");
      renameBox.style.display = hasThread && state.renaming ? "flex" : "none";
      if (hasThread && state.renaming) {
        const renameInput = $("rename-input");
        if (document.activeElement !== renameInput) renameInput.value = displayName;
      }
      const deleteBox = $("delete-box");
      deleteBox.style.display = hasThread && state.deleting ? "flex" : "none";
      if (hasThread) $("delete-text").textContent = `删除「${displayName}」？`;

      const alert = $("pair-alert");
      if (agyPair) {
        const pairName = String(agyPair.title || agyPair.project || "AGY对话");
        alert.style.display = "block";
        alert.innerHTML = `⚡ AGY 正在等待配对「${esc(pairName)}」 <button class="primary" data-action="pair-accept" data-pair="${esc(agyPair.pairId || "")}">一键接通</button>`;
      } else {
        alert.style.display = "none";
        alert.innerHTML = "";
      }

      const now = Date.now();
      const agySessions = (state.presence?.agySessions || []).filter((session) => {
        if (session?.boundThreadId) return false;
        const seen = Date.parse(String(session?.lastSeenAt || ""));
        return !Number.isFinite(seen) || now - seen < 20000;
      });
      $("pair-agy-list").innerHTML = agySessions.length
        ? `<div class="muted" style="margin-top:4px">在线未绑定 AGY 对话</div>${agySessions.slice(0, 6).map((session) => {
            const name = String(session?.title || session?.project || String(session?.conversationId || "").slice(0, 8) || "AGY对话");
            return `<div class="pair-item"><span class="pair-name">${esc(name)}</span><button class="primary" data-action="pair-quick" data-conv="${esc(session?.conversationId || "")}" data-title="${esc(session?.title || "")}">一键联通</button></div>`;
          }).join("")}`
        : "";
      $("pair-primary").innerHTML = webPair
        ? `<div class="pair-item"><span class="muted">等待 AGY 确认配对中…</span><button data-action="pair-cancel">取消配对</button></div>`
        : `<button class="primary" data-action="pair-start">⚡ 发起配对（去 AGY 点确认）</button>`;

      const conflictBox = $("conflict-box");
      if (state.conflict) {
        conflictBox.style.display = "flex";
        conflictBox.innerHTML = `<span>${esc(state.conflict.message)}</span><button class="danger" data-action="conflict-confirm">确认改绑</button><button data-action="conflict-cancel">取消</button>`;
      } else {
        conflictBox.style.display = "none";
        conflictBox.innerHTML = "";
      }

      const bindSelect = $("bind-select");
      const bindOptions = state.threads.length
        ? state.threads.map((item) => `<option value="${esc(threadIdOf(item))}">${esc(threadLabel(item))}</option>`).join("")
        : '<option value="">暂无已有链接</option>';
      if (bindSelect.dataset.sig !== bindOptions) {
        bindSelect.innerHTML = bindOptions;
        bindSelect.dataset.sig = bindOptions;
      }
      bindSelect.disabled = !state.threads.length;
      const count = hasThread ? autoCountOf(state.thread) : 0;
      const max = autoMaxOf();
      const routingLabel = state.relayPolicy?.routingLabel || state.routing?.label || "";
      const agyPct = state.routing?.agy?.available && state.routing?.agy?.usedPct !== null
        ? ` · AGY ${state.routing.agy.usedPct}%`
        : "";
      $("meta").innerHTML = `
        <span>自动接力：${state.settings.autoRelayEnabled ? "开" : "关"}</span>
        <span>轮次：${count}/${max || 0}</span>
        <span>冷却：${Math.max(5, Number(state.settings.autoRelayCooldownSec || 15))}s</span>
        ${routingLabel ? `<span>路由：${esc(routingLabel)}${esc(agyPct)}</span>` : ""}`;
      const relayStatusEl = $("relay-status");
      if (relayStatusEl) {
        const autoLatest = hasThread
          ? ([...state.inbox].reverse().find((item) => shouldAutoRelay(item, state.relayPolicy)) || null)
          : null;
        const statusReason = hasThread
          ? getAutoRelayStatusReason({
              autoRelayEnabled: Boolean(state.settings.autoRelayEnabled),
              emergencyStopped: Boolean(state.settings.emergencyStopped),
              latest: state.latest,
              autoLatest,
              pauseReason: state.autoRelayPauseReason,
              relayPolicy: state.relayPolicy,
            })
          : "";
        relayStatusEl.textContent = statusReason;
        relayStatusEl.classList.toggle("show", Boolean(statusReason));
      }
      const leases = state.leases.slice(0, 6);
      $("leases").innerHTML = leases.length
        ? `<div class="muted">活跃文件租约</div>${leases.map((lease) => {
            const owner = String(lease?.owner || "web").toLowerCase() === "agy" ? "AGY" : "Web";
            const paths = Array.isArray(lease?.paths) ? lease.paths : [lease?.path].filter(Boolean);
            const body = paths.length ? paths.map((path) => esc(path)).join("<br>") : "（无路径）";
            return `<div class="lease"><span class="owner${owner === "AGY" ? " agy" : ""}">[${owner}]</span>${body}</div>`;
          }).join("")}`
        : "";
      const latest = hasThread ? state.latest : null;
      if (latest) {
        const kind = String(latest.kind || latest.title || "回执");
        const unread = latest.unread !== false;
        const noReply = isNoReply(latest, state.relayPolicy);
        $("card").innerHTML = `
          <div class="card">
            <h4>${esc(kind)}${noReply ? '<span class="no-reply">无需回复</span>' : ""}${unread ? " · 待处理" : ""}</h4>
            <p>${esc(textOf(latest))}</p>
            <div class="actions"><button data-action="ack" data-id="${esc(latest.id || "")}">标记已读</button></div>
          </div>`;
      } else {
        $("card").innerHTML = `<div class="card"><p class="muted">暂无待处理的 Antigravity 回执或提问。</p></div>`;
      }
      $("error").textContent = state.error || "";
      const autoButton = shadow.querySelector('button[data-action="auto"]');
      if (autoButton) {
        autoButton.textContent = `全自动接力：${state.settings.autoRelayEnabled ? "开" : "关"}`;
        autoButton.classList.toggle("active", Boolean(state.settings.autoRelayEnabled));
      }
      const reloadBtn = $("btn-reload");
      if (reloadBtn) {
        const shellOutdated = Boolean(state.loadedShellHash && state.webMountHash && state.loadedShellHash !== state.webMountHash);
        reloadBtn.style.display = shellOutdated ? "" : "none";
      }
      wrap.classList.toggle("open", Boolean(state.open));
      const stopButton = shadow.querySelector('button[data-action="stop"]');
      if (stopButton) stopButton.disabled = Boolean(state.settings.emergencyStopped);
    }

    function chooseThread(snapshotOrThreads, options = {}) {
      const snapshot = snapshotOrThreads && !Array.isArray(snapshotOrThreads) && typeof snapshotOrThreads === "object"
        ? snapshotOrThreads
        : null;
      const threads = Array.isArray(snapshotOrThreads)
        ? snapshotOrThreads
        : normalize(snapshotOrThreads?.threads, ["threads", "activeThreads", "items"]);
      const matchedThreadId = String(
        options.matchedThreadId ?? snapshot?.matchedThreadId ?? state.matchedThreadId ?? "",
      ).trim();
      const hasUnread = options.hasUnread ?? (
        Number(snapshot?.unreadCount) > 0 || (Array.isArray(snapshot?.inbox) && snapshot.inbox.length > 0)
      );
      return chooseThreadForPage(threads, {
        currentPath: location.pathname,
        matchedThreadId,
        hasUnread,
        ...(options.unreadThreadIds ? { unreadThreadIds: options.unreadThreadIds } : {}),
      });
    }

    function chooseInbox() {
      const items = normalize(state.inboxData, ["items", "messages", "inbox"]);
      const settled = ["delivered", "auto_relayed", "acknowledged", "acked"];
      return items
        .filter((item) => item?.unread !== false)
        .filter((item) => !settled.includes(String(item?.deliveryState || "").toLowerCase()))
        .sort((a, b) => toMs(a?.createdAt ?? a?.created) - toMs(b?.createdAt ?? b?.created));
    }

    function setConnectedState(nextConnected, now = Date.now()) {
      if (nextConnected) {
        state.disconnectStreak = 0;
        state.lastHealthyAt = now;
        state.connected = true;
        return;
      }
      state.disconnectStreak = (Number(state.disconnectStreak) || 0) + 1;
      // Tolerate transient single-poll hiccups or brief background/service-worker wake delays.
      if (state.connected && state.disconnectStreak < 2 && now - (Number(state.lastHealthyAt) || 0) < 12000) {
        return;
      }
      state.connected = false;
    }

    function resetForPathChange() {
      const prevPath = state.lastPath;
      const currentPath = normalizePath(location.pathname);
      if (currentPath === prevPath) return false;
      // If the user manually clicked "New chat" in the same tab while a rollover was pending on prevPath,
      // promote it into matchedRollover so Phase 2 (auto-send) and Phase 3 (auto-rebind) still run seamlessly.
      const pending = state.activeRolloverForPath;
      if (
        pending
        && pending.token
        && !state.matchedRollover
        && !isConcreteGeminiChatPath(currentPath)
        && normalizePath(pending.fromWebChatPath || "").toLowerCase() === prevPath.toLowerCase()
      ) {
        state.matchedRollover = { ...pending };
        state.activeRolloverForPath = null;
        state.rolloverNavigatingId = "";
        state.rolloverIdleSince = 0;
        state.rolloverIdleReason = "";
        state.rolloverSendFailedId = "";
        saveRolloverState(pending.token, {
          id: pending.id || "",
          expiresAt: Date.parse(String(pending.expiresAt || "")) || (Date.now() + 300_000),
          sent: false,
        });
        runtimeSend({
          channel: WORKFLOW_CHANNEL,
          op: "rollover_prepare_tab",
          token: pending.token,
          threadId: pending.threadId,
          fromWebChatPath: pending.fromWebChatPath || prevPath,
          expiresAt: pending.expiresAt,
        }).catch(() => { /* sessionStorage already holds the rollover token */ });
      }
      state.lastPath = currentPath;
      state.thread = null;
      state.threadId = "";
      state.matchedThreadId = "";
      state.inbox = [];
      state.latest = null;
      state.inboxData = null;
      state.pendingPairs = [];
      state.conflict = null;
      state.renaming = false;
      state.deleting = false;
      state.dispatchedIds.clear();
      state.lastDispatchedHash = "";
      state.pendingAutoSend = null;
      state.autoRelayPauseReason = "";
      return true;
    }

    function requestPoll() {
      if (state.polling) {
        state.repollRequested = true;
        return;
      }
      void poll();
    }

    async function poll() {
      if (state.polling) {
        state.repollRequested = true;
        return;
      }
      state.polling = true;
      state.repollRequested = false;
      try {
        resetForPathChange();
        const webChatPath = location.pathname || "";
        const currentPath = normalizePath(webChatPath);
        const boundPathThread = state.thread
          && String(state.thread.webChatPath || "").trim()
          && normalizePath(state.thread.webChatPath) === currentPath
          ? state.thread
          : null;
        const requestedThreadId = boundPathThread ? threadIdOf(boundPathThread) : undefined;
        const stateReply = await runtimeSend({
          channel: WORKFLOW_CHANNEL,
          op: "state",
          compact: true,
          to: "web",
          threadId: requestedThreadId,
          webChatPath,
          webChatTitle: getCurrentChatTitle(),
          rolloverToken: state.rolloverToken || undefined,
          limit: 10,
          maxBodyChars: 2400,
        });
        if (normalizePath(location.pathname) !== currentPath) return;
        const snapshot = stateReply?.state ?? stateReply?.data ?? stateReply ?? {};
        state.stateData = snapshot;
        state.settings = { ...DEFAULT_SETTINGS, ...(snapshot.settings || stateReply?.settings || {}) };
        state.relayPolicy = snapshot.relayPolicy || null;
        state.routing = snapshot.routing || null;
        state.webMountHash = String(snapshot.webMountHash || "");
        if (stateReply?.loadedShellHash) state.loadedShellHash = String(stateReply.loadedShellHash);
        if (stateReply?.tabRolloverToken && !state.rolloverToken) {
          saveRolloverState(stateReply.tabRolloverToken);
        }
        state.pendingRolloverThreadIds = Array.isArray(snapshot?.pendingRolloverThreadIds)
          ? snapshot.pendingRolloverThreadIds.map((id) => String(id || "").trim()).filter(Boolean)
          : [];
        state.activeRolloverForPath = snapshot?.activeRolloverForPath && typeof snapshot.activeRolloverForPath === "object"
          ? snapshot.activeRolloverForPath
          : null;
        const matchedRollover = snapshot?.matchedRollover && typeof snapshot.matchedRollover === "object"
          ? snapshot.matchedRollover
          : null;
        if (matchedRollover?.token) {
          state.matchedRollover = matchedRollover;
          saveRolloverState(matchedRollover.token, {
            id: matchedRollover.id || "",
            expiresAt: Date.parse(String(matchedRollover.expiresAt || "")) || (Date.now() + 300_000),
            sent: Boolean(matchedRollover.sentAt),
          });
        } else if (!state.rolloverSendingId && !state.rolloverCompleting) {
          state.matchedRollover = null;
          if (state.rolloverToken && !stateReply?.tabRolloverToken) {
            saveRolloverState("");
          }
        }
        state.threads = normalize(snapshot?.threads, ["threads", "activeThreads", "items"]);
        state.presence = snapshot?.presence && typeof snapshot.presence === "object"
          ? snapshot.presence
          : { webTabs: [], agySessions: [] };
        state.pendingPairs = Array.isArray(snapshot?.pendingPairs) ? snapshot.pendingPairs : [];
        state.matchedThreadId = String(snapshot?.matchedThreadId ?? stateReply?.matchedThreadId ?? "").trim();
        const snapshotHasUnread = Number(snapshot?.unreadCount) > 0
          || (Array.isArray(snapshot?.inbox) && snapshot.inbox.length > 0);
        const unreadThreadIds = new Set();
        if (snapshotHasUnread) {
          const unreadId = String(requestedThreadId || state.matchedThreadId || "").trim();
          if (unreadId) unreadThreadIds.add(unreadId);
        }
        const thread = chooseThread(state.threads, {
          matchedThreadId: state.matchedThreadId,
          hasUnread: snapshotHasUnread,
          unreadThreadIds,
        });
        state.thread = thread;
        state.threadId = thread ? threadIdOf(thread) : "";
        const leases = normalize(snapshot?.activeLeases ?? snapshot?.leases ?? snapshot?.fileLeases, ["activeLeases", "leases", "fileLeases", "items"]);
        state.leases = leases.filter((lease) =>
          lease && lease.active !== false && ["web", "agy"].includes(String(lease.owner || "web").toLowerCase()));
        if (!thread) {
          state.inbox = [];
          state.latest = null;
          state.inboxData = null;
          setConnectedState(true);
          state.error = "";
        } else {
          try {
            const canReuseCompactInbox = Array.isArray(snapshot.inbox)
              && normalizePath(thread.webChatPath || "") === currentPath;
            state.inboxData = canReuseCompactInbox
              ? { ok: true, messages: snapshot.inbox, count: snapshot.inbox.length, total: Number(snapshot.unreadCount ?? snapshot.inbox.length) }
              : await runtimeSend({
                channel: WORKFLOW_CHANNEL,
                op: "inbox",
                threadId: state.threadId || undefined,
                webChatPath,
                unreadOnly: true,
              });
            state.inbox = chooseInbox();
            const priority = ["task_report", "handoff", "question", "review", "note"];
            state.latest = priority
              .map((kind) => [...state.inbox].reverse().find((item) => String(item?.kind || "").toLowerCase() === kind))
              .find(Boolean) || state.inbox[0] || null;
            setConnectedState(true);
            state.error = "";
          } catch (inboxError) {
            setConnectedState(false);
            state.error = inboxError?.message || String(inboxError);
          }
        }
      } catch (error) {
        setConnectedState(false);
        state.error = error?.message || String(error);
      } finally {
        state.polling = false;
        if (state.connected && state.thread) measureWebContext();
        render();
        maybeSyncWebUsage();
        void maybeProcessRollover();
        maybeAutoRelay();
        if (state.repollRequested) {
          state.repollRequested = false;
          queueMicrotask(() => { void poll(); });
        }
      }
    }

    async function askAiToRollover() {
      if (!state.connected || !state.thread || !state.threadId) {
        state.error = "当前页面尚未绑定工作流线程，无法发起切新窗。";
        render();
        return false;
      }
      if (!String(state.thread.agyConversationId || "").trim()) {
        state.error = "当前线程尚未关联 AGY 对话，无法切窗换绑。";
        render();
        return false;
      }
      const directive = buildWebRolloverDirective(state.thread);
      const prompt = `${directive}\n请整理当前对话的精简交接摘要并执行原地切新窗续聊。`;
      await tryActivateGeminiBridgeConnector(400);
      if (!appendComposerText(prompt)) {
        state.error = "未找到 Gemini 输入框，请确认页面已加载。";
        render();
        return false;
      }
      state.error = "";
      render();
      injectingFirstTurn = true;
      await new Promise((resolve) => setTimeout(resolve, 180));
      const sent = clickSend() || pressEnterSend();
      setTimeout(() => { injectingFirstTurn = false; }, 120);
      if (!sent) {
        state.error = "已填入切窗指令，但未找到发送按钮；请手动点击发送。";
        render();
        return false;
      }
      return true;
    }

    async function cancelRollover() {
      const token = state.rolloverToken || state.activeRolloverForPath?.token || "";
      const threadId = state.matchedRollover?.threadId || state.activeRolloverForPath?.threadId || state.threadId || "";
      if (!token && !threadId) return;
      try {
        await runtimeSend({
          channel: WORKFLOW_CHANNEL,
          op: "rollover_cancel",
          ...(token ? { token } : {}),
          ...(threadId ? { threadId } : {}),
        });
      } catch (error) {
        state.error = error?.message || String(error);
      } finally {
        saveRolloverState("");
        state.matchedRollover = null;
        state.activeRolloverForPath = null;
        state.rolloverIdleSince = 0;
        state.rolloverIdleReason = "";
        state.rolloverNavigatingId = "";
        state.rolloverSendingId = "";
        state.rolloverSendFailedId = "";
        syncRolloverTicker();
        await poll();
      }
    }

    async function navigateToNewChatInPlace(targetUrl) {
      const newChatBtn = findNewChatButton(document);
      if (newChatBtn) {
        try {
          newChatBtn.click();
          const deadline = Date.now() + 700;
          while (Date.now() < deadline) {
            if (!isConcreteGeminiChatPath(location.pathname)) return "spa";
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        } catch { /* fall back to hard navigation */ }
      }
      window.location.assign(targetUrl);
      return "assign";
    }

    async function executeInTabRollover(pending) {
      if (!pending || !pending.id || !pending.token) return false;
      if (state.rolloverNavigatingId === pending.id) return false;
      const now = Date.now();
      const currentPath = normalizePath(location.pathname);
      state.rolloverNavigatingId = pending.id;
      state.error = "";
      render();
      try {
        const prep = await runtimeSend({
          channel: WORKFLOW_CHANNEL,
          op: "rollover_prepare_tab",
          token: pending.token,
          threadId: pending.threadId,
          fromWebChatPath: pending.fromWebChatPath || currentPath,
          expiresAt: pending.expiresAt,
        });
        const targetUrl = String(prep?.url || "").trim();
        if (!targetUrl) throw new Error("Missing rollover target URL");
        saveRolloverState(pending.token, {
          id: pending.id,
          expiresAt: Date.parse(String(pending.expiresAt || "")) || (now + 300_000),
          sent: false,
        });
        const navMode = await navigateToNewChatInPlace(targetUrl);
        if (navMode === "spa") {
          state.activeRolloverForPath = null;
          state.matchedRollover = { ...pending };
          state.rolloverNavigatingId = "";
          state.rolloverIdleSince = 0;
          state.rolloverIdleReason = "";
          state.rolloverSendFailedId = "";
          resetForPathChange();
          render();
          syncRolloverTicker();
          void maybeProcessRollover();
          requestPoll();
        }
        return true;
      } catch (error) {
        state.rolloverNavigatingId = "";
        state.error = `原地切新窗失败：${error?.message || String(error)}`;
        render();
        return false;
      }
    }

    let rolloverTickTimer = 0;
    function syncRolloverTicker() {
      const needPhase1Tick = Boolean(
        state.activeRolloverForPath
        && String(state.activeRolloverForPath.status || "") === "pending_navigate"
        && state.rolloverNavigatingId !== state.activeRolloverForPath.id,
      );
      const needPhase23Tick = Boolean(state.matchedRollover && state.rolloverToken);
      const needTick = needPhase1Tick || needPhase23Tick;
      if (needTick && !rolloverTickTimer) {
        rolloverTickTimer = window.setInterval(() => {
          if (resetForPathChange()) {
            render();
            requestPoll();
          }
          void maybeProcessRollover();
        }, 300);
      } else if (!needTick && rolloverTickTimer) {
        clearInterval(rolloverTickTimer);
        rolloverTickTimer = 0;
      }
    }

    async function maybeProcessRollover() {
      const now = Date.now();
      const currentPath = normalizePath(location.pathname);

      // Phase 1: Old chat tab sees pending_navigate rollover initiated by Web AI -> wait idle -> navigate in-place.
      const pending = state.activeRolloverForPath;
      const staleMatched = Boolean(pending && state.matchedRollover && state.matchedRollover.token !== pending.token);
      if (staleMatched) {
        saveRolloverState("");
        state.matchedRollover = null;
      }
      if (pending && String(pending.status || "") === "pending_navigate" && !state.matchedRollover) {
        syncRolloverTicker();
        if (state.settings.emergencyStopped) {
          state.rolloverIdleSince = 0;
          state.rolloverIdleReason = "熔断已开启";
          render();
          return;
        }
        const idleInfo = inspectGeminiIdle(document);
        if (!idleInfo.idle) {
          state.rolloverIdleSince = 0;
          state.rolloverIdleReason = idleInfo.reason || "等待 Gemini 完成回复";
          render();
          return;
        }
        state.rolloverIdleReason = "";
        if (!state.rolloverIdleSince) {
          state.rolloverIdleSince = now;
          render();
          return;
        }
        if (!shouldTriggerInTabRollover({
          rollover: pending,
          currentPath,
          idle: true,
          idleElapsedMs: now - state.rolloverIdleSince,
          minIdleMs: ROLLOVER_MIN_IDLE_MS,
          emergencyStopped: Boolean(state.settings.emergencyStopped),
          alreadyNavigatingId: state.rolloverNavigatingId,
        })) {
          render();
          return;
        }
        await executeInTabRollover(pending);
        syncRolloverTicker();
        return;
      }
      state.rolloverIdleSince = 0;
      state.rolloverIdleReason = "";
      syncRolloverTicker();

      // Phase 2 & 3: New page in the SAME tab carries matchedRollover.
      const rollover = state.matchedRollover;
      const token = state.rolloverToken || rollover?.token || "";
      if (!rollover || !token) return;
      const fromPath = normalizePath(rollover.fromWebChatPath || "");

      // Phase 2: Blank /app or /u/<n>/app -> strictly one-time auto-fill + auto-send handoff summary.
      if (!isConcreteGeminiChatPath(currentPath)) {
        const saved = loadSavedRollover();
        const alreadySent = Boolean(
          rollover.sentAt
          || state.rolloverSentIds.has(rollover.id)
          || (saved?.token === token && saved?.sent)
          || state.rolloverSendingId === rollover.id
          || state.rolloverSendFailedId === rollover.id,
        );
        if (alreadySent || state.settings.emergencyStopped) return;
        const brief = String(rollover.handoffBrief || "").trim();
        if (!brief) return;
        state.rolloverSendingId = rollover.id;
        state.error = "";
        render();
        try {
          let composer = findComposer();
          const waitUntil = Date.now() + 10000;
          while (!composer && Date.now() < waitUntil) {
            if (isConcreteGeminiChatPath(location.pathname) || state.matchedRollover?.token !== token) return;
            await new Promise((resolve) => setTimeout(resolve, 150));
            composer = findComposer();
          }
          if (!composer) throw new Error("新对话输入框未就绪");
          if (isConcreteGeminiChatPath(location.pathname) || state.matchedRollover?.token !== token) return;
          await tryActivateGeminiBridgeConnector(400);
          composer = findComposer();
          if (!composer) throw new Error("新对话输入框未就绪");
          if (!composerContainsText(composerText(composer), brief)) {
            if (!appendComposerText(brief)) throw new Error("写入交接摘要失败");
          } else {
            nudgeComposer(composer, brief);
          }
          await new Promise((resolve) => setTimeout(resolve, 180));
          const filledComposer = findComposer();
          if (!filledComposer || !composerContainsText(composerText(filledComposer), brief)) {
            throw new Error("交接摘要未能写入新对话输入框");
          }
          let sent = false;
          for (let attempt = 0; attempt < 8; attempt += 1) {
            if (isConcreteGeminiChatPath(location.pathname)) {
              sent = true;
              break;
            }
            const clicked = clickSend();
            const triggered = clicked || (attempt >= 3 && pressEnterSend());
            if (triggered) {
              for (let check = 0; check < 3; check += 1) {
                await new Promise((resolve) => setTimeout(resolve, 120));
                const afterComposer = findComposer();
                const afterText = composerText(afterComposer).trim();
                const cleared = !afterText || !composerContainsText(afterText, brief);
                if (cleared || !isGeminiIdle() || isConcreteGeminiChatPath(location.pathname)) {
                  sent = true;
                  break;
                }
              }
              if (sent) break;
              nudgeComposer(findComposer(), brief);
            } else {
              if (attempt === 1 || attempt === 3 || attempt === 5) {
                nudgeComposer(findComposer(), brief);
              }
              await new Promise((resolve) => setTimeout(resolve, 220));
            }
          }
          if (!sent) {
            state.rolloverSendFailedId = rollover.id;
            throw new Error("已填入交接摘要但未触发发送，可点「重试发送」或手动发送（发送后自动换绑）");
          }
          // Only mark sent AFTER delivery is confirmed so transient DOM readiness issues never lock out retry.
          state.rolloverSentIds.add(rollover.id);
          state.rolloverSendFailedId = "";
          saveRolloverState(token, {
            id: rollover.id,
            expiresAt: Date.parse(String(rollover.expiresAt || "")) || (Date.now() + 300_000),
            sent: true,
          });
          if (state.matchedRollover && state.matchedRollover.id === rollover.id) {
            state.matchedRollover = { ...state.matchedRollover, sentAt: new Date().toISOString(), status: "sending" };
          }
          runtimeSend({
            channel: WORKFLOW_CHANNEL,
            op: "rollover_mark_sent",
            token,
          }).catch(() => { /* best-effort server stamp; local guard already prevents resend */ });
          state.error = "";
          syncRolloverTicker();
          render();
        } catch (error) {
          state.error = `自动发送交接摘要异常：${error?.message || String(error)}`;
          render();
        } finally {
          state.rolloverSendingId = "";
        }
        return;
      }

      // Phase 3: Concrete new chat path assigned -> auto-complete and rebind original AGY conversation.
      if (currentPath === fromPath || state.rolloverCompleting) return;
      state.rolloverCompleting = true;
      render();
      try {
        await runtimeSend({
          channel: WORKFLOW_CHANNEL,
          op: "rollover_complete",
          token,
          newWebChatPath: currentPath,
          newWebChatTitle: getCurrentChatTitle(),
        });
        saveRolloverState("");
        state.matchedRollover = null;
        state.activeRolloverForPath = null;
        state.rolloverNavigatingId = "";
        state.rolloverSendingId = "";
        state.rolloverSendFailedId = "";
        state.error = "";
        syncRolloverTicker();
        render();
        requestPoll();
      } catch (error) {
        const msg = error?.message || String(error);
        if (error?.status === 404 || /expired|not found/i.test(msg)) {
          saveRolloverState("");
          state.matchedRollover = null;
          syncRolloverTicker();
        }
        state.error = `切窗重绑失败：${msg}`;
        render();
      } finally {
        state.rolloverCompleting = false;
      }
    }

    async function ack(messageId, increment = false) {
      if (!messageId) return;
      await runtimeSend({
        channel: WORKFLOW_CHANNEL,
        op: "ack",
        messageIds: [messageId],
        deliveryState: increment ? "auto_relayed" : "delivered",
        incrementAutoRelayThreadId: Boolean(increment),
      });
      await poll();
    }

    async function fillAndMaybeSend(send) {
      const latest = state.latest;
      if (!latest) {
        state.error = "没有可填入的回执。";
        render();
        return false;
      }
      if (!insertReceipt(latest)) {
        state.error = "未找到 Gemini 输入框；请确认页面已加载。";
        render();
        return false;
      }
      if (!send) return true;
      await new Promise((resolve) => setTimeout(resolve, 180));
      if (!clickSend()) {
        state.error = "已填入，但未找到发送按钮；请手动发送。";
        render();
        return false;
      }
      try {
        await ack(latest.id, false);
      } catch (error) {
        state.error = error?.message || String(error);
        render();
      }
      return true;
    }

    function setAutoRelayPauseReason(reason) {
      const next = String(reason || "");
      if (state.autoRelayPauseReason !== next) {
        state.autoRelayPauseReason = next;
        render();
      }
    }

    function maybeAutoRelay() {
      if (!state.connected || !state.thread || !state.threadId) return;
      if (!String(state.thread.webChatPath || "").trim()) return;
      if (normalizePath(state.thread.webChatPath) !== normalizePath(location.pathname)) return;
      if (!state.settings.autoRelayEnabled || state.settings.emergencyStopped) {
        setAutoRelayPauseReason("");
        return;
      }
      if (state.autoSending) return;
      const autoLatest = [...state.inbox].reverse().find((item) => shouldAutoRelay(item, state.relayPolicy)) || null;
      if (!autoLatest) {
        state.pendingAutoSend = null;
        setAutoRelayPauseReason("");
        return;
      }
      const max = autoMaxOf();
      if (max <= 0 || autoCountOf(state.thread) >= max) return;
      if (!isGeminiIdle()) {
        state.idleSince = 0;
        return;
      }
      if (!state.idleSince) state.idleSince = Date.now();
      if (Date.now() - state.idleSince < idleMs()) return;
      if (Date.now() - state.lastAutoSendAt < cooldownMs()) return;
      const latest = autoLatest;
      const messageId = String(latest?.id || "");
      const hash = fingerprint(latest);
      if (messageId && state.dispatchedIds.has(messageId)) return;
      if (hash === state.lastDispatchedHash) return;

      const composer = findComposer();
      if (!composer) return;
      const currentComposerText = composerText(composer).trim();
      const currentComposerBody = stripComposerMentionPrefix(currentComposerText);
      const reusingPending = Boolean(
        state.pendingAutoSend
        && state.pendingAutoSend.id === messageId
        && currentComposerBody
        && isSameComposerText(currentComposerBody, state.pendingAutoSend.text),
      );
      // Never overwrite a draft the user is typing, but ignore leading @Gemini Bridge mention chips
      // and allow retrying our own pending auto-filled receipt.
      if (!reusingPending && currentComposerBody.length > 0) {
        setAutoRelayPauseReason("manual_draft");
        return;
      }

      setAutoRelayPauseReason("");
      state.autoSending = true;
      try {
        const payloadText = reusingPending ? state.pendingAutoSend.text : receiptText(latest);
        if (reusingPending) {
          nudgeComposer(composer, payloadText);
        } else if (!insertReceipt(latest, payloadText)) {
          state.autoSending = false;
          return;
        }
        state.pendingAutoSend = { id: messageId, hash, text: payloadText, ts: Date.now() };
        const confirmDispatched = () => {
          state.pendingAutoSend = null;
          setAutoRelayPauseReason("");
          state.lastAutoSendAt = Date.now();
          state.lastDispatchedHash = hash;
          if (messageId) state.dispatchedIds.add(messageId);
          if (state.dispatchedIds.size > 200) {
            state.dispatchedIds = new Set([...state.dispatchedIds].slice(-100));
          }
          ack(latest.id, true)
            .catch((error) => {
              state.error = error?.message || String(error);
              render();
            })
            .finally(() => {
              state.autoSending = false;
            });
        };
        const tryClickSend = (attempt) => {
          const activeComposer = findComposer();
          const clicked = clickSend(activeComposer);
          const sentAttempt = clicked || (attempt >= 6 && pressEnterSend());
          if (sentAttempt) {
            setTimeout(() => {
              const afterComposer = findComposer();
              const afterBody = stripComposerMentionPrefix(composerText(afterComposer));
              const cleared = !afterBody || !isSameComposerText(afterBody, payloadText);
              if (cleared || !isGeminiIdle()) {
                confirmDispatched();
                return;
              }
              if (attempt < 7) {
                nudgeComposer(afterComposer, payloadText);
                setTimeout(() => tryClickSend(attempt + 1), 300);
                return;
              }
              state.autoSending = false;
              setAutoRelayPauseReason("send_button_not_ready");
            }, 280);
            return;
          }
          if (attempt < 7) {
            if (activeComposer && (attempt === 1 || attempt === 3 || attempt === 5)) {
              nudgeComposer(activeComposer, payloadText);
            }
            setTimeout(() => tryClickSend(attempt + 1), 300);
            return;
          }
          // Keep pendingAutoSend so the next poll or tab focus retries Send without composerIsEmpty deadlock.
          state.autoSending = false;
          setAutoRelayPauseReason("send_button_not_ready");
        };
        setTimeout(() => tryClickSend(0), 220);
      } catch (error) {
        state.autoSending = false;
        state.error = error?.message || String(error);
        render();
      }
    }

    async function setAutoRelay(enabled) {
      state.settings = { ...state.settings, autoRelayEnabled: Boolean(enabled) };
      render();
      try {
        const saved = await runtimeSend({
          channel: WORKFLOW_CHANNEL,
          op: "settings",
          settings: { autoRelayEnabled: Boolean(enabled) },
        });
        if (saved?.settings) state.settings = { ...state.settings, ...saved.settings };
      } catch (error) {
        state.error = error?.message || String(error);
      }
      render();
    }

    async function emergencyStop() {
      state.settings = { ...state.settings, emergencyStopped: true, autoRelayEnabled: false };
      render();
      try {
        await runtimeSend({ channel: WORKFLOW_CHANNEL, op: "emergency_stop", stopped: true });
      } catch (error) {
        state.error = error?.message || String(error);
      }
      render();
    }

    shadow.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target.closest("[data-action], #capsule") : null;
      if (!target) return;
      if (target.id === "capsule") {
        state.open = !state.open;
        render();
        return;
      }
      const action = target.getAttribute("data-action");
      if (action === "fill") fillAndMaybeSend(false);
      if (action === "send") fillAndMaybeSend(true);
      if (action === "auto") setAutoRelay(!state.settings.autoRelayEnabled);
      if (action === "stop") emergencyStop();
      if (action === "bind-existing") bindExistingThread();
      if (action === "bind-new") bindNewThread();
      if (action === "unlink-web") unlinkWebPage();
      if (action === "pair-start") pairStart();
      if (action === "pair-accept") {
        const pairId = target.getAttribute("data-pair");
        const pair = activePairs().find((item) => String(item?.pairId || "") === String(pairId || ""));
        if (pair) pairAccept(pair);
      }
      if (action === "pair-quick") {
        pairQuick(target.getAttribute("data-conv"), target.getAttribute("data-title"));
      }
      if (action === "pair-cancel") pairCancel();
      if (action === "rename-toggle") {
        state.renaming = true;
        state.deleting = false;
        render();
      }
      if (action === "rollover-ask") {
        void askAiToRollover();
      }
      if (action === "rollover-snooze") {
        snoozeLongContextReminder();
      }
      if (action === "rollover-now" && state.activeRolloverForPath) {
        void executeInTabRollover(state.activeRolloverForPath);
      }
      if (action === "rollover-retry-send") {
        state.rolloverSendFailedId = "";
        state.error = "";
        render();
        void maybeProcessRollover();
      }
      if (action === "rollover-cancel") cancelRollover();
      if (action === "rename-save") renameThread();
      if (action === "rename-cancel") {
        state.renaming = false;
        render();
      }
      if (action === "delete-toggle") {
        state.deleting = true;
        state.renaming = false;
        render();
      }
      if (action === "delete-confirm") deleteThread();
      if (action === "delete-cancel") {
        state.deleting = false;
        render();
      }
      if (action === "conflict-confirm") {
        const retry = state.conflict?.retry;
        state.conflict = null;
        render();
        if (typeof retry === "function") retry();
      }
      if (action === "conflict-cancel") {
        state.conflict = null;
        render();
      }
      if (action === "reload") {
        runtimeSend({ channel: WORKFLOW_CHANNEL, op: "reload_extension" }).catch((error) => {
          state.error = error?.message || String(error);
          render();
        });
      }
      if (action === "ack") ack(target.getAttribute("data-id"), false).catch((error) => {
        state.error = error?.message || String(error);
        render();
      });
    });

    let timer = 0;
    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        await poll();
        schedule();
      }, document.hidden ? 5000 : 3000);
    }
    let injectingFirstTurn = false;
    function maybeInjectFirstTurnHeader(event) {
      if (injectingFirstTurn || state.autoSending) return false;
      if (!state.connected || !state.thread || !state.threadId) return false;
      if (!isActiveSlot(state.thread) || !String(state.thread.agyConversationId || "").trim()) return false;
      if (normalizePath(state.thread.webChatPath || "") !== normalizePath(location.pathname)) return false;
      const composer = findComposer();
      if (!composer) return false;
      const raw = composerText(composer);
      if (!raw.trim()) return false;
      const wantsRollover = ROLLOVER_INTENT_RE.test(raw) && !raw.includes("[工作流切窗指令");
      if (wantsRollover) {
        const directive = buildWebRolloverDirective(state.thread);
        if (directive && insertComposer(`${directive}\n${raw}`)) {
          event.preventDefault();
          event.stopImmediatePropagation();
          injectingFirstTurn = true;
          const retryRolloverSend = (attempt) => {
            if (clickSend()) {
              injectingFirstTurn = false;
              return;
            }
            if (attempt < 2) {
              setTimeout(() => retryRolloverSend(attempt + 1), 120);
              return;
            }
            injectingFirstTurn = false;
          };
          setTimeout(() => retryRolloverSend(0), 60);
          return true;
        }
      }
      const now = Date.now();
      const key = briefKey();
      const entry = state.briefedMap[key];
      if (!entry && pageAlreadyBriefed(state.threadId)) {
        state.briefedMap[key] = { turns: 1, lastAt: now };
        saveBriefState(state.briefedMap);
        return false;
      }
      const needsBrief = shouldInjectWebBrief(entry, { now });
      if (!needsBrief) {
        bumpBriefTurn(now);
        return false;
      }
      const result = prependWebFirstTurnHeader(raw, {
        thread: state.thread,
        relayPolicy: state.relayPolicy,
        alreadyBriefed: false,
      });
      if (result.alreadyHasHeader) {
        markBriefed();
        return false;
      }
      if (!result.injected) return false;
      if (!insertComposer(result.text)) return false;
      event.preventDefault();
      event.stopImmediatePropagation();
      markBriefed();
      injectingFirstTurn = true;
      const retrySend = (attempt) => {
        if (clickSend()) {
          injectingFirstTurn = false;
          return;
        }
        if (attempt < 2) {
          setTimeout(() => retrySend(attempt + 1), 120);
          return;
        }
        injectingFirstTurn = false;
      };
      setTimeout(() => retrySend(0), 60);
      return true;
    }

    document.addEventListener("keydown", (event) => {
      if (!event.isTrusted) return;
      if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
      const composer = findComposer();
      if (!composer || !(event.target instanceof Node) || !composer.contains(event.target)) return;
      maybeInjectFirstTurnHeader(event);
    }, true);

    document.addEventListener("click", (event) => {
      if (!event.isTrusted || injectingFirstTurn || !(event.target instanceof Element)) return;
      if (event.target.closest(`#${HOST_ID}`)) return;
      const btn = sendButton();
      if (!btn || !btn.contains(event.target)) return;
      maybeInjectFirstTurnHeader(event);
    }, true);

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        if (state.pendingAutoSend) maybeAutoRelay();
        poll().then(() => { if (state.pendingAutoSend) maybeAutoRelay(); }).finally(schedule);
      } else {
        schedule();
      }
    });
    window.addEventListener("focus", () => {
      if (!document.hidden && state.pendingAutoSend) {
        maybeAutoRelay();
      }
    });
    window.setInterval(() => {
      if (resetForPathChange()) {
        render();
        syncRolloverTicker();
        void maybeProcessRollover();
        requestPoll();
      }
    }, 500);
    if (ext?.runtime?.onMessage?.addListener) {
      ext.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (!message || message.channel !== WORKFLOW_CHANNEL || message.op !== "wake") return false;
        poll().then(() => maybeAutoRelay()).catch((error) => {
          state.error = error?.message || String(error);
          render();
        });
        try { sendResponse({ ok: true }); } catch { /* ignore */ }
        return true;
      });
    }
    render();
    poll().finally(schedule);
  }

  function mountWorkflowRelay() {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", mount, { once: true });
    } else {
      mount();
    }
  }

  function buildWebFirstTurnHeader({ thread, relayPolicy } = {}) {
    if (!thread || !isActiveSlot(thread)) return "";
    const tid = String(thread.threadId || thread.id || "").trim();
    const agyId = String(thread.agyConversationId || "").trim();
    if (!tid || !agyId) return "";
    const policyLine = String(relayPolicy?.charterLine || "").replace(/^\[[^\]]+\]\s*/, "").trim();
    const charterBrief = policyLine && policyLine.length <= 100
      ? policyLine
      : "Web自评90%能力内自闭环，禁派提交/推送/备份/微调等小活；前端Web定稿、AGY按定稿1:1落地，重活派AGY并拥架构否决权";
    return `[AGY已联·th:${tid} ${charterBrief}；查路由调agy_workflow_status；切新窗必调agy_workflow_send(kind="web_rollover")传摘要]`;
  }

  function prependWebFirstTurnHeader(rawText, { thread, relayPolicy, alreadyBriefed = false } = {}) {
    const text = String(rawText || "");
    if (!text.trim() || alreadyBriefed) return { text, injected: false };
    if (/^\s*(\[AGY已联|\[已结对 AGY|\[双端分工\]|\[分工与路由\]|\[Antigravity 回执\])/.test(text)) {
      return { text, injected: false, alreadyHasHeader: true };
    }
    const header = buildWebFirstTurnHeader({ thread, relayPolicy });
    if (!header) return { text, injected: false };
    return { text: `${header}\n${text}`, injected: true, header };
  }

  mountWorkflowRelay();
  globalThis.mountWorkflowRelay = mountWorkflowRelay;
  globalThis.shouldAutoRelay = shouldAutoRelay;
  globalThis.isActiveSlot = isActiveSlot;
  globalThis.chooseThreadForPage = chooseThreadForPage;
  globalThis.buildWebFirstTurnHeader = buildWebFirstTurnHeader;
  globalThis.prependWebFirstTurnHeader = prependWebFirstTurnHeader;
  globalThis.shouldInjectWebBrief = shouldInjectWebBrief;
  globalThis.isSendButtonUsable = isSendButtonUsable;
  globalThis.sendButton = sendButton;
  globalThis.clickSend = clickSend;
  globalThis.stripComposerMentionPrefix = stripComposerMentionPrefix;
  globalThis.isSameComposerText = isSameComposerText;
  globalThis.getAutoRelayStatusReason = getAutoRelayStatusReason;
  globalThis.composerContainsText = composerContainsText;
  globalThis.visible = visible;
  globalThis.findComposer = findComposer;
  globalThis.insertComposer = insertComposer;
  globalThis.composerText = composerText;
  globalThis.ROLLOVER_INTENT_RE = ROLLOVER_INTENT_RE;
  globalThis.buildWebRolloverDirective = buildWebRolloverDirective;
  globalThis.isConcreteGeminiChatPath = isConcreteGeminiChatPath;
  globalThis.extractRolloverTokenFromHash = extractRolloverTokenFromHash;
  globalThis.LONG_CONTEXT_TURNS_THRESHOLD = LONG_CONTEXT_TURNS_THRESHOLD;
  globalThis.LONG_CONTEXT_CHARS_THRESHOLD = LONG_CONTEXT_CHARS_THRESHOLD;
  globalThis.LONG_CONTEXT_SNOOZE_TURNS = LONG_CONTEXT_SNOOZE_TURNS;
  globalThis.collectWebContextStats = collectWebContextStats;
  globalThis.estimateWebContextMetrics = estimateWebContextMetrics;
  globalThis.nextLongContextSnoozeTurns = nextLongContextSnoozeTurns;
  globalThis.isLongContextSnoozed = isLongContextSnoozed;
  globalThis.ROLLOVER_MIN_IDLE_MS = ROLLOVER_MIN_IDLE_MS;
  globalThis.shouldTriggerInTabRollover = shouldTriggerInTabRollover;
  globalThis.appendComposerText = appendComposerText;
  globalThis.findNewChatButton = findNewChatButton;
  globalThis.inspectGeminiIdle = inspectGeminiIdle;
  globalThis.createConnectionStability = () => {
    let connected = false;
    let disconnectStreak = 0;
    let lastHealthyAt = 0;
    return {
      step(nextConnected, now = Date.now()) {
        if (nextConnected) {
          disconnectStreak = 0;
          lastHealthyAt = now;
          connected = true;
        } else {
          disconnectStreak += 1;
          if (!(connected && disconnectStreak < 2 && now - lastHealthyAt < 12000)) {
            connected = false;
          }
        }
        return connected;
      },
      get connected() { return connected; },
      get disconnectStreak() { return disconnectStreak; },
    };
  };
}

export { };
