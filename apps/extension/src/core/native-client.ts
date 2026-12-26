/**
 * Stateless MV3-friendly Native Messaging client for `com.yoink.native_host`.
 *
 * Uses `sendNativeMessage` (one shot per request) instead of holding long-lived
 * ports open across ephemeral service worker terminations. Enforces request ID
 * correlation, strict response schema validation, timeouts, and clean error codes.
 */

import type { BrowserAdapter } from "../browser/adapter";
import {
  NATIVE_HOST_NAME,
  PROTOCOL_VERSION,
  buildEnqueueDownloadPayload,
  createNativeRequest,
  validateNativeResponse,
  type EnqueueDownloadResponseData,
  type NativeActionType,
  type NativeResponseEnvelope,
  type OpenDashboardResponseData,
  type PingResponseData,
  type RecentDownloadsResponseData,
  type StatusResponseData,
} from "../protocol/messages";

export type NativeClientErrorCode =
  | "HOST_UNAVAILABLE"
  | "BACKEND_OFFLINE"
  | "TIMEOUT"
  | "INVALID_RESPONSE"
  | "INVALID_REQUEST"
  | "REJECTED";

export interface NativeClientError {
  code: NativeClientErrorCode;
  message: string;
  hostErrorCode?: string;
}

export type NativeCallResult<TData extends Record<string, unknown>> =
  | {
      ok: true;
      data: TData;
      requestId: string;
      latencyMs: number;
    }
  | {
      ok: false;
      error: NativeClientError;
      requestId: string;
      latencyMs: number;
    };

export interface NativeClientOptions {
  hostName?: string;
  timeoutMs?: number;
  generateRequestId?: () => string;
  now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 5_000;

function defaultRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    // RFC 4122 version 4 & variant bits
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }
  throw new Error("Cryptographically secure random generator (Web Crypto API) is unavailable");
}

function classifyTransportError(message: string): NativeClientErrorCode {
  const lower = message.toLowerCase();
  if (
    lower.includes("not found") ||
    lower.includes("exited") ||
    lower.includes("disconnected") ||
    lower.includes("forbidden") ||
    lower.includes("access to the specified native messaging host") ||
    lower.includes("failed to connect") ||
    lower.includes("unavailable")
  ) {
    return "HOST_UNAVAILABLE";
  }
  if (lower.includes("offline") || lower.includes("econnrefused") || lower.includes("connection refused")) {
    return "BACKEND_OFFLINE";
  }
  return "HOST_UNAVAILABLE";
}

function classifyHostErrorCode(code: string, message: string): NativeClientErrorCode {
  const upper = code.toUpperCase();
  const lowerMsg = message.toLowerCase();
  if (
    upper === "BACKEND_OFFLINE" ||
    upper === "BACKEND_UNAVAILABLE" ||
    upper === "AGENT_OFFLINE" ||
    upper === "CONNECTION_REFUSED" ||
    upper === "UNREACHABLE" ||
    lowerMsg.includes("offline") ||
    lowerMsg.includes("connection refused")
  ) {
    return "BACKEND_OFFLINE";
  }
  if (upper === "TIMEOUT") {
    return "TIMEOUT";
  }
  if (upper === "INVALID_RESPONSE") {
    return "INVALID_RESPONSE";
  }
  if (upper === "INVALID_REQUEST" || upper === "VALIDATION_ERROR") {
    return "INVALID_REQUEST";
  }
  return "REJECTED";
}

export class NativeClient {
  private readonly hostName: string;
  private readonly timeoutMs: number;
  private readonly generateRequestId: () => string;
  private readonly now: () => number;

  constructor(
    private readonly adapter: BrowserAdapter,
    options: NativeClientOptions = {},
  ) {
    this.hostName = options.hostName ?? NATIVE_HOST_NAME;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.generateRequestId = options.generateRequestId ?? defaultRequestId;
    this.now = options.now ?? (() => Date.now());
  }

  async send<TData extends Record<string, unknown>>(
    action: NativeActionType,
    payload: Record<string, unknown> = {},
    timeoutOverrideMs?: number,
  ): Promise<NativeCallResult<TData>> {
    const requestId = this.generateRequestId();
    const startedAt = this.now();
    const effectiveTimeoutMs = timeoutOverrideMs ?? this.timeoutMs;

    let requestEnvelope;
    try {
      requestEnvelope = createNativeRequest(action, requestId, payload);
    } catch (error) {
      return {
        ok: false,
        requestId,
        latencyMs: Math.max(0, this.now() - startedAt),
        error: {
          code: "INVALID_REQUEST",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new TimeoutSentinelError(`Native host timed out after ${effectiveTimeoutMs}ms`));
      }, effectiveTimeoutMs);
    });

    let rawResponse: unknown;
    try {
      rawResponse = await Promise.race([
        this.adapter.runtime.sendNativeMessage(this.hostName, requestEnvelope),
        timeoutPromise,
      ]);
    } catch (error) {
      const latencyMs = Math.max(0, this.now() - startedAt);
      if (error instanceof TimeoutSentinelError) {
        return {
          ok: false,
          requestId,
          latencyMs,
          error: {
            code: "TIMEOUT",
            message: error.message,
          },
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        requestId,
        latencyMs,
        error: {
          code: classifyTransportError(message),
          message,
        },
      };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }

    const latencyMs = Math.max(0, this.now() - startedAt);
    const validation = validateNativeResponse<TData>(rawResponse, requestId);
    if (!validation.valid) {
      return {
        ok: false,
        requestId,
        latencyMs,
        error: {
          code: "INVALID_RESPONSE",
          message: validation.reason,
        },
      };
    }

    const envelope: NativeResponseEnvelope<TData> = validation.envelope;
    if (!envelope.ok) {
      const hostErr = envelope.error ?? {
        code: "UNKNOWN_ERROR",
        message: "Native host returned an error",
      };
      return {
        ok: false,
        requestId,
        latencyMs,
        error: {
          code: classifyHostErrorCode(hostErr.code, hostErr.message),
          message: hostErr.message,
          hostErrorCode: hostErr.code,
        },
      };
    }

    return {
      ok: true,
      requestId,
      latencyMs,
      data: (envelope.data ?? {}) as TData,
    };
  }

  ping(): Promise<NativeCallResult<PingResponseData>> {
    return this.send<PingResponseData>("ping", {}, Math.min(this.timeoutMs, 3_000));
  }

  getStatus(): Promise<NativeCallResult<StatusResponseData>> {
    return this.send<StatusResponseData>("get_status", {}, Math.min(this.timeoutMs, 3_000));
  }

  getRecentDownloads(limit = 10): Promise<NativeCallResult<RecentDownloadsResponseData>> {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    return this.send<RecentDownloadsResponseData>("get_recent_downloads", { limit: safeLimit });
  }

  openDashboard(): Promise<NativeCallResult<OpenDashboardResponseData>> {
    return this.send<OpenDashboardResponseData>("open_dashboard", {});
  }

  async enqueueDownload(input: {
    url: string;
    filename?: string | null;
    mimeType?: string | null;
    referrer?: string | null;
    totalBytes?: number | null;
    contentDisposition?: string | null;
  }): Promise<
    | {
        accepted: true;
        downloadId: string;
        data: EnqueueDownloadResponseData;
        latencyMs: number;
      }
    | {
        accepted: false;
        error: NativeClientError;
        latencyMs: number;
      }
  > {
    const payload = buildEnqueueDownloadPayload(input);
    if (!payload) {
      return {
        accepted: false,
        latencyMs: 0,
        error: {
          code: "INVALID_REQUEST",
          message: "Only valid http/https download URLs can be sent to Yoink",
        },
      };
    }

    const result = await this.send<EnqueueDownloadResponseData>("enqueue_download", payload);
    if (!result.ok) {
      return {
        accepted: false,
        latencyMs: result.latencyMs,
        error: result.error,
      };
    }

    // Strict acceptance check: never cancel Chrome's download unless native host
    // explicitly confirms acceptance AND returns a non-empty string download_id.
    const acceptedFlag = result.data.accepted === true;
    const rawId = result.data.download_id;
    const validId = typeof rawId === "string" && rawId.trim().length > 0;

    if (!acceptedFlag || !validId) {
      return {
        accepted: false,
        latencyMs: result.latencyMs,
        error: {
          code: "REJECTED",
          message:
            typeof result.data.reason === "string"
              ? result.data.reason
              : typeof result.data.message === "string"
                ? result.data.message
                : !validId && acceptedFlag
                  ? "Yoink did not return a download_id confirming job creation"
                  : "Yoink did not accept the download request",
        },
      };
    }

    return {
      accepted: true,
      downloadId: rawId.trim(),
      data: result.data,
      latencyMs: result.latencyMs,
    };
  }

  getProtocolVersion(): string {
    return PROTOCOL_VERSION;
  }

  getHostName(): string {
    return this.hostName;
  }
}

class TimeoutSentinelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutSentinelError";
  }
}
