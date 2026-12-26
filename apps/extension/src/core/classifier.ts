/**
 * Pure, testable download eligibility & classification engine.
 *
 * Evaluates MIME type, Content-Disposition, filename/URL extension, minimum
 * file size threshold, scheme, excluded domains, mode, and anti-loop bypass
 * caches — never relying solely on file extensions.
 *
 * Privacy guarantee: never extracts, stores, or forwards Authorization,
 * Cookie, Set-Cookie, or other sensitive headers.
 */

import type { BrowserHeaderEntry } from "../browser/adapter";
import type { InterceptionMode } from "../protocol/messages";

export type ExtensionCategory =
  | "documents"
  | "archives"
  | "software"
  | "videos"
  | "music"
  | "images"
  | "genericBinary";

export type EnabledCategories = Record<ExtensionCategory, boolean>;

export const DEFAULT_ENABLED_CATEGORIES: EnabledCategories = {
  documents: true,
  archives: true,
  software: true,
  videos: true,
  music: true,
  images: true,
  genericBinary: true,
};

export const CATEGORY_EXTENSIONS: Record<Exclude<ExtensionCategory, "genericBinary">, readonly string[]> = {
  documents: ["pdf", "csv", "xlsx", "xls", "docx", "doc", "pptx", "ppt", "odt", "ods", "odp", "rtf", "epub"],
  archives: ["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "zst"],
  software: ["exe", "msi", "iso", "dmg", "pkg", "deb", "rpm", "appimage", "apk", "bin"],
  videos: ["mp4", "mkv", "webm", "avi", "mov", "flv", "wmv", "m4v"],
  music: ["mp3", "flac", "wav", "aac", "ogg", "m4a", "opus", "wma"],
  images: ["png", "jpg", "jpeg", "webp", "svg", "gif", "bmp", "tiff", "ico", "avif"],
};

const EXTENSION_TO_CATEGORY = new Map<string, Exclude<ExtensionCategory, "genericBinary">>();
for (const [category, extensions] of Object.entries(CATEGORY_EXTENSIONS) as Array<
  [Exclude<ExtensionCategory, "genericBinary">, readonly string[]]
>) {
  for (const ext of extensions) {
    EXTENSION_TO_CATEGORY.set(ext, category);
  }
}

const GENERIC_BINARY_MIMES = new Set([
  "application/octet-stream",
  "binary/octet-stream",
  "application/x-binary",
  "application/force-download",
]);

const EXACT_MIME_TO_CATEGORY = new Map<string, ExtensionCategory>([
  // Documents
  ["application/pdf", "documents"],
  ["text/csv", "documents"],
  ["application/csv", "documents"],
  ["application/vnd.ms-excel", "documents"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "documents"],
  ["application/msword", "documents"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "documents"],
  ["application/vnd.ms-powerpoint", "documents"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "documents"],
  ["application/vnd.oasis.opendocument.text", "documents"],
  ["application/vnd.oasis.opendocument.spreadsheet", "documents"],
  ["application/vnd.oasis.opendocument.presentation", "documents"],
  ["application/epub+zip", "documents"],
  ["application/rtf", "documents"],
  // Archives
  ["application/zip", "archives"],
  ["application/x-zip-compressed", "archives"],
  ["application/x-rar-compressed", "archives"],
  ["application/vnd.rar", "archives"],
  ["application/x-7z-compressed", "archives"],
  ["application/x-tar", "archives"],
  ["application/gzip", "archives"],
  ["application/x-gzip", "archives"],
  ["application/x-bzip2", "archives"],
  ["application/x-xz", "archives"],
  ["application/zstd", "archives"],
  // Software
  ["application/x-msdownload", "software"],
  ["application/x-msdos-program", "software"],
  ["application/x-msi", "software"],
  ["application/x-iso9660-image", "software"],
  ["application/x-apple-diskimage", "software"],
  ["application/vnd.apple.installer+xml", "software"],
  ["application/x-debian-package", "software"],
  ["application/vnd.debian.binary-package", "software"],
  ["application/x-rpm", "software"],
  ["application/vnd.android.package-archive", "software"],
  ["application/x-executable", "software"],
  ["application/x-elf", "software"],
  // Generic binary
  ["application/octet-stream", "genericBinary"],
  ["binary/octet-stream", "genericBinary"],
  ["application/x-binary", "genericBinary"],
  ["application/force-download", "genericBinary"],
]);

/** Streaming playlist manifests are intentionally excluded (HLS/DASH/DRM unsupported). */
const STREAM_MANIFEST_MIMES = new Set([
  "application/vnd.apple.mpegurl",
  "application/x-mpegurl",
  "audio/mpegurl",
  "audio/x-mpegurl",
  "application/dash+xml",
]);

/** Only these non-sensitive response header names are ever read or stored. */
export const SAFE_RESPONSE_HEADER_NAMES: ReadonlySet<string> = new Set([
  "content-disposition",
  "content-type",
  "content-length",
]);

export interface SafeHeaderHint {
  contentDisposition: string | null;
  contentType: string | null;
  contentLength: number | null;
}

export interface BypassSnapshot {
  bypassIds: Record<string, number>;
  bypassUrls: Record<string, number>;
  handedOffIds: Record<string, number>;
}

export interface ClassificationConfig {
  mode: InterceptionMode;
  minFileSizeBytes: number;
  excludedDomains: readonly string[];
  enabledCategories: EnabledCategories;
}

export interface DownloadCandidate {
  downloadId: number;
  url: string;
  filename?: string | null;
  mimeType?: string | null;
  contentDisposition?: string | null;
  totalBytes?: number | null;
  byExtensionId?: string | null;
  selfExtensionId?: string | null;
}

export type SkipReason =
  | "mode_browser"
  | "mode_paused"
  | "self_initiated"
  | "unsupported_scheme"
  | "invalid_url"
  | "already_handed_off"
  | "bypassed_id"
  | "bypassed_url"
  | "excluded_domain"
  | "stream_manifest"
  | "below_min_size"
  | "not_eligible_type"
  | "category_disabled";

export type ClassificationSignal = "content_disposition" | "mime_type" | "extension";

export type ClassificationDecision =
  | {
      shouldIntercept: true;
      action: "always" | "ask";
      category: ExtensionCategory | "attachment";
      signals: ClassificationSignal[];
      resolvedFilename: string | null;
      normalizedUrl: string;
      hostname: string;
    }
  | {
      shouldIntercept: false;
      reason: SkipReason;
    };

/** Normalizes a URL for bypass lookup: drops fragment (#...), retains query string. */
export function normalizeUrlForBypass(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export function normalizeDomainEntry(entry: string): string | null {
  const trimmed = entry.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  let candidate = trimmed;
  if (candidate.includes("://")) {
    try {
      candidate = new URL(candidate).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    candidate = candidate.split("/")[0] ?? "";
    candidate = candidate.split(":")[0] ?? "";
  }
  candidate = candidate.replace(/^\*\./, "").replace(/^\.+/, "").replace(/\.+$/, "");
  if (!candidate || !/^[a-z0-9.-]+$/.test(candidate)) {
    return null;
  }
  return candidate;
}

export function isDomainExcluded(hostname: string, excludedDomains: readonly string[]): boolean {
  const normalizedHost = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!normalizedHost) {
    return false;
  }
  for (const rawEntry of excludedDomains) {
    const domain = normalizeDomainEntry(rawEntry);
    if (!domain) {
      continue;
    }
    if (normalizedHost === domain || normalizedHost.endsWith(`.${domain}`)) {
      return true;
    }
  }
  return false;
}

export function normalizeMimeType(rawMime: string | null | undefined): string | null {
  if (typeof rawMime !== "string") {
    return null;
  }
  const base = rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
  return base.length > 0 ? base : null;
}

export function sanitizeBasename(rawName: string): string | null {
  // Strip any directory traversal or path separators from remote headers/URLs.
  const withoutNulls = rawName.replace(/[\r\n\0]/g, "").trim();
  const base = withoutNulls.split(/[\\/]/).pop()?.trim() ?? "";
  if (!base || base === "." || base === "..") {
    return null;
  }
  return base.length > 255 ? base.slice(0, 255) : base;
}

export function parseContentDisposition(headerValue: string | null | undefined): {
  isAttachment: boolean;
  filename: string | null;
} {
  if (typeof headerValue !== "string" || headerValue.trim().length === 0) {
    return { isAttachment: false, filename: null };
  }

  const isAttachment = /^\s*attachment\b/i.test(headerValue);

  // Prefer RFC 5987 filename*=charset'lang'percent-encoded-value
  const extendedMatch = headerValue.match(/filename\*\s*=\s*([^;]+)/i);
  if (extendedMatch?.[1]) {
    const rawVal = extendedMatch[1].trim().replace(/^"(.*)"$/, "$1");
    const parts = rawVal.split("'");
    const encoded = parts.length >= 3 ? parts.slice(2).join("'") : rawVal;
    try {
      const decoded = decodeURIComponent(encoded);
      const safe = sanitizeBasename(decoded);
      if (safe) {
        return { isAttachment, filename: safe };
      }
    } catch {
      const safe = sanitizeBasename(encoded);
      if (safe) {
        return { isAttachment, filename: safe };
      }
    }
  }

  const quotedMatch = headerValue.match(/filename\s*=\s*"((?:\\.|[^"\\])*)"/i);
  if (quotedMatch?.[1]) {
    const unescaped = quotedMatch[1].replace(/\\(.)/g, "$1");
    const safe = sanitizeBasename(unescaped);
    if (safe) {
      return { isAttachment, filename: safe };
    }
  }

  const tokenMatch = headerValue.match(/filename\s*=\s*([^;\s"]+)/i);
  if (tokenMatch?.[1]) {
    const safe = sanitizeBasename(tokenMatch[1]);
    if (safe) {
      return { isAttachment, filename: safe };
    }
  }

  return { isAttachment, filename: null };
}

export function extractExtensionFromPath(nameOrPath: string | null | undefined): string | null {
  if (typeof nameOrPath !== "string" || nameOrPath.trim().length === 0) {
    return null;
  }
  const clean = nameOrPath.split(/[?#]/)[0] ?? "";
  const base = clean.split(/[\\/]/).pop() ?? "";
  const lastDot = base.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === base.length - 1) {
    return null;
  }
  const ext = base.slice(lastDot + 1).trim().toLowerCase();
  return /^[a-z0-9]{1,12}$/.test(ext) ? ext : null;
}

export function classifyMimeType(mime: string | null): ExtensionCategory | null {
  if (!mime) {
    return null;
  }
  const exact = EXACT_MIME_TO_CATEGORY.get(mime);
  if (exact) {
    return exact;
  }
  if (mime.startsWith("video/")) {
    return "videos";
  }
  if (mime.startsWith("audio/")) {
    return "music";
  }
  if (mime.startsWith("image/")) {
    return "images";
  }
  return null;
}

/**
 * Extracts strictly allowlisted non-sensitive response header metadata.
 * Authorization, Cookie, Set-Cookie, Proxy-Authorization, and all other
 * headers are discarded unconditionally.
 */
export function extractSafeHeaderHints(
  responseHeaders: ReadonlyArray<BrowserHeaderEntry> | undefined,
): SafeHeaderHint | null {
  if (!responseHeaders || responseHeaders.length === 0) {
    return null;
  }

  let contentDisposition: string | null = null;
  let contentType: string | null = null;
  let contentLength: number | null = null;

  for (const header of responseHeaders) {
    const name = header.name?.toLowerCase().trim();
    if (!name || !SAFE_RESPONSE_HEADER_NAMES.has(name)) {
      continue;
    }
    const rawValue = typeof header.value === "string" ? header.value.replace(/[\r\n\0]/g, "").trim() : "";
    if (!rawValue) {
      continue;
    }
    if (name === "content-disposition") {
      contentDisposition = rawValue.slice(0, 1024);
    } else if (name === "content-type") {
      contentType = rawValue.slice(0, 255);
    } else if (name === "content-length") {
      const parsed = Number(rawValue);
      if (Number.isFinite(parsed) && parsed >= 0) {
        contentLength = Math.floor(parsed);
      }
    }
  }

  if (contentDisposition === null && contentType === null && contentLength === null) {
    return null;
  }

  return { contentDisposition, contentType, contentLength };
}

/**
 * Returns true if the passive response headers represent a downloadable file
 * worth briefly caching (avoids caching ordinary HTML page navigations).
 */
export function isInterestingHeaderHint(hint: SafeHeaderHint): boolean {
  const disposition = parseContentDisposition(hint.contentDisposition);
  if (disposition.isAttachment) {
    return true;
  }
  const mime = normalizeMimeType(hint.contentType);
  if (!mime || STREAM_MANIFEST_MIMES.has(mime)) {
    return false;
  }
  return classifyMimeType(mime) !== null;
}

export function isGenericBinaryMime(mime: string | null): boolean {
  return mime !== null && GENERIC_BINARY_MIMES.has(mime);
}

/**
 * Primary eligibility decision function. Pure and deterministic given `now`.
 */
export function classifyDownload(
  candidate: DownloadCandidate,
  config: ClassificationConfig,
  bypass: BypassSnapshot,
  now: number = Date.now(),
): ClassificationDecision {
  if (config.mode === "browser") {
    return { shouldIntercept: false, reason: "mode_browser" };
  }
  if (config.mode === "paused") {
    return { shouldIntercept: false, reason: "mode_paused" };
  }

  if (
    candidate.selfExtensionId &&
    candidate.byExtensionId &&
    candidate.byExtensionId === candidate.selfExtensionId
  ) {
    return { shouldIntercept: false, reason: "self_initiated" };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(candidate.url.trim());
  } catch {
    return { shouldIntercept: false, reason: "invalid_url" };
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return { shouldIntercept: false, reason: "unsupported_scheme" };
  }

  const normalizedUrl = normalizeUrlForBypass(parsedUrl.toString());
  if (!normalizedUrl) {
    return { shouldIntercept: false, reason: "invalid_url" };
  }

  const idKey = String(candidate.downloadId);
  const handedOffExpiry = bypass.handedOffIds[idKey];
  if (typeof handedOffExpiry === "number" && handedOffExpiry > now) {
    return { shouldIntercept: false, reason: "already_handed_off" };
  }

  const bypassIdExpiry = bypass.bypassIds[idKey];
  if (typeof bypassIdExpiry === "number" && bypassIdExpiry > now) {
    return { shouldIntercept: false, reason: "bypassed_id" };
  }

  const bypassUrlExpiry = bypass.bypassUrls[normalizedUrl];
  if (typeof bypassUrlExpiry === "number" && bypassUrlExpiry > now) {
    return { shouldIntercept: false, reason: "bypassed_url" };
  }

  const hostname = parsedUrl.hostname.toLowerCase();
  if (isDomainExcluded(hostname, config.excludedDomains)) {
    return { shouldIntercept: false, reason: "excluded_domain" };
  }

  const mime = normalizeMimeType(candidate.mimeType);
  if (mime && STREAM_MANIFEST_MIMES.has(mime)) {
    return { shouldIntercept: false, reason: "stream_manifest" };
  }

  // Enforce minimum file size only when Chrome reports a known positive byte length.
  // (-1 or 0 indicates unknown Content-Length / chunked transfer in Chromium.)
  const totalBytes =
    typeof candidate.totalBytes === "number" && Number.isFinite(candidate.totalBytes)
      ? candidate.totalBytes
      : null;
  if (config.minFileSizeBytes > 0 && totalBytes !== null && totalBytes > 0 && totalBytes < config.minFileSizeBytes) {
    return { shouldIntercept: false, reason: "below_min_size" };
  }

  const disposition = parseContentDisposition(candidate.contentDisposition);
  const resolvedFilename =
    sanitizeBasename(candidate.filename ?? "") ??
    disposition.filename ??
    sanitizeBasename(decodePathSafely(parsedUrl.pathname)) ??
    null;

  const mimeCategory = classifyMimeType(mime);
  const fileExt =
    extractExtensionFromPath(candidate.filename) ??
    extractExtensionFromPath(disposition.filename) ??
    extractExtensionFromPath(parsedUrl.pathname);
  const extCategory = fileExt ? (EXTENSION_TO_CATEGORY.get(fileExt) ?? null) : null;

  const signals: ClassificationSignal[] = [];
  if (disposition.isAttachment) {
    signals.push("content_disposition");
  }
  if (mimeCategory !== null) {
    signals.push("mime_type");
  }
  if (extCategory !== null) {
    signals.push("extension");
  }

  if (signals.length === 0) {
    return { shouldIntercept: false, reason: "not_eligible_type" };
  }

  // Prefer specific file/MIME category over generic application/octet-stream.
  let category: ExtensionCategory | "attachment";
  if (extCategory !== null) {
    category = extCategory;
  } else if (mimeCategory !== null && mimeCategory !== "genericBinary") {
    category = mimeCategory;
  } else if (disposition.isAttachment) {
    category = mimeCategory === "genericBinary" ? "genericBinary" : "attachment";
  } else {
    category = "genericBinary";
  }

  if (category !== "attachment" && !config.enabledCategories[category]) {
    // Still allow explicit Content-Disposition: attachment on generic binary only if genericBinary enabled.
    return { shouldIntercept: false, reason: "category_disabled" };
  }

  return {
    shouldIntercept: true,
    action: config.mode,
    category,
    signals,
    resolvedFilename,
    normalizedUrl,
    hostname,
  };
}

function decodePathSafely(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}
