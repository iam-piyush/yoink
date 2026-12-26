"""ASGI security middleware: Host DNS-rebinding guard, CORS allowlist, headers, body limit."""

from __future__ import annotations

import json
import re
from collections.abc import Sequence

from starlette.types import ASGIApp, Message, Receive, Scope, Send

_LOOPBACK_HOSTS: frozenset[str] = frozenset({"127.0.0.1", "localhost", "[::1]"})
_HOST_RE = re.compile(r"^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.\-]+)(?::(\d{1,5}))?$")
_DOCS_PATHS: frozenset[str] = frozenset(
    {"/docs", "/redoc", "/openapi.json", "/docs/oauth2-redirect"}
)


def is_loopback_host_header(host_header: str | None, expected_port: int | None = None) -> bool:
    """Allow only loopback Host headers to mitigate DNS-rebinding attacks."""
    if not host_header:
        return False
    value = host_header.strip().lower()
    match = _HOST_RE.match(value)
    if not match:
        return False
    hostname, port_str = match.group(1), match.group(2)
    if hostname not in _LOOPBACK_HOSTS:
        return False
    if port_str is None:
        return True
    port = int(port_str)
    if not (1 <= port <= 65535):
        return False
    if expected_port is not None and expected_port > 0 and port != expected_port:
        return False
    return True


def is_origin_allowed(
    origin: str | None,
    allowed_origins: Sequence[str],
    *,
    extension_id: str | None = None,
) -> bool:
    """Validate HTTP/WS Origin header against strict allowlist (always rejecting 'null')."""
    if origin is None:
        return True
    normalized = origin.strip().rstrip("/")
    if not normalized or normalized.lower() == "null":
        return False

    normalized_lower = normalized.lower()
    for allowed in allowed_origins:
        candidate = allowed.strip().rstrip("/").lower()
        if candidate and normalized_lower == candidate:
            return True

    if extension_id:
        ext_origin = f"chrome-extension://{extension_id.strip()}".lower()
        if normalized_lower == ext_origin:
            return True

    return False


def _get_headers(scope: Scope, name: bytes) -> list[str]:
    target = name.lower()
    return [
        value.decode("latin-1")
        for key, value in scope.get("headers", [])
        if key.lower() == target
    ]


def _get_header(scope: Scope, name: bytes) -> str | None:
    values = _get_headers(scope, name)
    return values[0] if values else None


async def _send_json_error(
    send: Send,
    status_code: int,
    code: str,
    message: str,
    *,
    extra_headers: list[tuple[bytes, bytes]] | None = None,
) -> None:
    body = json.dumps({"error": {"code": code, "message": message}}).encode("utf-8")
    headers: list[tuple[bytes, bytes]] = [
        (b"content-type", b"application/json"),
        (b"content-length", str(len(body)).encode("ascii")),
        (b"x-content-type-options", b"nosniff"),
        (b"x-frame-options", b"DENY"),
        (b"referrer-policy", b"no-referrer"),
        (b"cache-control", b"no-store"),
        (b"content-security-policy", b"default-src 'none'; frame-ancestors 'none'"),
    ]
    if extra_headers:
        headers.extend(extra_headers)
    await send({"type": "http.response.start", "status": status_code, "headers": headers})
    await send({"type": "http.response.body", "body": body})


class SecurityMiddleware:
    """Pure ASGI middleware enforcing Host validation, CORS, security headers, and size caps."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        allowed_origins: Sequence[str],
        extension_id: str | None = None,
        expected_port: int | None = None,
        max_body_bytes: int = 1_048_576,
    ) -> None:
        self.app = app
        self.allowed_origins = tuple(allowed_origins)
        self.extension_id = extension_id
        self.expected_port = expected_port
        self.max_body_bytes = max_body_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        scope_type = scope["type"]
        if scope_type == "websocket":
            hosts = _get_headers(scope, b"host")
            origins = _get_headers(scope, b"origin")
            host_ok = len(hosts) == 1 and is_loopback_host_header(hosts[0], self.expected_port)
            origin_ok = len(origins) <= 1 and is_origin_allowed(
                origins[0] if origins else None,
                self.allowed_origins,
                extension_id=self.extension_id,
            )
            if not host_ok or not origin_ok:
                await send(
                    {
                        "type": "websocket.close",
                        "code": 4403,
                        "reason": "Forbidden host or origin",
                    }
                )
                return
            await self.app(scope, receive, send)
            return

        if scope_type != "http":
            await self.app(scope, receive, send)
            return

        hosts = _get_headers(scope, b"host")
        if len(hosts) != 1 or not is_loopback_host_header(hosts[0], self.expected_port):
            await _send_json_error(
                send,
                403,
                "INVALID_HOST",
                "Host header is not an allowed loopback address.",
            )
            return

        origins = _get_headers(scope, b"origin")
        if len(origins) > 1:
            await _send_json_error(
                send,
                403,
                "ORIGIN_NOT_ALLOWED",
                "Multiple Origin headers are rejected.",
            )
            return
        origin = origins[0] if origins else None
        if origin is not None and not is_origin_allowed(
            origin, self.allowed_origins, extension_id=self.extension_id
        ):
            await _send_json_error(
                send,
                403,
                "ORIGIN_NOT_ALLOWED",
                "Origin is not in the Yoink allowlist.",
            )
            return

        cors_headers: list[tuple[bytes, bytes]] = []
        if origin is not None:
            cors_headers = [
                (b"access-control-allow-origin", origin.strip().encode("latin-1")),
                (b"vary", b"Origin"),
                (b"access-control-allow-methods", b"GET, POST, PUT, DELETE, OPTIONS"),
                (
                    b"access-control-allow-headers",
                    b"Authorization, Content-Type, X-Yoink-Token",
                ),
                (b"access-control-max-age", b"600"),
            ]

        if scope.get("method") == "OPTIONS" and origin is not None:
            headers = [
                (b"content-length", b"0"),
                (b"x-content-type-options", b"nosniff"),
                (b"x-frame-options", b"DENY"),
                (b"referrer-policy", b"no-referrer"),
                *cors_headers,
            ]
            await send({"type": "http.response.start", "status": 204, "headers": headers})
            await send({"type": "http.response.body", "body": b""})
            return

        # Enforce request payload cap (Content-Length check + streaming counter)
        content_length_raw = _get_header(scope, b"content-length")
        if content_length_raw is not None:
            try:
                content_length = int(content_length_raw)
            except ValueError:
                await _send_json_error(
                    send,
                    400,
                    "INVALID_CONTENT_LENGTH",
                    "Invalid Content-Length header.",
                    extra_headers=cors_headers,
                )
                return
            if content_length < 0:
                await _send_json_error(
                    send,
                    400,
                    "INVALID_CONTENT_LENGTH",
                    "Content-Length header must be non-negative.",
                    extra_headers=cors_headers,
                )
                return
            if content_length > self.max_body_bytes:
                await _send_json_error(
                    send,
                    413,
                    "PAYLOAD_TOO_LARGE",
                    f"Request body exceeds maximum allowed size ({self.max_body_bytes} bytes).",
                    extra_headers=cors_headers,
                )
                return

        # Buffer & enforce size cap when body is sent without accurate Content-Length
        method = scope.get("method", "GET")
        bytes_seen = 0
        body_too_large = False

        if method in ("POST", "PUT", "PATCH", "DELETE"):
            chunks: list[bytes] = []
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                chunk = message.get("body", b"")
                bytes_seen += len(chunk)
                if bytes_seen > self.max_body_bytes:
                    body_too_large = True
                    break
                chunks.append(chunk)
                if not message.get("more_body", False):
                    break

            if body_too_large:
                await _send_json_error(
                    send,
                    413,
                    "PAYLOAD_TOO_LARGE",
                    f"Request body exceeds maximum allowed size ({self.max_body_bytes} bytes).",
                    extra_headers=cors_headers,
                )
                return

            full_body = b"".join(chunks)
            original_receive = receive
            replayed = False

            async def replay_receive() -> Message:
                nonlocal replayed
                if not replayed:
                    replayed = True
                    return {"type": "http.request", "body": full_body, "more_body": False}
                return await original_receive()

            receive = replay_receive

        path = scope.get("path", "")
        is_docs = path in _DOCS_PATHS

        async def send_with_security_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                raw_headers = list(message.get("headers", []))
                existing = {k.lower() for k, _ in raw_headers}
                defaults: list[tuple[bytes, bytes]] = [
                    (b"x-content-type-options", b"nosniff"),
                    (b"x-frame-options", b"DENY"),
                    (b"referrer-policy", b"no-referrer"),
                ]
                if not is_docs:
                    defaults.append(
                        (b"content-security-policy", b"default-src 'none'; frame-ancestors 'none'")
                    )
                if path.startswith("/api/"):
                    defaults.append((b"cache-control", b"no-store"))
                for key, value in defaults:
                    if key not in existing:
                        raw_headers.append((key, value))
                for key, value in cors_headers:
                    if key not in existing:
                        raw_headers.append((key, value))
                message = {**message, "headers": raw_headers}
            await send(message)

        await self.app(scope, receive, send_with_security_headers)
