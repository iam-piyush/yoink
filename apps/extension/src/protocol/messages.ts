/**
 * Typed Yoink Native Messaging v1.0 protocol envelopes and strict runtime
 * validators aligned with packages/shared-contracts/native-messaging.schema.json.
 */

export const PROTOCOL_VERSION = "1.0" as const;
export const NATIVE_HOST_NAME = "com.yoink.native_host" as const;
export const DEFAULT_DASHBOARD_URL = "http://127.0.0.1:3000" as const;

export type InterceptionMode = "always" | "ask" | "browser" | "paused";

export type NativeActionType =
  | "ping"
  | "get_status"
  | "enqueue_download"
  | "get_recent_downloads"
  | "open_dashboard";

export const ALLOWED_NATIVE_ACTIONS: ReadonlySet<string> = new Set<NativeActionType>([
  "ping",
  "get_status",
  "enqueue_download",
  "get_recent_downloads",
  "open_dashboard",
]);

export interface NativeRequestEnvelope<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  protocol_version: typeof PROTOCOL_VERSION;
  request_id: string;
  type: NativeActionType;
  payload: TPayload;
}

export interface NativeErrorObject {
  code: string;
  message: string;
}

export interface NativeResponseEnvelope<TData extends Record<string, unknown> = Record<string, unknown>> {
  protocol_version: typeof PROTOCOL_VERSION;
  request_id: string;
  ok: boolean;
  data: TData | null;
  error: NativeErrorObject | null;
}

export interface EnqueueDownloadPayload extends Record<string, unknown> {
  url: string;
  filename?: string | null;
  mime_type?: string | null;
  referrer?: string | null;
  total_bytes?: number | null;
  content_disposition?: string | null;
  source: "extension";
}

export interface PingResponseData extends Record<string, unknown> {
  pong?: boolean;
  host_version?: string;
  version?: string;
  protocol_version?: string;
  backend_reachable?: boolean;
  backend_online?: boolean;
  backend_version?: string | null;
}

export interface StatusResponseData extends Record<string, unknown> {
  backend_reachable?: boolean;
  backend_online?: boolean;
  host_version?: string;
  backend_version?: string | null;
  version?: string | null;
  active_downloads?: number;
  active_count?: number;
  queued_downloads?: number;
  queued_count?: number;
  paused_count?: number;
  total_speed_bps?: number;
  aggregate_speed_bps?: number;
  browser_status?: Record<string, unknown> | string | null;
  dashboard_url?: string;
}

export interface EnqueueDownloadResponseData extends Record<string, unknown> {
  accepted?: boolean;
  download_id?: string | null;
  filename?: string;
  state?: string;
  status?: string;
  reason?: string;
  message?: string;
}

export interface RecentDownloadItem {
  id: string;
  filename: string;
  state: string;
  display_url?: string;
  progress_percent?: number | null;
  created_at?: string;
}

export interface RecentDownloadsResponseData extends Record<string, unknown> {
  items?: RecentDownloadItem[];
  downloads?: RecentDownloadItem[];
}

export interface OpenDashboardResponseData extends Record<string, unknown> {
  opened?: boolean;
  url?: string;
}

const ALLOWED_RESPONSE_KEYS = new Set([
  "protocol_version",
  "request_id",
  "ok",
  "data",
  "error",
]);

const ALLOWED_ERROR_KEYS = new Set(["code", "message"]);

const ALLOWED_ENQUEUE_KEYS = new Set([
  "url",
  "filename",
  "mime_type",
  "referrer",
  "total_bytes",
  "content_disposition",
  "source",
]);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates that a URL uses http: or https: and fits schema length constraints.
 */
export function isValidHttpUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length < 8 || trimmed.length > 8192) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Validates that a dashboard URL points strictly to local loopback.
 */
export function isValidLoopbackDashboardUrl(rawUrl: string): boolean {
  if (!isValidHttpUrl(rawUrl)) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.username || parsed.password) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

export function sanitizeOptionalString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.replace(/[\r\n\0]/g, "").trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

/**
 * Builds and validates an enqueue_download payload with strict allowlisted fields.
 * Cookies, Authorization, and arbitrary headers are structurally impossible to pass.
 */
export function buildEnqueueDownloadPayload(input: {
  url: string;
  filename?: string | null;
  mimeType?: string | null;
  referrer?: string | null;
  totalBytes?: number | null;
  contentDisposition?: string | null;
}): EnqueueDownloadPayload | null {
  if (!isValidHttpUrl(input.url)) {
    return null;
  }

  const totalBytes =
    typeof input.totalBytes === "number" &&
    Number.isFinite(input.totalBytes) &&
    input.totalBytes >= 0
      ? Math.floor(input.totalBytes)
      : null;

  const referrerCandidate = sanitizeOptionalString(input.referrer, 8192);
  const safeReferrer =
    referrerCandidate !== null && isValidHttpUrl(referrerCandidate)
      ? referrerCandidate
      : null;

  const payload: EnqueueDownloadPayload = {
    url: input.url.trim(),
    filename: sanitizeOptionalString(input.filename, 255),
    mime_type: sanitizeOptionalString(input.mimeType, 255),
    referrer: safeReferrer,
    total_bytes: totalBytes,
    content_disposition: sanitizeOptionalString(input.contentDisposition, 1024),
    source: "extension",
  };

  for (const key of Object.keys(payload)) {
    if (!ALLOWED_ENQUEUE_KEYS.has(key)) {
      return null;
    }
  }

  return payload;
}

export function createNativeRequest<TPayload extends Record<string, unknown>>(
  type: NativeActionType,
  requestId: string,
  payload: TPayload = {} as TPayload,
): NativeRequestEnvelope<TPayload> {
  if (!ALLOWED_NATIVE_ACTIONS.has(type)) {
    throw new Error(`Unsupported native messaging action: ${String(type)}`);
  }
  if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 128) {
    throw new Error("request_id must be a non-empty string up to 128 characters");
  }
  return {
    protocol_version: PROTOCOL_VERSION,
    request_id: requestId,
    type,
    payload,
  };
}

export type ResponseValidationResult<TData extends Record<string, unknown>> =
  | { valid: true; envelope: NativeResponseEnvelope<TData> }
  | { valid: false; reason: string };

/**
 * Strictly validates an untrusted Native Messaging response envelope against
 * native-messaging.schema.json and verifies request_id correlation.
 */
export function validateNativeResponse<TData extends Record<string, unknown> = Record<string, unknown>>(
  raw: unknown,
  expectedRequestId: string,
): ResponseValidationResult<TData> {
  if (!isPlainObject(raw)) {
    return { valid: false, reason: "Response must be a JSON object" };
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_RESPONSE_KEYS.has(key)) {
      return { valid: false, reason: `Unexpected response property: ${key}` };
    }
  }

  if (raw.protocol_version !== PROTOCOL_VERSION) {
    return {
      valid: false,
      reason: `Unsupported protocol_version: ${String(raw.protocol_version)}`,
    };
  }

  if (typeof raw.request_id !== "string" || raw.request_id.length === 0) {
    return { valid: false, reason: "Missing or invalid request_id" };
  }

  if (raw.request_id !== expectedRequestId) {
    return {
      valid: false,
      reason: `Mismatched request_id (expected ${expectedRequestId}, got ${raw.request_id})`,
    };
  }

  if (typeof raw.ok !== "boolean") {
    return { valid: false, reason: "Response field 'ok' must be boolean" };
  }

  let data: TData | null = null;
  if (raw.data !== undefined && raw.data !== null) {
    if (!isPlainObject(raw.data)) {
      return { valid: false, reason: "Response field 'data' must be an object or null" };
    }
    data = raw.data as TData;
  }

  let error: NativeErrorObject | null = null;
  if (raw.error !== undefined && raw.error !== null) {
    if (!isPlainObject(raw.error)) {
      return { valid: false, reason: "Response field 'error' must be an object or null" };
    }
    for (const key of Object.keys(raw.error)) {
      if (!ALLOWED_ERROR_KEYS.has(key)) {
        return { valid: false, reason: `Unexpected error property: ${key}` };
      }
    }
    if (typeof raw.error.code !== "string" || typeof raw.error.message !== "string") {
      return {
        valid: false,
        reason: "Response error must include string 'code' and 'message'",
      };
    }
    error = { code: raw.error.code, message: raw.error.message };
  }

  if (!raw.ok && error === null) {
    return { valid: false, reason: "Error response (ok=false) must include error object" };
  }

  return {
    valid: true,
    envelope: {
      protocol_version: PROTOCOL_VERSION,
      request_id: raw.request_id,
      ok: raw.ok,
      data,
      error,
    },
  };
}

/**
 * Redacts query parameter values that commonly hold signatures or tokens
 * before displaying URLs in UI or storing recent handoff summaries.
 */
const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "access_token",
  "auth",
  "auth_token",
  "authorization",
  "password",
  "passwd",
  "secret",
  "sig",
  "signature",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "x-amz-date",
  "x-amz-expires",
  "x-goog-signature",
  "x-goog-credential",
  "x-goog-expires",
  "key",
  "api_key",
  "apikey",
  "jwt",
  "expires",
  "se",
  "sp",
  "sr",
  "sv",
]);

function redactKeyValuePairs(segment: string): string {
  return segment
    .split("&")
    .map((part) => {
      const eqIdx = part.indexOf("=");
      if (eqIdx === -1) {
        return part;
      }
      const rawKey = part.slice(0, eqIdx);
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey);
      } catch {
        // Keep raw key when malformed percent-encoding is present.
      }
      if (SENSITIVE_QUERY_KEYS.has(decodedKey.toLowerCase())) {
        return `${rawKey}=REDACTED`;
      }
      return part;
    })
    .join("&");
}

function redactFragment(hash: string): string {
  if (!hash || hash === "#") {
    return hash;
  }
  const body = hash.slice(1);
  const queryIdx = body.indexOf("?");
  if (queryIdx !== -1) {
    const prefix = body.slice(0, queryIdx + 1);
    const query = body.slice(queryIdx + 1);
    return `#${prefix}${redactKeyValuePairs(query)}`;
  }
  if (body.includes("=")) {
    return `#${redactKeyValuePairs(body)}`;
  }
  return hash;
}

export function redactUrlForDisplay(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username) {
      parsed.username = "REDACTED";
    }
    if (parsed.password) {
      parsed.password = "REDACTED";
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "REDACTED");
      }
    }
    if (parsed.hash) {
      parsed.hash = redactFragment(parsed.hash);
    }
    return parsed.toString();
  } catch {
    return "[invalid-url]";
  }
}
