"""HTTP header parsers, filename selection, digest parsing, and status classification."""

from __future__ import annotations

import base64
import binascii
import email.utils
import re
from dataclasses import dataclass
from datetime import UTC, datetime
from urllib.parse import parse_qsl, unquote, urlsplit

from yoink.core.paths import sanitize_filename

_CONTENT_RANGE_RE = re.compile(r"^bytes\s+(\d+)-(\d+)/(\d+|\*)$", re.IGNORECASE)
_ETAG_RE = re.compile(r'^(W/)?"([^"]*)"$')
_EXT_PARAM_RE = re.compile(r"([A-Za-z0-9!#$&^_.+-]+)'([^']*)'(.*)$")
_PARAM_RE = re.compile(
    r';\s*([A-Za-z0-9!#$&^_.+\-*]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]*))'
)

_SIGNED_QUERY_MARKERS: frozenset[str] = frozenset(
    {
        "expires",
        "expire",
        "x-amz-signature",
        "x-amz-expires",
        "x-goog-signature",
        "x-goog-expires",
        "signature",
        "sig",
        "se",
        "token",
    }
)

_EXPIRY_BODY_MARKERS: tuple[str, ...] = (
    "expired",
    "signaturedoesnotmatch",
    "request has expired",
    "url expired",
    "token expired",
    "access denied",
)

MIME_TO_EXTENSION: dict[str, str] = {
    "application/pdf": ".pdf",
    "application/zip": ".zip",
    "application/x-zip-compressed": ".zip",
    "application/gzip": ".gz",
    "application/x-gzip": ".gz",
    "application/x-tar": ".tar",
    "application/x-bzip2": ".bz2",
    "application/x-xz": ".xz",
    "application/x-7z-compressed": ".7z",
    "application/x-rar-compressed": ".rar",
    "application/vnd.rar": ".rar",
    "application/json": ".json",
    "application/xml": ".xml",
    "application/msword": ".doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.ms-excel": ".xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "application/vnd.ms-powerpoint": ".ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    "application/x-apple-diskimage": ".dmg",
    "application/x-msdownload": ".exe",
    "application/x-msi": ".msi",
    "application/vnd.debian.binary-package": ".deb",
    "application/x-rpm": ".rpm",
    "application/x-iso9660-image": ".iso",
    "application/vnd.android.package-archive": ".apk",
    "text/csv": ".csv",
    "text/html": ".html",
    "text/markdown": ".md",
    "text/plain": ".txt",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/svg+xml": ".svg",
    "image/bmp": ".bmp",
    "image/tiff": ".tiff",
    "image/avif": ".avif",
    "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a",
    "audio/aac": ".aac",
    "audio/ogg": ".ogg",
    "audio/wav": ".wav",
    "audio/flac": ".flac",
    "audio/webm": ".weba",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/x-matroska": ".mkv",
    "video/quicktime": ".mov",
    "video/x-msvideo": ".avi",
    "video/mpeg": ".mpeg",
}


@dataclass(frozen=True, slots=True)
class ETagInfo:
    raw: str
    is_weak: bool
    value: str


@dataclass(frozen=True, slots=True)
class ContentRangeInfo:
    start: int
    end: int
    total: int | None


def parse_content_disposition(header_value: str | None) -> str | None:
    """Parse RFC 6266 / RFC 5987 Content-Disposition filename, preferring filename*."""
    if not header_value:
        return None

    filename_star: str | None = None
    filename_plain: str | None = None

    for match in _PARAM_RE.finditer(header_value):
        key = match.group(1).lower()
        quoted_val = match.group(2)
        unquoted_val = match.group(3)
        raw_val = (
            re.sub(r"\\(.)", r"\1", quoted_val)
            if quoted_val is not None
            else (unquoted_val or "")
        ).strip()
        if not raw_val:
            continue

        if key == "filename*":
            ext_match = _EXT_PARAM_RE.match(raw_val)
            if ext_match:
                charset = ext_match.group(1).lower() or "utf-8"
                encoded_value = ext_match.group(3)
                try:
                    raw_bytes = unquote(encoded_value, encoding="latin-1").encode("latin-1")
                    decoded = raw_bytes.decode(charset, errors="replace")
                except LookupError:
                    decoded = unquote(encoded_value, encoding="utf-8", errors="replace")
                filename_star = decoded
            else:
                filename_star = unquote(raw_val, encoding="utf-8", errors="replace")
        elif key == "filename" and filename_plain is None:
            filename_plain = raw_val

    return filename_star if filename_star is not None else filename_plain


def extension_for_mime(content_type: str | None) -> str | None:
    if not content_type:
        return None
    media_type = content_type.split(";", 1)[0].strip().lower()
    return MIME_TO_EXTENSION.get(media_type)


def filename_from_url(url: str) -> str | None:
    try:
        path = urlsplit(url).path
    except ValueError:
        return None
    if not path or path.endswith("/"):
        return None
    basename = path.rsplit("/", 1)[-1]
    decoded = unquote(basename).strip()
    return decoded if decoded else None


def choose_filename(
    *,
    explicit_name: str | None,
    content_disposition: str | None,
    url: str,
    content_type: str | None,
) -> str:
    """Select and sanitize download filename with deterministic precedence."""
    raw_choice = (
        explicit_name
        or parse_content_disposition(content_disposition)
        or filename_from_url(url)
        or "download"
    )
    sanitized = sanitize_filename(raw_choice, fallback="download")

    # Append MIME extension only when filename has no extension yet
    has_extension = "." in sanitized and not sanitized.startswith(".") and not sanitized.endswith(
        "."
    )
    if not has_extension:
        ext = extension_for_mime(content_type)
        if ext and not (sanitized == "download" and ext == ".txt"):
            sanitized = sanitize_filename(f"{sanitized}{ext}", fallback="download")
    return sanitized


def parse_etag(header_value: str | None) -> ETagInfo | None:
    """Parse HTTP ETag and track whether it is weak (W/"...") or strong ("...")."""
    if not header_value:
        return None
    stripped = header_value.strip()
    match = _ETAG_RE.match(stripped)
    if match:
        is_weak = match.group(1) is not None
        value = match.group(2)
        return ETagInfo(raw=stripped, is_weak=is_weak, value=value)
    # Non-standard unquoted ETag: treat conservatively as weak
    return ETagInfo(raw=stripped, is_weak=True, value=stripped)


def parse_content_range(header_value: str | None) -> ContentRangeInfo | None:
    """Strictly parse Content-Range header (bytes start-end/total|*)."""
    if not header_value:
        return None
    match = _CONTENT_RANGE_RE.match(header_value.strip())
    if not match:
        return None
    start = int(match.group(1))
    end = int(match.group(2))
    total_raw = match.group(3)
    if start > end:
        return None
    total: int | None = None
    if total_raw != "*":
        total = int(total_raw)
        if total <= 0 or end >= total:
            return None
    return ContentRangeInfo(start=start, end=end, total=total)


def parse_content_length(header_value: str | None) -> int | None:
    if not header_value:
        return None
    stripped = header_value.strip()
    if not (stripped.isascii() and stripped.isdigit()):
        return None
    value = int(stripped)
    return value if value >= 0 else None


def parse_sha256_digest(
    repr_digest: str | None = None,
    legacy_digest: str | None = None,
) -> str | None:
    """Parse SHA-256 checksum from RFC 9530 Repr-Digest or legacy RFC 3230 Digest."""
    if repr_digest:
        for item in repr_digest.split(","):
            part = item.strip()
            if "=" not in part:
                continue
            alg, val = part.split("=", 1)
            if alg.strip().lower() != "sha-256":
                continue
            val = val.strip()
            if val.startswith(":") and val.endswith(":") and len(val) > 2:
                b64_val = val[1:-1]
                try:
                    digest_bytes = base64.b64decode(b64_val, validate=True)
                except binascii.Error:
                    continue
                if len(digest_bytes) == 32:
                    return digest_bytes.hex()

    if legacy_digest:
        for item in legacy_digest.split(","):
            part = item.strip()
            if "=" not in part:
                continue
            alg, val = part.split("=", 1)
            if alg.strip().lower() != "sha-256":
                continue
            try:
                digest_bytes = base64.b64decode(val.strip(), validate=True)
            except binascii.Error:
                continue
            if len(digest_bytes) == 32:
                return digest_bytes.hex()

    return None


def parse_retry_after(header_value: str | None, *, max_seconds: float = 60.0) -> float | None:
    """Parse Retry-After delta-seconds or HTTP-date, clamped to [0, max_seconds]."""
    if not header_value:
        return None
    stripped = header_value.strip()
    if not stripped:
        return None
    try:
        seconds = float(stripped)
        return max(0.0, min(max_seconds, seconds))
    except ValueError:
        pass
    try:
        dt = email.utils.parsedate_to_datetime(stripped)
    except (TypeError, ValueError):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    delta = (dt - datetime.now(UTC)).total_seconds()
    return max(0.0, min(max_seconds, delta))


def is_signed_url_expired(status_code: int, url: str, body_snippet: str = "") -> bool:
    """Heuristic detection for expired signed URLs (S3, GCS, Azure, custom token URLs)."""
    if status_code not in (401, 403):
        return False
    try:
        query_keys = {k.lower() for k, _ in parse_qsl(urlsplit(url).query)}
    except ValueError:
        query_keys = set()

    has_signed_marker = bool(query_keys & _SIGNED_QUERY_MARKERS)
    lower_body = body_snippet.lower()
    has_expiry_text = any(marker in lower_body for marker in _EXPIRY_BODY_MARKERS)

    if status_code == 403 and has_signed_marker:
        return True
    if has_signed_marker and has_expiry_text:
        return True
    if status_code in (401, 403) and (
        "expired" in lower_body or "signaturedoesnotmatch" in lower_body
    ):
        return True
    return False


def classify_http_status(
    status_code: int,
    url: str,
    body_snippet: str = "",
) -> tuple[str, str, bool]:
    """Return (error_code, safe_message, retryable) for non-2xx HTTP status codes."""
    if is_signed_url_expired(status_code, url, body_snippet):
        return (
            "SIGNED_URL_EXPIRED",
            f"Remote server returned HTTP {status_code}; signed URL appears expired or rejected.",
            False,
        )

    if status_code == 429:
        return ("RATE_LIMITED", "Remote server rate limited the request (HTTP 429).", True)
    if status_code == 408:
        return ("REQUEST_TIMEOUT", "Remote server timed out (HTTP 408).", True)
    if status_code == 425:
        return ("TOO_EARLY", "Remote server asked to retry later (HTTP 425).", True)
    if status_code in (500, 502, 503, 504, 520, 521, 522, 523, 524):
        return (
            f"HTTP_{status_code}",
            f"Temporary remote server error (HTTP {status_code}).",
            True,
        )
    if status_code == 416:
        return (
            "RANGE_NOT_SATISFIABLE",
            "Requested byte range is not satisfiable (HTTP 416).",
            False,
        )
    if status_code in (400, 401, 403, 404, 405, 410, 414, 422, 451):
        return (
            f"HTTP_{status_code}",
            f"Remote server permanently rejected the request (HTTP {status_code}).",
            False,
        )
    if 500 <= status_code < 600:
        return (
            f"HTTP_{status_code}",
            f"Remote server error (HTTP {status_code}).",
            True,
        )
    return (
        f"HTTP_{status_code}",
        f"Unexpected HTTP status {status_code}.",
        False,
    )
