/**
 * Yoink Popup UI Controller.
 *
 * Uses `textContent` and DOM element builders exclusively (never `innerHTML`)
 * and routes all actions through the isolated BrowserAdapter runtime messaging.
 */

import { createChromeAdapter } from "../browser/adapter";
import type {
  AgentStatusSnapshot,
  HandoffOutcome,
  LocalHandoffRecord,
  PendingDecision,
} from "../core/state";
import type { InterceptionMode } from "../protocol/messages";
import type {
  DecidePendingResult,
  EnqueueManualResult,
  OpenDashboardResult,
  UiRequest,
  UiResponse,
  UiStateSnapshot,
} from "../protocol/ui-messages";

const adapter = createChromeAdapter();

const OUTCOME_LABELS: Record<HandoffOutcome, string> = {
  accepted: "SENT",
  fallback_browser: "FALLBACK",
  user_browser: "BROWSER",
  timeout_browser: "TIMEOUT",
  error: "ERROR",
};

const statusBadgeEl = document.getElementById("status-badge") as HTMLElement;
const statusLabelEl = document.getElementById("status-label") as HTMLElement;
const statusDetailEl = document.getElementById("status-detail") as HTMLElement;
const agentStatsEl = document.getElementById("agent-stats") as HTMLElement;
const modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>(".seg-btn"));

const pendingSectionEl = document.getElementById("pending-section") as HTMLElement;
const pendingCountEl = document.getElementById("pending-count") as HTMLElement;
const pendingListEl = document.getElementById("pending-list") as HTMLElement;

const quickAddForm = document.getElementById("quick-add-form") as HTMLFormElement;
const quickUrlInput = document.getElementById("quick-url-input") as HTMLInputElement;
const quickAddBtn = document.getElementById("quick-add-btn") as HTMLButtonElement;
const quickFeedbackEl = document.getElementById("quick-feedback") as HTMLElement;

const recentListEl = document.getElementById("recent-list") as HTMLElement;
const clearRecentBtn = document.getElementById("clear-recent-btn") as HTMLButtonElement;

const openDashboardBtn = document.getElementById("open-dashboard-btn") as HTMLButtonElement;
const refreshBtn = document.getElementById("refresh-btn") as HTMLButtonElement;
const optionsBtn = document.getElementById("options-btn") as HTMLButtonElement;

let countdownTimer: number | undefined;
let currentState: UiStateSnapshot | null = null;

async function sendUiRequest<T>(request: UiRequest): Promise<T> {
  const response = await adapter.runtime.sendMessage<UiResponse<T>>(request);
  if (!response || !response.ok) {
    throw new Error(response?.error ?? "Background service worker unavailable");
  }
  return response.data;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) {
    return "Unknown size";
  }
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

function extractHost(urlStr: string): string {
  try {
    return new URL(urlStr).hostname;
  } catch {
    return urlStr;
  }
}

function showFeedback(text: string, kind: "ok" | "err" | "info" = "info"): void {
  quickFeedbackEl.textContent = text;
  quickFeedbackEl.dataset.kind = kind;
  quickFeedbackEl.classList.remove("hidden");
}

function renderStatus(status: AgentStatusSnapshot | null): void {
  if (!status) {
    statusBadgeEl.dataset.state = "checking";
    statusLabelEl.textContent = "SYNC";
    statusDetailEl.textContent = "connecting...";
    agentStatsEl.textContent = "";
    return;
  }

  statusBadgeEl.dataset.state = status.connection;
  if (status.connection === "online") {
    statusLabelEl.textContent = "ONLINE";
    statusDetailEl.textContent = status.backendVersion
      ? `agent v${status.backendVersion}`
      : "agent connected";
    const active = status.activeDownloads;
    const queued = status.queuedDownloads;
    agentStatsEl.textContent =
      active > 0 || queued > 0 ? `${active} ACT · ${queued} Q` : "IDLE";
  } else if (status.connection === "host_only") {
    statusLabelEl.textContent = "HOST";
    statusDetailEl.textContent = "agent offline";
    agentStatsEl.textContent = "";
  } else {
    statusLabelEl.textContent = "OFFLINE";
    statusDetailEl.textContent = "browser fallback";
    agentStatsEl.textContent = "";
  }
}

function renderMode(mode: InterceptionMode): void {
  for (const btn of modeButtons) {
    const active = btn.dataset.mode === mode;
    btn.setAttribute("aria-checked", String(active));
  }
}

function renderPending(items: PendingDecision[]): void {
  pendingListEl.textContent = "";
  if (items.length === 0) {
    pendingSectionEl.classList.add("hidden");
    pendingCountEl.textContent = "0";
    if (countdownTimer !== undefined) {
      window.clearInterval(countdownTimer);
      countdownTimer = undefined;
    }
    return;
  }

  pendingSectionEl.classList.remove("hidden");
  pendingCountEl.textContent = String(items.length);

  for (const item of items) {
    const card = document.createElement("div");
    card.className = "pending-item";

    const title = document.createElement("div");
    title.className = "pending-title";
    title.textContent = item.filename ?? extractHost(item.displayUrl);

    const meta = document.createElement("div");
    meta.className = "pending-meta";
    const left = document.createElement("span");
    left.textContent = `${extractHost(item.displayUrl)} · ${formatBytes(item.totalBytes)}`;
    const right = document.createElement("span");
    right.className = "countdown";
    right.dataset.expiresAt = String(item.expiresAt);
    const remainingSec = Math.max(0, Math.ceil((item.expiresAt - Date.now()) / 1000));
    right.textContent = `${remainingSec}s`;
    meta.append(left, right);

    const actions = document.createElement("div");
    actions.className = "pending-actions";

    const ffBtn = document.createElement("button");
    ffBtn.type = "button";
    ffBtn.className = "btn btn-primary btn-sm flex-1";
    ffBtn.textContent = "Yoink";
    ffBtn.addEventListener("click", () => {
      void handlePendingDecision(item.downloadId, "yoink", ffBtn, brBtn);
    });

    const brBtn = document.createElement("button");
    brBtn.type = "button";
    brBtn.className = "btn btn-secondary btn-sm flex-1";
    brBtn.textContent = "Browser";
    brBtn.addEventListener("click", () => {
      void handlePendingDecision(item.downloadId, "browser", ffBtn, brBtn);
    });

    actions.append(ffBtn, brBtn);
    card.append(title, meta, actions);
    pendingListEl.append(card);
  }

  if (countdownTimer === undefined) {
    countdownTimer = window.setInterval(() => {
      const nodes = pendingListEl.querySelectorAll<HTMLElement>(".countdown");
      let anyExpired = false;
      for (const node of nodes) {
        const expiresAt = Number(node.dataset.expiresAt ?? "0");
        const sec = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
        node.textContent = `${sec}s`;
        if (sec === 0) {
          anyExpired = true;
        }
      }
      if (anyExpired) {
        void loadState();
      }
    }, 1000);
  }
}

function renderRecent(items: LocalHandoffRecord[]): void {
  recentListEl.textContent = "";
  const visible = items.slice(0, 5);
  if (visible.length === 0) {
    clearRecentBtn.classList.add("hidden");
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "NONE";
    recentListEl.append(empty);
    return;
  }

  clearRecentBtn.classList.remove("hidden");
  for (const item of visible) {
    const row = document.createElement("div");
    row.className = "recent-item";

    const info = document.createElement("div");
    info.className = "recent-info";

    const name = document.createElement("div");
    name.className = "recent-name";
    name.textContent = item.filename ?? extractHost(item.displayUrl);
    name.title = item.displayUrl;

    const sub = document.createElement("div");
    sub.className = "recent-sub";
    sub.textContent = `${extractHost(item.displayUrl)} · ${item.message}`;
    sub.title = item.message;

    info.append(name, sub);

    const pill = document.createElement("span");
    pill.className = "outcome-pill";
    pill.dataset.status = item.status;
    pill.textContent = OUTCOME_LABELS[item.status];

    row.append(info, pill);
    recentListEl.append(row);
  }
}

function applySnapshot(snapshot: UiStateSnapshot): void {
  currentState = snapshot;
  renderStatus(snapshot.status);
  renderMode(snapshot.settings.mode);
  renderPending(snapshot.pendingDecisions);
  renderRecent(snapshot.recentHandoffs);
}

async function loadState(): Promise<void> {
  try {
    const snapshot = await sendUiRequest<UiStateSnapshot>({ type: "GET_UI_STATE" });
    applySnapshot(snapshot);
  } catch (err) {
    statusBadgeEl.dataset.state = "offline";
    statusLabelEl.textContent = "Error";
    statusDetailEl.textContent = err instanceof Error ? err.message : "Could not load state";
  }
}

async function refreshStatus(): Promise<void> {
  refreshBtn.disabled = true;
  try {
    const status = await sendUiRequest<AgentStatusSnapshot>({ type: "REFRESH_STATUS" });
    renderStatus(status);
  } catch (err) {
    showFeedback(err instanceof Error ? err.message : "Refresh failed", "err");
  } finally {
    refreshBtn.disabled = false;
  }
}

async function handlePendingDecision(
  downloadId: number,
  decision: "yoink" | "browser",
  ffBtn: HTMLButtonElement,
  brBtn: HTMLButtonElement,
): Promise<void> {
  ffBtn.disabled = true;
  brBtn.disabled = true;
  try {
    const res = await sendUiRequest<DecidePendingResult>({
      type: "DECIDE_PENDING",
      downloadId,
      decision,
    });
    showFeedback(res.message, res.outcome === "accepted" ? "ok" : "info");
    await loadState();
  } catch (err) {
    showFeedback(err instanceof Error ? err.message : "Action failed", "err");
    await loadState();
  }
}

for (const btn of modeButtons) {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.mode as InterceptionMode | undefined;
    if (!mode || mode === currentState?.settings.mode) {
      return;
    }
    void (async () => {
      try {
        await sendUiRequest({ type: "UPDATE_SETTINGS", patch: { mode } });
        renderMode(mode);
        if (currentState) {
          currentState.settings.mode = mode;
        }
      } catch (err) {
        showFeedback(err instanceof Error ? err.message : "Could not update mode", "err");
      }
    })();
  });
}

quickAddForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const rawUrl = quickUrlInput.value.trim();
  if (!rawUrl) {
    showFeedback("Paste an http:// or https:// URL.", "err");
    return;
  }
  quickAddBtn.disabled = true;
  void (async () => {
    try {
      const res = await sendUiRequest<EnqueueManualResult>({
        type: "ENQUEUE_MANUAL_URL",
        url: rawUrl,
      });
      if (res.accepted) {
        quickUrlInput.value = "";
        showFeedback(res.message, "ok");
      } else {
        showFeedback(res.message, "err");
      }
      await loadState();
    } catch (err) {
      showFeedback(err instanceof Error ? err.message : "Failed to send URL", "err");
    } finally {
      quickAddBtn.disabled = false;
    }
  })();
});

clearRecentBtn.addEventListener("click", () => {
  void (async () => {
    try {
      await sendUiRequest({ type: "CLEAR_RECENT_HANDOFFS" });
      await loadState();
    } catch (err) {
      showFeedback(err instanceof Error ? err.message : "Could not clear list", "err");
    }
  })();
});

openDashboardBtn.addEventListener("click", () => {
  openDashboardBtn.disabled = true;
  void (async () => {
    try {
      const res = await sendUiRequest<OpenDashboardResult>({ type: "OPEN_DASHBOARD" });
      if (!res.ok) {
        showFeedback(res.message, "err");
      }
    } catch (err) {
      showFeedback(err instanceof Error ? err.message : "Could not open dashboard", "err");
    } finally {
      openDashboardBtn.disabled = false;
    }
  })();
});

refreshBtn.addEventListener("click", () => {
  void refreshStatus();
});

optionsBtn.addEventListener("click", () => {
  void sendUiRequest({ type: "OPEN_OPTIONS" }).catch(() => undefined);
});

void loadState().then(() => refreshStatus());
