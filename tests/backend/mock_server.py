"""Deterministic aiohttp mock HTTP server suite for Yoink engine & API tests."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import socket
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from aiohttp import web


def deterministic_bytes(size: int, seed: bytes = b"YoinkTestSeed") -> bytes:
    """Generate reproducible pseudo-random-looking bytes efficiently."""
    if size <= 0:
        return b""
    block = hashlib.sha256(seed).digest()
    chunks: list[bytes] = []
    remaining = size
    counter = 0
    while remaining > 0:
        part = hashlib.sha256(block + counter.to_bytes(4, "big")).digest()
        chunks.append(part)
        remaining -= len(part)
        counter += 1
    return b"".join(chunks)[:size]


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def repr_digest_header(data: bytes) -> str:
    b64 = base64.b64encode(hashlib.sha256(data).digest()).decode("ascii")
    return f"sha-256=:{b64}:"


def _parse_single_range(header: str, total: int) -> tuple[int, int] | None:
    if not header.lower().startswith("bytes="):
        return None
    spec = header[6:].strip()
    if "," in spec or "-" not in spec:
        return None
    start_s, end_s = spec.split("-", 1)
    if start_s == "":
        return None
    start = int(start_s)
    end = int(end_s) if end_s else total - 1
    if start < 0 or end < start or start >= total:
        return None
    end = min(end, total - 1)
    return start, end


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@dataclass
class MockServerState:
    small_data: bytes = field(default_factory=lambda: deterministic_bytes(16 * 1024, b"small"))
    large_data: bytes = field(
        default_factory=lambda: deterministic_bytes(256 * 1024, b"large")
    )
    slow_data: bytes = field(default_factory=lambda: deterministic_bytes(128 * 1024, b"slow"))
    mutable_version: int = 1
    flaky_attempts: int = 0
    retry_503_attempts: int = 0
    retry_429_attempts: int = 0
    last_echoed_headers: dict[str, str] = field(default_factory=dict)
    request_counts: dict[str, int] = field(default_factory=dict)
    slow_chunk_size: int = 8 * 1024
    slow_delay_seconds: float = 0.08
    range_latency_seconds: float = 0.0

    def mutable_bytes(self) -> bytes:
        return deterministic_bytes(64 * 1024, f"mutable-v{self.mutable_version}".encode())

    def mutable_etag(self) -> str:
        return f'"mut-v{self.mutable_version}"'


class MockHttpServer:
    """Runs primary and optional cross-origin aiohttp test servers on loopback."""

    def __init__(self, state: MockServerState | None = None) -> None:
        self.state = state if state is not None else MockServerState()
        self.port = 0
        self.secondary_port = 0
        self._runner: web.AppRunner | None = None
        self._secondary_runner: web.AppRunner | None = None

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def secondary_url(self) -> str:
        return f"http://127.0.0.1:{self.secondary_port}"

    def _bump(self, name: str) -> int:
        self.state.request_counts[name] = self.state.request_counts.get(name, 0) + 1
        return self.state.request_counts[name]

    def _range_response(
        self,
        request: web.Request,
        data: bytes,
        etag: str,
        *,
        content_type: str = "application/octet-stream",
        extra_headers: dict[str, str] | None = None,
        delay_seconds: float = 0.0,
        last_modified: str = "Wed, 21 Oct 2026 07:28:00 GMT",
    ) -> web.StreamResponse:
        headers = {
            "Accept-Ranges": "bytes",
            "ETag": etag,
            "Last-Modified": last_modified,
            "Content-Type": content_type,
        }
        if extra_headers:
            headers.update(extra_headers)

        if request.method == "HEAD":
            headers["Content-Length"] = str(len(data))
            return web.Response(status=200, headers=headers)

        range_header = request.headers.get("Range")
        if range_header:
            parsed = _parse_single_range(range_header, len(data))
            if parsed is None:
                headers["Content-Range"] = f"bytes */{len(data)}"
                return web.Response(status=416, headers=headers)
            start, end = parsed
            body = data[start : end + 1]
            headers["Content-Range"] = f"bytes {start}-{end}/{len(data)}"
            headers["Content-Length"] = str(len(body))
            if delay_seconds <= 0:
                return web.Response(status=206, body=body, headers=headers)

            # Delayed response handled by caller helper
            return web.Response(status=206, body=body, headers=headers)

        headers["Content-Length"] = str(len(data))
        return web.Response(status=200, body=data, headers=headers)

    async def start(self) -> None:
        self.port = _free_port()
        self.secondary_port = _free_port()

        app = web.Application()
        app.router.add_route("*", "/small", self._handle_small)
        app.router.add_route("*", "/large", self._handle_large)
        app.router.add_route("*", "/zero", self._handle_zero)
        app.router.add_route("*", "/no-range", self._handle_no_range)
        app.router.add_route("*", "/bad-range", self._handle_bad_range)
        app.router.add_route("*", "/weak-etag", self._handle_weak_etag)
        app.router.add_route("*", "/no-head", self._handle_no_head)
        app.router.add_route("*", "/redirect-same", self._handle_redirect_same)
        app.router.add_route("*", "/redirect-cross-origin", self._handle_redirect_cross)
        app.router.add_route("*", "/redirect-to-blocked", self._handle_redirect_blocked)
        app.router.add_route("*", "/mutable", self._handle_mutable)
        app.router.add_route("*", "/flaky", self._handle_flaky)
        app.router.add_route("*", "/status-503", self._handle_503)
        app.router.add_route("*", "/status-429", self._handle_429)
        app.router.add_route("*", "/status-404", self._handle_404)
        app.router.add_route("*", "/signed-expired", self._handle_signed_expired)
        app.router.add_route("*", "/slow", self._handle_slow)
        app.router.add_route("*", "/disposition-rfc5987", self._handle_disp_rfc5987)
        app.router.add_route("*", "/disposition-traversal", self._handle_disp_traversal)
        app.router.add_route("*", "/auth-required", self._handle_auth_required)
        app.router.add_route("*", "/bad-checksum", self._handle_bad_checksum)
        app.router.add_route("*", "/unknown-length", self._handle_unknown_length)
        app.router.add_route("*", "/latency-large", self._handle_latency_large)

        sec_app = web.Application()
        sec_app.router.add_route("*", "/echo-headers", self._handle_echo_headers)

        self._runner = web.AppRunner(app)
        await self._runner.setup()
        site = web.TCPSite(self._runner, "127.0.0.1", self.port)
        await site.start()

        self._secondary_runner = web.AppRunner(sec_app)
        await self._secondary_runner.setup()
        sec_site = web.TCPSite(self._secondary_runner, "127.0.0.1", self.secondary_port)
        await sec_site.start()

    async def stop(self) -> None:
        if self._runner is not None:
            await self._runner.cleanup()
            self._runner = None
        if self._secondary_runner is not None:
            await self._secondary_runner.cleanup()
            self._secondary_runner = None

    async def _handle_small(self, request: web.Request) -> web.StreamResponse:
        self._bump("small")
        return self._range_response(
            request,
            self.state.small_data,
            f'"{sha256_hex(self.state.small_data)[:16]}"',
            content_type="application/octet-stream",
            extra_headers={"Repr-Digest": repr_digest_header(self.state.small_data)},
        )

    async def _handle_large(self, request: web.Request) -> web.StreamResponse:
        self._bump("large")
        return self._range_response(
            request,
            self.state.large_data,
            f'"{sha256_hex(self.state.large_data)[:16]}"',
            extra_headers={"Repr-Digest": repr_digest_header(self.state.large_data)},
        )

    async def _handle_latency_large(self, request: web.Request) -> web.StreamResponse:
        self._bump("latency_large")
        if self.state.range_latency_seconds > 0 and request.method == "GET":
            await asyncio.sleep(self.state.range_latency_seconds)
        return self._range_response(
            request,
            self.state.large_data,
            f'"{sha256_hex(self.state.large_data)[:16]}"',
        )

    async def _handle_zero(self, request: web.Request) -> web.StreamResponse:
        self._bump("zero")
        headers = {
            "Content-Length": "0",
            "Content-Type": "text/plain",
            "ETag": '"empty-0"',
        }
        if request.method == "HEAD":
            return web.Response(status=200, headers=headers)
        return web.Response(status=200, body=b"", headers=headers)

    async def _handle_no_range(self, request: web.Request) -> web.StreamResponse:
        self._bump("no_range")
        data = self.state.large_data[: 64 * 1024]
        headers = {
            "Content-Length": str(len(data)),
            "Accept-Ranges": "bytes",  # Advertises bytes but ignores Range -> tests fallback!
            "Content-Type": "application/octet-stream",
        }
        if request.method == "HEAD":
            return web.Response(status=200, headers=headers)
        return web.Response(status=200, body=data, headers=headers)

    async def _handle_bad_range(self, request: web.Request) -> web.StreamResponse:
        self._bump("bad_range")
        data = self.state.large_data[: 64 * 1024]
        headers = {
            "Accept-Ranges": "bytes",
            "ETag": '"bad-range-1"',
            "Content-Type": "application/octet-stream",
        }
        if request.method == "HEAD":
            headers["Content-Length"] = str(len(data))
            return web.Response(status=200, headers=headers)
        if request.headers.get("Range"):
            headers["Content-Range"] = "bytes 99-10/50"
            headers["Content-Length"] = "1"
            return web.Response(status=206, body=data[:1], headers=headers)
        headers["Content-Length"] = str(len(data))
        return web.Response(status=200, body=data, headers=headers)

    async def _handle_weak_etag(self, request: web.Request) -> web.StreamResponse:
        self._bump("weak_etag")
        data = self.state.large_data[: 64 * 1024]
        return self._range_response(request, data, 'W/"weak-etag-1"')

    async def _handle_no_head(self, request: web.Request) -> web.StreamResponse:
        self._bump("no_head")
        if request.method == "HEAD":
            return web.Response(status=405)
        return self._range_response(request, self.state.small_data, '"no-head-1"')

    async def _handle_redirect_same(self, request: web.Request) -> web.StreamResponse:
        self._bump("redirect_same")
        raise web.HTTPFound(location="/small")

    async def _handle_redirect_cross(self, request: web.Request) -> web.StreamResponse:
        self._bump("redirect_cross")
        raise web.HTTPFound(location=f"{self.secondary_url}/echo-headers")

    async def _handle_redirect_blocked(self, request: web.Request) -> web.StreamResponse:
        self._bump("redirect_blocked")
        raise web.HTTPFound(location="http://169.254.169.254/latest/meta-data/")

    async def _handle_echo_headers(self, request: web.Request) -> web.StreamResponse:
        self.state.last_echoed_headers = {k.lower(): v for k, v in request.headers.items()}
        payload = json.dumps(
            {
                "has_authorization": "authorization" in self.state.last_echoed_headers,
                "has_cookie": "cookie" in self.state.last_echoed_headers,
                "has_api_key": "x-api-key" in self.state.last_echoed_headers,
                "header_names": sorted(self.state.last_echoed_headers.keys()),
            }
        ).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Content-Length": str(len(payload)),
        }
        if request.method == "HEAD":
            return web.Response(status=200, headers=headers)
        return web.Response(status=200, body=payload, headers=headers)

    async def _handle_mutable(self, request: web.Request) -> web.StreamResponse:
        self._bump("mutable")
        data = self.state.mutable_bytes()
        etag = self.state.mutable_etag()
        if request.method == "HEAD":
            return self._range_response(request, data, etag)
        range_header = request.headers.get("Range")
        if range_header == "bytes=0-0":
            return self._range_response(request, data, etag)
        parsed = _parse_single_range(range_header, len(data)) if range_header else None
        start, end = parsed if parsed else (0, len(data) - 1)
        resp = web.StreamResponse(
            status=206 if parsed else 200,
            headers={
                "Accept-Ranges": "bytes",
                "ETag": etag,
                "Content-Length": str(end - start + 1),
                **(
                    {"Content-Range": f"bytes {start}-{end}/{len(data)}"}
                    if parsed
                    else {}
                ),
            },
        )
        await resp.prepare(request)
        cursor = start
        while cursor <= end:
            chunk = data[cursor : min(end + 1, cursor + 4096)]
            await resp.write(chunk)
            cursor += len(chunk)
            await asyncio.sleep(0.08)
        await resp.write_eof()
        return resp

    async def _handle_flaky(self, request: web.Request) -> web.StreamResponse:
        self._bump("flaky")
        data = self.state.small_data
        if request.method == "HEAD":
            return self._range_response(request, data, '"flaky-1"')
        range_header = request.headers.get("Range")
        if range_header == "bytes=0-0":
            return self._range_response(request, data, '"flaky-1"')

        parsed = _parse_single_range(range_header, len(data)) if range_header else None
        start, end = parsed if parsed else (0, len(data) - 1)
        self.state.flaky_attempts += 1
        if self.state.flaky_attempts == 1:
            # Lie about Content-Length and close after partial chunk (premature EOF)
            resp = web.StreamResponse(
                status=206 if parsed else 200,
                headers={
                    "ETag": '"flaky-1"',
                    "Accept-Ranges": "bytes",
                    "Content-Length": str(end - start + 1),
                    **(
                        {"Content-Range": f"bytes {start}-{end}/{len(data)}"}
                        if parsed
                        else {}
                    ),
                },
            )
            resp.force_close()
            await resp.prepare(request)
            await resp.write(data[start : start + 4096])
            if request.transport is not None:
                request.transport.close()
            return resp
        return self._range_response(request, data, '"flaky-1"')

    async def _handle_503(self, request: web.Request) -> web.StreamResponse:
        self._bump("503")
        if request.method == "HEAD" or request.headers.get("Range") == "bytes=0-0":
            return self._range_response(request, self.state.small_data, '"retry-503"')
        self.state.retry_503_attempts += 1
        if self.state.retry_503_attempts <= 2:
            return web.Response(status=503, headers={"Retry-After": "0"}, text="busy")
        return self._range_response(request, self.state.small_data, '"retry-503"')

    async def _handle_429(self, request: web.Request) -> web.StreamResponse:
        self._bump("429")
        if request.method == "HEAD" or request.headers.get("Range") == "bytes=0-0":
            return self._range_response(request, self.state.small_data, '"retry-429"')
        self.state.retry_429_attempts += 1
        if self.state.retry_429_attempts == 1:
            return web.Response(status=429, headers={"Retry-After": "0"}, text="slow down")
        return self._range_response(request, self.state.small_data, '"retry-429"')

    async def _handle_404(self, request: web.Request) -> web.StreamResponse:
        self._bump("404")
        return web.Response(status=404, text="not found")

    async def _handle_signed_expired(self, request: web.Request) -> web.StreamResponse:
        self._bump("signed_expired")
        return web.Response(status=403, text="Request has expired (SignatureDoesNotMatch)")

    async def _handle_slow(self, request: web.Request) -> web.StreamResponse:
        self._bump("slow")
        data = self.state.slow_data
        etag = f'"{sha256_hex(data)[:16]}"'
        if request.method == "HEAD":
            return self._range_response(request, data, etag)
        range_header = request.headers.get("Range")
        if range_header == "bytes=0-0":
            return self._range_response(request, data, etag)
        parsed = _parse_single_range(range_header, len(data)) if range_header else None
        start, end = parsed if parsed else (0, len(data) - 1)
        resp = web.StreamResponse(
            status=206 if parsed else 200,
            headers={
                "Accept-Ranges": "bytes",
                "ETag": etag,
                "Content-Length": str(end - start + 1),
                **(
                    {"Content-Range": f"bytes {start}-{end}/{len(data)}"}
                    if parsed
                    else {}
                ),
            },
        )
        await resp.prepare(request)
        cursor = start
        while cursor <= end:
            chunk = data[cursor : min(end + 1, cursor + self.state.slow_chunk_size)]
            await resp.write(chunk)
            cursor += len(chunk)
            await asyncio.sleep(self.state.slow_delay_seconds)
        await resp.write_eof()
        return resp

    async def _handle_disp_rfc5987(self, request: web.Request) -> web.StreamResponse:
        self._bump("disp_rfc5987")
        data = b"pdf-content"
        return self._range_response(
            request,
            data,
            '"disp-1"',
            content_type="application/pdf",
            extra_headers={
                "Content-Disposition": (
                    "attachment; filename=\"fallback.pdf\"; "
                    "filename*=UTF-8''report%20%E2%9C%93%202026.pdf"
                )
            },
        )

    async def _handle_disp_traversal(self, request: web.Request) -> web.StreamResponse:
        self._bump("disp_traversal")
        data = b"safe-content"
        return self._range_response(
            request,
            data,
            '"disp-2"',
            content_type="text/plain",
            extra_headers={
                "Content-Disposition": 'attachment; filename="../../.ssh/authorized_keys"'
            },
        )

    async def _handle_auth_required(self, request: web.Request) -> web.StreamResponse:
        self._bump("auth_required")
        if request.headers.get("Authorization") != "Bearer secret-test-token":
            return web.Response(status=401, text="unauthorized")
        return self._range_response(request, self.state.small_data, '"auth-1"')

    async def _handle_bad_checksum(self, request: web.Request) -> web.StreamResponse:
        self._bump("bad_checksum")
        wrong = repr_digest_header(b"completely-different-content")
        return self._range_response(
            request,
            self.state.small_data,
            '"bad-sha-1"',
            extra_headers={"Repr-Digest": wrong},
        )

    async def _handle_unknown_length(self, request: web.Request) -> web.StreamResponse:
        self._bump("unknown_length")
        if request.method == "HEAD":
            return web.Response(status=200, headers={"Content-Type": "application/octet-stream"})
        if request.headers.get("Range"):
            return web.Response(status=200, body=self.state.small_data)
        resp = web.StreamResponse(
            status=200,
            headers={"Content-Type": "application/octet-stream"},
        )
        await resp.prepare(request)
        for idx in range(0, len(self.state.small_data), 4096):
            await resp.write(self.state.small_data[idx : idx + 4096])
        await resp.write_eof()
        return resp


def make_dns_resolver(mapping: dict[str, list[str]]) -> Callable[[str, int], Any]:
    async def resolver(host: str, _port: int) -> list[str]:
        return mapping.get(host.lower(), ["93.184.216.34"])

    return resolver
