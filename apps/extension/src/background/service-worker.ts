/**
 * Yoink MV3 Background Service Worker & Orchestration Controller.
 *
 * Key MV3 reliability choices:
 * - Primary interception hook: `downloads.onDeterminingFilename` (fires after
 *   MIME & suggested filename are known, before committing final file to disk).
 * - `downloads.onCreated` only caches metadata briefly (no double-interception).
 * - All transient state (`pendingDecisions`, `bypassIds`, `bypassUrls`,
 *   `handedOffIds`, `headerHints`, `recentHandoffs`, `lastStatus`) persists in
 *   `chrome.storage.session` so decisions survive ~30s worker terminations.
 * - `ask` mode pairs `chrome.alarms` with an optional in-session timeout and
 *   sweeps expired records on wake so paused downloads are never trapped.
 * - Never cancels or erases a browser download unless the Native Host returns
 *   strict confirmation (`ok: true` and `data.accepted === true`).
 * - Never extracts or forwards cookies or Authorization headers.
 */

import {
  createChromeAdapter,
  isChromeRuntimeAvailable,
  type BrowserAdapter,
  type BrowserDownloadItem,
  type BrowserHeadersReceivedDetails,
} from "../browser/adapter";
import {
  classifyDownload,
  extractSafeHeaderHints,
  isInterestingHeaderHint,
  normalizeUrlForBypass,
  sanitizeBasename,
} from "../core/classifier";
import { NativeClient } from "../core/native-client";
import {
  StateStore,
  type AgentStatusSnapshot,
  type PendingDecision,
} from "../core/state";
import {
  isValidHttpUrl,
  isValidLoopbackDashboardUrl,
  redactUrlForDisplay,
} from "../protocol/messages";
import {
  OPTIONAL_PASSIVE_PERMISSIONS,
  type DecidePendingResult,
  type EnqueueManualResult,
  type OpenDashboardResult,
  type PingDiagnosticResult,
  type UiRequest,
  type UiResponse,
  type UiStateSnapshot,
} from "../protocol/ui-messages";

export const CONTEXT_MENU_LINK_ID = "yoink-download-link";
export const CONTEXT_MENU_MEDIA_ID = "yoink-download-media";
export const PENDING_ALARM_PREFIX = "ff-pending-";
export const NOTIFICATION_PREFIX = "ff-ask-";

const BUTTON_DOWNLOAD_WITH_YOINK = 0;
const BUTTON_USE_BROWSER = 1;

export interface ControllerOptions {
  now?: () => number;
  generateRequestId?: () => string;
  nativeTimeoutMs?: number;
  enableInMemoryTimers?: boolean;
}

export interface ExtensionController {
  readonly state: StateStore;
  readonly nativeClient: NativeClient;
  initialize(): Promise<void>;
  sweepExpiredPending(): Promise<number>;
  refreshStatus(): Promise<AgentStatusSnapshot>;
  decidePending(
    downloadId: number,
    decision: "yoink" | "browser",
    reason?: "user" | "timeout",
  ): Promise<DecidePendingResult>;
  handleManualEnqueue(url: string, filename?: string | null): Promise<EnqueueManualResult>;
  handleOpenDashboard(): Promise<OpenDashboardResult>;
  syncPassiveWebRequestListener(): Promise<boolean>;
  dispose(): void;
}

function getEffectiveUrl(item: BrowserDownloadItem): string {
  const finalUrl = typeof item.finalUrl === "string" ? item.finalUrl.trim() : "";
  if (finalUrl.length > 0 && isValidHttpUrl(finalUrl)) {
    return finalUrl;
  }
  return typeof item.url === "string" ? item.url.trim() : "";
}

function getEffectiveTotalBytes(item: BrowserDownloadItem): number | null {
  if (typeof item.totalBytes === "number" && Number.isFinite(item.totalBytes) && item.totalBytes > 0) {
    return item.totalBytes;
  }
  if (typeof item.fileSize === "number" && Number.isFinite(item.fileSize) && item.fileSize > 0) {
    return item.fileSize;
  }
  return null;
}

function formatBytesCompact(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) {
    return "Unknown size";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  const rounded = value >= 100 || unitIdx === 0 ? Math.round(value) : Number(value.toFixed(1));
  return `${rounded} ${units[unitIdx]}`;
}

export function createExtensionController(
  adapter: BrowserAdapter,
  options: ControllerOptions = {},
): ExtensionController {
  const now = options.now ?? (() => Date.now());
  const enableInMemoryTimers = options.enableInMemoryTimers ?? true;
  const state = new StateStore(adapter, now);
  const nativeClient = new NativeClient(adapter, {
    timeoutMs: options.nativeTimeoutMs,
    generateRequestId: options.generateRequestId,
    now,
  });

  const pendingTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const activeHandlingIds = new Set<number>();
  let passiveListenerAttached = false;
  let disposed = false;

  const iconUrl = adapter.runtime.getURL("icons/icon-128.png");

  function clearPendingTimer(downloadId: number): void {
    const timer = pendingTimers.get(downloadId);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingTimers.delete(downloadId);
    }
  }

  function schedulePendingTimeout(downloadId: number, expiresAt: number): void {
    if (adapter.alarms) {
      void adapter.alarms
        .create(`${PENDING_ALARM_PREFIX}${downloadId}`, { when: expiresAt })
        .catch(() => undefined);
    }
    if (enableInMemoryTimers) {
      clearPendingTimer(downloadId);
      const delayMs = Math.max(0, expiresAt - now());
      const timer = setTimeout(() => {
        pendingTimers.delete(downloadId);
        if (!disposed) {
          void decidePending(downloadId, "browser", "timeout");
        }
      }, delayMs);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref: () => void }).unref();
      }
      pendingTimers.set(downloadId, timer);
    }
  }

  async function clearPendingAlarm(downloadId: number): Promise<void> {
    clearPendingTimer(downloadId);
    if (adapter.alarms) {
      await adapter.alarms.clear(`${PENDING_ALARM_PREFIX}${downloadId}`).catch(() => undefined);
    }
  }

  async function updateBadge(): Promise<void> {
    if (!adapter.action) {
      return;
    }
    const session = await state.getSession();
    const count = Object.keys(session.pendingDecisions).length;
    await adapter.action.setBadgeText(count > 0 ? String(count) : "").catch(() => undefined);
    if (count > 0) {
      await adapter.action.setBadgeBackgroundColor("#2563EB").catch(() => undefined);
    }
  }

  async function safeNotify(
    id: string,
    title: string,
    message: string,
    buttons?: Array<{ title: string }>,
  ): Promise<void> {
    await adapter.notifications
      .create(id, {
        type: "basic",
        iconUrl,
        title,
        message,
        buttons,
        priority: 1,
      })
      .catch(() => undefined);
  }

  async function setupContextMenus(): Promise<void> {
    await adapter.contextMenus.removeAll().catch(() => undefined);
    await adapter.contextMenus
      .create({
        id: CONTEXT_MENU_LINK_ID,
        title: "Download link with Yoink",
        contexts: ["link"],
      })
      .catch(() => undefined);
    await adapter.contextMenus
      .create({
        id: CONTEXT_MENU_MEDIA_ID,
        title: "Download media with Yoink",
        contexts: ["image", "video", "audio"],
      })
      .catch(() => undefined);
  }

  const onHeadersReceived = (details: BrowserHeadersReceivedDetails): void => {
    if (details.method && details.method.toUpperCase() !== "GET" && details.method.toUpperCase() !== "POST") {
      return;
    }
    const safeHint = extractSafeHeaderHints(details.responseHeaders);
    if (!safeHint || !isInterestingHeaderHint(safeHint)) {
      return;
    }
    void state.recordHeaderHint(details.url, safeHint).catch(() => undefined);
  };

  async function hasPassivePermission(): Promise<boolean> {
    if (!adapter.webRequest.isAvailable()) {
      return false;
    }
    return adapter.permissions
      .contains({
        permissions: [...OPTIONAL_PASSIVE_PERMISSIONS.permissions],
        origins: [...OPTIONAL_PASSIVE_PERMISSIONS.origins],
      })
      .catch(() => false);
  }

  async function syncPassiveWebRequestListener(): Promise<boolean> {
    const settings = await state.getSettings();
    const granted = await hasPassivePermission();
    const shouldAttach = settings.passiveHeaderDetection && granted && adapter.webRequest.isAvailable();

    if (shouldAttach && !passiveListenerAttached) {
      passiveListenerAttached = adapter.webRequest.addHeadersReceivedListener(
        onHeadersReceived,
        {
          urls: ["http://*/*", "https://*/*"],
          types: ["main_frame", "sub_frame"],
        },
      );
    } else if (!shouldAttach && passiveListenerAttached) {
      adapter.webRequest.removeHeadersReceivedListener(onHeadersReceived);
      passiveListenerAttached = false;
    }
    return passiveListenerAttached;
  }

  async function cancelAndEraseBrowserDownload(downloadId: number): Promise<void> {
    await adapter.downloads.cancel(downloadId).catch(() => undefined);
    await adapter.downloads.erase(downloadId).catch(() => undefined);
  }

  async function resumeBrowserDownloadSafely(downloadId: number): Promise<void> {
    await adapter.downloads.resume(downloadId).catch(() => undefined);
  }

  async function decidePending(
    downloadId: number,
    decision: "yoink" | "browser",
    reason: "user" | "timeout" = "user",
  ): Promise<DecidePendingResult> {
    const pending = await state.takePendingDecision(downloadId);
    if (!pending) {
      return { ok: false, outcome: "not_found", message: "Pending download already handled." };
    }

    await clearPendingAlarm(pending.downloadId);
    await adapter.notifications.clear(pending.notificationId).catch(() => undefined);
    await updateBadge();

    if (decision === "browser") {
      await state.addBypass(pending.downloadId, pending.url);
      if (pending.paused) {
        await resumeBrowserDownloadSafely(pending.downloadId);
      }
      const outcome = reason === "timeout" ? "timeout_browser" : "user_browser";
      const message =
        reason === "timeout"
          ? "Prompt timed out — resumed in browser."
          : "Kept in browser.";
      await state.appendHandoff({
        url: pending.url,
        filename: pending.filename,
        downloadId: null,
        status: outcome,
        message,
        source: "intercept",
      });
      return { ok: true, outcome, message };
    }

    const enqueueResult = await nativeClient.enqueueDownload({
      url: pending.url,
      filename: pending.filename,
      mimeType: pending.mimeType,
      referrer: pending.referrer,
      totalBytes: pending.totalBytes,
      contentDisposition: pending.contentDisposition,
    });

    if (enqueueResult.accepted) {
      await state.markHandedOff(pending.downloadId);
      await cancelAndEraseBrowserDownload(pending.downloadId);
      await state.appendHandoff({
        url: pending.url,
        filename: pending.filename,
        downloadId: enqueueResult.downloadId,
        status: "accepted",
        message: "Handed off to Yoink.",
        source: "intercept",
      });
      return {
        ok: true,
        outcome: "accepted",
        message: "Sent to Yoink.",
      };
    }

    // Clean fallback: Yoink offline or rejected — resume native browser download.
    await state.addBypass(pending.downloadId, pending.url);
    if (pending.paused) {
      await resumeBrowserDownloadSafely(pending.downloadId);
    }
    const fallbackMessage = `Yoink unavailable (${enqueueResult.error.code}) — continuing in browser.`;
    await state.appendHandoff({
      url: pending.url,
      filename: pending.filename,
      downloadId: null,
      status: "fallback_browser",
      message: fallbackMessage,
      source: "intercept",
    });
    await safeNotify(
      `ff-fallback-${pending.downloadId}`,
      "Continuing in Browser",
      enqueueResult.error.code === "HOST_UNAVAILABLE"
        ? "Yoink Native Host is unavailable. Download resumed in browser."
        : enqueueResult.error.code === "BACKEND_OFFLINE"
          ? "Yoink agent is offline. Download resumed in browser."
          : "Yoink rejected this download. Resumed in browser.",
    );
    return {
      ok: true,
      outcome: "fallback_browser",
      message: fallbackMessage,
    };
  }

  async function sweepExpiredPending(): Promise<number> {
    const expired = await state.takeExpiredPendingDecisions();
    if (expired.length === 0) {
      return 0;
    }
    for (const entry of expired) {
      await clearPendingAlarm(entry.downloadId);
      await adapter.notifications.clear(entry.notificationId).catch(() => undefined);
      await state.addBypass(entry.downloadId, entry.url);
      if (entry.paused) {
        await resumeBrowserDownloadSafely(entry.downloadId);
      }
      await state.appendHandoff({
        url: entry.url,
        filename: entry.filename,
        downloadId: null,
        status: "timeout_browser",
        message: "Prompt timed out — resumed in browser.",
        source: "intercept",
      });
    }
    await updateBadge();
    return expired.length;
  }

  async function handleDeterminingFilename(
    item: BrowserDownloadItem,
    suggest: () => void,
  ): Promise<void> {
    let suggestCalled = false;
    const callSuggestOnce = () => {
      if (!suggestCalled) {
        suggestCalled = true;
        try {
          suggest();
        } catch {
          // Download may already be cancelled/erased; ignore safely.
        }
      }
    };

    if (activeHandlingIds.has(item.id)) {
      callSuggestOnce();
      return;
    }
    activeHandlingIds.add(item.id);

    try {
      await sweepExpiredPending();

      if (item.state === "complete" || item.state === "interrupted") {
        callSuggestOnce();
        return;
      }

      const [settings, session] = await Promise.all([state.getSettings(), state.getSession()]);
      const effectiveUrl = getEffectiveUrl(item);
      const observed = session.observedDownloads[String(item.id)] ?? null;

      // Correlate optional passive header hint (never contains cookies or Authorization).
      const normalizedFinal = normalizeUrlForBypass(effectiveUrl);
      const normalizedInitial = normalizeUrlForBypass(item.url);
      const hint =
        (normalizedFinal ? session.headerHints[normalizedFinal] : undefined) ??
        (normalizedInitial ? session.headerHints[normalizedInitial] : undefined) ??
        null;

      const mimeType = item.mime || observed?.mimeType || hint?.contentType || null;
      const contentDisposition = hint?.contentDisposition ?? null;
      const totalBytes = getEffectiveTotalBytes(item) ?? observed?.totalBytes ?? hint?.contentLength ?? null;
      const referrer =
        (item.referrer && isValidHttpUrl(item.referrer) ? item.referrer : null) ??
        (observed?.referrer && isValidHttpUrl(observed.referrer) ? observed.referrer : null);

      const decision = classifyDownload(
        {
          downloadId: item.id,
          url: effectiveUrl || item.url,
          filename: item.filename || observed?.filename || null,
          mimeType,
          contentDisposition,
          totalBytes,
          byExtensionId: item.byExtensionId ?? observed?.byExtensionId ?? null,
          selfExtensionId: adapter.runtime.id,
        },
        {
          mode: settings.mode,
          minFileSizeBytes: settings.minFileSizeBytes,
          excludedDomains: settings.excludedDomains,
          enabledCategories: settings.enabledCategories,
        },
        {
          bypassIds: session.bypassIds,
          bypassUrls: session.bypassUrls,
          handedOffIds: session.handedOffIds,
        },
        now(),
      );

      if (!decision.shouldIntercept) {
        callSuggestOnce();
        return;
      }

      const filename =
        sanitizeBasename(item.filename ?? "") ?? decision.resolvedFilename ?? null;

      if (decision.action === "always") {
        const enqueueResult = await nativeClient.enqueueDownload({
          url: effectiveUrl || item.url,
          filename,
          mimeType,
          referrer,
          totalBytes,
          contentDisposition,
        });

        if (enqueueResult.accepted) {
          await state.markHandedOff(item.id);
          await cancelAndEraseBrowserDownload(item.id);
          await state.appendHandoff({
            url: effectiveUrl || item.url,
            filename,
            downloadId: enqueueResult.downloadId,
            status: "accepted",
            message: "Handed off to Yoink.",
            source: "intercept",
          });
          callSuggestOnce();
          return;
        }

        // Offline or rejected: let native browser download proceed untouched!
        await state.addBypass(item.id, effectiveUrl || item.url);
        await state.appendHandoff({
          url: effectiveUrl || item.url,
          filename,
          downloadId: null,
          status: "fallback_browser",
          message: `Yoink unavailable (${enqueueResult.error.code}) — kept in browser.`,
          source: "intercept",
        });
        callSuggestOnce();
        return;
      }

      // ASK MODE: Pause browser download, persist decision in session storage, notify user.
      let paused = false;
      try {
        await adapter.downloads.pause(item.id);
        paused = true;
      } catch {
        // Download may not be pausable (e.g. instant completion); let browser keep it.
        await state.appendHandoff({
          url: effectiveUrl || item.url,
          filename,
          downloadId: null,
          status: "fallback_browser",
          message: "Could not pause download for prompt — kept in browser.",
          source: "intercept",
        });
        callSuggestOnce();
        return;
      }

      const createdAt = now();
      const timeoutMs = settings.notificationTimeoutSeconds * 1000;
      const expiresAt = createdAt + timeoutMs;
      const notificationId = `${NOTIFICATION_PREFIX}${item.id}`;
      const pending: PendingDecision = {
        downloadId: item.id,
        url: effectiveUrl || item.url,
        displayUrl: redactUrlForDisplay(effectiveUrl || item.url),
        filename,
        mimeType,
        referrer,
        totalBytes,
        contentDisposition,
        notificationId,
        createdAt,
        expiresAt,
        paused,
      };

      await state.addPendingDecision(pending);
      schedulePendingTimeout(item.id, expiresAt);
      await updateBadge();

      const label = filename ?? decision.hostname;
      const sizeText = formatBytesCompact(totalBytes);
      await safeNotify(
        notificationId,
        "Download with Yoink?",
        `${label} (${sizeText}) from ${decision.hostname}`,
        [
          { title: "Download with Yoink" },
          { title: "Use Browser" },
        ],
      );

      // Release Chrome's filename determination callback while the item stays paused.
      callSuggestOnce();
    } finally {
      activeHandlingIds.delete(item.id);
      callSuggestOnce();
    }
  }

  async function handleContextMenuEnqueue(
    url: string,
    pageUrl?: string,
  ): Promise<void> {
    if (!isValidHttpUrl(url)) {
      await safeNotify(
        `ff-ctx-err-${now()}`,
        "Unsupported URL",
        "Yoink only accepts http:// and https:// download links.",
      );
      return;
    }

    let filename: string | null = null;
    try {
      const parsed = new URL(url);
      filename = sanitizeBasename(decodeURIComponent(parsed.pathname));
    } catch {
      filename = null;
    }

    const result = await nativeClient.enqueueDownload({
      url,
      filename,
      referrer: pageUrl && isValidHttpUrl(pageUrl) ? pageUrl : null,
    });

    if (result.accepted) {
      await state.appendHandoff({
        url,
        filename,
        downloadId: result.downloadId,
        status: "accepted",
        message: "Added from context menu.",
        source: "context_menu",
      });
      await safeNotify(
        `ff-ctx-ok-${now()}`,
        "Sent to Yoink",
        filename ?? redactUrlForDisplay(url),
      );
      return;
    }

    await state.appendHandoff({
      url,
      filename,
      downloadId: null,
      status: "error",
      message: result.error.message,
      source: "context_menu",
    });
    await safeNotify(
      `ff-ctx-fail-${now()}`,
      "Yoink Unavailable",
      result.error.message,
    );
  }

  async function handleManualEnqueue(
    url: string,
    filename?: string | null,
  ): Promise<EnqueueManualResult> {
    if (!isValidHttpUrl(url)) {
      return {
        accepted: false,
        downloadId: null,
        message: "Enter a valid http:// or https:// URL.",
        error: {
          code: "INVALID_REQUEST",
          message: "Enter a valid http:// or https:// URL.",
        },
      };
    }

    const trimmedUrl = url.trim();
    const cleanFilename = filename ? sanitizeBasename(filename) : null;
    const result = await nativeClient.enqueueDownload({
      url: trimmedUrl,
      filename: cleanFilename,
    });

    if (result.accepted) {
      await state.appendHandoff({
        url: trimmedUrl,
        filename: cleanFilename,
        downloadId: result.downloadId,
        status: "accepted",
        message: "Added manually from popup.",
        source: "popup",
      });
      return {
        accepted: true,
        downloadId: result.downloadId,
        message: "Download queued in Yoink.",
      };
    }

    await state.appendHandoff({
      url: trimmedUrl,
      filename: cleanFilename,
      downloadId: null,
      status: "error",
      message: result.error.message,
      source: "popup",
    });
    return {
      accepted: false,
      downloadId: null,
      message: result.error.message,
      error: result.error,
    };
  }

  async function refreshStatus(): Promise<AgentStatusSnapshot> {
    const statusRes = await nativeClient.getStatus();
    const checkedAt = now();

    if (statusRes.ok) {
      const data = statusRes.data;
      const backendOnline =
        typeof data.backend_reachable === "boolean"
          ? data.backend_reachable
          : typeof data.backend_online === "boolean"
            ? data.backend_online
            : false;

      const activeDownloads =
        typeof data.active_downloads === "number"
          ? data.active_downloads
          : typeof data.active_count === "number"
            ? data.active_count
            : 0;
      const queuedDownloads =
        typeof data.queued_downloads === "number"
          ? data.queued_downloads
          : typeof data.queued_count === "number"
            ? data.queued_count
            : 0;
      const pausedCount =
        typeof data.paused_count === "number" ? data.paused_count : 0;
      const totalSpeedBps =
        typeof data.total_speed_bps === "number"
          ? data.total_speed_bps
          : typeof data.aggregate_speed_bps === "number"
            ? data.aggregate_speed_bps
            : 0;
      const hostVersion =
        typeof data.host_version === "string"
          ? data.host_version
          : typeof data.version === "string"
            ? data.version
            : null;
      const backendVersion =
        typeof data.backend_version === "string"
          ? data.backend_version
          : typeof data.version === "string"
            ? data.version
            : null;
      const browserStatus =
        data.browser_status !== undefined && data.browser_status !== null
          ? data.browser_status
          : null;

      const snapshot: AgentStatusSnapshot = {
        connection: backendOnline ? "online" : "host_only",
        hostAvailable: true,
        backendOnline,
        activeDownloads,
        queuedDownloads,
        pausedCount,
        totalSpeedBps,
        hostVersion,
        backendVersion,
        browserStatus,
        errorCode: backendOnline ? null : "BACKEND_OFFLINE",
        errorMessage: backendOnline ? null : "Native host responded, but Yoink agent is offline.",
        checkedAt,
      };
      await state.setLastStatus(snapshot);
      return snapshot;
    }

    // If get_status fails with BACKEND_OFFLINE, host itself is available.
    const hostAvailable =
      statusRes.error.code === "BACKEND_OFFLINE" || statusRes.error.code === "REJECTED";
    const snapshot: AgentStatusSnapshot = {
      connection: hostAvailable ? "host_only" : "offline",
      hostAvailable,
      backendOnline: false,
      activeDownloads: 0,
      queuedDownloads: 0,
      pausedCount: 0,
      totalSpeedBps: 0,
      hostVersion: null,
      backendVersion: null,
      browserStatus: null,
      errorCode: statusRes.error.code,
      errorMessage: statusRes.error.message,
      checkedAt,
    };
    await state.setLastStatus(snapshot);
    return snapshot;
  }

  async function runPingDiagnostic(): Promise<PingDiagnosticResult> {
    const res = await nativeClient.ping();
    if (!res.ok) {
      return {
        ok: false,
        latencyMs: res.latencyMs,
        hostVersion: null,
        backendReachable: false,
        backendVersion: null,
        protocolVersion: null,
        error: res.error,
      };
    }
    const backendReachable =
      typeof res.data.backend_reachable === "boolean"
        ? res.data.backend_reachable
        : typeof res.data.backend_online === "boolean"
          ? res.data.backend_online
          : false;
    const hostVersion =
      typeof res.data.host_version === "string"
        ? res.data.host_version
        : typeof res.data.version === "string"
          ? res.data.version
          : null;
    const backendVersion =
      typeof res.data.backend_version === "string" ? res.data.backend_version : null;
    return {
      ok: true,
      latencyMs: res.latencyMs,
      hostVersion,
      backendReachable,
      backendVersion,
      protocolVersion:
        typeof res.data.protocol_version === "string"
          ? res.data.protocol_version
          : nativeClient.getProtocolVersion(),
      error: null,
    };
  }

  async function handleOpenDashboard(): Promise<OpenDashboardResult> {
    const settings = await state.getSettings();
    const res = await nativeClient.openDashboard();
    if (res.ok && res.data.opened === true) {
      const hostUrl =
        typeof res.data.url === "string" && isValidLoopbackDashboardUrl(res.data.url)
          ? res.data.url
          : settings.dashboardUrl;
      return {
        ok: true,
        method: "native_host",
        url: hostUrl,
        message: "Opened Yoink dashboard via native host.",
      };
    }

    if (!isValidLoopbackDashboardUrl(settings.dashboardUrl)) {
      return {
        ok: false,
        method: "blocked",
        url: null,
        message: "Refused to open non-loopback dashboard URL.",
      };
    }

    await adapter.tabs.create({ url: settings.dashboardUrl });
    return {
      ok: true,
      method: "browser_tab",
      url: settings.dashboardUrl,
      message: "Opened local dashboard URL in a new tab.",
    };
  }

  async function buildUiStateSnapshot(): Promise<UiStateSnapshot> {
    await sweepExpiredPending();
    const [settings, session, granted] = await Promise.all([
      state.getSettings(),
      state.getSession(),
      hasPassivePermission(),
    ]);
    return {
      settings,
      status: session.lastStatus,
      pendingDecisions: Object.values(session.pendingDecisions).sort(
        (a, b) => a.createdAt - b.createdAt,
      ),
      recentHandoffs: session.recentHandoffs,
      extensionId: adapter.runtime.id,
      extensionVersion: adapter.runtime.version,
      passivePermissionGranted: granted,
    };
  }

  async function handleUiMessage(message: UiRequest): Promise<UiResponse<unknown>> {
    switch (message.type) {
      case "GET_UI_STATE": {
        const snapshot = await buildUiStateSnapshot();
        return { ok: true, data: snapshot };
      }
      case "REFRESH_STATUS": {
        const status = await refreshStatus();
        return { ok: true, data: status };
      }
      case "UPDATE_SETTINGS": {
        const saved = await state.saveSettings(message.patch);
        await syncPassiveWebRequestListener();
        return { ok: true, data: saved };
      }
      case "ENQUEUE_MANUAL_URL": {
        const result = await handleManualEnqueue(message.url, message.filename);
        return { ok: true, data: result };
      }
      case "DECIDE_PENDING": {
        const decision = message.decision === "yoink" ? "yoink" : "browser";
        const result = await decidePending(message.downloadId, decision, "user");
        return { ok: true, data: result };
      }
      case "OPEN_DASHBOARD": {
        const result = await handleOpenDashboard();
        return { ok: true, data: result };
      }
      case "PING_HOST": {
        const result = await runPingDiagnostic();
        return { ok: true, data: result };
      }
      case "CLEAR_RECENT_HANDOFFS": {
        await state.clearRecentHandoffs();
        return { ok: true, data: { cleared: true } };
      }
      case "SYNC_PASSIVE_LISTENER": {
        const active = await syncPassiveWebRequestListener();
        return { ok: true, data: { active } };
      }
      case "OPEN_OPTIONS": {
        await adapter.runtime.openOptionsPage();
        return { ok: true, data: { opened: true } };
      }
      default:
        return { ok: false, error: "Unsupported message type" };
    }
  }

  async function initialize(): Promise<void> {
    adapter.runtime.onInstalled((reason) => {
      void setupContextMenus();
      void syncPassiveWebRequestListener();
      void refreshStatus().catch(() => undefined);
      if (reason === "install") {
        void adapter.tabs
          .create({ url: adapter.runtime.getURL("options.html?onboarding=1#setup") })
          .catch(() => undefined);
      }
    });

    adapter.runtime.onStartup(() => {
      void setupContextMenus();
      void syncPassiveWebRequestListener();
      void sweepExpiredPending();
      void updateBadge();
      void refreshStatus().catch(() => undefined);
    });

    adapter.downloads.onCreated((item) => {
      const url = getEffectiveUrl(item);
      if (!isValidHttpUrl(url)) {
        return;
      }
      void state
        .recordObservedDownload(item.id, {
          url,
          referrer: item.referrer && isValidHttpUrl(item.referrer) ? item.referrer : null,
          mimeType: item.mime ?? null,
          totalBytes: getEffectiveTotalBytes(item),
          filename: item.filename ?? null,
          byExtensionId: item.byExtensionId ?? null,
        })
        .catch(() => undefined);
    });

    adapter.downloads.onDeterminingFilename((item, suggest) => {
      void handleDeterminingFilename(item, () => suggest());
      return true;
    });

    adapter.notifications.onButtonClicked((notificationId, buttonIndex) => {
      if (!notificationId.startsWith(NOTIFICATION_PREFIX)) {
        return;
      }
      void (async () => {
        const session = await state.getSession();
        const entry = Object.values(session.pendingDecisions).find(
          (item) => item.notificationId === notificationId,
        );
        if (!entry) {
          return;
        }
        if (buttonIndex === BUTTON_DOWNLOAD_WITH_YOINK) {
          await decidePending(entry.downloadId, "yoink", "user");
        } else if (buttonIndex === BUTTON_USE_BROWSER) {
          await decidePending(entry.downloadId, "browser", "user");
        }
      })();
    });

    adapter.notifications.onClosed((notificationId, byUser) => {
      // Only treat explicit user dismissal as "Use Browser".
      // Auto-dismissal (byUser=false) leaves pending decision alive until alarm/timeout or popup action.
      if (!byUser || !notificationId.startsWith(NOTIFICATION_PREFIX)) {
        return;
      }
      void (async () => {
        const session = await state.getSession();
        const entry = Object.values(session.pendingDecisions).find(
          (item) => item.notificationId === notificationId,
        );
        if (entry) {
          await decidePending(entry.downloadId, "browser", "user");
        }
      })();
    });

    adapter.notifications.onClicked((notificationId) => {
      if (!notificationId.startsWith(NOTIFICATION_PREFIX)) {
        return;
      }
      // Keep the decision active until the user selects a button, responds in the popup, or it times out.
    });

    adapter.contextMenus.onClicked((info) => {
      const targetUrl =
        info.menuItemId === CONTEXT_MENU_LINK_ID
          ? info.linkUrl
          : info.menuItemId === CONTEXT_MENU_MEDIA_ID
            ? info.srcUrl
            : undefined;
      if (!targetUrl) {
        return;
      }
      void handleContextMenuEnqueue(targetUrl, info.pageUrl);
    });

    if (adapter.alarms) {
      adapter.alarms.onAlarm((alarm) => {
        if (!alarm.name.startsWith(PENDING_ALARM_PREFIX)) {
          return;
        }
        const idNum = Number(alarm.name.slice(PENDING_ALARM_PREFIX.length));
        if (Number.isInteger(idNum) && idNum >= 0) {
          void decidePending(idNum, "browser", "timeout");
        }
        void sweepExpiredPending();
      });
    }

    adapter.permissions.onAdded(() => {
      void syncPassiveWebRequestListener();
    });
    adapter.permissions.onRemoved(() => {
      void syncPassiveWebRequestListener();
    });

    adapter.runtime.onMessage((message, sender, sendResponse) => {
      // Security: accept messages strictly from our own extension contexts.
      if (!sender.id || sender.id !== adapter.runtime.id) {
        sendResponse({ ok: false, error: "Untrusted sender" } satisfies UiResponse);
        return false;
      }
      if (typeof message !== "object" || message === null || !("type" in message)) {
        return false;
      }
      void handleUiMessage(message as UiRequest)
        .then((res) => sendResponse(res))
        .catch((error: unknown) => {
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          } satisfies UiResponse);
        });
      return true;
    });

    await syncPassiveWebRequestListener();
    await sweepExpiredPending();
    await updateBadge();
  }

  function dispose(): void {
    disposed = true;
    for (const timer of pendingTimers.values()) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
    if (passiveListenerAttached) {
      adapter.webRequest.removeHeadersReceivedListener(onHeadersReceived);
      passiveListenerAttached = false;
    }
  }

  return {
    state,
    nativeClient,
    initialize,
    sweepExpiredPending,
    refreshStatus,
    decidePending,
    handleManualEnqueue,
    handleOpenDashboard,
    syncPassiveWebRequestListener,
    dispose,
  };
}

// Auto-bootstrap solely when running inside the real Chromium MV3 service worker.
if (isChromeRuntimeAvailable()) {
  const controller = createExtensionController(createChromeAdapter());
  void controller.initialize();
}
