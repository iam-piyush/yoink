import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  BrowserAdapter,
  BrowserAlarm,
  BrowserContextMenuClickInfo,
  BrowserDownloadItem,
  BrowserHeadersReceivedDetails,
  BrowserMessageSender,
  BrowserNotificationOptions,
  StorageAreaAdapter,
} from "../src/browser/adapter";
import {
  CONTEXT_MENU_LINK_ID,
  NOTIFICATION_PREFIX,
  PENDING_ALARM_PREFIX,
  createExtensionController,
} from "../src/background/service-worker";
import type { UiResponse } from "../src/protocol/ui-messages";

interface MockHarness {
  adapter: BrowserAdapter;
  localStore: Map<string, unknown>;
  sessionStore: Map<string, unknown>;
  cancelledIds: number[];
  erasedIds: number[];
  pausedIds: number[];
  resumedIds: number[];
  notifications: Map<string, BrowserNotificationOptions>;
  alarms: Map<string, { when?: number }>;
  openedTabs: string[];
  badgeText: string;
  setPassiveGranted(granted: boolean): void;
  setNativeHandler(handler: (host: string, msg: unknown) => Promise<unknown>): void;
  emitCreated(item: BrowserDownloadItem): void;
  emitDeterminingFilename(item: BrowserDownloadItem): Promise<number>;
  emitButtonClicked(notificationId: string, buttonIndex: number): Promise<void>;
  emitNotificationClosed(notificationId: string, byUser: boolean): Promise<void>;
  emitAlarm(name: string): Promise<void>;
  emitContextMenu(info: BrowserContextMenuClickInfo): Promise<void>;
  emitHeaders(details: BrowserHeadersReceivedDetails): void;
  emitInstalled(reason?: string): Promise<void>;
  emitStartup(): Promise<void>;
  sendRuntimeMessage(msg: unknown, sender?: BrowserMessageSender): Promise<UiResponse>;
  advanceTime(ms: number): void;
  getNow(): number;
}

function createStorage(backing: Map<string, unknown>): StorageAreaAdapter {
  return {
    async get(key) {
      return backing.has(key) ? { [key]: structuredClone(backing.get(key)) } : {};
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        backing.set(k, structuredClone(v));
      }
    },
    async remove(key) {
      backing.delete(key);
    },
  };
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

function createMockHarness(shared?: {
  localStore: Map<string, unknown>;
  sessionStore: Map<string, unknown>;
  nowMs: number;
}): MockHarness {
  const localStore = shared?.localStore ?? new Map<string, unknown>();
  const sessionStore = shared?.sessionStore ?? new Map<string, unknown>();
  let nowMs = shared?.nowMs ?? 1_700_000_000_000;
  let passiveGranted = false;

  const cancelledIds: number[] = [];
  const erasedIds: number[] = [];
  const pausedIds: number[] = [];
  const resumedIds: number[] = [];
  const notifications = new Map<string, BrowserNotificationOptions>();
  const alarms = new Map<string, { when?: number }>();
  const openedTabs: string[] = [];
  let badgeText = "";

  let nativeHandler: (host: string, msg: unknown) => Promise<unknown> = async (_h, msg) => {
    const req = msg as { request_id: string; type: string };
    if (req.type === "enqueue_download") {
      return {
        protocol_version: "1.0",
        request_id: req.request_id,
        ok: true,
        data: { accepted: true, download_id: "dl-ok-1" },
        error: null,
      };
    }
    return {
      protocol_version: "1.0",
      request_id: req.request_id,
      ok: true,
      data: { backend_online: true },
      error: null,
    };
  };

  let installedListener: ((reason: string) => void) | null = null;
  let startupListener: (() => void) | null = null;
  let createdListener: ((item: BrowserDownloadItem) => void) | null = null;
  let determiningListener:
    | ((item: BrowserDownloadItem, suggest: () => void) => boolean | void)
    | null = null;
  let buttonListener: ((id: string, idx: number) => void) | null = null;
  let closedListener: ((id: string, byUser: boolean) => void) | null = null;
  let alarmListener: ((alarm: BrowserAlarm) => void) | null = null;
  let contextMenuListener: ((info: BrowserContextMenuClickInfo) => void) | null = null;
  let headersListener: ((details: BrowserHeadersReceivedDetails) => void) | null = null;
  let messageListener:
    | ((
        msg: unknown,
        sender: BrowserMessageSender,
        sendResponse: (res?: unknown) => void,
      ) => boolean | void)
    | null = null;

  const adapter: BrowserAdapter = {
    runtime: {
      id: "mock-yoink-ext-id",
      version: "0.1.0",
      getURL: (p) => `chrome-extension://mock-yoink-ext-id/${p}`,
      sendNativeMessage: (host, msg) => nativeHandler(host, msg),
      connectNative: () => {
        throw new Error("unused");
      },
      sendMessage: async () => undefined as never,
      onMessage: (l) => {
        messageListener = l;
      },
      onInstalled: (l) => {
        installedListener = l;
      },
      onStartup: (l) => {
        startupListener = l;
      },
      openOptionsPage: async () => undefined,
    },
    downloads: {
      onCreated: (l) => {
        createdListener = l;
      },
      onDeterminingFilename: (l) => {
        determiningListener = l;
      },
      cancel: async (id) => {
        cancelledIds.push(id);
      },
      erase: async (id) => {
        erasedIds.push(id);
        return [id];
      },
      pause: async (id) => {
        pausedIds.push(id);
      },
      resume: async (id) => {
        resumedIds.push(id);
      },
      search: async () => [],
    },
    notifications: {
      create: async (id, options) => {
        notifications.set(id, options);
        return id;
      },
      clear: async (id) => notifications.delete(id),
      onButtonClicked: (l) => {
        buttonListener = l;
      },
      onClicked: () => undefined,
      onClosed: (l) => {
        closedListener = l;
      },
    },
    contextMenus: {
      removeAll: async () => undefined,
      create: async () => undefined,
      onClicked: (l) => {
        contextMenuListener = l;
      },
    },
    storage: {
      local: createStorage(localStore),
      session: createStorage(sessionStore),
    },
    tabs: {
      create: async (opts) => {
        openedTabs.push(opts.url);
        return { id: 42 };
      },
    },
    permissions: {
      contains: async () => passiveGranted,
      request: async () => passiveGranted,
      remove: async () => {
        passiveGranted = false;
        return true;
      },
      onAdded: () => undefined,
      onRemoved: () => undefined,
    },
    alarms: {
      create: async (name, opts) => {
        alarms.set(name, { when: opts.when });
      },
      clear: async (name) => alarms.delete(name),
      onAlarm: (l) => {
        alarmListener = l;
      },
    },
    action: {
      setBadgeText: async (text) => {
        badgeText = text;
      },
      setBadgeBackgroundColor: async () => undefined,
    },
    webRequest: {
      isAvailable: () => true,
      addHeadersReceivedListener: (l) => {
        headersListener = l;
        return true;
      },
      removeHeadersReceivedListener: (l) => {
        if (headersListener === l) {
          headersListener = null;
        }
      },
    },
  };

  return {
    adapter,
    localStore,
    sessionStore,
    cancelledIds,
    erasedIds,
    pausedIds,
    resumedIds,
    notifications,
    alarms,
    openedTabs,
    get badgeText() {
      return badgeText;
    },
    setPassiveGranted(granted) {
      passiveGranted = granted;
    },
    setNativeHandler(handler) {
      nativeHandler = handler;
    },
    emitCreated(item) {
      createdListener?.(item);
    },
    async emitDeterminingFilename(item) {
      let suggestCount = 0;
      determiningListener?.(item, () => {
        suggestCount += 1;
      });
      await flushAsync();
      return suggestCount;
    },
    async emitButtonClicked(notificationId, buttonIndex) {
      buttonListener?.(notificationId, buttonIndex);
      await flushAsync();
    },
    async emitNotificationClosed(notificationId, byUser) {
      closedListener?.(notificationId, byUser);
      await flushAsync();
    },
    async emitAlarm(name) {
      alarmListener?.({ name, scheduledTime: nowMs });
      await flushAsync();
    },
    async emitContextMenu(info) {
      contextMenuListener?.(info);
      await flushAsync();
    },
    emitHeaders(details) {
      headersListener?.(details);
    },
    async emitInstalled(reason = "install") {
      installedListener?.(reason);
      await flushAsync();
    },
    async emitStartup() {
      startupListener?.();
      await flushAsync();
    },
    sendRuntimeMessage(msg, sender = { id: "mock-yoink-ext-id" }) {
      return new Promise((resolve) => {
        messageListener?.(msg, sender, (res) => resolve(res as UiResponse));
      });
    },
    advanceTime(ms) {
      nowMs += ms;
    },
    getNow() {
      return nowMs;
    },
  };
}

describe("Extension controller interception & MV3 recovery", () => {
  it("always mode cancels and erases Chrome download only after accepted=true, and prevents duplicates", async () => {
    const h = createMockHarness();
    let enqueueCalls = 0;
    h.setNativeHandler(async (_host, msg) => {
      const req = msg as { request_id: string; type: string };
      if (req.type === "enqueue_download") {
        enqueueCalls += 1;
      }
      return {
        protocol_version: "1.0",
        request_id: req.request_id,
        ok: true,
        data: { accepted: true, download_id: "job-101" },
        error: null,
      };
    });

    const controller = createExtensionController(h.adapter, {
      now: () => h.getNow(),
      enableInMemoryTimers: false,
    });
    await controller.initialize();
    await controller.state.saveSettings({ mode: "always" });

    const item: BrowserDownloadItem = {
      id: 1,
      url: "https://cdn.example.com/setup.dmg",
      filename: "setup.dmg",
      mime: "application/x-apple-diskimage",
      totalBytes: 50_000_000,
    };
    h.emitCreated(item);
    const suggestCount = await h.emitDeterminingFilename(item);
    assert.equal(suggestCount, 1);
    assert.equal(enqueueCalls, 1);
    assert.deepEqual(h.cancelledIds, [1]);
    assert.deepEqual(h.erasedIds, [1]);

    // Re-firing onDeterminingFilename for the already handed-off ID must not re-enqueue.
    await h.emitDeterminingFilename(item);
    assert.equal(enqueueCalls, 1);
    controller.dispose();
  });

  it("always mode leaves Chrome download untouched when backend is offline, rejects, or sends invalid response", async () => {
    const h = createMockHarness();
    const controller = createExtensionController(h.adapter, {
      now: () => h.getNow(),
      enableInMemoryTimers: false,
    });
    await controller.initialize();
    await controller.state.saveSettings({ mode: "always" });

    // 1. Offline
    h.setNativeHandler(async () => {
      throw new Error("Specified native messaging host not found.");
    });
    await h.emitDeterminingFilename({
      id: 2,
      url: "https://cdn.example.com/a.zip",
      mime: "application/zip",
    });

    // 2. Rejected (accepted: false)
    h.setNativeHandler(async (_host, msg) => ({
      protocol_version: "1.0",
      request_id: (msg as { request_id: string }).request_id,
      ok: true,
      data: { accepted: false, reason: "disk full" },
      error: null,
    }));
    await h.emitDeterminingFilename({
      id: 3,
      url: "https://cdn.example.com/b.zip",
      mime: "application/zip",
    });

    // 3. Invalid response envelope
    h.setNativeHandler(async () => ({ bogus: true }));
    await h.emitDeterminingFilename({
      id: 4,
      url: "https://cdn.example.com/c.zip",
      mime: "application/zip",
    });

    // 4. accepted=true without download_id (must NOT cancel/erase!)
    h.setNativeHandler(async (_host, msg) => ({
      protocol_version: "1.0",
      request_id: (msg as { request_id: string }).request_id,
      ok: true,
      data: { accepted: true },
      error: null,
    }));
    await h.emitDeterminingFilename({
      id: 5,
      url: "https://cdn.example.com/d.zip",
      mime: "application/zip",
    });

    assert.deepEqual(h.cancelledIds, []);
    assert.deepEqual(h.erasedIds, []);
    const session = await controller.state.getSession();
    assert.equal(session.recentHandoffs.length, 4);
    assert.ok(session.recentHandoffs.every((r) => r.status === "fallback_browser"));
    controller.dispose();
  });

  it("ask mode survives simulated MV3 service worker restart and accepts on button 0", async () => {
    const h1 = createMockHarness();
    const c1 = createExtensionController(h1.adapter, {
      now: () => h1.getNow(),
      enableInMemoryTimers: false,
    });
    await c1.initialize();
    await c1.state.saveSettings({ mode: "ask", notificationTimeoutSeconds: 30 });

    const item: BrowserDownloadItem = {
      id: 15,
      url: "https://cdn.example.com/report.pdf",
      filename: "report.pdf",
      mime: "application/pdf",
      totalBytes: 2_000_000,
    };
    const suggestCount = await h1.emitDeterminingFilename(item);
    assert.equal(suggestCount, 1);
    assert.deepEqual(h1.pausedIds, [15]);
    assert.equal(h1.badgeText, "1");
    assert.ok(h1.notifications.has(`${NOTIFICATION_PREFIX}15`));
    assert.ok(h1.alarms.has(`${PENDING_ALARM_PREFIX}15`));

    // Simulate MV3 worker sleep/termination.
    c1.dispose();

    // Boot fresh controller sharing ONLY storage.local and storage.session!
    const h2 = createMockHarness({
      localStore: h1.localStore,
      sessionStore: h1.sessionStore,
      nowMs: h1.getNow() + 5_000,
    });
    const c2 = createExtensionController(h2.adapter, {
      now: () => h2.getNow(),
      enableInMemoryTimers: false,
    });
    await c2.initialize();

    // Non-user auto-close of notification must keep pending decision alive!
    await h2.emitNotificationClosed(`${NOTIFICATION_PREFIX}15`, false);
    const stillPending = await c2.state.getSession();
    assert.ok(stillPending.pendingDecisions["15"]);

    // User clicks "Download with Yoink" (button index 0).
    await h2.emitButtonClicked(`${NOTIFICATION_PREFIX}15`, 0);
    assert.deepEqual(h2.cancelledIds, [15]);
    assert.deepEqual(h2.erasedIds, [15]);
    assert.equal(h2.badgeText, "");

    const afterSession = await c2.state.getSession();
    assert.equal(afterSession.pendingDecisions["15"], undefined);
    assert.equal(afterSession.recentHandoffs[0]?.status, "accepted");
    c2.dispose();
  });

  it("ask mode resumes Chrome download on backend offline, Use Browser, user close, and alarm timeout", async () => {
    const h = createMockHarness();
    const controller = createExtensionController(h.adapter, {
      now: () => h.getNow(),
      enableInMemoryTimers: false,
    });
    await controller.initialize();
    await controller.state.saveSettings({ mode: "ask", notificationTimeoutSeconds: 15 });

    // Case A: button 0 while offline -> resume natively + bypass
    await h.emitDeterminingFilename({
      id: 21,
      url: "https://cdn.example.com/file1.zip",
      mime: "application/zip",
    });
    h.setNativeHandler(async () => {
      throw new Error("Native host exited");
    });
    await h.emitButtonClicked(`${NOTIFICATION_PREFIX}21`, 0);
    assert.ok(h.resumedIds.includes(21));
    assert.deepEqual(h.cancelledIds, []);

    // Case B: button 1 ("Use Browser") -> resume natively + bypass
    await h.emitDeterminingFilename({
      id: 22,
      url: "https://cdn.example.com/file2.zip",
      mime: "application/zip",
    });
    await h.emitButtonClicked(`${NOTIFICATION_PREFIX}22`, 1);
    assert.ok(h.resumedIds.includes(22));

    // Case C: user dismisses notification -> resume natively
    await h.emitDeterminingFilename({
      id: 23,
      url: "https://cdn.example.com/file3.zip",
      mime: "application/zip",
    });
    await h.emitNotificationClosed(`${NOTIFICATION_PREFIX}23`, true);
    assert.ok(h.resumedIds.includes(23));

    // Case D: alarm timeout -> resume natively
    await h.emitDeterminingFilename({
      id: 24,
      url: "https://cdn.example.com/file4.zip",
      mime: "application/zip",
    });
    h.advanceTime(16_000);
    await h.emitAlarm(`${PENDING_ALARM_PREFIX}24`);
    assert.ok(h.resumedIds.includes(24));

    const session = await controller.state.getSession();
    assert.equal(Object.keys(session.pendingDecisions).length, 0);
    controller.dispose();
  });

  it("browser and paused modes skip interception while context menu still enqueues", async () => {
    const h = createMockHarness();
    let enqueuedUrls: string[] = [];
    h.setNativeHandler(async (_host, msg) => {
      const req = msg as { request_id: string; type: string; payload: { url?: string } };
      if (req.type === "enqueue_download" && req.payload.url) {
        enqueuedUrls.push(req.payload.url);
      }
      return {
        protocol_version: "1.0",
        request_id: req.request_id,
        ok: true,
        data: { accepted: true, download_id: "ctx-1" },
        error: null,
      };
    });

    const controller = createExtensionController(h.adapter, {
      now: () => h.getNow(),
      enableInMemoryTimers: false,
    });
    await controller.initialize();
    await controller.state.saveSettings({ mode: "browser" });

    await h.emitDeterminingFilename({
      id: 30,
      url: "https://cdn.example.com/file.iso",
      mime: "application/x-iso9660-image",
    });
    assert.equal(enqueuedUrls.length, 0);

    await h.emitContextMenu({
      menuItemId: CONTEXT_MENU_LINK_ID,
      linkUrl: "https://cdn.example.com/manual.iso",
      pageUrl: "https://example.com/downloads",
    });
    assert.deepEqual(enqueuedUrls, ["https://cdn.example.com/manual.iso"]);

    enqueuedUrls = [];
    await controller.state.saveSettings({ mode: "paused" });
    await h.emitDeterminingFilename({
      id: 31,
      url: "https://cdn.example.com/other.iso",
      mime: "application/x-iso9660-image",
    });
    assert.equal(enqueuedUrls.length, 0);
    controller.dispose();
  });

  it("correlates optional passive webRequest header hints for extensionless URLs without cookies/auth", async () => {
    const h = createMockHarness();
    h.setPassiveGranted(true);
    let sentPayload: Record<string, unknown> | null = null;
    h.setNativeHandler(async (_host, msg) => {
      const req = msg as { request_id: string; type: string; payload: Record<string, unknown> };
      if (req.type === "enqueue_download") {
        sentPayload = req.payload;
      }
      return {
        protocol_version: "1.0",
        request_id: req.request_id,
        ok: true,
        data: { accepted: true, download_id: "hdr-1" },
        error: null,
      };
    });

    const controller = createExtensionController(h.adapter, {
      now: () => h.getNow(),
      enableInMemoryTimers: false,
    });
    await controller.initialize();
    await controller.state.saveSettings({ mode: "always", passiveHeaderDetection: true });
    await controller.syncPassiveWebRequestListener();

    const targetUrl = "https://api.example.com/export?job=77";
    h.emitHeaders({
      url: targetUrl,
      type: "main_frame",
      method: "GET",
      responseHeaders: [
        { name: "Authorization", value: "Bearer top-secret" },
        { name: "Cookie", value: "sid=secret" },
        { name: "Content-Disposition", value: 'attachment; filename="quarterly.pdf"' },
        { name: "Content-Type", value: "application/pdf" },
        { name: "Content-Length", value: "123456" },
      ],
    });
    await flushAsync();

    // Verify stored hint contains NO sensitive headers.
    const stored = await controller.state.getHeaderHint(targetUrl);
    assert.deepEqual(Object.keys(stored ?? {}).sort(), [
      "capturedAt",
      "contentDisposition",
      "contentLength",
      "contentType",
      "expiresAt",
    ]);

    await h.emitDeterminingFilename({
      id: 40,
      url: targetUrl,
    });

    const payload = sentPayload as Record<string, unknown> | null;
    assert.ok(payload);
    assert.equal(payload.filename, "quarterly.pdf");
    assert.equal(payload.mime_type, "application/pdf");
    assert.equal(payload.total_bytes, 123456);
    assert.equal(payload.content_disposition, 'attachment; filename="quarterly.pdf"');
    assert.equal("cookie" in payload, false);
    assert.equal("authorization" in payload, false);
    assert.deepEqual(h.cancelledIds, [40]);
    controller.dispose();
  });

  it("skips blob:/data: URLs and excluded domains, and rejects untrusted runtime messages", async () => {
    const h = createMockHarness();
    const controller = createExtensionController(h.adapter, {
      now: () => h.getNow(),
      enableInMemoryTimers: false,
    });
    await controller.initialize();
    await controller.state.saveSettings({
      mode: "always",
      excludedDomains: ["internal.local"],
    });

    await h.emitDeterminingFilename({ id: 50, url: "blob:https://example.com/abc" });
    await h.emitDeterminingFilename({ id: 51, url: "data:application/zip;base64,UEs=" });
    await h.emitDeterminingFilename({
      id: 52,
      url: "https://files.internal.local/secret.zip",
      mime: "application/zip",
    });
    assert.deepEqual(h.cancelledIds, []);

    const untrusted = await h.sendRuntimeMessage(
      { type: "GET_UI_STATE" },
      { id: "attacker-extension-id" },
    );
    assert.equal(untrusted.ok, false);

    const noSender = await h.sendRuntimeMessage({ type: "GET_UI_STATE" }, {});
    assert.equal(noSender.ok, false);

    const trusted = await h.sendRuntimeMessage({ type: "GET_UI_STATE" });
    assert.equal(trusted.ok, true);
    controller.dispose();
  });

  it("triggers heartbeat status check on onInstalled/onStartup and parses canonical ping/get_status payloads", async () => {
    const h = createMockHarness();
    const seenTypes: string[] = [];
    h.setNativeHandler(async (_host, msg) => {
      const req = msg as { request_id: string; type: string };
      seenTypes.push(req.type);
      if (req.type === "ping") {
        return {
          protocol_version: "1.0",
          request_id: req.request_id,
          ok: true,
          data: {
            pong: true,
            host_version: "0.2.0",
            protocol_version: "1.0",
            backend_reachable: true,
            backend_version: "0.3.1",
          },
          error: null,
        };
      }
      return {
        protocol_version: "1.0",
        request_id: req.request_id,
        ok: true,
        data: {
          backend_reachable: true,
          host_version: "0.2.0",
          backend_version: "0.3.1",
          active_downloads: 2,
          queued_downloads: 4,
          paused_count: 1,
          total_speed_bps: 10_485_760,
          browser_status: { connected: true },
        },
        error: null,
      };
    });

    const controller = createExtensionController(h.adapter, {
      now: () => h.getNow(),
      enableInMemoryTimers: false,
    });
    await controller.initialize();

    await h.emitInstalled("install");
    await h.emitInstalled("update");
    await h.emitStartup();
    assert.deepEqual(seenTypes, ["get_status", "get_status", "get_status"]);
    assert.deepEqual(h.openedTabs, [
      "chrome-extension://mock-yoink-ext-id/options.html?onboarding=1#setup",
    ]);

    const status = (await controller.state.getSession()).lastStatus;
    assert.ok(status);
    assert.equal(status.connection, "online");
    assert.equal(status.hostVersion, "0.2.0");
    assert.equal(status.backendVersion, "0.3.1");
    assert.equal(status.activeDownloads, 2);
    assert.equal(status.queuedDownloads, 4);
    assert.equal(status.pausedCount, 1);
    assert.equal(status.totalSpeedBps, 10_485_760);
    assert.deepEqual(status.browserStatus, { connected: true });

    const pingRes = await h.sendRuntimeMessage({ type: "PING_HOST" });
    assert.equal(pingRes.ok, true);
    if (pingRes.ok) {
      const diag = pingRes.data as Record<string, unknown>;
      assert.equal(diag.hostVersion, "0.2.0");
      assert.equal(diag.backendReachable, true);
      assert.equal(diag.backendVersion, "0.3.1");
    }

    // Also verifies compatibility with host.py legacy count field names (active_count/queued_count/aggregate_speed_bps/version).
    h.setNativeHandler(async (_host, msg) => {
      const req = msg as { request_id: string };
      return {
        protocol_version: "1.0",
        request_id: req.request_id,
        ok: true,
        data: {
          backend_reachable: true,
          version: "0.1.5",
          active_count: 1,
          queued_count: 3,
          paused_count: 2,
          aggregate_speed_bps: 2048,
          browser_status: { extension_connected: true },
        },
        error: null,
      };
    });
    const fallbackStatus = await controller.refreshStatus();
    assert.equal(fallbackStatus.backendVersion, "0.1.5");
    assert.equal(fallbackStatus.activeDownloads, 1);
    assert.equal(fallbackStatus.queuedDownloads, 3);
    assert.equal(fallbackStatus.pausedCount, 2);
    assert.equal(fallbackStatus.totalSpeedBps, 2048);
    assert.deepEqual(fallbackStatus.browserStatus, { extension_connected: true });

    controller.dispose();
  });
});
