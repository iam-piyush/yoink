/**
 * Typed internal runtime messaging contract between popup/options UI and the
 * Yoink MV3 service worker. Never crosses into web pages or native host.
 */

import type {
  AgentStatusSnapshot,
  ExtensionSettings,
  LocalHandoffRecord,
  PendingDecision,
} from "../core/state";
import type { NativeClientError } from "../core/native-client";

export type UiRequest =
  | { type: "GET_UI_STATE" }
  | { type: "REFRESH_STATUS" }
  | { type: "UPDATE_SETTINGS"; patch: Partial<ExtensionSettings> }
  | { type: "ENQUEUE_MANUAL_URL"; url: string; filename?: string | null }
  | { type: "DECIDE_PENDING"; downloadId: number; decision: "yoink" | "browser" }
  | { type: "OPEN_DASHBOARD" }
  | { type: "PING_HOST" }
  | { type: "CLEAR_RECENT_HANDOFFS" }
  | { type: "SYNC_PASSIVE_LISTENER" }
  | { type: "OPEN_OPTIONS" };

export interface UiStateSnapshot {
  settings: ExtensionSettings;
  status: AgentStatusSnapshot | null;
  pendingDecisions: PendingDecision[];
  recentHandoffs: LocalHandoffRecord[];
  extensionId: string;
  extensionVersion: string;
  passivePermissionGranted: boolean;
}

export interface PingDiagnosticResult {
  ok: boolean;
  latencyMs: number;
  hostVersion: string | null;
  backendReachable: boolean;
  backendVersion: string | null;
  protocolVersion: string | null;
  error: NativeClientError | null;
}

export interface EnqueueManualResult {
  accepted: boolean;
  downloadId: string | null;
  message: string;
  error?: NativeClientError;
}

export interface DecidePendingResult {
  ok: boolean;
  outcome: "accepted" | "fallback_browser" | "user_browser" | "timeout_browser" | "not_found";
  message: string;
}

export interface OpenDashboardResult {
  ok: boolean;
  method: "native_host" | "browser_tab" | "blocked";
  url: string | null;
  message: string;
}

export type UiResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string };

export const OPTIONAL_PASSIVE_PERMISSIONS = {
  permissions: ["webRequest"],
  origins: ["http://*/*", "https://*/*"],
} as const;
