"""Structured logging configuration with automatic secret and URL redaction."""

from __future__ import annotations

import logging
import re
import sys
from collections.abc import Mapping
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

SENSITIVE_HEADER_NAMES: frozenset[str] = frozenset(
    {
        "authorization",
        "proxy-authorization",
        "cookie",
        "set-cookie",
        "x-yoink-token",
        "x-api-key",
        "api-key",
        "x-auth-token",
        "x-access-token",
        "x-amz-security-token",
    }
)

SENSITIVE_QUERY_KEYS: frozenset[str] = frozenset(
    {
        "token",
        "sig",
        "signature",
        "key",
        "expires",
        "expire",
        "x-amz-signature",
        "x-amz-credential",
        "x-amz-security-token",
        "x-amz-expires",
        "x-amz-date",
        "x-goog-signature",
        "x-goog-credential",
        "x-goog-expires",
        "access_token",
        "auth",
        "auth_token",
        "api_key",
        "apikey",
        "secret",
        "password",
        "passwd",
        "sas",
        "se",
        "sp",
        "sr",
        "sv",
    }
)

_REDACTED = "***"

_HEADER_LINE_RE = re.compile(
    r"(?i)\b(authorization|proxy-authorization|x-yoink-token|"
    r"x-api-key|api-key|x-auth-token|x-access-token|x-amz-security-token)\s*[:=]\s*([^\r\n,;\"']+)"
)
_COOKIE_HEADER_RE = re.compile(r"(?i)\b(cookie|set-cookie)\s*[:=]\s*([^\r\n]+)")
_BEARER_RE = re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9\-._~+/]+=*")
_URL_RE = re.compile(r"https?://[^\s\"'<>]+")
_SENSITIVE_FRAGMENT_RE = re.compile(
    r"(?i)\b(" + "|".join(re.escape(k) for k in sorted(SENSITIVE_QUERY_KEYS)) + r")\b"
)


def is_sensitive_header(name: str) -> bool:
    return name.strip().lower() in SENSITIVE_HEADER_NAMES


def is_sensitive_query_key(key: str) -> bool:
    return key.strip().lower() in SENSITIVE_QUERY_KEYS


def redact_url(raw_url: str) -> str:
    """Return URL with userinfo passwords and sensitive query parameters masked."""
    try:
        parts = urlsplit(raw_url)
    except ValueError:
        return "[invalid-url]"

    if not parts.scheme and not parts.netloc:
        return raw_url

    netloc = parts.netloc
    if "@" in netloc:
        userinfo, hostport = netloc.rsplit("@", 1)
        if ":" in userinfo:
            user, _ = userinfo.split(":", 1)
            netloc = f"{user}:{_REDACTED}@{hostport}"
        else:
            netloc = f"{_REDACTED}@{hostport}"

    query = parts.query
    if query:
        redacted_pairs: list[tuple[str, str]] = []
        changed = False
        for key, value in parse_qsl(query, keep_blank_values=True):
            if is_sensitive_query_key(key):
                redacted_pairs.append((key, _REDACTED))
                changed = True
            else:
                redacted_pairs.append((key, value))
        if changed:
            query = urlencode(redacted_pairs, doseq=True, safe="*")

    fragment = (
        _REDACTED
        if parts.fragment and _SENSITIVE_FRAGMENT_RE.search(parts.fragment)
        else parts.fragment
    )
    return urlunsplit((parts.scheme, netloc, parts.path, query, fragment))


def redact_headers(headers: Mapping[str, str]) -> dict[str, str]:
    """Return a copy of headers with sensitive values redacted."""
    return {
        key: (_REDACTED if is_sensitive_header(key) else value)
        for key, value in headers.items()
    }


def redact_text(text: str) -> str:
    """Mask URLs with secret query parameters and sensitive header values in text."""
    if not text:
        return text
    sanitized = _URL_RE.sub(lambda match: redact_url(match.group(0)), text)
    sanitized = _COOKIE_HEADER_RE.sub(lambda match: f"{match.group(1)}: {_REDACTED}", sanitized)
    sanitized = _HEADER_LINE_RE.sub(lambda match: f"{match.group(1)}: {_REDACTED}", sanitized)
    sanitized = _BEARER_RE.sub(lambda match: f"{match.group(1)} {_REDACTED}", sanitized)
    return sanitized


class RedactingFilter(logging.Filter):
    """Logging filter that strips secrets from log messages and args."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            rendered = record.getMessage()
        except (TypeError, ValueError):
            rendered = str(record.msg)
        record.msg = redact_text(rendered)
        record.args = ()
        if record.exc_info and record.exc_text is None:
            formatter = logging.Formatter()
            record.exc_text = redact_text(formatter.formatException(record.exc_info))
            record.exc_info = None
        elif record.exc_text:
            record.exc_text = redact_text(record.exc_text)
        return True


def configure_logging(level: str = "INFO") -> None:
    """Configure stderr logging with automatic redaction (keeps stdout clean for stdio host)."""
    root = logging.getLogger()
    numeric_level = getattr(logging, level.upper(), logging.INFO)
    root.setLevel(numeric_level)

    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(
        logging.Formatter(
            fmt="%(asctime)s %(levelname)s %(name)s: %(message)s",
            datefmt="%Y-%m-%dT%H:%M:%S%z",
        )
    )
    handler.addFilter(RedactingFilter())

    root.handlers.clear()
    root.addHandler(handler)
    # Prevent verbose httpx URL logs from bypassing or flooding output
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)
