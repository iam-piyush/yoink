"""Tests for Chrome Native Messaging 4-byte framing, strict schemas, and loopback bridge."""

from __future__ import annotations

import io
import json
import struct

import httpx
import pytest

from yoink.core.config import AppSettings
from yoink.core.errors import ProtocolError
from yoink.native_host.host import NativeMessagingHost
from yoink.native_host.protocol import MAX_MESSAGE_BYTES, read_message, write_message


def test_stdio_framing_roundtrip_and_errors() -> None:
    buf = io.BytesIO()
    sample = {"protocol_version": "1.0", "request_id": "1", "type": "ping", "payload": {}}
    write_message(buf, sample)
    buf.seek(0)
    assert read_message(buf) == sample
    assert read_message(buf) is None  # Clean EOF

    # Truncated length prefix
    with pytest.raises(ProtocolError):
        read_message(io.BytesIO(b"\x01\x02"))

    # Zero-length frame
    with pytest.raises(ProtocolError):
        read_message(io.BytesIO(struct.pack("<I", 0)))

    # Oversize > 1 MiB inbound
    with pytest.raises(ProtocolError):
        read_message(io.BytesIO(struct.pack("<I", MAX_MESSAGE_BYTES + 1)))

    # Invalid JSON body
    bad_json = b"{not-json"
    with pytest.raises(ProtocolError):
        read_message(io.BytesIO(struct.pack("<I", len(bad_json)) + bad_json))

    # Non-object root JSON
    arr = b"[1,2,3]"
    with pytest.raises(ProtocolError):
        read_message(io.BytesIO(struct.pack("<I", len(arr)) + arr))

    # Oversize > 1 MiB outbound
    with pytest.raises(ProtocolError):
        write_message(io.BytesIO(), {"blob": "x" * (MAX_MESSAGE_BYTES + 10)})


def test_native_host_handlers_and_strict_validation() -> None:
    seen_requests: list[tuple[str, str, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_requests.append(
            (request.method, request.url.path, dict(request.headers))
        )
        if request.url.path == "/api/v1/health":
            return httpx.Response(
                200, json={"status": "ok", "version": "0.1.0", "api_version": "v1"}
            )
        if request.url.path == "/api/v1/queue":
            return httpx.Response(
                200,
                json={
                    "active_count": 1,
                    "queued_count": 2,
                    "paused_count": 0,
                    "aggregate_speed_bps": 1024,
                },
            )
        if request.url.path == "/api/v1/browser/status":
            return httpx.Response(200, json={"connected": True, "mode": "ask"})
        if request.url.path == "/api/v1/downloads" and request.method == "POST":
            body = json.loads(request.content.decode("utf-8"))
            assert body["source"] == "extension"
            return httpx.Response(
                201,
                json={
                    "id": "dl-123",
                    "filename": "report.pdf",
                    "state": "QUEUED",
                },
            )
        if request.url.path == "/api/v1/downloads" and request.method == "GET":
            return httpx.Response(
                200,
                json=[
                    {
                        "id": "dl-123",
                        "filename": "report.pdf",
                        "state": "DOWNLOADING",
                        "progress_percent": 42.5,
                        "total_bytes": 1000,
                        "downloaded_bytes": 425,
                        "current_speed_bps": 100,
                    }
                ],
            )
        return httpx.Response(404)

    opened_urls: list[str] = []
    client = httpx.Client(base_url="http://127.0.0.1:47620", transport=httpx.MockTransport(handler))
    settings = AppSettings(dashboard_url="http://127.0.0.1:3000")
    test_tok = "test-value-not-a-real-secret-123456"
    host = NativeMessagingHost(
        settings,
        http_client=client,
        auth_token=test_tok,
        browser_open=lambda url: (opened_urls.append(url), True)[1],
    )

    try:
        ping = host.handle_raw_message(
            {"protocol_version": "1.0", "request_id": "r1", "type": "ping", "payload": {}}
        )
        assert (
            ping.ok
            and ping.data["backend_reachable"] is True
            and ping.data["host_version"] == "0.1.0"
            and ping.data["backend_version"] == "0.1.0"
        )

        status = host.handle_raw_message(
            {"protocol_version": "1.0", "request_id": "r2", "type": "get_status", "payload": {}}
        )
        assert (
            status.ok
            and status.data["active_downloads"] == 1
            and status.data["queued_downloads"] == 2
            and status.data["total_speed_bps"] == 1024
            and status.data["host_version"] == "0.1.0"
            and status.data["backend_version"] == "0.1.0"
        )

        enq = host.handle_raw_message(
            {
                "protocol_version": "1.0",
                "request_id": "r3",
                "type": "enqueue_download",
                "payload": {
                    "url": "https://example.com/report.pdf",
                    "filename": "report.pdf",
                    "source": "extension",
                },
            }
        )
        assert enq.ok and enq.data["accepted"] is True and enq.data["download_id"] == "dl-123"

        recent = host.handle_raw_message(
            {
                "protocol_version": "1.0",
                "request_id": "r4",
                "type": "get_recent_downloads",
                "payload": {"limit": 5},
            }
        )
        assert recent.ok and len(recent.data["downloads"]) == 1

        dash = host.handle_raw_message(
            {"protocol_version": "1.0", "request_id": "r5", "type": "open_dashboard", "payload": {}}
        )
        assert dash.ok and opened_urls == ["http://127.0.0.1:3000"]

        # Reject unknown top-level field (extra="forbid")
        bad_env = host.handle_raw_message(
            {
                "protocol_version": "1.0",
                "request_id": "r6",
                "type": "ping",
                "payload": {},
                "shell_cmd": "whoami",
            }
        )
        assert not bad_env.ok and bad_env.error.code == "INVALID_ENVELOPE"

        # Reject unknown payload field (extra="forbid") and non-http scheme
        bad_payload = host.handle_raw_message(
            {
                "protocol_version": "1.0",
                "request_id": "r7",
                "type": "enqueue_download",
                "payload": {
                    "url": "https://example.com/a.bin",
                    "save_path": "/etc/passwd",
                    "source": "extension",
                },
            }
        )
        assert not bad_payload.ok and bad_payload.error.code == "INVALID_PAYLOAD"

        bad_scheme = host.handle_raw_message(
            {
                "protocol_version": "1.0",
                "request_id": "r8",
                "type": "enqueue_download",
                "payload": {"url": "file:///etc/passwd", "source": "extension"},
            }
        )
        assert not bad_scheme.ok and bad_scheme.error.code == "SSRF_BLOCKED"

        # run_stdio end-to-end
        in_buf = io.BytesIO()
        out_buf = io.BytesIO()
        write_message(
            in_buf,
            {"protocol_version": "1.0", "request_id": "stdio1", "type": "ping", "payload": {}},
        )
        in_buf.seek(0)
        host.run_stdio(in_buf, out_buf)
        out_buf.seek(0)
        resp_frame = read_message(out_buf)
        assert resp_frame is not None and resp_frame["ok"] is True
    finally:
        client.close()


def test_native_host_offline_and_non_loopback_dashboard() -> None:
    def fail_handler(_request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    client = httpx.Client(
        base_url="http://127.0.0.1:47620", transport=httpx.MockTransport(fail_handler)
    )
    settings = AppSettings(dashboard_url="https://evil.example/dashboard")
    host = NativeMessagingHost(settings, http_client=client, auth_token="t" * 32)
    try:
        ping = host.handle_raw_message(
            {"protocol_version": "1.0", "request_id": "p1", "type": "ping", "payload": {}}
        )
        assert ping.ok and ping.data["backend_reachable"] is False

        status = host.handle_raw_message(
            {"protocol_version": "1.0", "request_id": "s1", "type": "get_status", "payload": {}}
        )
        assert status.ok and status.data["backend_reachable"] is False

        enq = host.handle_raw_message(
            {
                "protocol_version": "1.0",
                "request_id": "e1",
                "type": "enqueue_download",
                "payload": {"url": "https://example.com/file.zip", "source": "extension"},
            }
        )
        assert not enq.ok and enq.error.code == "BACKEND_OFFLINE"

        dash = host.handle_raw_message(
            {"protocol_version": "1.0", "request_id": "d1", "type": "open_dashboard", "payload": {}}
        )
        assert not dash.ok and dash.error.code == "PATH_SAFETY_ERROR"
    finally:
        client.close()
