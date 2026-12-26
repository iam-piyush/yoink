/**
 * MV3 Ephemeral Service Worker Safe State Store.
 *
 * - Persistent user settings live in `chrome.storage.local`.
 * - Transient runtime state (pending ask-mode decisions, anti-loop bypass
 *   caches, handed-off IDs, passive header hints, recent handoffs, last agent
 *   status) lives in `chrome.storage.session` so it survives ~30s worker sleeps.
 * - All session mutations are serialized via an internal async mutex to prevent
 *   lost updates from concurrent browser events.
 */

import type { BrowserAdapter } from "../browser/adapter";
import {
  DEFAULT_DASHBOARD_URL,
  isValidLoopbackDashboardUrl,
  redactUrlForDisplay,
  type InterceptionMode,
} from "../protocol/messages";
import {
  DEFAULT_ENABLED_CATEGORIES,
  normalizeDomainEntry,
  normalizeUrlForBypass,
  type EnabledCategories,
  type ExtensionCategory,
  type SafeHeaderHint,
} from "./classifier";

export const SETTINGS_STORAGE_KEY = "yoink.settings.v1";
export const SESSION_STORAGE_KEY = "yoink.session.v1";

export const HEADER_HINT_TTL_MS = 30_000;
export const HEADER_HINT_MAX_ENTRIES = 100;
export const OBSERVED_META_TTL_MS = 5 * 60_000;
export const OBSERVED_META_MAX_ENTRIES = 100;
export const RECENT_HANDOFF_MAX_ENTRIES = 50;

function randomHexSuffix(): string {
  const bytes = new Uint8Array(4);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
export const DEFAULT_BYPASS_ID_TTL_MS = 5 * 60_000;
export const DEFAULT_BYPASS_URL_TTL_MS = 60_000;
export const DEFAULT_HANDED_OFF_TTL_MS = 10 * 60_000;

export interface ExtensionSettings {
  mode: InterceptionMode;
  minFileSizeBytes: number;
  excludedDomains: string[];
  enabledCategories: EnabledCategories;
  notificationTimeoutSeconds: number;
  passiveHeaderDetection: boolean;
  dashboardUrl: string;
}

export const DEFAULT_SETTINGS: ExtensionSettings = {
  mode: "ask",
  minFileSizeBytes: 0,
  excludedDomains: [],
  enabledCategories: { ...DEFAULT_ENABLED_CATEGORIES },
  notificationTimeoutSeconds: 30,
  passiveHeaderDetection: false,
  dashboardUrl: DEFAULT_DASHBOARD_URL,
};

export interface PendingDecision {
  downloadId: number;
  url: string;
  displayUrl: string;
  filename: string | null;
  mimeType: string | null;
  referrer: string | null;
  totalBytes: number | null;
  contentDisposition: string | null;
  notificationId: string;
  createdAt: number;
  expiresAt: number;
  paused: boolean;
}

export interface CachedHeaderHint extends SafeHeaderHint {
  capturedAt: number;
  expiresAt: number;
}

export interface ObservedDownloadMeta {
  url: string;
  referrer: string | null;
  mimeType: string | null;
  totalBytes: number | null;
  filename: string | null;
  byExtensionId: string | null;
  createdAt: number;
  expiresAt: number;
}

export type HandoffOutcome =
  | "accepted"
  | "fallback_browser"
  | "user_browser"
  | "timeout_browser"
  | "error";

export interface LocalHandoffRecord {
  id: string;
  displayUrl: string;
  filename: string | null;
  downloadId: string | null;
  status: HandoffOutcome;
  message: string;
  timestamp: number;
  source: "intercept" | "context_menu" | "popup";
}

export type ConnectionState = "online" | "host_only" | "offline";

export interface AgentStatusSnapshot {
  connection: ConnectionState;
  hostAvailable: boolean;
  backendOnline: boolean;
  activeDownloads: number;
  queuedDownloads: number;
  pausedCount: number;
  totalSpeedBps: number;
  hostVersion: string | null;
  backendVersion: string | null;
  browserStatus: Record<string, unknown> | string | null;
  errorCode: string | null;
  errorMessage: string | null;
  checkedAt: number;
}

export interface SessionState {
  pendingDecisions: Record<string, PendingDecision>;
  bypassIds: Record<string, number>;
  bypassUrls: Record<string, number>;
  handedOffIds: Record<string, number>;
  headerHints: Record<string, CachedHeaderHint>;
  observedDownloads: Record<string, ObservedDownloadMeta>;
  recentHandoffs: LocalHandoffRecord[];
  lastStatus: AgentStatusSnapshot | null;
}

export function createEmptySessionState(): SessionState {
  return {
    pendingDecisions: {},
    bypassIds: {},
    bypassUrls: {},
    handedOffIds: {},
    headerHints: {},
    observedDownloads: {},
    recentHandoffs: [],
    lastStatus: null,
  };
}

const VALID_MODES: ReadonlySet<InterceptionMode> = new Set([
  "always",
  "ask",
  "browser",
  "paused",
]);

const CATEGORY_KEYS: readonly ExtensionCategory[] = [
  "documents",
  "archives",
  "software",
  "videos",
  "music",
  "images",
  "genericBinary",
];

export function sanitizeSettings(raw: unknown, fallback: ExtensionSettings = DEFAULT_SETTINGS): ExtensionSettings {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      ...fallback,
      excludedDomains: [...fallback.excludedDomains],
      enabledCategories: { ...fallback.enabledCategories },
    };
  }
  const obj = raw as Record<string, unknown>;

  const mode =
    typeof obj.mode === "string" && VALID_MODES.has(obj.mode as InterceptionMode)
      ? (obj.mode as InterceptionMode)
      : fallback.mode;

  const minFileSizeBytes =
    typeof obj.minFileSizeBytes === "number" &&
    Number.isFinite(obj.minFileSizeBytes) &&
    obj.minFileSizeBytes >= 0
      ? Math.min(Math.floor(obj.minFileSizeBytes), 100 * 1024 * 1024 * 1024)
      : fallback.minFileSizeBytes;

  const notificationTimeoutSeconds =
    typeof obj.notificationTimeoutSeconds === "number" &&
    Number.isFinite(obj.notificationTimeoutSeconds)
      ? Math.max(5, Math.min(300, Math.floor(obj.notificationTimeoutSeconds)))
      : fallback.notificationTimeoutSeconds;

  const passiveHeaderDetection =
    typeof obj.passiveHeaderDetection === "boolean"
      ? obj.passiveHeaderDetection
      : fallback.passiveHeaderDetection;

  const dashboardUrl =
    typeof obj.dashboardUrl === "string" && isValidLoopbackDashboardUrl(obj.dashboardUrl)
      ? obj.dashboardUrl.trim().replace(/\/+$/, "")
      : fallback.dashboardUrl;

  let excludedDomains = [...fallback.excludedDomains];
  if (Array.isArray(obj.excludedDomains)) {
    const deduped = new Set<string>();
    for (const item of obj.excludedDomains) {
      if (typeof item === "string") {
        const normalized = normalizeDomainEntry(item);
        if (normalized) {
          deduped.add(normalized);
        }
      }
    }
    excludedDomains = [...deduped].slice(0, 500);
  }

  const enabledCategories: EnabledCategories = { ...fallback.enabledCategories };
  if (typeof obj.enabledCategories === "object" && obj.enabledCategories !== null) {
    const catObj = obj.enabledCategories as Record<string, unknown>;
    for (const key of CATEGORY_KEYS) {
      if (typeof catObj[key] === "boolean") {
        enabledCategories[key] = catObj[key];
      }
    }
  }

  return {
    mode,
    minFileSizeBytes,
    excludedDomains,
    enabledCategories,
    notificationTimeoutSeconds,
    passiveHeaderDetection,
    dashboardUrl,
  };
}

function pruneExpiryMap(map: Record<string, number>, now: number): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [k, expiresAt] of Object.entries(map)) {
    if (typeof expiresAt === "number" && expiresAt > now) {
      next[k] = expiresAt;
    }
  }
  return next;
}

function pruneTimedMap<T extends { expiresAt: number; capturedAt?: number; createdAt?: number }>(
  map: Record<string, T>,
  now: number,
  maxEntries: number,
): Record<string, T> {
  const alive = Object.entries(map).filter(([, entry]) => entry && entry.expiresAt > now);
  if (alive.length > maxEntries) {
    alive.sort((a, b) => {
      const ta = a[1].capturedAt ?? a[1].createdAt ?? a[1].expiresAt;
      const tb = b[1].capturedAt ?? b[1].createdAt ?? b[1].expiresAt;
      return tb - ta;
    });
    alive.length = maxEntries;
  }
  return Object.fromEntries(alive);
}

export class StateStore {
  private sessionQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly adapter: BrowserAdapter,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async getSettings(): Promise<ExtensionSettings> {
    const raw = await this.adapter.storage.local.get(SETTINGS_STORAGE_KEY);
    return sanitizeSettings(raw[SETTINGS_STORAGE_KEY], DEFAULT_SETTINGS);
  }

  async saveSettings(patch: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
    const current = await this.getSettings();
    const merged = sanitizeSettings({ ...current, ...patch }, current);
    await this.adapter.storage.local.set({ [SETTINGS_STORAGE_KEY]: merged });
    return merged;
  }

  private runSessionOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.sessionQueue.then(fn, fn);
    this.sessionQueue = next.catch(() => undefined);
    return next;
  }

  private async readRawSession(): Promise<SessionState> {
    const raw = await this.adapter.storage.session.get(SESSION_STORAGE_KEY);
    const stored = raw[SESSION_STORAGE_KEY];
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) {
      return createEmptySessionState();
    }
    const obj = stored as Partial<SessionState>;
    const t = this.now();
    return {
      pendingDecisions:
        typeof obj.pendingDecisions === "object" && obj.pendingDecisions !== null
          ? { ...obj.pendingDecisions }
          : {},
      bypassIds: pruneExpiryMap(obj.bypassIds ?? {}, t),
      bypassUrls: pruneExpiryMap(obj.bypassUrls ?? {}, t),
      handedOffIds: pruneExpiryMap(obj.handedOffIds ?? {}, t),
      headerHints: pruneTimedMap(obj.headerHints ?? {}, t, HEADER_HINT_MAX_ENTRIES),
      observedDownloads: pruneTimedMap(obj.observedDownloads ?? {}, t, OBSERVED_META_MAX_ENTRIES),
      recentHandoffs: Array.isArray(obj.recentHandoffs)
        ? obj.recentHandoffs.slice(0, RECENT_HANDOFF_MAX_ENTRIES)
        : [],
      lastStatus: obj.lastStatus ?? null,
    };
  }

  private async writeRawSession(state: SessionState): Promise<void> {
    await this.adapter.storage.session.set({ [SESSION_STORAGE_KEY]: state });
  }

  getSession(): Promise<SessionState> {
    return this.runSessionOp(() => this.readRawSession());
  }

  updateSession<T>(updater: (state: SessionState, now: number) => T): Promise<T> {
    return this.runSessionOp(async () => {
      const state = await this.readRawSession();
      const result = updater(state, this.now());
      await this.writeRawSession(state);
      return result;
    });
  }

  async addPendingDecision(decision: PendingDecision): Promise<void> {
    await this.updateSession((state) => {
      state.pendingDecisions[String(decision.downloadId)] = decision;
    });
  }

  /** Atomically removes and returns a pending decision (prevents double-click races). */
  async takePendingDecision(downloadId: number): Promise<PendingDecision | null> {
    return this.updateSession((state) => {
      const key = String(downloadId);
      const existing = state.pendingDecisions[key] ?? null;
      if (existing) {
        delete state.pendingDecisions[key];
      }
      return existing;
    });
  }

  async takePendingByNotificationId(notificationId: string): Promise<PendingDecision | null> {
    return this.updateSession((state) => {
      for (const [key, entry] of Object.entries(state.pendingDecisions)) {
        if (entry.notificationId === notificationId) {
          delete state.pendingDecisions[key];
          return entry;
        }
      }
      return null;
    });
  }

  async takeExpiredPendingDecisions(): Promise<PendingDecision[]> {
    return this.updateSession((state, now) => {
      const expired: PendingDecision[] = [];
      for (const [key, entry] of Object.entries(state.pendingDecisions)) {
        if (entry.expiresAt <= now) {
          expired.push(entry);
          delete state.pendingDecisions[key];
        }
      }
      return expired;
    });
  }

  async addBypass(
    downloadId: number,
    url: string | null,
    idTtlMs = DEFAULT_BYPASS_ID_TTL_MS,
    urlTtlMs = DEFAULT_BYPASS_URL_TTL_MS,
  ): Promise<void> {
    await this.updateSession((state, now) => {
      state.bypassIds[String(downloadId)] = now + idTtlMs;
      if (url) {
        const normalized = normalizeUrlForBypass(url);
        if (normalized) {
          state.bypassUrls[normalized] = now + urlTtlMs;
        }
      }
    });
  }

  async markHandedOff(downloadId: number, ttlMs = DEFAULT_HANDED_OFF_TTL_MS): Promise<void> {
    await this.updateSession((state, now) => {
      state.handedOffIds[String(downloadId)] = now + ttlMs;
    });
  }

  async recordHeaderHint(rawUrl: string, hint: SafeHeaderHint): Promise<void> {
    const normalized = normalizeUrlForBypass(rawUrl);
    if (!normalized) {
      return;
    }
    await this.updateSession((state, now) => {
      state.headerHints[normalized] = {
        ...hint,
        capturedAt: now,
        expiresAt: now + HEADER_HINT_TTL_MS,
      };
      state.headerHints = pruneTimedMap(state.headerHints, now, HEADER_HINT_MAX_ENTRIES);
    });
  }

  async getHeaderHint(rawUrl: string): Promise<CachedHeaderHint | null> {
    const normalized = normalizeUrlForBypass(rawUrl);
    if (!normalized) {
      return null;
    }
    const session = await this.getSession();
    const hint = session.headerHints[normalized] ?? null;
    if (!hint || hint.expiresAt <= this.now()) {
      return null;
    }
    return hint;
  }

  async recordObservedDownload(
    downloadId: number,
    meta: Omit<ObservedDownloadMeta, "createdAt" | "expiresAt">,
  ): Promise<void> {
    await this.updateSession((state, now) => {
      state.observedDownloads[String(downloadId)] = {
        ...meta,
        createdAt: now,
        expiresAt: now + OBSERVED_META_TTL_MS,
      };
      state.observedDownloads = pruneTimedMap(
        state.observedDownloads,
        now,
        OBSERVED_META_MAX_ENTRIES,
      );
    });
  }

  async appendHandoff(entry: {
    url: string;
    filename: string | null;
    downloadId: string | null;
    status: HandoffOutcome;
    message: string;
    source: "intercept" | "context_menu" | "popup";
  }): Promise<LocalHandoffRecord> {
    const now = this.now();
    const record: LocalHandoffRecord = {
      id: `${now}-${randomHexSuffix()}`,
      displayUrl: redactUrlForDisplay(entry.url),
      filename: entry.filename,
      downloadId: entry.downloadId,
      status: entry.status,
      message: entry.message,
      timestamp: now,
      source: entry.source,
    };
    await this.updateSession((state) => {
      state.recentHandoffs = [record, ...state.recentHandoffs].slice(
        0,
        RECENT_HANDOFF_MAX_ENTRIES,
      );
    });
    return record;
  }

  async clearRecentHandoffs(): Promise<void> {
    await this.updateSession((state) => {
      state.recentHandoffs = [];
    });
  }

  async setLastStatus(status: AgentStatusSnapshot): Promise<void> {
    await this.updateSession((state) => {
      state.lastStatus = status;
    });
  }
}
