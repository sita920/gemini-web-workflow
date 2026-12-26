/**
 * Antigravity MCP App · Gemini Web Workflow control panel
 *
 * SEP-1865 single-view app. Handlers are registered BEFORE connect() so the
 * host's one-shot tool-input / tool-result notifications are never missed.
 * All server interaction goes through App-Only tools (app_*) proxied by the
 * host via app.callServerTool().
 */
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

/* ------------------------------------------------------------------ types */

type Theme = "light" | "dark";
type Surface = "aux_pane" | "global";
type MessageKind = "chat" | "question" | "answer" | "diff" | "note" | string;
type DeliveryState = "pending" | "delivered" | "failed";

interface Settings {
  autoRelayEnabled: boolean;
  autoRelayMaxTurns: number;
  autoRelayCooldownSec: number;
  autoWakeAgyPane: boolean;
  defaultAgyModel: "pro" | "flash" | "flash_lite" | string;
  syncBridgeMemory: boolean;
  leaseTtlMinutes: number;
}

interface ThreadInfo {
  threadId: string;
  title?: string;
  displayName?: string;
  project: string;
  webChatPath: string;
  agyMode?: string;
  agyConversationId: string;
  status: string;
  roleAgreement: string;
  autoRelayCount: number;
  updatedAt: number | string;
}

interface PresenceWebTab {
  webChatPath: string;
  title?: string;
  lastSeenAt?: string | number;
  boundThreadId?: string | null;
  boundThreadTitle?: string | null;
}

interface PresenceAgySession {
  conversationId: string;
  title?: string;
  project?: string;
  runState?: string;
  updatedAt?: string | number;
  lastSeenAt?: string | number;
  boundThreadId?: string | null;
  boundThreadTitle?: string | null;
  focused?: boolean;
  hasWorkflowPanel?: boolean;
}

interface OpenAgyWindow {
  conversationId: string;
  title?: string;
  hasWorkflowPanel?: boolean;
  focused?: boolean;
}

interface PendingPair {
  pairId: string;
  side: "agy" | "web";
  agyConversationId?: string;
  webChatPath?: string;
  title?: string;
  project?: string;
  projectRoot?: string;
  createdAt?: string | number;
  expiresAt?: string | number;
}

interface LeaseInfo {
  leaseId: string;
  threadId: string;
  owner: "web" | "agy" | string;
  project: string;
  paths: string[];
  gitHead?: string;
  expiresAt: number | string;
}

interface MessageInfo {
  id: string;
  threadId: string;
  from: "web" | "agy" | string;
  to: string;
  kind: MessageKind;
  title: string;
  body: string;
  payload?: unknown;
  deliveryState: string;
  createdAt: number | string;
  needsReply?: boolean;
}

interface BridgeStatus {
  online: boolean;
  port?: number;
  origin?: string;
}

interface RoutingInfo {
  mode?: string;
  label?: string;
  hint?: string;
  reason?: string;
  recommendedAgyModel?: string;
  highContextWarning?: string | boolean;
  agy?: {
    usedPct?: number | null;
    rateLimited?: boolean;
    available?: boolean;
    runningCount?: number;
  };
  web?: {
    burn3h?: number;
    burn24h?: number;
    heavyBurn?: boolean;
  };
  updatedAt?: string;
}

interface Snapshot {
  ok: boolean;
  hubOnline: boolean;
  hubPort: number;
  settings: Settings;
  emergencyStopped: boolean;
  lsConnected: boolean;
  bridgeStatus: BridgeStatus;
  threads: ThreadInfo[];
  activeLeases: LeaseInfo[];
  recentMessages: MessageInfo[];
  currentConversationId: string | null;
  focusedConversationId?: string | null;
  panelConversationId?: string | null;
  cdpWindowCount?: number;
  openWindows?: OpenAgyWindow[];
  lastHookConversationId?: string | null;
  envConversationId?: string | null;
  view?: string;
  routing?: RoutingInfo;
  presence?: { webTabs?: PresenceWebTab[]; agySessions?: PresenceAgySession[] };
  pendingPairs?: PendingPair[];
  pendingRolloverThreadIds?: string[];
}

type ToolResult = {
  ok?: boolean;
  error?: string;
  status?: number;
  conflict?: boolean;
  conflictSide?: "agy" | "web" | string;
  existingThreadId?: string;
  existingThreadTitle?: string;
  deletedThreadId?: string;
  pair?: PendingPair;
  pendingPairs?: PendingPair[];
  settings?: Partial<Settings>;
  thread?: ThreadInfo & { id?: string };
} & Record<string, unknown>;

/* ---------------------------------------------------------------- helpers */

const DEFAULT_SETTINGS: Settings = {
  autoRelayEnabled: false,
  autoRelayMaxTurns: 6,
  autoRelayCooldownSec: 15,
  autoWakeAgyPane: true,
  defaultAgyModel: "pro",
  syncBridgeMemory: true,
  leaseTtlMinutes: 30,
};

const $ = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
};

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const esc = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
const clamp = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, n));
const text = (value: unknown): string => (typeof value === "string" ? value : value == null ? "" : String(value));

const toMillis = (value: unknown): number => {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string") {
    const numeric = Number(value);
    if (value.trim() !== "" && Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
};

const pad = (n: number): string => String(n).padStart(2, "0");
const fmtTime = (value: unknown): string => {
  const ms = toMillis(value);
  if (!ms) return "—";
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return `${sameDay ? "" : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} `}${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const fmtCountdown = (expiresAt: unknown): { label: string; expired: boolean } => {
  const ms = toMillis(expiresAt);
  if (!ms) return { label: "到期时间未知", expired: false };
  const diff = ms - Date.now();
  if (diff <= 0) return { label: "已过期", expired: true };
  const total = Math.floor(diff / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return { label: h > 0 ? `剩 ${h}h ${pad(m)}m` : `剩 ${m}m ${pad(s)}s`, expired: false };
};

const failMessage = (error: unknown): string => {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === "string" ? error : "操作失败，请重试";
};

let toastTimer = 0;
function toast(message: string, isError = false): void {
  const node = $("toast");
  node.textContent = message;
  node.classList.toggle("err", isError);
  node.classList.add("show");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => node.classList.remove("show"), 3200);
}

/* ------------------------------------------------------------------ state */

const state = {
  connected: false,
  connecting: true,
  preview: false,
  surface: "global" as Surface,
  surfaceHint: null as Surface | null,
  snapshot: null as Snapshot | null,
  selectedThreadId: "",
  lastActiveConvId: "",
  panelConversationId: "",
  hostContextConvId: "",
  selectedAgyConvId: "",
  userPickedAgyConv: false,
  detectedWindowConvId: "",
  windowIdentitySource: "" as "" | "explicit" | "cdp",
  lastFollowedWindowConvId: "",
  lastInteractAt: 0,
  showPairing: false,
  manageExpanded: false,
  showRename: false,
  showDelete: false,
  heroRename: false,
  heroDelete: false,
  pendingConflict: null as { message: string; retry: () => void } | null,
  settings: { ...DEFAULT_SETTINGS },
  emergencyStopped: false,
  emergencyBusy: false,
  busySettings: new Set<keyof Settings>(),
  attempted: new Set<string>(),
  failed: new Set<string>(),
  delivering: new Set<string>(),
  expanded: new Set<string>(),
  polling: false,
  pendingForceRefresh: false,
  autoRunning: false,
  lastUpdated: 0,
  lastSyncError: "",
};

const app = new App(
  { name: "gemini-web-workflow-panel", version: "1.0.0" },
  { availableDisplayModes: ["inline", "fullscreen"] },
  { autoResize: true, strict: false },
);

/* ------------------------------------------------------------ host bridge */

function hostCaps() {
  return app.getHostCapabilities();
}
function hostCtx(): Record<string, unknown> {
  return (app.getHostContext() ?? {}) as Record<string, unknown>;
}

const CONVERSATION_ID_KEYS = [
  "conversationId",
  "conversation_id",
  "cascadeId",
  "cascade_id",
  "activeConversationId",
  "sessionId",
  "session_id",
  "threadId",
];

function extractConversationIdFromObject(obj: unknown): string {
  if (!obj || typeof obj !== "object") return "";
  const record = obj as Record<string, unknown>;
  for (const key of CONVERSATION_ID_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const conversation = record.conversation;
  if (conversation && typeof conversation === "object") {
    const nested = conversation as Record<string, unknown>;
    for (const key of ["id", "conversationId", "conversation_id", "cascadeId", "cascade_id"]) {
      const value = nested[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  const activeConversation = record.activeConversation;
  if (activeConversation && typeof activeConversation === "object") {
    const nested = activeConversation as Record<string, unknown>;
    for (const key of ["id", "conversationId", "conversation_id"]) {
      const value = nested[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return "";
}

function hostConversationId(): string {
  return extractConversationIdFromObject(hostCtx()) || state.hostContextConvId;
}

function exactConversationId(): string {
  return text(hostConversationId() || state.panelConversationId || state.snapshot?.currentConversationId).trim();
}

function agyConversationTitle(id: string): string {
  const cid = text(id).trim();
  if (!cid) return "";
  const sessions = state.snapshot?.presence?.agySessions ?? [];
  const session = sessions.find((s) => text(s.conversationId).trim() === cid);
  const win = (state.snapshot?.openWindows ?? []).find((w) => text(w.conversationId).trim() === cid);
  const title = text(session?.title || win?.title || session?.project).trim();
  return title || cid.slice(0, 12);
}

function isPanelVisible(): boolean {
  if (typeof document === "undefined") return true;
  if (document.hidden || document.visibilityState === "hidden") return false;
  const root = document.documentElement || document.body;
  if (root && typeof root.getBoundingClientRect === "function") {
    const rect = root.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
  }
  return true;
}

/**
 * Keeps this panel glued to the Antigravity window it actually lives in.
 * Explicit host/panel context always takes precedence over global CDP probes.
 * Hidden or unfocused background panels never let another window's CDP probe
 * overwrite their locked identity (preventing cross-window auto-delivery).
 */
function syncWindowIdentity(snap: Snapshot): void {
  const explicit = text(
    hostConversationId() || state.panelConversationId || snap.currentConversationId || "",
  ).trim();
  const cdpId = text(snap.panelConversationId || snap.focusedConversationId || "").trim();
  let nextWinId = "";
  let nextSource: "" | "explicit" | "cdp" = "";
  if (explicit) {
    nextWinId = explicit;
    nextSource = "explicit";
  } else if (cdpId && isPanelVisible()) {
    const fresh = Date.now() - state.lastInteractAt < 5000;
    const focused = typeof document !== "undefined" && document.hasFocus();
    if (!state.detectedWindowConvId || focused || fresh) {
      nextWinId = cdpId;
      nextSource = "cdp";
    }
  }
  if (!nextWinId) return;
  if (nextWinId === state.lastFollowedWindowConvId) {
    if (!state.detectedWindowConvId) state.detectedWindowConvId = nextWinId;
    if (nextSource === "explicit" || !state.windowIdentitySource) state.windowIdentitySource = nextSource;
    return;
  }
  state.detectedWindowConvId = nextWinId;
  state.windowIdentitySource = nextSource;
  state.lastFollowedWindowConvId = nextWinId;
  state.userPickedAgyConv = false;
  state.selectedAgyConvId = nextWinId;
  state.lastActiveConvId = "";
  syncSelectedThread();
}

function verifiedAutoDeliveryConversationId(): string {
  if (state.userPickedAgyConv) return "";
  const explicit = exactConversationId();
  if (explicit) return explicit;
  if (state.windowIdentitySource !== "cdp" || !state.detectedWindowConvId) return "";
  const snap = state.snapshot;
  const openWindows = snap?.openWindows ?? [];
  if (openWindows.length > 0) {
    const match = openWindows.find((w) => text(w.conversationId).trim() === state.detectedWindowConvId);
    if (!match) return "";
  }
  const cdpPanelId = text(snap?.panelConversationId).trim();
  if (isPanelVisible()
    && cdpPanelId
    && Number(snap?.cdpWindowCount || 0) <= 1
    && cdpPanelId !== state.detectedWindowConvId) {
    return "";
  }
  return state.detectedWindowConvId;
}

function activeAgyConversationId(): string {
  const sessions = state.snapshot?.presence?.agySessions ?? [];
  const threads = state.snapshot?.threads ?? [];
  if (state.userPickedAgyConv && state.selectedAgyConvId) {
    const picked = state.selectedAgyConvId;
    const stillKnown = sessions.some((s) => text(s.conversationId) === picked)
      || threads.some((t) => text(t.agyConversationId) === picked);
    if (stillKnown || sessions.length === 0) return picked;
    state.userPickedAgyConv = false;
    state.selectedAgyConvId = "";
  }
  if (state.detectedWindowConvId) return state.detectedWindowConvId;
  const lastHook = text(state.snapshot?.lastHookConversationId).trim();
  if (lastHook && sessions.some((s) => text(s.conversationId) === lastHook)) return lastHook;
  const ordered = sessions
    .filter((s) => text(s.conversationId))
    .sort((a, b) => Math.max(toMillis(b.updatedAt), toMillis(b.lastSeenAt)) - Math.max(toMillis(a.updatedAt), toMillis(a.lastSeenAt)));
  const unbound = ordered.find((s) => !s.boundThreadId);
  return text(unbound?.conversationId)
    || text(ordered[0]?.conversationId)
    || text(sessions[0]?.conversationId)
    || lastHook;
}

function agyBindingSource(): "window" | "picked" | "hook" | "recent" | "none" {
  if (state.userPickedAgyConv && state.selectedAgyConvId) return "picked";
  if (state.detectedWindowConvId) return "window";
  if (text(state.snapshot?.lastHookConversationId).trim()) return "hook";
  if ((state.snapshot?.presence?.agySessions ?? []).some((s) => text(s.conversationId).trim())) return "recent";
  return "none";
}

function currentConversationId(): string {
  return activeAgyConversationId();
}

function displayNameOf(thread: ThreadInfo | null | undefined): string {
  if (!thread) return "";
  return text(thread.displayName || thread.title || thread.project || text(thread.threadId).slice(0, 8)) || "未命名链接";
}

function activePairs(): PendingPair[] {
  const now = Date.now();
  return (state.snapshot?.pendingPairs ?? []).filter((pair) => {
    const expires = toMillis(pair.expiresAt);
    return !expires || expires > now;
  });
}

function isConflictResult(result: ToolResult | null): boolean {
  return Boolean(result && result.conflict === true && Number(result.status) === 409);
}

function showConflict(message: string, retry: () => void): void {
  state.pendingConflict = { message, retry };
  state.lastSyncError = "";
  renderPairing();
}

function conflictMessage(result: ToolResult | null): string {
  const existing = text(result?.existingThreadTitle || (result?.thread as Record<string, unknown> | undefined)?.displayName);
  if (text(result?.conflictSide) === "agy") {
    return `所选 AGY 对话已连到「${existing || "其他链接"}」。请在上方「目标 AGY 对话」切换为其他未绑定对话，或点此强制改绑。`;
  }
  return existing
    ? `该 Gemini 网页已连到「${existing}」，确认改绑到当前选中的 AGY 对话吗？`
    : "该 Gemini 网页已连到其他链接，确认改绑到当前选中的 AGY 对话吗？";
}

function detectSurface(): Surface {
  if (state.surfaceHint) return state.surfaceHint;
  const ctx = hostCtx();
  const hints = [
    ctx.view,
    ctx.surface,
    ctx.pane,
    ctx.placement,
    (ctx as { layout?: unknown }).layout,
  ]
    .filter((v) => typeof v === "string")
    .join(" ")
    .toLowerCase();
  if (/aux|side[_ -]?panel|conversation|chat|thread/.test(hints)) return "aux_pane";
  if (/global|launcher|standalone|sidebar|main/.test(hints)) return "global";
  if (ctx.toolInfo) return "aux_pane";
  if (state.snapshot?.currentConversationId) return "aux_pane";
  return "global";
}

function applyHostTheme(ctx: Record<string, unknown>): void {
  const theme = ctx.theme;
  if (theme === "light" || theme === "dark") applyDocumentTheme(theme as Theme);
  const styles = ctx.styles as { variables?: Record<string, string> } | undefined;
  if (styles?.variables && typeof styles.variables === "object") {
    applyHostStyleVariables(styles.variables as never);
  }
}

async function callTool<T = ToolResult>(
  name: string,
  args: Record<string, unknown>,
  options: { quiet?: boolean } = {},
): Promise<T | null> {
  if (!state.connected) {
    if (!options.quiet) toast("未连接 Antigravity 宿主", true);
    return null;
  }
  if (!hostCaps()?.serverTools) {
    if (!options.quiet) toast("宿主未启用 serverTools 能力，无法调用 " + name, true);
    return null;
  }
  try {
    const result = await app.callServerTool({ name, arguments: args });
    const structured = result.structuredContent as ToolResult | undefined;
    if (structured?.conflict === true && Number(structured.status) === 409) {
      return structured as T;
    }
    if (result.isError) throw new Error(text(result.content?.[0]?.text) || `${name} 返回错误`);
    if (structured && structured.ok === false) {
      throw new Error(text(structured.error) || `${name} 执行失败`);
    }
    return (structured ?? null) as T | null;
  } catch (error) {
    if (!options.quiet) toast(failMessage(error), true);
    return null;
  }
}

/* ----------------------------------------------------------------- render */

function setPill(node: HTMLElement, tone: "on" | "off" | "muted", label: string, title?: string): void {
  node.classList.remove("on", "off", "muted");
  node.classList.add(tone);
  node.textContent = label;
  if (title) node.title = title;
}

function renderHeader(): void {
  const snap = state.snapshot;
  const hubOnline = !!snap?.hubOnline;
  const bridge = snap?.bridgeStatus;
  setPill(
    $("pill-hub"),
    hubOnline ? "on" : snap ? "off" : "muted",
    hubOnline ? (snap?.hubPort ? `Hub :${snap.hubPort}` : "Hub 在线") : snap ? "Hub 离线" : "Hub 检测中",
    hubOnline ? "本地 Hub 正在运行" : "Hub 未运行，自动接力不可用",
  );
  setPill(
    $("pill-bridge"),
    bridge?.online ? "on" : snap ? "off" : "muted",
    bridge?.online ? `Bridge :${bridge.port || "?"}` : snap ? "Bridge 离线" : "Bridge 检测中",
    bridge?.origin || "浏览器扩展 Bridge 连接状态",
  );
  setPill(
    $("pill-ls"),
    snap?.lsConnected ? "on" : snap ? "off" : "muted",
    snap?.lsConnected ? "LS 已连接" : snap ? "LS 断开" : "LS 检测中",
    "Language Server 连接状态",
  );
  const surfaceLabel = state.surface === "aux_pane" ? "AUX_PANE" : "GLOBAL";
  setPill($("pill-surface"), "muted", surfaceLabel, surfaceLabel === "GLOBAL" ? "全局视图：仅保留手动控制" : "侧边栏视图：可联通当前对话");
  renderRoutingBadge();

  const link = $<HTMLButtonElement>("btn-link");
  const unlinkAgy = $<HTMLButtonElement>("btn-unlink-agy");
  const canLink = state.connected && state.surface === "aux_pane" && !!hostCaps()?.serverTools;
  const thread = selectedThread();
  const currentId = activeAgyConversationId().trim();
  const boundToCurrent = Boolean(
    thread && currentId && isActiveSlot(thread) && text(thread.agyConversationId).trim() === currentId,
  );
  const boundToOther = Boolean(
    thread && isActiveSlot(thread) && thread.agyConversationId && currentId && text(thread.agyConversationId).trim() !== currentId,
  );
  link.hidden = !canLink;
  link.textContent = boundToCurrent ? "已联通本对话" : boundToOther ? "改绑到本对话" : "联通到本对话";
  link.disabled = !canLink || !snap?.hubOnline || !thread || boundToCurrent;
  link.title = !snap?.hubOnline
    ? "Hub 离线，无法联通"
    : !thread
      ? "请先选择线程"
      : boundToCurrent
        ? "该线程已绑定当前对话"
        : boundToOther
          ? "把该线程从另一对话改绑到当前对话"
          : "把当前对话绑定到选中线程";
  unlinkAgy.hidden = !(canLink && boundToCurrent);
  unlinkAgy.disabled = !canLink || !boundToCurrent;

  $("conn-state").textContent = state.connected ? "● 已连接宿主" : state.preview ? "○ 静态预览" : "○ 正在连接";
}

function renderRoutingBadge(): void {
  const node = $("pill-routing");
  const routing = state.snapshot?.routing;
  if (!routing) {
    node.className = "pill routing muted";
    node.textContent = state.snapshot ? "路由 —" : "路由检测中";
    node.title = "暂无路由信息（/api/state 未返回 routing）";
    return;
  }
  const label = routing.label || routing.mode || "未知";
  const pct = routing.agy?.usedPct;
  const agyText = typeof pct === "number" && Number.isFinite(pct) ? `AGY ${Math.round(pct)}%` : "AGY —";
  const warningText = typeof routing.highContextWarning === "string" ? routing.highContextWarning : "";
  const warn = Boolean(routing.highContextWarning);
  node.className = `pill routing ${warn ? "warn" : "on"}`;
  node.innerHTML = `<span class="route-label">${esc(label)}</span><span class="route-sep">·</span><span class="route-agy">${esc(agyText)}</span>${warn ? '<span class="route-warn">高上下文</span>' : ""}`;
  node.title = [
    `模式：${routing.mode || "—"}`,
    `标签：${label}`,
    `理由：${routing.reason || routing.hint || "—"}`,
    warningText ? `警告：${warningText}` : "",
    `推荐模型：${routing.recommendedAgyModel || "—"}`,
    `AGY 运行中：${routing.agy?.runningCount ?? 0}${routing.agy?.rateLimited ? " · 限流中" : ""}`,
  ].filter(Boolean).join("\n");
}

function renderEmergency(): void {
  const stopped = state.emergencyStopped;
  const bar = $("emergency-bar");
  bar.classList.toggle("stopped", stopped);
  $("emergency-title").textContent = stopped ? "已熔断 · 自动动作全部暂停" : "运行正常";
  $("emergency-note").textContent = stopped
    ? "自动接力、自动唤醒、消息投递均已暂停；可安全手动作业，恢复后继续。"
    : "自动接力就绪 · 熔断会立即暂停全部自动动作";
  const btn = $("btn-emergency");
  btn.textContent = stopped ? "恢复运行" : "一键熔断";
  btn.classList.toggle("btn-danger", !stopped);
  btn.classList.toggle("btn-ok", stopped);
  btn.setAttribute("aria-pressed", String(stopped));
  btn.disabled = !state.connected;
}

function syncSettingsUI(): void {
  const s = state.settings;
  const swRelay = $<HTMLInputElement>("sw-autorelay");
  const swWake = $<HTMLInputElement>("sw-wake");
  const swSync = $<HTMLInputElement>("sw-sync");
  const max = $<HTMLInputElement>("in-max");
  const cool = $<HTMLInputElement>("in-cool");
  const model = $<HTMLSelectElement>("sel-model");

  swRelay.checked = !!s.autoRelayEnabled;
  swWake.checked = !!s.autoWakeAgyPane;
  swSync.checked = !!s.syncBridgeMemory;
  if (document.activeElement !== max) max.value = String(s.autoRelayMaxTurns);
  if (document.activeElement !== cool) cool.value = String(s.autoRelayCooldownSec);
  if (document.activeElement !== model) model.value = s.defaultAgyModel || "pro";
  model.querySelectorAll("option").forEach((option) => {
    if (!["pro", "flash", "flash_lite"].includes(option.value)) option.remove();
  });

  $("auto-warn").hidden = !s.autoRelayEnabled;
  const sync = $("settings-sync");
  sync.textContent = state.busySettings.size ? "同步中…" : state.connected ? "已同步" : "预览";
  sync.classList.toggle("warn", state.busySettings.size > 0);

  const disabled = !state.connected;
  [swRelay, swWake, swSync, max, cool, model].forEach((node) => {
    node.disabled = disabled;
  });
}

function sortedThreads(): ThreadInfo[] {
  return [...(state.snapshot?.threads ?? [])].sort((a, b) => toMillis(b.updatedAt) - toMillis(a.updatedAt));
}

function isActiveSlot(thread: ThreadInfo | null | undefined): boolean {
  return String(thread?.status || "active").toLowerCase() !== "completed";
}

function selectedThread(): ThreadInfo | null {
  const threads = sortedThreads();
  const picked = state.selectedThreadId
    ? threads.find((t) => t.threadId === state.selectedThreadId)
    : null;
  if (picked) return picked;
  return linkedThread();
}

function linkedThread(): ThreadInfo | null {
  const cid = currentConversationId().trim();
  if (!cid) return null;
  return sortedThreads().find(
    (t) => isActiveSlot(t) && text(t.agyConversationId).trim() === cid,
  ) ?? null;
}

function syncSelectedThread(): void {
  const conv = activeAgyConversationId();
  const changed = conv !== state.lastActiveConvId;
  state.lastActiveConvId = conv;
  const threads = sortedThreads();
  const linked = linkedThread();
  const validSelected = Boolean(
    state.selectedThreadId && threads.some((t) => t.threadId === state.selectedThreadId),
  );
  if (changed) {
    state.selectedThreadId = linked?.threadId ?? "";
    state.showRename = false;
    state.showDelete = false;
    state.heroRename = false;
    state.heroDelete = false;
    state.pendingConflict = null;
    if (linked && text(linked.agyConversationId).trim() && text(linked.webChatPath).trim()) {
      state.showPairing = false;
    }
    return;
  }
  if (!validSelected) state.selectedThreadId = linked?.threadId ?? "";
}

function linkStatus(thread: ThreadInfo): string {
  if (!isActiveSlot(thread)) return "[已完成]";
  const web = Boolean(text(thread.webChatPath).trim());
  const agy = Boolean(text(thread.agyConversationId).trim());
  if (web && agy) return "🟢 双端已通";
  if (agy) return "🟡 仅连AGY";
  if (web) return "🟡 仅连网页";
  return "⚪ 空链接";
}

function renderThreads(): void {
  syncSelectedThread();
  const threads = sortedThreads();
  const currentId = currentConversationId().trim();
  const isBoundToCurrent = (t: ThreadInfo): boolean =>
    Boolean(currentId && isActiveSlot(t) && text(t.agyConversationId).trim() === currentId);
  $("thread-count").textContent = `${threads.length} 链接`;

  const select = $<HTMLSelectElement>("thread-select");
  const hasSelection = threads.some((t) => t.threadId === state.selectedThreadId);
  const options = threads.length
    ? `${hasSelection ? "" : `<option value="">选择链接查看…</option>`}${threads
        .map((t) => {
          const star = isBoundToCurrent(t) ? "★ " : "";
          const label = `${star}${displayNameOf(t)} · ${linkStatus(t)}`;
          return `<option value="${esc(t.threadId)}">${esc(label)}</option>`;
        })
        .join("")}`
    : `<option value="">暂无链接</option>`;
  const signature = options + `|${state.selectedThreadId}`;
  if (select.dataset.sig !== signature) {
    select.innerHTML = options;
    select.dataset.sig = signature;
  }
  select.value = state.selectedThreadId;
  select.disabled = !threads.length;

  const thread = selectedThread();
  const tile = $("thread-card");
  tile.hidden = !thread;
  const linked = Boolean(thread && isBoundToCurrent(thread));
  const linkedBadge = $("thread-linked");
  linkedBadge.hidden = !linked;
  linkedBadge.textContent = "已联通本对话";

  const renameForm = $<HTMLFormElement>("rename-form");
  renameForm.hidden = !state.showRename || !thread;
  if (thread && state.showRename) {
    const input = $<HTMLInputElement>("rename-input");
    if (document.activeElement !== input) input.value = displayNameOf(thread);
  }
  const deleteBar = $<HTMLElement>("delete-confirm");
  deleteBar.hidden = !state.showDelete || !thread;
  if (thread) $("delete-text").textContent = `确认删除链接「${displayNameOf(thread)}」及其消息记录？`;

  if (thread) {
    const webBound = Boolean(text(thread.webChatPath).trim());
    const agyBound = Boolean(text(thread.agyConversationId).trim());
    const activeSlot = isActiveSlot(thread);
    $("tc-project").textContent = displayNameOf(thread);
    $("tc-project").title = thread.project || displayNameOf(thread);
    $("tc-status").textContent = statusLabel(thread.status);
    $("tc-role").textContent = roleLabel(thread.roleAgreement);
    const webBadge = $("tc-web-badge");
    webBadge.textContent = webBound ? "已绑网页" : "未绑网页";
    webBadge.classList.toggle("ok", webBound);
    const agyBadge = $("tc-agy-badge");
    agyBadge.textContent = !activeSlot ? "已完成 · 历史" : linked ? "AGY已联本对话" : agyBound ? "AGY已联其他" : "待AGY联通";
    agyBadge.classList.toggle("ok", linked);
    agyBadge.classList.toggle("warn", Boolean(activeSlot && agyBound && !linked));
    const pathEl = $("tc-path");
    const path = text(thread.webChatPath) || "—";
    const canOpen = /^https?:\/\//i.test(path) && !!hostCaps()?.openLinks;
    pathEl.innerHTML = canOpen
      ? `<a href="#" data-open-link="${esc(path)}" title="在宿主中打开">${esc(path)}</a>`
      : esc(path);
    $("tc-conv").textContent = text(thread.agyConversationId) || "未绑定";
    $("tc-agreement").textContent = roleLabel(thread.roleAgreement);
    const maxTurns = Math.max(1, Number(state.settings.autoRelayMaxTurns) || 6);
    const count = Number(thread.autoRelayCount) || 0;
    $("tc-relay").textContent = `${count} / ${maxTurns} 轮`;
    const resetBtn = $<HTMLButtonElement>("btn-reset-relay");
    resetBtn.disabled = !state.connected || count <= 0;
    resetBtn.title = !state.connected ? "未连接宿主" : count <= 0 ? "当前线程尚无接力轮次" : "把该线程的自动接力轮数归零";
    $("tc-updated").textContent = fmtTime(thread.updatedAt);
    $<HTMLElement>("tc-progress").style.width = `${clamp((count / maxTurns) * 100, 0, 100)}%`;

    const toggleWeb = $<HTMLButtonElement>("btn-toggle-web-edit");
    toggleWeb.textContent = webBound ? "修改网页" : "绑定网页";
    const editInput = $<HTMLInputElement>("edit-web-path");
    if (document.activeElement !== editInput) editInput.value = text(thread.webChatPath);
    const saveWeb = $<HTMLButtonElement>("btn-save-web");
    saveWeb.disabled = !state.connected;
    const unlinkWeb = $<HTMLButtonElement>("btn-unlink-web");
    unlinkWeb.disabled = !state.connected || !webBound;
  }

  const quickHint = $("quick-target");
  quickHint.textContent = thread ? `→ ${thread.project || "未命名"} · ${text(thread.threadId).slice(0, 10)}` : "未选择线程";
  const noteBtn = $<HTMLButtonElement>("btn-send-note");
  noteBtn.disabled = !state.connected || !thread;
  noteBtn.title = !state.connected ? "未连接宿主" : !thread ? "请先选择线程" : "发送便签给 Web Gemini";
}

function renderAgyConvPicker(): void {
  const select = $<HTMLSelectElement>("agy-conv-select");
  const sessions = state.snapshot?.presence?.agySessions ?? [];
  const active = activeAgyConversationId();
  const windowId = state.detectedWindowConvId || exactConversationId();
  const lastHook = text(state.snapshot?.lastHookConversationId).trim();
  const source = agyBindingSource();
  const threads = state.snapshot?.threads ?? [];
  const options = sessions.map((session) => {
    const id = text(session.conversationId);
    const title = text(session.title || session.project || id.slice(0, 8)) || "AGY 对话";
    const boundThread = session.boundThreadId
      ? threads.find((t) => t.threadId === session.boundThreadId)
      : undefined;
    const occupied = Boolean(session.boundThreadId && (!boundThread || isActiveSlot(boundThread)));
    const status = occupied
      ? `🔒 已连「${text(session.boundThreadTitle) || "其他链接"}」`
      : "🟢 未绑定";
    const prefix = id === windowId ? "📍 当前窗口 · " : id === lastHook ? "⚡ 最近活跃 · " : "";
    return `<option value="${esc(id)}">${esc(`${prefix}${status} · ${title}`)}</option>`;
  });
  if (active && !sessions.some((s) => text(s.conversationId) === active)) {
    const prefix = active === windowId ? "📍 当前窗口 · " : active === lastHook ? "⚡ 最近活跃 · " : "";
    options.push(`<option value="${esc(active)}">${esc(`${prefix}🟡 当前对话 · ${agyConversationTitle(active) || active.slice(0, 12)}`)}</option>`);
  }
  const html = options.length
    ? options.join("")
    : `<option value="">暂无在线对话（在目标 AGY 窗口发一句消息后点刷新）</option>`;
  if (select.dataset.sig !== html) {
    select.innerHTML = html;
    select.dataset.sig = html;
  }
  select.value = active;
  select.disabled = !options.length;
  select.title = windowId
    ? `当前窗口：${agyConversationTitle(windowId)}（${windowId}）`
    : "尚未识别当前 Antigravity 窗口";
  const refreshBtn = $<HTMLButtonElement>("btn-refresh-convs");
  refreshBtn.disabled = !state.connected;

  const mode = $("agy-conv-mode");
  const modeLabel = source === "window"
    ? "已锁定当前窗口"
    : source === "picked"
      ? "手动指定"
      : source === "hook" || source === "recent"
        ? "跟随最近活跃"
        : "";
  mode.hidden = !modeLabel;
  mode.textContent = modeLabel;
  mode.classList.toggle("ok", source === "window");
  mode.classList.toggle("warn", source === "picked");
  const followBtn = $<HTMLButtonElement>("btn-follow-active");
  followBtn.hidden = !(state.userPickedAgyConv && !state.detectedWindowConvId);
  const followWindowBtn = $<HTMLButtonElement>("btn-follow-window");
  const showFollowWindow = Boolean(state.detectedWindowConvId && active !== state.detectedWindowConvId);
  followWindowBtn.hidden = !showFollowWindow;
  followWindowBtn.disabled = !state.connected;
  followWindowBtn.title = showFollowWindow
    ? `回到当前窗口：${agyConversationTitle(state.detectedWindowConvId)}`
    : "跟随当前 Antigravity 窗口";
}

function renderHero(): void {
  const linked = linkedThread();
  const hero = $("conn-hero");
  const drawer = $("conn-manage-drawer");
  if (!linked) {
    hero.hidden = true;
    drawer.hidden = true;
    return;
  }
  const hasWeb = Boolean(text(linked.webChatPath).trim());
  hero.hidden = false;
  hero.classList.toggle("partial", !hasWeb);
  $("hero-icon").textContent = hasWeb ? "🟢" : "🟡";
  $("hero-title").textContent = displayNameOf(linked);
  const bindingSource = agyBindingSource();
  const bindingMode = bindingSource === "window"
    ? "📍 本窗口"
    : bindingSource === "picked"
      ? "🎯 手动指定"
      : "⚡ 跟随最近活跃";
  const activeConv = activeAgyConversationId();
  const activeTitle = agyConversationTitle(activeConv);
  const rollingOver = Boolean(
    Array.isArray(state.snapshot?.pendingRolloverThreadIds)
    && state.snapshot.pendingRolloverThreadIds.includes(linked.id),
  );
  $("hero-sub").textContent = `${hasWeb ? "双端已通" : "待连网页"}${rollingOver ? " · 🔄 网页切窗中…" : ""} · ${bindingMode}${activeConv ? ` · ${activeTitle}` : ""}`;
  hero.title = `显示 AGY 对话：${activeTitle || "未识别"}${activeConv ? `（${activeConv}）` : ""} · ${bindingMode}`;
  const switchBtn = $<HTMLButtonElement>("btn-hero-switch");
  switchBtn.hidden = bindingSource === "window";
  switchBtn.title = `当前${bindingMode}，点击查看并切换 AGY 对话`;
  const rawPath = text(linked.webChatPath);
  let displayPath = rawPath || "未绑定网页";
  try {
    if (rawPath) displayPath = new URL(rawPath, "https://gemini.google.com").pathname;
  } catch {
    /* keep raw */
  }
  $("hero-path").textContent = displayPath;
  const manageBtn = $<HTMLButtonElement>("btn-manage-conn");
  $("manage-label").textContent = state.manageExpanded ? "收起管理 ▴" : "管理连接 ▾";
  manageBtn.setAttribute("aria-expanded", String(state.manageExpanded));
  const alertDot = $("manage-alert-dot");
  alertDot.hidden = !(activePairs().length > 0 || state.pendingConflict);
  drawer.hidden = !state.manageExpanded;
  const renameForm = $<HTMLElement>("hero-rename-form");
  renameForm.hidden = !state.heroRename;
  if (state.heroRename) {
    const input = $<HTMLInputElement>("hero-rename-input");
    if (document.activeElement !== input) input.value = displayNameOf(linked);
  }
  const deleteForm = $<HTMLElement>("hero-delete-form");
  deleteForm.hidden = !state.heroDelete;
  $("hero-delete-text").textContent = `删除「${displayNameOf(linked)}」及其消息记录？`;
}

function renderPairing(): void {
  const linked = linkedThread();
  const card = $("pair-card");
  const targetConvId = activeAgyConversationId();
  const targetTitle = agyConversationTitle(targetConvId);
  const pairTitle = $("pair-target-title");
  pairTitle.textContent = targetConvId ? `🎯 ${targetTitle || targetConvId.slice(0, 12)}` : "AGY 侧";
  pairTitle.title = targetConvId ? `当前目标窗口：${targetTitle} (${targetConvId})` : "尚未识别当前 AGY 窗口";
  const webPairs = activePairs().filter((p) => p.side === "web");
  const fullyLinked = Boolean(
    linked && isActiveSlot(linked) && text(linked.agyConversationId).trim() && text(linked.webChatPath).trim(),
  );
  card.hidden = fullyLinked && !state.showPairing && !webPairs.length && !state.pendingConflict;

  const banner = $("web-pending-banner");
  banner.hidden = webPairs.length === 0;
  banner.innerHTML = webPairs.map((pair) => {
    const title = String(pair.title || pair.project || pair.webChatPath || "网页");
    return `<span>⚡ 网页「${esc(title)}」正在等待配对</span><button class="btn btn-primary" type="button" data-web-accept="${esc(pair.pairId)}">一键接通</button>`;
  }).join("");

  const now = Date.now();
  const tabs = (state.snapshot?.presence?.webTabs ?? []).filter((tab) => {
    const seen = toMillis(tab.lastSeenAt);
    return !seen || now - seen < 20000;
  });
  $("live-tabs-count").textContent = String(tabs.length);
  $("live-tabs-hint").hidden = tabs.length > 0;
  const linkedId = linked?.threadId || "";
  const threads = state.snapshot?.threads ?? [];
  $("live-tabs-list").innerHTML = tabs.map((tab) => {
    const name = String(tab.title || tab.webChatPath || "Gemini 网页");
    const boundThread = tab.boundThreadId
      ? threads.find((t) => t.threadId === tab.boundThreadId)
      : undefined;
    const occupied = Boolean(tab.boundThreadId && (!boundThread || isActiveSlot(boundThread)));
    if (occupied && tab.boundThreadId === linkedId) {
      return `<div class="live-tab"><span class="live-title">${esc(name)}</span><span class="badge ok">🟢 已连本对话</span></div>`;
    }
    if (occupied) {
      return `<div class="live-tab"><span class="live-title">${esc(name)}</span><span class="badge">🔒 已连「${esc(tab.boundThreadTitle || "其他链接")}」</span><button class="btn btn-sm btn-ghost" type="button" data-tab-rebind="${esc(tab.webChatPath)}" data-tab-title="${esc(tab.title || "")}">改绑</button></div>`;
    }
    return `<div class="live-tab"><span class="live-title">${esc(name)}</span><button class="btn btn-sm btn-primary" type="button" data-tab-quick="${esc(tab.webChatPath)}" data-tab-title="${esc(tab.title || "")}">一键联通</button></div>`;
  }).join("");

  const agyPair = activePairs().find((p) => p.side === "agy");
  const beacon = $("pair-beacon");
  if (agyPair) {
    beacon.innerHTML = `<span>⚡ 等待 Gemini 网页端确认配对…</span><button class="btn btn-sm" type="button" data-pair-cancel="${esc(agyPair.pairId)}">取消配对</button>`;
  } else {
    beacon.innerHTML = `<button class="btn btn-sm btn-primary" type="button" data-pair-start="1">⚡ 发起配对（去网页点确认）</button>`;
  }

  const conflict = $("conflict-bar");
  if (state.pendingConflict) {
    conflict.hidden = false;
    conflict.innerHTML = `<span>${esc(state.pendingConflict.message)}</span><button class="btn btn-sm btn-danger" type="button" data-conflict-confirm="1">确认改绑</button><button class="btn btn-sm btn-ghost" type="button" data-conflict-cancel="1">取消</button>`;
  } else {
    conflict.hidden = true;
    conflict.innerHTML = "";
  }

  const foreign = $("foreign-banner");
  const selected = selectedThread();
  const exactId = state.detectedWindowConvId || exactConversationId();
  const currentId = currentConversationId().trim();
  const selectedConvId = text(selected?.agyConversationId).trim();
  const hasExplicitCurrentId = Boolean(exactId);
  const boundToCurrentSelection = Boolean(
    selected
    && isActiveSlot(selected)
    && ((exactId && selectedConvId === exactId)
      || (linked && selected.threadId === linked.threadId)
      || (!exactId && !linked && currentId && selectedConvId === currentId)),
  );
  const foreignLink = Boolean(
    selected
    && !boundToCurrentSelection
    && hasExplicitCurrentId
    && ((linked && selected.threadId !== linked.threadId)
      || (selectedConvId && selectedConvId !== exactId)),
  );
  foreign.hidden = !foreignLink;
  if (selected && foreignLink) {
    foreign.innerHTML = `<span>⚠️ 当前查看的是其他对话的链接「${esc(displayNameOf(selected))}」</span><button class="btn btn-sm" type="button" data-foreign-action="${linked ? "switch" : "relink"}">${linked ? "切回本对话" : "改绑到本对话"}</button>`;
  } else {
    foreign.innerHTML = "";
  }
}

function statusLabel(status: string): string {
  const key = text(status).toLowerCase();
  if (key === "completed") return "已完成";
  if (["active", "running", "working"].includes(key)) return "活跃";
  if (["idle", "paused", "waiting"].includes(key)) return key === "idle" ? "空闲" : "等待";
  if (["done", "closed", "archived"].includes(key)) return "已结束";
  if (["error", "failed"].includes(key)) return "异常";
  return status ? text(status) : "未知";
}

function roleLabel(role: string): string {
  const key = text(role).toLowerCase();
  if (["agreed", "aligned", "ok", "confirmed"].includes(key)) return "角色已对齐";
  if (["pending", "negotiating", "draft"].includes(key)) return "待确认";
  if (["conflict", "mismatch", "rejected"].includes(key)) return "存在冲突";
  return role ? text(role) : "未约定";
}

function deliveryOf(message: MessageInfo): DeliveryState {
  const key = text(message.deliveryState).toLowerCase();
  if (["delivered", "sent", "acked", "acknowledged", "read", "done"].includes(key)) return "delivered";
  if (["failed", "error", "rejected"].includes(key)) return "failed";
  return "pending";
}

function isPendingAgy(message: MessageInfo): boolean {
  return text(message.to).toLowerCase() === "agy" && deliveryOf(message) === "pending";
}

function isNoReply(message: MessageInfo): boolean {
  return message.needsReply === false || ["fyi", "ack", "progress", "closed"].includes(text(message.kind).toLowerCase());
}

function pendingForThread(thread: ThreadInfo): MessageInfo[] {
  return (state.snapshot?.recentMessages ?? []).filter(
    (m) => text(m.threadId) === thread.threadId && isPendingAgy(m),
  );
}

function kindLabel(kind: string): string {
  const key = text(kind).toLowerCase();
  const map: Record<string, string> = {
    chat: "对话",
    question: "提问",
    answer: "答复",
    diff: "变更",
    note: "便签",
    handoff: "交接",
  };
  return map[key] ?? (kind ? text(kind) : "消息");
}

function deliveryLabel(message: MessageInfo): { label: string; cls: DeliveryState | "sending" } {
  if (state.delivering.has(message.id)) return { label: "投递中…", cls: "pending" };
  if (state.failed.has(message.id)) return { label: "投递失败", cls: "failed" };
  if (state.attempted.has(message.id)) return { label: "已投递", cls: "delivered" };
  const d = deliveryOf(message);
  if (d === "delivered") return { label: "已送达", cls: "delivered" };
  if (d === "failed") return { label: "失败", cls: "failed" };
  return { label: "待投递", cls: "pending" };
}

function canDeliver(): { ok: boolean; reason: string } {
  if (!state.connected) return { ok: false, reason: "未连接宿主" };
  if (state.surface !== "aux_pane") return { ok: false, reason: "全局视图没有归属对话，请在 AUX_PANE 中投递" };
  if (!hostCaps()?.message) return { ok: false, reason: "宿主未授予 ui/message 能力" };
  if (!activeAgyConversationId()) return { ok: false, reason: "当前视图尚未绑定对话" };
  return { ok: true, reason: "" };
}

function messageCard(message: MessageInfo): string {
  const from = text(message.from).toLowerCase();
  const fromLabel = from === "web" ? "Web" : from === "agy" ? "AGY" : text(message.from) || "?";
  const pending = isPendingAgy(message);
  const noReply = isNoReply(message);
  const delivery = deliveryLabel(message);
  const deliverState = canDeliver();
  const expanded = state.expanded.has(message.id);
  const body = text(message.body);
  const long = body.length > 260 || body.split("\n").length > 4;
  const deliverDisabled = !deliverState.ok || state.delivering.has(message.id) || (state.attempted.has(message.id) && !state.failed.has(message.id));
  const deliverLabel = state.attempted.has(message.id) && !state.failed.has(message.id)
    ? "已投递"
    : state.failed.has(message.id)
      ? "重试投递"
      : "投递到当前对话";
  const payload = message.payload && typeof message.payload === "object" && Object.keys(message.payload as object).length
    ? `<div class="msg-payload"><code class="path">${esc(JSON.stringify(message.payload).slice(0, 180))}</code></div>`
    : "";
  return `<article class="msg from-${esc(from || "unknown")}${pending ? " pending" : ""}" data-id="${esc(message.id)}">
  <div class="msg-top">
    <span class="msg-badge">${esc(fromLabel)}</span>
    <span class="badge">${esc(kindLabel(message.kind))}</span>
    ${noReply ? `<span class="badge">无需回复</span>` : ""}
    <time datetime="${esc(new Date(toMillis(message.createdAt) || Date.now()).toISOString())}">${esc(fmtTime(message.createdAt))}</time>
  </div>
  <div class="msg-title">${esc(message.title || "(无标题)")}</div>
  <p class="msg-body${expanded ? " open" : ""}">${esc(body || "(空)")}</p>
  ${payload}
  <div class="msg-foot">
    <span class="state ${delivery.cls}">${esc(delivery.label)}</span>
    ${long ? `<button class="btn btn-sm btn-ghost" type="button" data-expand="${esc(message.id)}">${expanded ? "收起" : "展开"}</button>` : ""}
    ${pending ? `<button class="btn btn-sm ${deliverDisabled ? "btn-ghost" : "btn-primary"}" type="button" data-deliver="${esc(message.id)}" ${deliverDisabled ? "disabled" : ""} title="${esc(deliverState.reason || "通过宿主把消息投递到当前对话")}">${esc(deliverLabel)}</button>` : ""}
  </div>
</article>`;
}

function renderMessages(): void {
  const thread = selectedThread();
  const all = state.snapshot?.recentMessages ?? [];
  const messages = all
    .filter((m) => !thread || text(m.threadId) === thread.threadId)
    .sort((a, b) => toMillis(a.createdAt) - toMillis(b.createdAt))
    .slice(-40);
  const list = $("msg-list");
  const scrollTop = list.scrollTop;
  const atBottom = list.scrollHeight - list.clientHeight - list.scrollTop < 24;
  const html = messages.length
    ? messages.map(messageCard).join("")
    : `<div class="empty">${state.connected ? (thread ? "该线程暂无消息" : "暂无消息记录") : state.preview ? "静态预览：示例数据未加载" : "正在同步消息…"}</div>`;
  if (list.dataset.sig !== html) {
    list.innerHTML = html;
    list.dataset.sig = html;
    list.scrollTop = atBottom ? list.scrollHeight : scrollTop;
  }
  $("msg-count").textContent = `${messages.length} 条`;
  const pending = messages.filter(isPendingAgy).length;
  const badge = $("msg-pending");
  badge.hidden = pending === 0;
  badge.textContent = `${pending} 待投递`;
}

function renderLeases(): void {
  const leases = [...(state.snapshot?.activeLeases ?? [])].sort((a, b) => toMillis(a.expiresAt) - toMillis(b.expiresAt));
  $("lease-count").textContent = String(leases.length);
  const html = leases.length
    ? leases
        .map((lease) => {
          const owner = text(lease.owner).toLowerCase();
          const ownerLabel = owner === "agy" ? "AGY" : owner === "web" ? "Web" : text(lease.owner) || "?";
          const paths = (lease.paths ?? []).map((p) => `<span class="path" title="${esc(p)}">${esc(p)}</span>`).join("");
          const countdown = fmtCountdown(lease.expiresAt);
          return `<div class="lease" data-lease="${esc(lease.leaseId)}">
  <div class="lease-top">
    <span class="owner${owner === "agy" ? " agy" : ""}">${esc(ownerLabel)}</span>
    <span class="lease-project" title="${esc(lease.project)}">${esc(lease.project || "未命名项目")}</span>
    <span class="countdown${countdown.expired ? " expired" : ""}" data-expires="${esc(String(toMillis(lease.expiresAt)))}">${esc(countdown.label)}</span>
  </div>
  <div class="paths">${paths || `<span class="path">（无路径）</span>`}</div>
  <div class="lease-foot">
    <span title="租约 ID">${esc(text(lease.leaseId).slice(0, 16))}</span>
    <button class="btn btn-sm btn-ghost" type="button" data-release="${esc(lease.leaseId)}" ${state.connected ? "" : "disabled"}>释放</button>
  </div>
</div>`;
        })
        .join("")
    : `<div class="empty">${state.connected ? "当前没有活跃软租约" : "正在读取租约…"}</div>`;
  const list = $("lease-list");
  if (list.dataset.sig !== html) {
    list.innerHTML = html;
    list.dataset.sig = html;
  }
  tickCountdowns();
}

function tickCountdowns(): void {
  document.querySelectorAll<HTMLElement>(".countdown[data-expires]").forEach((node) => {
    const value = Number(node.dataset.expires);
    const countdown = fmtCountdown(value);
    node.textContent = countdown.label;
    node.classList.toggle("expired", countdown.expired);
  });
}

function renderBanner(): void {
  const banner = $("banner");
  const retry = $<HTMLButtonElement>("banner-retry");
  let message = "";
  if (state.preview) {
    message = state.lastSyncError
      ? `静态预览：${state.lastSyncError}`
      : "静态预览：未检测到 Antigravity 宿主，当前展示示例数据，操作按钮不可用。";
  } else if (!state.connected && !state.connecting) {
    message = "未连接到 Antigravity 宿主。请从 Antigravity 的 MCP App 面板重新打开。";
  } else if (state.connected && state.lastSyncError) {
    message = `快照同步失败：${state.lastSyncError}`;
  }
  banner.hidden = !message;
  $("banner-text").textContent = message;
  retry.hidden = !state.preview;
}

function renderAll(): void {
  renderEmergency();
  syncSettingsUI();
  renderAgyConvPicker();
  renderThreads();
  renderHero();
  renderPairing();
  renderHeader();
  renderMessages();
  renderLeases();
  renderBanner();
  $("last-updated").textContent = state.lastUpdated
    ? `快照 ${new Date(state.lastUpdated).toLocaleTimeString("zh-CN", { hour12: false })}`
    : state.preview
      ? "示例数据"
      : "尚未同步";
}

/* --------------------------------------------------------------- snapshot */

/**
 * Tolerates both the documented contract and early server builds that expose
 * `thread.id` / `lease.id` / `lsRegistration.conversationId`.
 */
function normalizeSnapshot(raw: unknown): Snapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  const rawSettings = (data.settings && typeof data.settings === "object" ? data.settings : {}) as Record<string, unknown>;
  const settings: Settings = { ...DEFAULT_SETTINGS, ...rawSettings } as Settings;
  const currentConversationId =
    text(
      hostConversationId()
      || state.panelConversationId
      || data.currentConversationId,
    ).trim() || null;

  const threads = (Array.isArray(data.threads) ? data.threads : [])
    .map((value) => {
      const thread = (value ?? {}) as Record<string, unknown>;
      return {
        threadId: text(thread.threadId || thread.id).trim(),
        title: text(thread.title),
        displayName: text(thread.displayName || thread.title || thread.project || text(thread.threadId || thread.id).slice(0, 8)),
        project: text(thread.project),
        webChatPath: text(thread.webChatPath),
        agyMode: text(thread.agyMode),
        agyConversationId: text(thread.agyConversationId),
        status: text(thread.status || "idle"),
        roleAgreement: text(thread.roleAgreement || ""),
        autoRelayCount: Number(thread.autoRelayCount) || 0,
        updatedAt: (thread.updatedAt ?? thread.createdAt ?? 0) as number | string,
      };
    })
    .filter((thread) => thread.threadId);

  const projectByThread = new Map(threads.map((thread) => [thread.threadId, thread.project]));
  const activeLeases = (Array.isArray(data.activeLeases) ? data.activeLeases : [])
    .map((value) => {
      const lease = (value ?? {}) as Record<string, unknown>;
      const threadId = text(lease.threadId);
      return {
        leaseId: text(lease.leaseId || lease.id).trim(),
        threadId,
        owner: text(lease.owner || "web"),
        project: text(lease.project || projectByThread.get(threadId) || ""),
        paths: Array.isArray(lease.paths) ? lease.paths.map((p) => text(p)) : [],
        gitHead: text(lease.gitHead),
        expiresAt: (lease.expiresAt ?? 0) as number | string,
      };
    })
    .filter((lease) => lease.leaseId);

  const recentMessages = (Array.isArray(data.recentMessages) ? data.recentMessages : [])
    .map((value) => {
      const message = (value ?? {}) as Record<string, unknown>;
      return {
        id: text(message.id || message.messageId).trim(),
        threadId: text(message.threadId),
        from: text(message.from || "web"),
        to: text(message.to || "agy"),
        kind: text(message.kind || "chat"),
        title: text(message.title),
        body: text(message.body ?? message.text),
        payload: message.payload,
        deliveryState: text(
          message.deliveryState || (message.ackAt ? "acknowledged" : message.deliveredAt ? "delivered" : "pending"),
        ),
        createdAt: (message.createdAt ?? message.at ?? 0) as number | string,
        needsReply: message.needsReply === undefined ? true : Boolean(message.needsReply),
      };
    })
    .filter((message) => message.id);

  const bridge = (data.bridgeStatus ?? {}) as Record<string, unknown>;
  return {
    ok: data.ok !== false,
    hubOnline: typeof data.hubOnline === "boolean" ? data.hubOnline : true,
    hubPort: Number(data.hubPort) || 0,
    settings,
    emergencyStopped: Boolean(data.emergencyStopped ?? rawSettings.emergencyStopped),
    lsConnected: Boolean(data.lsConnected),
    bridgeStatus: { online: Boolean(bridge.online), port: Number(bridge.port) || undefined, origin: text(bridge.origin) || undefined },
    threads,
    activeLeases,
    recentMessages,
    currentConversationId,
    view: typeof data.view === "string" ? data.view : undefined,
    routing: normalizeRouting(data.routing),
    presence: data.presence && typeof data.presence === "object"
      ? {
          webTabs: Array.isArray((data.presence as Record<string, unknown>).webTabs)
            ? ((data.presence as Record<string, unknown>).webTabs as PresenceWebTab[])
            : [],
          agySessions: Array.isArray((data.presence as Record<string, unknown>).agySessions)
            ? ((data.presence as Record<string, unknown>).agySessions as PresenceAgySession[])
            : [],
        }
      : { webTabs: [], agySessions: [] },
    pendingPairs: Array.isArray(data.pendingPairs) ? (data.pendingPairs as PendingPair[]) : [],
    pendingRolloverThreadIds: Array.isArray(data.pendingRolloverThreadIds)
      ? (data.pendingRolloverThreadIds as string[])
      : [],
    focusedConversationId: text(data.focusedConversationId).trim() || null,
    panelConversationId: text(data.panelConversationId).trim() || null,
    cdpWindowCount: Number(data.cdpWindowCount) || 0,
    openWindows: Array.isArray(data.openWindows)
      ? (data.openWindows as unknown[])
          .map((value) => {
            const win = (value ?? {}) as Record<string, unknown>;
            return {
              conversationId: text(win.conversationId).trim(),
              title: text(win.title),
              hasWorkflowPanel: Boolean(win.hasWorkflowPanel),
              focused: Boolean(win.focused),
            };
          })
          .filter((win) => win.conversationId)
      : [],
    lastHookConversationId: text(data.lastHookConversationId) || null,
    envConversationId: text(data.envConversationId) || null,
  };
}

function normalizeRouting(raw: unknown): RoutingInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const routing = raw as Record<string, unknown>;
  const agy = (routing.agy && typeof routing.agy === "object" ? routing.agy : {}) as Record<string, unknown>;
  const web = (routing.web && typeof routing.web === "object" ? routing.web : {}) as Record<string, unknown>;
  const pctRaw = agy.usedPct ?? routing.agyUsedPct;
  const pct = pctRaw === null || pctRaw === undefined || pctRaw === "" ? null : Number(pctRaw);
  const warningRaw = routing.highContextWarning ?? agy.highContextWarning;
  return {
    mode: text(routing.mode),
    label: text(routing.label),
    hint: text(routing.hint),
    reason: text(routing.reason || routing.hint),
    recommendedAgyModel: text(routing.recommendedAgyModel),
    highContextWarning: typeof warningRaw === "boolean" ? warningRaw : text(warningRaw),
    agy: {
      usedPct: pct !== null && Number.isFinite(pct) ? pct : null,
      rateLimited: Boolean(agy.rateLimited),
      available: Boolean(agy.available),
      runningCount: Number(agy.runningCount) || 0,
    },
    web: {
      burn3h: Number(web.burn3h) || 0,
      burn24h: Number(web.burn24h) || 0,
      heavyBurn: Boolean(web.heavyBurn),
    },
    updatedAt: text(routing.updatedAt),
  };
}

function applySnapshot(raw: unknown): void {
  const snapshot = normalizeSnapshot(raw);
  if (!snapshot) {
    state.lastSyncError = "快照格式无效";
    renderBanner();
    return;
  }
  state.snapshot = snapshot;
  const incoming: Settings = { ...DEFAULT_SETTINGS, ...(snapshot.settings ?? {}) };
  for (const key of state.busySettings) {
    (incoming as Record<string, unknown>)[key] = state.settings[key];
  }
  state.settings = incoming;
  if (!state.emergencyBusy) state.emergencyStopped = !!snapshot.emergencyStopped;
  state.lastUpdated = Date.now();
  state.lastSyncError = "";

  const view = text(snapshot.view).toLowerCase();
  if (/^(aux|aux_pane|side|conversation)/.test(view)) state.surfaceHint = "aux_pane";
  else if (/^(global|sidebar|standalone)/.test(view)) state.surfaceHint = "global";
  state.surface = detectSurface();
  syncWindowIdentity(snapshot);

  renderAll();
  void maybeAutoDeliver();
}

async function refresh(forceRefresh = false): Promise<void> {
  if (!state.connected) return;
  if (state.polling) {
    if (forceRefresh) state.pendingForceRefresh = true;
    return;
  }
  state.polling = true;
  $<HTMLButtonElement>("btn-refresh").disabled = true;
  try {
    if (!hostCaps()?.serverTools) throw new Error("宿主未启用 serverTools 能力");
    const exact = exactConversationId();
    const snapshotArgs: Record<string, unknown> = {};
    if (exact) snapshotArgs.agyConversationId = exact;
    if (forceRefresh) snapshotArgs.refreshConversations = true;
    const result = await app.callServerTool({ name: "app_get_snapshot", arguments: snapshotArgs });
    if (result.isError) throw new Error(text(result.content?.[0]?.text) || "app_get_snapshot 返回错误");
    const snapshot = result.structuredContent as Snapshot | undefined;
    if (!snapshot || typeof snapshot !== "object") throw new Error("宿主未返回快照数据");
    applySnapshot(snapshot);
  } catch (error) {
    state.lastSyncError = failMessage(error);
    renderBanner();
    if (forceRefresh) toast(`同步失败：${state.lastSyncError}`, true);
  } finally {
    state.polling = false;
    $<HTMLButtonElement>("btn-refresh").disabled = false;
    if (state.pendingForceRefresh) {
      state.pendingForceRefresh = false;
      void refresh(true);
    }
  }
}

/* ---------------------------------------------------------------- actions */

async function toggleEmergency(): Promise<void> {
  if (!state.connected) return toast("未连接宿主", true);
  const next = !state.emergencyStopped;
  state.emergencyBusy = true;
  state.emergencyStopped = next;
  renderEmergency();
  const result = await callTool<ToolResult>("app_toggle_emergency_stop", { stopped: next });
  state.emergencyBusy = false;
  if (!result) {
    state.emergencyStopped = !next;
    renderEmergency();
    return;
  }
  toast(next ? "已熔断：自动动作全部暂停" : "已恢复运行");
  await refresh(true);
}

async function patchSettings(patch: Partial<Settings>, keys: (keyof Settings)[]): Promise<void> {
  if (!state.connected) return toast("未连接宿主", true);
  const previous = { ...state.settings };
  Object.assign(state.settings, patch);
  keys.forEach((key) => state.busySettings.add(key));
  syncSettingsUI();
  const result = await callTool<ToolResult>("app_update_settings", patch);
  keys.forEach((key) => state.busySettings.delete(key));
  if (!result) {
    state.settings = previous;
    syncSettingsUI();
    await refresh(true);
    return;
  }
  if (result.settings) state.settings = { ...state.settings, ...result.settings };
  syncSettingsUI();
  toast("设置已更新");
  await refresh(true);
}

async function resetRelay(): Promise<void> {
  if (!state.connected) return toast("未连接宿主", true);
  const thread = selectedThread();
  if (!thread) return toast("请先选择线程", true);
  const result = await callTool<ToolResult>("app_reset_relay", { threadId: thread.threadId });
  if (result) {
    toast("已重置接力轮数");
    await refresh(true);
  }
}

function adoptThread(result: ToolResult | null): void {
  const id = text(result?.thread?.threadId || result?.thread?.id).trim();
  if (id) state.selectedThreadId = id;
}

function closeNewPairForm(): void {
  $<HTMLInputElement>("new-project").value = "";
  $<HTMLInputElement>("new-web-path").value = "";
  const details = $("new-pair-form").closest("details");
  if (details) details.open = false;
}

async function linkConversation(force = false): Promise<void> {
  if (!state.connected) return toast("未连接宿主", true);
  if (state.surface !== "aux_pane") return toast("全局视图没有归属对话", true);
  const thread = selectedThread();
  if (!thread) return toast("请先选择链接", true);
  const cid = currentConversationId();
  if (!cid) return toast("尚未取得当前 AGY 对话 ID", true);
  const result = await callTool<ToolResult>("app_link_current_conversation", {
    threadId: thread.threadId,
    webChatPath: thread.webChatPath,
    project: thread.project,
    agyConversationId: cid,
    strictConflict: true,
    force,
  });
  if (isConflictResult(result)) {
    showConflict(conflictMessage(result), () => void linkConversation(true));
    return;
  }
  if (result) {
    adoptThread(result);
    state.manageExpanded = false;
    state.showPairing = false;
    toast("已联通当前对话");
    await refresh(true);
  }
}

async function unlinkAgyThread(thread: ThreadInfo | null): Promise<void> {
  if (!state.connected) return toast("未连接宿主", true);
  if (!thread) return toast("请先选择链接", true);
  const result = await callTool<ToolResult>("app_unlink_thread", { threadId: thread.threadId, target: "agy" });
  if (result) {
    toast("已解绑本对话");
    await refresh(true);
  }
}

async function unlinkAgy(): Promise<void> {
  await unlinkAgyThread(selectedThread());
}

async function bindWebPath(force = false): Promise<void> {
  if (!state.connected) return toast("未连接宿主", true);
  const thread = selectedThread();
  if (!thread) return toast("请先选择链接", true);
  const input = $<HTMLInputElement>("edit-web-path");
  const webChatPath = input.value.trim();
  if (!webChatPath) return toast("请输入 Gemini 网页路径", true);
  const result = await callTool<ToolResult>("app_bind_web_chat", {
    threadId: thread.threadId,
    webChatPath,
    project: thread.project,
    strictConflict: true,
    force,
  });
  if (isConflictResult(result)) {
    showConflict(conflictMessage(result), () => void bindWebPath(true));
    return;
  }
  if (result) {
    adoptThread(result);
    $("web-edit-form").hidden = true;
    $<HTMLButtonElement>("btn-toggle-web-edit").setAttribute("aria-expanded", "false");
    toast("网页绑定已保存");
    await refresh(true);
  }
}

async function unlinkWeb(): Promise<void> {
  if (!state.connected) return toast("未连接宿主", true);
  const thread = selectedThread();
  if (!thread) return toast("请先选择链接", true);
  const result = await callTool<ToolResult>("app_unlink_thread", { threadId: thread.threadId, target: "web" });
  if (result) {
    toast("已解绑网页");
    await refresh(true);
  }
}

async function createPair(force = false): Promise<void> {
  if (!state.connected) return toast("未连接宿主", true);
  const project = $<HTMLInputElement>("new-project").value.trim();
  const webChatPath = $<HTMLInputElement>("new-web-path").value.trim();
  const cid = currentConversationId();
  let result: ToolResult | null = null;
  if (state.surface === "aux_pane" && cid) {
    if (!project) return toast("请输入项目名", true);
    result = await callTool<ToolResult>("app_link_current_conversation", {
      project,
      webChatPath: webChatPath || undefined,
      agyConversationId: cid,
      createNew: true,
      strictConflict: true,
      force,
    });
  } else {
    if (!webChatPath) return toast("GLOBAL 视图需填写 Gemini 网页路径", true);
    result = await callTool<ToolResult>("app_bind_web_chat", {
      project: project || undefined,
      webChatPath,
      createNew: true,
      strictConflict: true,
      force,
    });
  }
  if (isConflictResult(result)) {
    showConflict(conflictMessage(result), () => void createPair(true));
    return;
  }
  if (result) {
    adoptThread(result);
    state.manageExpanded = false;
    state.showPairing = false;
    closeNewPairForm();
    toast("已创建配对");
    await refresh(true);
  }
}

async function pairStart(force = false): Promise<void> {
  const cid = currentConversationId();
  if (!cid) return toast("当前未取得 AGY 对话 ID", true);
  const linked = linkedThread();
  const result = await callTool<ToolResult>("app_pair_start", {
    agyConversationId: cid,
    title: linked ? displayNameOf(linked) : undefined,
    project: linked?.project,
    force,
  });
  if (isConflictResult(result)) {
    showConflict(conflictMessage(result), () => void pairStart(true));
    return;
  }
  if (result) {
    state.showPairing = true;
    toast("已发起配对，请到 Gemini 网页确认");
    await refresh(true);
  }
}

async function pairAccept(pairId: string, force = false): Promise<void> {
  if (!pairId) return;
  const cid = currentConversationId();
  const result = await callTool<ToolResult>("app_pair_accept", {
    pairId,
    agyConversationId: cid,
    title: linkedThread() ? displayNameOf(linkedThread()) : undefined,
    force,
  });
  if (isConflictResult(result)) {
    showConflict(conflictMessage(result), () => void pairAccept(pairId, true));
    return;
  }
  if (result) {
    adoptThread(result);
    state.manageExpanded = false;
    state.showPairing = false;
    toast("配对已接通");
    await refresh(true);
  }
}

async function pairCancel(pairId?: string): Promise<void> {
  const cid = currentConversationId();
  const result = await callTool<ToolResult>("app_pair_cancel", {
    ...(pairId ? { pairId } : {}),
    ...(cid ? { agyConversationId: cid } : {}),
  });
  if (result) {
    toast("已取消配对");
    await refresh(true);
  }
}

async function pairQuick(webChatPath: string, title: string, force = false): Promise<void> {
  const cid = currentConversationId();
  if (!cid) return toast("当前未取得 AGY 对话 ID", true);
  if (!webChatPath) return toast("该网页尚未上报路径", true);
  const result = await callTool<ToolResult>("app_pair_quick", {
    agyConversationId: cid,
    webChatPath,
    title: title || undefined,
    force,
  });
  if (isConflictResult(result)) {
    showConflict(conflictMessage(result), () => void pairQuick(webChatPath, title, true));
    return;
  }
  if (result) {
    adoptThread(result);
    state.manageExpanded = false;
    state.showPairing = false;
    toast("已接通网页");
    await refresh(true);
  }
}

function confirmRebindTab(webChatPath: string, title: string): void {
  showConflict(`该网页已连其他链接，确认改绑到本对话？`, () => void pairQuick(webChatPath, title, true));
}

async function renameThread(thread: ThreadInfo | null, title: string): Promise<void> {
  if (!state.connected) return toast("未连接宿主", true);
  if (!thread || !title.trim()) return toast("请输入新的链接名称", true);
  const result = await callTool<ToolResult>("app_rename_thread", { threadId: thread.threadId, title: title.trim() });
  if (result) {
    state.showRename = false;
    state.heroRename = false;
    toast("链接名称已更新");
    await refresh(true);
  }
}

async function deleteThread(thread: ThreadInfo | null): Promise<void> {
  if (!state.connected) return toast("未连接宿主", true);
  if (!thread) return toast("请先选择链接", true);
  const result = await callTool<ToolResult>("app_delete_thread", { threadId: thread.threadId });
  if (result) {
    state.showDelete = false;
    state.heroDelete = false;
    if (state.selectedThreadId === thread.threadId) state.selectedThreadId = "";
    toast("链接已删除");
    await refresh(true);
  }
}

async function releaseLease(leaseId: string): Promise<void> {
  if (!leaseId) return;
  let result = await callTool<ToolResult>("app_release_lease", { leaseId }, { quiet: true });
  if (!result) result = await callTool<ToolResult>("app_release_lease", { ids: [leaseId] });
  if (result) {
    toast("租约已释放");
    await refresh(true);
  }
}

async function sendQuickNote(): Promise<void> {
  if (!state.connected) return toast("未连接宿主", true);
  const thread = selectedThread();
  if (!thread) return toast("请先选择线程", true);
  const input = $<HTMLTextAreaElement>("quick-input");
  const body = input.value.trim();
  if (!body) return toast("请先输入内容", true);
  const kind = ($<HTMLSelectElement>("quick-kind").value === "question" ? "question" : "chat") as "chat" | "question";
  const button = $<HTMLButtonElement>("btn-send-note");
  button.disabled = true;
  let result = await callTool<ToolResult>(
    "app_send_quick_note",
    { threadId: thread.threadId, body, kind },
    { quiet: true },
  );
  if (!result) {
    result = await callTool<ToolResult>("app_send_quick_note", {
      threadId: thread.threadId,
      body,
      title: kind === "question" ? "提问" : "便签",
    });
  }
  button.disabled = false;
  if (result) {
    input.value = "";
    toast("已发送到 Web Gemini");
    await refresh(true);
  }
}

/* ---------------------------------------------------- AGY message delivery */

function formatPrompt(message: MessageInfo, thread: ThreadInfo | null): string {
  const rawBody = text(message.body).trim();
  const body = rawBody.length > 2400
    ? `${rawBody.slice(0, 2400)}\n…[正文已截断，请调用 workflow_get_inbox 读取完整原文]`
    : rawBody;
  const lines = [
    "【Web Gemini → AGY 接力】",
    `项目: ${thread?.project || "未知"}`,
    `线程: ${message.threadId}`,
    `类型: ${kindLabel(message.kind)}`,
    `标题: ${message.title || "(无标题)"}`,
    "",
    body,
  ];
  if (message.payload && typeof message.payload === "object") {
    try {
      lines.push("", "payload:", JSON.stringify(message.payload, null, 2).slice(0, 400));
    } catch {
      /* ignore cyclic payloads */
    }
  }
  lines.push("", "请以此为交接上下文继续执行，并在完成后回传结果。");
  return lines.join("\n");
}

async function deliver(
  message: MessageInfo,
  thread: ThreadInfo | null,
  options: { auto?: boolean } = {},
): Promise<boolean> {
  if (!state.connected) {
    if (!options.auto) toast("未连接宿主", true);
    return false;
  }
  const gate = canDeliver();
  if (!gate.ok) {
    if (!options.auto) toast(gate.reason, true);
    return false;
  }
  const targetConvId = text(thread?.agyConversationId).trim();
  const ownConvId = options.auto
    ? verifiedAutoDeliveryConversationId()
    : (exactConversationId() || (state.windowIdentitySource ? state.detectedWindowConvId : ""));
  if (options.auto) {
    if (!ownConvId || !targetConvId || ownConvId !== targetConvId) return false;
  } else if (targetConvId && ownConvId && targetConvId !== ownConvId) {
    toast("该消息属于其他 AGY 窗口，请切换到对应窗口后再投递", true);
    return false;
  }
  if (state.attempted.has(message.id)) {
    if (!options.auto) toast("该消息已投递，已阻止重复发送");
    return false;
  }
  if (state.delivering.has(message.id)) return false;
  if (state.failed.has(message.id)) state.failed.delete(message.id);

  state.delivering.add(message.id);
  renderMessages();
  try {
    const result = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: formatPrompt(message, thread) }],
    });
    if (result?.isError) throw new Error("宿主拒绝投递该消息");
    state.attempted.add(message.id);
    const ackArgs: Record<string, unknown> = { messageIds: [message.id] };
    if (ownConvId) ackArgs.agyConversationId = ownConvId;
    const ack = await callTool<ToolResult>("app_ack_agy_message", ackArgs, { quiet: true });
    if (ack && ack.ok !== false && !isConflictResult(ack)) {
      if (message) message.deliveryState = "delivered";
      toast("已投递到当前对话");
    } else if (isConflictResult(ack)) {
      toast("目标窗口不匹配，回执未签收", true);
    } else {
      toast("已投递，但回执同步失败，稍后自动重试", true);
    }
    return true;
  } catch (error) {
    state.failed.add(message.id);
    toast(`投递失败：${failMessage(error)}`, true);
    return false;
  } finally {
    state.delivering.delete(message.id);
    renderMessages();
    syncQuickButtons();
  }
}

function syncQuickButtons(): void {
  const thread = selectedThread();
  $<HTMLButtonElement>("btn-send-note").disabled = !state.connected || !thread;
}

async function maybeAutoDeliver(): Promise<void> {
  if (state.autoRunning || !state.connected || state.preview) return;
  if (state.surface !== "aux_pane") return;
  if (!state.settings.autoWakeAgyPane || state.emergencyStopped) return;
  if (!hostCaps()?.message) return;
  const ownConvId = verifiedAutoDeliveryConversationId();
  if (!ownConvId) return;
  const thread = linkedThread();
  if (!thread || text(thread.agyConversationId).trim() !== ownConvId) return;
  const pending = pendingForThread(thread).filter(
    (m) => !state.attempted.has(m.id) && !state.delivering.has(m.id) && !state.failed.has(m.id) && !isNoReply(m),
  );
  if (!pending.length) return;

  state.autoRunning = true;
  try {
    for (const message of pending.slice(0, 5)) {
      if (!state.settings.autoWakeAgyPane || state.emergencyStopped) break;
      if (verifiedAutoDeliveryConversationId() !== ownConvId) break;
      if (state.attempted.has(message.id) || state.delivering.has(message.id)) continue;
      const sent = await deliver(message, thread, { auto: true });
      if (!sent) break;
    }
  } finally {
    state.autoRunning = false;
  }
}

/* ---------------------------------------------------------------- wiring */

function bindEvents(): void {
  $("btn-refresh").addEventListener("click", () => void refresh(true));
  $("btn-emergency").addEventListener("click", () => void toggleEmergency());
  $("btn-link").addEventListener("click", () => void linkConversation());
  $("btn-unlink-agy").addEventListener("click", () => void unlinkAgy());
  $("btn-reset-relay").addEventListener("click", () => void resetRelay());

  $("btn-hero-rename").addEventListener("click", () => {
    state.heroRename = true;
    state.heroDelete = false;
    renderHero();
  });
  $("btn-hero-unlink").addEventListener("click", () => void unlinkAgyThread(linkedThread()));
  $("btn-hero-delete").addEventListener("click", () => {
    state.heroDelete = true;
    state.heroRename = false;
    renderHero();
  });
  $("btn-show-pair").addEventListener("click", () => {
    state.showPairing = true;
    renderPairing();
  });
  $("btn-show-pair-top").addEventListener("click", () => {
    state.userPickedAgyConv = false;
    state.selectedAgyConvId = "";
    state.showPairing = true;
    state.manageExpanded = true;
    renderAll();
    void refresh(true);
  });
  $("btn-manage-conn").addEventListener("click", () => {
    state.manageExpanded = !state.manageExpanded;
    renderHero();
  });
  $("btn-hero-switch").addEventListener("click", () => {
    state.userPickedAgyConv = false;
    state.selectedAgyConvId = "";
    state.showPairing = true;
    state.manageExpanded = true;
    renderAll();
    void refresh(true);
  });
  $("btn-follow-active").addEventListener("click", () => {
    state.userPickedAgyConv = false;
    state.selectedAgyConvId = "";
    state.lastActiveConvId = "";
    syncSelectedThread();
    renderAll();
    void refresh(true);
  });
  $("btn-follow-window").addEventListener("click", () => {
    const target = state.detectedWindowConvId;
    state.userPickedAgyConv = false;
    state.selectedAgyConvId = target;
    if (target) state.lastFollowedWindowConvId = target;
    state.lastActiveConvId = "";
    syncSelectedThread();
    renderAll();
    void refresh(true);
  });
  $("agy-conv-select").addEventListener("change", (event) => {
    const value = (event.target as HTMLSelectElement).value;
    state.selectedAgyConvId = value;
    state.userPickedAgyConv = value !== state.detectedWindowConvId;
    const linked = linkedThread();
    state.selectedThreadId = linked?.threadId ?? "";
    state.showPairing = !(linked && text(linked.webChatPath).trim());
    renderAll();
  });
  $("btn-refresh-convs").addEventListener("click", () => void refresh(true));
  $("btn-hero-rename-save").addEventListener("click", () =>
    void renameThread(linkedThread(), $<HTMLInputElement>("hero-rename-input").value));
  $("btn-hero-rename-cancel").addEventListener("click", () => {
    state.heroRename = false;
    renderHero();
  });
  $("btn-hero-delete-confirm").addEventListener("click", () => void deleteThread(linkedThread()));
  $("btn-hero-delete-cancel").addEventListener("click", () => {
    state.heroDelete = false;
    renderHero();
  });

  $("btn-rename-thread").addEventListener("click", () => {
    state.showRename = true;
    state.showDelete = false;
    renderThreads();
  });
  $("btn-rename-save").addEventListener("click", () =>
    void renameThread(selectedThread(), $<HTMLInputElement>("rename-input").value));
  $("btn-rename-cancel").addEventListener("click", () => {
    state.showRename = false;
    renderThreads();
  });
  $("btn-delete-thread").addEventListener("click", () => {
    state.showDelete = true;
    state.showRename = false;
    renderThreads();
  });
  $("btn-delete-confirm").addEventListener("click", () => void deleteThread(selectedThread()));
  $("btn-delete-cancel").addEventListener("click", () => {
    state.showDelete = false;
    renderThreads();
  });

  $("pair-card").addEventListener("click", (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-web-accept],[data-tab-quick],[data-tab-rebind],[data-pair-start],[data-pair-cancel],[data-conflict-confirm],[data-conflict-cancel]",
    );
    if (!target) return;
    const ds = target.dataset;
    if (ds.webAccept) void pairAccept(ds.webAccept);
    if (ds.tabQuick) void pairQuick(ds.tabQuick, ds.tabTitle || "");
    if (ds.tabRebind) confirmRebindTab(ds.tabRebind, ds.tabTitle || "");
    if (ds.pairStart) void pairStart();
    if (ds.pairCancel) void pairCancel(ds.pairCancel);
    if (ds.conflictConfirm) {
      const retry = state.pendingConflict?.retry;
      state.pendingConflict = null;
      renderPairing();
      if (retry) retry();
    }
    if (ds.conflictCancel) {
      state.pendingConflict = null;
      renderPairing();
    }
  });

  $("foreign-banner").addEventListener("click", (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-foreign-action]");
    if (!target) return;
    if (target.dataset.foreignAction === "switch") {
      const linked = linkedThread();
      if (linked) {
        state.selectedThreadId = linked.threadId;
        renderAll();
      }
    } else {
      void linkConversation();
    }
  });

  $("new-pair-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void createPair();
  });
  $("btn-toggle-web-edit").addEventListener("click", () => {
    const form = $<HTMLElement>("web-edit-form");
    form.hidden = !form.hidden;
    const thread = selectedThread();
    if (!form.hidden && thread) $<HTMLInputElement>("edit-web-path").value = text(thread.webChatPath);
    const toggle = $<HTMLButtonElement>("btn-toggle-web-edit");
    toggle.setAttribute("aria-expanded", String(!form.hidden));
    if (!form.hidden) $<HTMLInputElement>("edit-web-path").focus();
  });
  $("btn-save-web").addEventListener("click", () => void bindWebPath());
  $("btn-unlink-web").addEventListener("click", () => void unlinkWeb());
  $("banner-retry").addEventListener("click", () => window.location.reload());

  $("sw-autorelay").addEventListener("change", (event) => {
    const enabled = (event.target as HTMLInputElement).checked;
    void patchSettings({ autoRelayEnabled: enabled }, ["autoRelayEnabled"]);
  });
  $("sw-wake").addEventListener("change", (event) => {
    const enabled = (event.target as HTMLInputElement).checked;
    void patchSettings({ autoWakeAgyPane: enabled }, ["autoWakeAgyPane"]);
  });
  $("sw-sync").addEventListener("change", (event) => {
    const enabled = (event.target as HTMLInputElement).checked;
    void patchSettings({ syncBridgeMemory: enabled }, ["syncBridgeMemory"]);
  });
  $("sel-model").addEventListener("change", (event) => {
    const model = (event.target as HTMLSelectElement).value || "pro";
    void patchSettings({ defaultAgyModel: model }, ["defaultAgyModel"]);
  });

  const commitNumber = (input: HTMLInputElement, key: "autoRelayMaxTurns" | "autoRelayCooldownSec") => {
    const min = key === "autoRelayMaxTurns" ? 1 : 5;
    const max = key === "autoRelayMaxTurns" ? 20 : 120;
    const parsed = Number.parseInt(input.value, 10);
    if (!Number.isFinite(parsed)) {
      input.value = String(state.settings[key]);
      toast("请输入有效数字", true);
      return;
    }
    const next = clamp(parsed, min, max);
    input.value = String(next);
    if (next !== state.settings[key]) void patchSettings({ [key]: next }, [key]);
  };
  $<HTMLInputElement>("in-max").addEventListener("change", (event) =>
    commitNumber(event.target as HTMLInputElement, "autoRelayMaxTurns"),
  );
  $<HTMLInputElement>("in-cool").addEventListener("change", (event) =>
    commitNumber(event.target as HTMLInputElement, "autoRelayCooldownSec"),
  );

  $("thread-select").addEventListener("change", (event) => {
    state.selectedThreadId = (event.target as HTMLSelectElement).value;
    state.showRename = false;
    state.showDelete = false;
    renderThreads();
    renderHero();
    renderPairing();
    renderHeader();
    renderMessages();
  });

  $("btn-send-note").addEventListener("click", () => void sendQuickNote());
  $("quick-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void sendQuickNote();
    }
  });

  $("msg-list").addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const expandId = target.closest<HTMLElement>("[data-expand]")?.dataset.expand;
    if (expandId) {
      if (state.expanded.has(expandId)) state.expanded.delete(expandId);
      else state.expanded.add(expandId);
      renderMessages();
      return;
    }
    const deliverId = target.closest<HTMLElement>("[data-deliver]")?.dataset.deliver;
    if (deliverId && !(target as HTMLButtonElement).disabled) {
      const message = (state.snapshot?.recentMessages ?? []).find((m) => m.id === deliverId);
      if (message) void deliver(message, selectedThread());
    }
  });

  $("lease-list").addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-release]");
    if (button && !(button as HTMLButtonElement).disabled) void releaseLease(button.dataset.release || "");
  });

  $("tc-path").addEventListener("click", (event) => {
    const anchor = (event.target as HTMLElement).closest<HTMLElement>("[data-open-link]");
    if (!anchor) return;
    event.preventDefault();
    const url = anchor.dataset.openLink;
    if (url && hostCaps()?.openLinks) {
      app.openLink({ url }).catch((error) => toast(failMessage(error), true));
    }
  });

  let hostRecheckTimer = 0;
  const scheduleHostRecheck = () => {
    window.clearTimeout(hostRecheckTimer);
    hostRecheckTimer = window.setTimeout(() => {
      hostRecheckTimer = 0;
      if (!state.connected || document.hidden) return;
      const nextHostId = extractConversationIdFromObject(hostCtx());
      if (nextHostId && nextHostId !== state.hostContextConvId) {
        state.hostContextConvId = nextHostId;
        state.panelConversationId = "";
        state.userPickedAgyConv = false;
        state.selectedAgyConvId = "";
        state.pendingConflict = null;
        if (state.snapshot) syncWindowIdentity(state.snapshot);
        renderAll();
        void refresh(true);
      }
    }, 600);
  };
  window.addEventListener("focus", () => {
    state.lastInteractAt = Date.now();
    scheduleHostRecheck();
    void refresh(true);
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      state.lastInteractAt = Date.now();
      scheduleHostRecheck();
      void refresh(true);
    }
  });
  document.addEventListener("pointerdown", () => { state.lastInteractAt = Date.now(); }, { passive: true });
  document.addEventListener("keydown", () => { state.lastInteractAt = Date.now(); }, { passive: true });
  document.addEventListener("mouseenter", () => { state.lastInteractAt = Date.now(); }, { passive: true });
  window.setInterval(tickCountdowns, 1000);
}

/* ------------------------------------------------------------------- boot */

function initialTheme(): void {
  const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
  applyDocumentTheme(prefersDark ? "dark" : "light");
}

function enterPreview(reason?: string): void {
  state.preview = true;
  state.connecting = false;
  state.connected = false;
  if (reason) state.lastSyncError = reason;
  state.snapshot = demoSnapshot();
  state.settings = { ...state.snapshot.settings };
  state.emergencyStopped = false;
  state.surface = detectSurface();
  syncWindowIdentity(state.snapshot);
  state.lastUpdated = Date.now();
  $("btn-link").hidden = true;
  $("btn-unlink-agy").hidden = true;
  renderAll();
}

async function onConnected(): Promise<void> {
  if (state.connected) return;
  state.connected = true;
  state.connecting = false;
  state.preview = false;
  state.lastSyncError = "";
  state.lastInteractAt = Date.now();
  applyHostTheme(hostCtx());
  const initialHostId = extractConversationIdFromObject(hostCtx());
  if (initialHostId) state.hostContextConvId = initialHostId;
  state.surface = detectSurface();
  renderAll();
  await refresh(true);
  let hiddenTick = 0;
  window.setInterval(() => {
    hiddenTick += 1;
    if (!document.hidden || hiddenTick % 2 === 0) void refresh();
  }, 3000);
}

function registerHandlers(): void {
  app.ontoolinput = (params) => {
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const panelConversation = [args.agyConversationId, args.conversationId].find(
      (value) => typeof value === "string" && value.trim(),
    ) as string | undefined;
    if (panelConversation) {
      const nextPanelConversation = panelConversation.trim();
      if (nextPanelConversation && nextPanelConversation !== state.panelConversationId) {
        state.panelConversationId = nextPanelConversation;
        state.detectedWindowConvId = nextPanelConversation;
        state.windowIdentitySource = "explicit";
        state.lastFollowedWindowConvId = nextPanelConversation;
        state.userPickedAgyConv = false;
        state.selectedAgyConvId = nextPanelConversation;
        state.lastActiveConvId = "";
        state.pendingConflict = null;
        if (state.snapshot) syncSelectedThread();
      }
    }
    const view = [args.view, args.surface, args.pane].find((v) => typeof v === "string") as string | undefined;
    if (view) {
      const normalized = view.toLowerCase();
      if (/(global|sidebar|standalone)/.test(normalized)) state.surfaceHint = "global";
      if (/(aux|side|conversation|chat)/.test(normalized)) state.surfaceHint = "aux_pane";
    }
    if (typeof args.threadId === "string" && args.threadId) state.selectedThreadId = args.threadId;
    if (typeof args.project === "string" && args.project && !state.selectedThreadId) {
      const match = (state.snapshot?.threads ?? []).find((t) => t.project === args.project);
      if (match) state.selectedThreadId = match.threadId;
    }
    state.surface = detectSurface();
    renderAll();
  };

  app.ontoolresult = (params) => {
    if (params.isError) {
      toast(text(params.content?.[0]?.text) || "工具调用失败", true);
      return;
    }
    const structured = params.structuredContent as Snapshot | undefined;
    if (structured && typeof structured === "object" && (structured.threads || structured.hubOnline !== undefined)) {
      applySnapshot(structured as Snapshot);
      return;
    }
    const raw = text(params.content?.[0]?.text).trim();
    if (raw.startsWith("{")) {
      try {
        const parsed = JSON.parse(raw) as Snapshot;
        if (parsed && typeof parsed === "object" && (parsed.threads || parsed.hubOnline !== undefined)) applySnapshot(parsed);
      } catch {
        /* not a snapshot */
      }
    }
  };

  app.onhostcontextchanged = (params) => {
    const ctx = params as Record<string, unknown>;
    applyHostTheme(ctx);
    const view = [ctx.view, ctx.surface, ctx.pane, ctx.placement].find((v) => typeof v === "string") as string | undefined;
    if (view) {
      const normalized = view.toLowerCase();
      if (/(global|sidebar|standalone)/.test(normalized)) state.surfaceHint = "global";
      else if (/(aux|side|conversation|chat)/.test(normalized)) state.surfaceHint = "aux_pane";
    }
    const ctxId = extractConversationIdFromObject(ctx);
    const nextHostId = ctxId || extractConversationIdFromObject(hostCtx());
    const previousTracked = state.hostContextConvId;
    const previousDetected = state.detectedWindowConvId;
    const hostChanged = Boolean(nextHostId && nextHostId !== previousTracked);
    if (nextHostId) state.hostContextConvId = nextHostId;
    if (hostChanged) {
      state.panelConversationId = "";
      state.userPickedAgyConv = false;
      state.selectedAgyConvId = "";
      state.pendingConflict = null;
    }
    state.surface = detectSurface();
    if (state.snapshot) syncWindowIdentity(state.snapshot);
    const identityChanged = state.detectedWindowConvId !== previousDetected;
    renderAll();
    if (hostChanged || identityChanged) void refresh(true);
  };
}

function demoSnapshot(): Snapshot {
  const now = Date.now();
  return {
    ok: true,
    hubOnline: true,
    hubPort: 8787,
    settings: { ...DEFAULT_SETTINGS, autoWakeAgyPane: true },
    emergencyStopped: false,
    lsConnected: true,
    bridgeStatus: { online: true, port: 8790, origin: "chrome-extension://demo" },
    currentConversationId: "conv_demo_agy",
    view: "aux_pane",
    routing: {
      mode: "web_heavy",
      label: "Web主力",
      hint: "AGY额度紧张/限流：Web主力承接；已绑定AGY主脑不中途切模保缓存，新独立会话降档flash。",
      reason: "AGY额度紧张/限流：Web主力承接；已绑定AGY主脑不中途切模保缓存，新独立会话降档flash。",
      recommendedAgyModel: "flash",
      highContextWarning: "当前AGY窗口上下文已达82%，重型任务建议新开dedicated_session或先/compact",
      agy: { usedPct: 82, rateLimited: false, available: true, runningCount: 1 },
      web: { burn3h: 9, burn24h: 31, heavyBurn: false },
    },
    threads: [
      {
        threadId: "th_8f2c41",
        project: "gemini-web-workflow",
        webChatPath: "https://gemini.google.com/app/demo-thread",
        agyMode: "flash",
        agyConversationId: "conv_demo_agy",
        status: "active",
        roleAgreement: "agreed",
        autoRelayCount: 2,
        updatedAt: now - 60_000,
      },
      {
        threadId: "th_11ab90",
        project: "neon-hy-orchestrator",
        webChatPath: "https://gemini.google.com/app/older",
        agyMode: "pro",
        agyConversationId: "conv_old",
        status: "idle",
        roleAgreement: "pending",
        autoRelayCount: 6,
        updatedAt: now - 3_600_000,
      },
    ],
    activeLeases: [
      {
        leaseId: "lease_web_02",
        threadId: "th_8f2c41",
        owner: "web",
        project: "gemini-web-workflow",
        paths: ["server/mcp-server.mjs", "ui/panel.html"],
        gitHead: "9f2c41a",
        expiresAt: now + 125_000,
      },
    ],
    recentMessages: [
      {
        id: "msg_demo_1",
        threadId: "th_8f2c41",
        from: "web",
        to: "agy",
        kind: "handoff",
        title: "交接：完成控制面板 UI",
        body: "请按 SEP-1865 完成 ui/panel.html，内联脚本与样式，无外部依赖。\n验收：npm run build 产出单文件，大小 < 1 MiB。",
        payload: { files: ["ui/src/panel-app.ts", "ui/build.mjs"] },
        deliveryState: "pending",
        createdAt: now - 95_000,
      },
      {
        id: "msg_demo_2",
        threadId: "th_8f2c41",
        from: "agy",
        to: "web",
        kind: "answer",
        title: "已完成面板骨架",
        body: "四段式布局与状态栏已就绪，等待宿主联通后验证自动投递。",
        deliveryState: "delivered",
        createdAt: now - 30_000,
      },
    ],
  };
}

async function boot(): Promise<void> {
  state.lastInteractAt = Date.now();
  initialTheme();
  bindEvents();
  renderAll();

  if (window.parent === window) {
    enterPreview();
    return;
  }

  registerHandlers();

  const connection = app.connect();
  const timeout = new Promise<"timeout">((resolve) => window.setTimeout(() => resolve("timeout"), 4000));
  const settled = await Promise.race([
    connection.then(() => "ok" as const).catch(() => "error" as const),
    timeout,
  ]);

  if (settled === "ok") {
    await onConnected();
  } else if (settled === "error") {
    enterPreview("宿主握手失败");
  } else {
    enterPreview("宿主握手超时，仍在后台重试");
    connection.then(() => onConnected()).catch(() => undefined);
  }
}

void boot();
