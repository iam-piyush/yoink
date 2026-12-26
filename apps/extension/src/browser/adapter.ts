/**
 * Browser API Isolation Layer
 *
 * ALL `chrome.*` API calls in Yoink live strictly in this module so core
 * logic (classifier, state, native client, interception controller) has zero
 * direct dependency on browser globals and is fully unit-testable in Node.js.
 *
 * Browser compatibility:
 * - Google Chrome, Microsoft Edge, Brave, Vivaldi, and Chromium share MV3
 *   `chrome.*` APIs and use `createChromeAdapter()` directly.
 * - Firefox support can be added by implementing `BrowserAdapter` against
 *   `browser.*` WebExtensions APIs (plus a Firefox manifest using
 *   `browser_specific_settings.gecko`, `background.scripts`, and Firefox's
 *   Native Messaging host manifest directory).
 */

export interface BrowserDownloadItem {
  id: number;
  url: string;
  finalUrl?: string;
  referrer?: string;
  filename?: string;
  mime?: string;
  fileSize?: number;
  totalBytes?: number;
  state?: "in_progress" | "interrupted" | "complete" | string;
  paused?: boolean;
  canResume?: boolean;
  byExtensionId?: string;
}

export interface BrowserDownloadSuggestion {
  filename?: string;
  conflictAction?: "uniquify" | "overwrite" | "prompt";
}

export interface BrowserNotificationButton {
  title: string;
}

export interface BrowserNotificationOptions {
  type: "basic";
  iconUrl: string;
  title: string;
  message: string;
  contextMessage?: string;
  buttons?: BrowserNotificationButton[];
  requireInteraction?: boolean;
  priority?: number;
}

export interface BrowserContextMenuCreateOptions {
  id: string;
  title: string;
  contexts: ReadonlyArray<"link" | "image" | "video" | "audio" | "page">;
}

export interface BrowserContextMenuClickInfo {
  menuItemId: string | number;
  linkUrl?: string;
  srcUrl?: string;
  pageUrl?: string;
  mediaType?: string;
}

export interface BrowserHeaderEntry {
  name: string;
  value?: string;
}

export interface BrowserHeadersReceivedDetails {
  url: string;
  type: string;
  method?: string;
  statusCode?: number;
  responseHeaders?: BrowserHeaderEntry[];
}

export interface BrowserMessageSender {
  id?: string;
  url?: string;
  tab?: { id?: number; url?: string };
}

export interface BrowserPermissionsDescriptor {
  permissions?: string[];
  origins?: string[];
}

export interface BrowserAlarm {
  name: string;
  scheduledTime: number;
}

export interface StorageAreaAdapter {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface NativePortAdapter {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage(listener: (message: unknown) => void): void;
  onDisconnect(listener: (errorMessage: string | null) => void): void;
}

export interface BrowserAdapter {
  readonly runtime: {
    readonly id: string;
    readonly version: string;
    getURL(path: string): string;
    sendNativeMessage(hostName: string, message: unknown): Promise<unknown>;
    connectNative(hostName: string): NativePortAdapter;
    sendMessage<TResponse = unknown>(message: unknown): Promise<TResponse>;
    onMessage(
      listener: (
        message: unknown,
        sender: BrowserMessageSender,
        sendResponse: (response?: unknown) => void,
      ) => boolean | void,
    ): void;
    onInstalled(listener: (reason: string) => void): void;
    onStartup(listener: () => void): void;
    openOptionsPage(): Promise<void>;
  };
  readonly downloads: {
    onCreated(listener: (item: BrowserDownloadItem) => void): void;
    onDeterminingFilename(
      listener: (
        item: BrowserDownloadItem,
        suggest: (suggestion?: BrowserDownloadSuggestion) => void,
      ) => boolean | void,
    ): void;
    cancel(downloadId: number): Promise<void>;
    erase(downloadId: number): Promise<number[]>;
    pause(downloadId: number): Promise<void>;
    resume(downloadId: number): Promise<void>;
    search(query: { id?: number }): Promise<BrowserDownloadItem[]>;
  };
  readonly notifications: {
    create(notificationId: string, options: BrowserNotificationOptions): Promise<string>;
    clear(notificationId: string): Promise<boolean>;
    onButtonClicked(listener: (notificationId: string, buttonIndex: number) => void): void;
    onClicked(listener: (notificationId: string) => void): void;
    onClosed(listener: (notificationId: string, byUser: boolean) => void): void;
  };
  readonly contextMenus: {
    removeAll(): Promise<void>;
    create(options: BrowserContextMenuCreateOptions): Promise<void>;
    onClicked(listener: (info: BrowserContextMenuClickInfo) => void): void;
  };
  readonly storage: {
    readonly local: StorageAreaAdapter;
    readonly session: StorageAreaAdapter;
  };
  readonly tabs: {
    create(options: { url: string }): Promise<{ id?: number }>;
  };
  readonly permissions: {
    contains(descriptor: BrowserPermissionsDescriptor): Promise<boolean>;
    request(descriptor: BrowserPermissionsDescriptor): Promise<boolean>;
    remove(descriptor: BrowserPermissionsDescriptor): Promise<boolean>;
    onAdded(listener: (permissions: BrowserPermissionsDescriptor) => void): void;
    onRemoved(listener: (permissions: BrowserPermissionsDescriptor) => void): void;
  };
  readonly alarms?: {
    create(name: string, options: { when?: number; delayInMinutes?: number }): Promise<void>;
    clear(name: string): Promise<boolean>;
    onAlarm(listener: (alarm: BrowserAlarm) => void): void;
  };
  readonly action?: {
    setBadgeText(text: string): Promise<void>;
    setBadgeBackgroundColor(color: string): Promise<void>;
  };
  /**
   * Optional observe-only webRequest hook. Only active after the user grants
   * optional `webRequest` + host permissions in extension options.
   */
  readonly webRequest: {
    isAvailable(): boolean;
    addHeadersReceivedListener(
      listener: (details: BrowserHeadersReceivedDetails) => void,
      filter: { urls: string[]; types: ReadonlyArray<"main_frame" | "sub_frame"> },
    ): boolean;
    removeHeadersReceivedListener(
      listener: (details: BrowserHeadersReceivedDetails) => void,
    ): void;
  };
}

function getLastErrorMessage(): string | null {
  const err = globalThis.chrome?.runtime?.lastError;
  return err?.message ? err.message : null;
}

function createChromeStorageArea(area: chrome.storage.StorageArea): StorageAreaAdapter {
  return {
    get(key: string): Promise<Record<string, unknown>> {
      return new Promise((resolve, reject) => {
        area.get([key], (items) => {
          const err = getLastErrorMessage();
          if (err) {
            reject(new Error(err));
            return;
          }
          resolve((items ?? {}) as Record<string, unknown>);
        });
      });
    },
    set(items: Record<string, unknown>): Promise<void> {
      return new Promise((resolve, reject) => {
        area.set(items, () => {
          const err = getLastErrorMessage();
          if (err) {
            reject(new Error(err));
            return;
          }
          resolve();
        });
      });
    },
    remove(key: string): Promise<void> {
      return new Promise((resolve, reject) => {
        area.remove([key], () => {
          const err = getLastErrorMessage();
          if (err) {
            reject(new Error(err));
            return;
          }
          resolve();
        });
      });
    },
  };
}

/**
 * Fallback in-memory storage area only used if `chrome.storage.session` is
 * unexpectedly unavailable in an older or restricted Chromium build.
 */
function createInMemoryStorageFallback(): StorageAreaAdapter {
  const map = new Map<string, unknown>();
  return {
    async get(key: string) {
      return map.has(key) ? { [key]: map.get(key) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) {
        map.set(k, v);
      }
    },
    async remove(key: string) {
      map.delete(key);
    },
  };
}

export function isChromeRuntimeAvailable(): boolean {
  return (
    typeof globalThis.chrome !== "undefined" &&
    typeof globalThis.chrome.runtime !== "undefined" &&
    typeof globalThis.chrome.runtime.id === "string"
  );
}

export function createChromeAdapter(): BrowserAdapter {
  const api = globalThis.chrome;
  if (!api || !api.runtime) {
    throw new Error("Chrome extension runtime APIs are not available in this context");
  }

  const webRequestListeners = new Map<
    (details: BrowserHeadersReceivedDetails) => void,
    (details: chrome.webRequest.WebResponseHeadersDetails) => void
  >();

  return {
    runtime: {
      get id() {
        return api.runtime.id;
      },
      get version() {
        return api.runtime.getManifest().version;
      },
      getURL(path: string) {
        return api.runtime.getURL(path);
      },
      sendNativeMessage(hostName: string, message: unknown): Promise<unknown> {
        return new Promise((resolve, reject) => {
          try {
            api.runtime.sendNativeMessage(hostName, message as object, (response) => {
              const err = getLastErrorMessage();
              if (err) {
                reject(new Error(err));
                return;
              }
              resolve(response);
            });
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      },
      connectNative(hostName: string): NativePortAdapter {
        const port = api.runtime.connectNative(hostName);
        return {
          postMessage(message: unknown) {
            port.postMessage(message);
          },
          disconnect() {
            port.disconnect();
          },
          onMessage(listener: (message: unknown) => void) {
            port.onMessage.addListener(listener);
          },
          onDisconnect(listener: (errorMessage: string | null) => void) {
            port.onDisconnect.addListener(() => {
              listener(getLastErrorMessage());
            });
          },
        };
      },
      sendMessage<TResponse = unknown>(message: unknown): Promise<TResponse> {
        return new Promise((resolve, reject) => {
          api.runtime.sendMessage(message, (response: TResponse) => {
            const err = getLastErrorMessage();
            if (err) {
              reject(new Error(err));
              return;
            }
            resolve(response);
          });
        });
      },
      onMessage(listener) {
        api.runtime.onMessage.addListener((message, sender, sendResponse) => {
          return listener(message, sender, sendResponse);
        });
      },
      onInstalled(listener) {
        api.runtime.onInstalled.addListener((details) => {
          listener(details.reason);
        });
      },
      onStartup(listener) {
        api.runtime.onStartup.addListener(() => {
          listener();
        });
      },
      openOptionsPage(): Promise<void> {
        return new Promise((resolve, reject) => {
          api.runtime.openOptionsPage(() => {
            const err = getLastErrorMessage();
            if (err) {
              reject(new Error(err));
              return;
            }
            resolve();
          });
        });
      },
    },
    downloads: {
      onCreated(listener) {
        api.downloads.onCreated.addListener((item) => {
          listener(item as BrowserDownloadItem);
        });
      },
      onDeterminingFilename(listener) {
        api.downloads.onDeterminingFilename.addListener((item, suggest) => {
          return listener(item as BrowserDownloadItem, (suggestion) => {
            if (suggestion?.filename) {
              suggest({
                filename: suggestion.filename,
                conflictAction: suggestion.conflictAction,
              });
            } else {
              suggest();
            }
          });
        });
      },
      cancel(downloadId: number): Promise<void> {
        return new Promise((resolve, reject) => {
          api.downloads.cancel(downloadId, () => {
            const err = getLastErrorMessage();
            if (err) {
              reject(new Error(err));
              return;
            }
            resolve();
          });
        });
      },
      erase(downloadId: number): Promise<number[]> {
        return new Promise((resolve, reject) => {
          api.downloads.erase({ id: downloadId }, (erasedIds) => {
            const err = getLastErrorMessage();
            if (err) {
              reject(new Error(err));
              return;
            }
            resolve(erasedIds ?? []);
          });
        });
      },
      pause(downloadId: number): Promise<void> {
        return new Promise((resolve, reject) => {
          api.downloads.pause(downloadId, () => {
            const err = getLastErrorMessage();
            if (err) {
              reject(new Error(err));
              return;
            }
            resolve();
          });
        });
      },
      resume(downloadId: number): Promise<void> {
        return new Promise((resolve, reject) => {
          api.downloads.resume(downloadId, () => {
            const err = getLastErrorMessage();
            if (err) {
              reject(new Error(err));
              return;
            }
            resolve();
          });
        });
      },
      search(query: { id?: number }): Promise<BrowserDownloadItem[]> {
        return new Promise((resolve, reject) => {
          api.downloads.search(query, (results) => {
            const err = getLastErrorMessage();
            if (err) {
              reject(new Error(err));
              return;
            }
            resolve((results ?? []) as BrowserDownloadItem[]);
          });
        });
      },
    },
    notifications: {
      create(notificationId: string, options: BrowserNotificationOptions): Promise<string> {
        return new Promise((resolve, reject) => {
          api.notifications.create(
            notificationId,
            options as chrome.notifications.NotificationOptions<true>,
            (createdId) => {
              const err = getLastErrorMessage();
              if (err) {
                reject(new Error(err));
                return;
              }
              resolve(createdId);
            },
          );
        });
      },
      clear(notificationId: string): Promise<boolean> {
        return new Promise((resolve, reject) => {
          api.notifications.clear(notificationId, (wasCleared) => {
            const err = getLastErrorMessage();
            if (err) {
              reject(new Error(err));
              return;
            }
            resolve(Boolean(wasCleared));
          });
        });
      },
      onButtonClicked(listener) {
        api.notifications.onButtonClicked.addListener(listener);
      },
      onClicked(listener) {
        api.notifications.onClicked.addListener(listener);
      },
      onClosed(listener) {
        api.notifications.onClosed.addListener(listener);
      },
    },
    contextMenus: {
      removeAll(): Promise<void> {
        return new Promise((resolve) => {
          api.contextMenus.removeAll(() => {
            // Clear any benign error from empty menu state.
            void getLastErrorMessage();
            resolve();
          });
        });
      },
      create(options: BrowserContextMenuCreateOptions): Promise<void> {
        return new Promise((resolve, reject) => {
          api.contextMenus.create(
            {
              id: options.id,
              title: options.title,
              contexts: [...options.contexts] as chrome.contextMenus.ContextType[],
            },
            () => {
              const err = getLastErrorMessage();
              if (err) {
                reject(new Error(err));
                return;
              }
              resolve();
            },
          );
        });
      },
      onClicked(listener) {
        api.contextMenus.onClicked.addListener((info) => {
          listener({
            menuItemId: info.menuItemId,
            linkUrl: info.linkUrl,
            srcUrl: info.srcUrl,
            pageUrl: info.pageUrl,
            mediaType: info.mediaType,
          });
        });
      },
    },
    storage: {
      local: createChromeStorageArea(api.storage.local),
      session: api.storage.session
        ? createChromeStorageArea(api.storage.session)
        : createInMemoryStorageFallback(),
    },
    tabs: {
      create(options: { url: string }): Promise<{ id?: number }> {
        return new Promise((resolve, reject) => {
          api.tabs.create(options, (tab) => {
            const err = getLastErrorMessage();
            if (err) {
              reject(new Error(err));
              return;
            }
            resolve({ id: tab?.id });
          });
        });
      },
    },
    permissions: {
      contains(descriptor: BrowserPermissionsDescriptor): Promise<boolean> {
        return new Promise((resolve) => {
          api.permissions.contains(descriptor, (result) => {
            void getLastErrorMessage();
            resolve(Boolean(result));
          });
        });
      },
      request(descriptor: BrowserPermissionsDescriptor): Promise<boolean> {
        return new Promise((resolve) => {
          api.permissions.request(descriptor, (granted) => {
            void getLastErrorMessage();
            resolve(Boolean(granted));
          });
        });
      },
      remove(descriptor: BrowserPermissionsDescriptor): Promise<boolean> {
        return new Promise((resolve) => {
          api.permissions.remove(descriptor, (removed) => {
            void getLastErrorMessage();
            resolve(Boolean(removed));
          });
        });
      },
      onAdded(listener) {
        api.permissions.onAdded.addListener((perms) => listener(perms));
      },
      onRemoved(listener) {
        api.permissions.onRemoved.addListener((perms) => listener(perms));
      },
    },
    alarms: api.alarms
      ? {
          async create(name, options) {
            api.alarms.create(name, options);
          },
          clear(name: string): Promise<boolean> {
            return new Promise((resolve) => {
              api.alarms.clear(name, (wasCleared) => {
                void getLastErrorMessage();
                resolve(Boolean(wasCleared));
              });
            });
          },
          onAlarm(listener) {
            api.alarms.onAlarm.addListener((alarm) => {
              listener({ name: alarm.name, scheduledTime: alarm.scheduledTime });
            });
          },
        }
      : undefined,
    action: api.action
      ? {
          setBadgeText(text: string): Promise<void> {
            return new Promise((resolve) => {
              api.action.setBadgeText({ text }, () => {
                void getLastErrorMessage();
                resolve();
              });
            });
          },
          setBadgeBackgroundColor(color: string): Promise<void> {
            return new Promise((resolve) => {
              api.action.setBadgeBackgroundColor({ color }, () => {
                void getLastErrorMessage();
                resolve();
              });
            });
          },
        }
      : undefined,
    webRequest: {
      isAvailable(): boolean {
        return Boolean(api.webRequest && typeof api.webRequest.onHeadersReceived?.addListener === "function");
      },
      addHeadersReceivedListener(listener, filter): boolean {
        if (!api.webRequest?.onHeadersReceived) {
          return false;
        }
        if (webRequestListeners.has(listener)) {
          return true;
        }
        const wrapped = (details: chrome.webRequest.WebResponseHeadersDetails) => {
          listener({
            url: details.url,
            type: details.type,
            method: details.method,
            statusCode: details.statusCode,
            responseHeaders: details.responseHeaders,
          });
        };
        try {
          // Strictly observe-only: never request "blocking" or "extraHeaders" (cookies).
          api.webRequest.onHeadersReceived.addListener(
            wrapped,
            { urls: filter.urls, types: [...filter.types] },
            ["responseHeaders"],
          );
          webRequestListeners.set(listener, wrapped);
          return true;
        } catch {
          return false;
        }
      },
      removeHeadersReceivedListener(listener): void {
        const wrapped = webRequestListeners.get(listener);
        if (wrapped && api.webRequest?.onHeadersReceived) {
          api.webRequest.onHeadersReceived.removeListener(wrapped);
          webRequestListeners.delete(listener);
        }
      },
    },
  };
}
