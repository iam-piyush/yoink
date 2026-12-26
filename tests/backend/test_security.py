"""Security tests: SSRF, Host rebinding, CORS/Origin, auth, WS 4401, redaction, containment."""

from __future__ import annotations

import logging
import os
import stat
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from mock_server import MockHttpServer, make_dns_resolver
from starlette.websockets import WebSocketDisconnect

from yoink.api.app import create_app
from yoink.core.config import AppSettings
from yoink.core.errors import PathSafetyError, SSRFBlockedError
from yoink.core.logging import RedactingFilter, redact_headers, redact_text, redact_url
from yoink.core.paths import resolve_contained_path, sanitize_filename
from yoink.core.token import load_or_create_token, rotate_token, verify_token
from yoink.engine.downloader import HttpDownloadEngine
from yoink.engine.rate_limiter import TokenBucketRateLimiter
from yoink.security.ssrf import strip_cross_origin_headers, validate_url
from yoink.services.categories import resolve_category_dir, validate_custom_category_dirs
from yoink.services.file_opener import FileOpener, open_dashboard_url


@pytest.mark.parametrize(
    "bad_url",
    [
        "file:///etc/passwd",
        "ftp://example.com/file.bin",
        "gopher://127.0.0.1:6379/_INFO",
        "javascript:alert(1)",
        "data:text/plain;base64,SGVsbG8=",
        "http://127.0.0.1:47620/api/v1/health",
        "http://10.0.0.1/secret",
        "http://172.16.5.10/internal",
        "http://192.168.1.1/router",
        "http://169.254.169.254/latest/meta-data/",
        "http://100.64.0.1/cgnat",
        "http://0.0.0.0/unspec",
        "http://224.0.0.1/multicast",
        "http://[::1]:8080/admin",
        "http://[::ffff:127.0.0.1]/mapped",
        "http://[::ffff:169.254.169.254]/mapped-meta",
        "http://[fe80::1]/link-local",
        "http://[fc00::1]/ula",
        "http://example.com/bad\r\nheader",
    ],
)
async def test_ssrf_blocks_disallowed_schemes_and_ips(bad_url: str) -> None:
    with pytest.raises(SSRFBlockedError):
        await validate_url(bad_url, allow_private_network=False)


async def test_ssrf_blocks_dns_resolving_to_private_ip() -> None:
    resolver = make_dns_resolver(
        {
            "evil-rebind.example": ["93.184.216.34", "10.0.0.5"],
            "public.example": ["93.184.216.34"],
        }
    )
    with pytest.raises(SSRFBlockedError):
        await validate_url("https://evil-rebind.example/file.bin", resolver=resolver)

    ok = await validate_url("https://public.example/file.bin", resolver=resolver)
    assert ok.hostname == "public.example"


async def test_redirect_to_blocked_metadata_ip_is_rejected(
    tmp_path: Path, mock_server: MockHttpServer
) -> None:
    # Simulate DNS resolving only external name to loopback mock server so redirect check runs
    resolver = make_dns_resolver(
        {
            "127.0.0.1": ["127.0.0.1"],
            "169.254.169.254": ["169.254.169.254"],
        }
    )
    engine = HttpDownloadEngine(
        allowed_download_root=tmp_path / "dl",
        temp_root=tmp_path / "tmp",
        global_rate_limiter=TokenBucketRateLimiter(0),
        allow_private_network=False,
        dns_resolver=resolver,
    )
    # Initial hop hits 127.0.0.1 which is already blocked when allow_private_network=False
    with pytest.raises(SSRFBlockedError):
        await engine.probe(f"{mock_server.base_url}/redirect-to-blocked")

    # Even with fake public hostname resolving to mock server via hop-by-hop validator
    calls: list[str] = []

    async def hop_resolver(host: str, _port: int) -> list[str]:
        calls.append(host)
        if host == "169.254.169.254":
            return ["169.254.169.254"]
        return ["93.184.216.34"]

    url_map = {
        "https://cdn.example/start": (302, {"location": "http://169.254.169.254/latest/meta-data/"}),
    }

    async def handler(request: httpx.Request) -> httpx.Response:
        status, headers = url_map[str(request.url)]
        return httpx.Response(status, headers=headers)

    engine_hop = HttpDownloadEngine(
        allowed_download_root=tmp_path / "dl",
        temp_root=tmp_path / "tmp",
        global_rate_limiter=TokenBucketRateLimiter(0),
        allow_private_network=False,
        dns_resolver=hop_resolver,
        transport=httpx.MockTransport(handler),
    )
    with pytest.raises(SSRFBlockedError):
        await engine_hop.probe("https://cdn.example/start")


def test_cross_origin_header_stripping() -> None:
    headers = {
        "Authorization": "Bearer supersecret",
        "Cookie": "session=abc",
        "Proxy-Authorization": "Basic xyz",
        "X-Api-Key": "k-123",
        "X-Yoink-Token": "tok-123",
        "User-Agent": "Yoink/0.1",
        "Accept": "*/*",
    }
    stripped = strip_cross_origin_headers(headers)
    assert "Authorization" not in stripped
    assert "Cookie" not in stripped
    assert "Proxy-Authorization" not in stripped
    assert "X-Api-Key" not in stripped
    assert "X-Yoink-Token" not in stripped
    assert stripped["User-Agent"] == "Yoink/0.1"
    assert stripped["Accept"] == "*/*"


def test_redaction_url_headers_and_logs() -> None:
    raw = (
        "https://user:pass@cdn.example.com/file.zip"
        "?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIASECRET&token=myjwt&page=2"
    )
    clean = redact_url(raw)
    assert "deadbeef" not in clean
    assert "AKIASECRET" not in clean
    assert "myjwt" not in clean
    assert "pass@" not in clean
    assert "page=2" in clean
    assert "***" in clean

    redacted_hdrs = redact_headers(
        {
            "Authorization": "Bearer abc123",
            "Cookie": "sid=xyz",
            "X-Yoink-Token": "tok999",
            "Content-Type": "application/json",
        }
    )
    assert redacted_hdrs["Authorization"] == "***"
    assert redacted_hdrs["Cookie"] == "***"
    assert redacted_hdrs["X-Yoink-Token"] == "***"
    assert redacted_hdrs["Content-Type"] == "application/json"

    msg = redact_text("Failed Authorization: Bearer topsecret for " + raw)
    assert "topsecret" not in msg
    assert "deadbeef" not in msg
    assert "myjwt" not in msg

    filt = RedactingFilter()
    record = logging.LogRecord(
        "test", logging.INFO, __file__, 1, "Token %s url %s", ("Bearer secretXYZ", raw), None
    )
    assert filt.filter(record)
    assert "secretXYZ" not in record.getMessage()
    assert "deadbeef" not in record.getMessage()


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("../../.ssh/authorized_keys", "authorized_keys"),
        ("..\\..\\Windows\\System32\\cmd.exe", "cmd.exe"),
        ("%2e%2e%2f%2e%2e%2fpasswd", "passwd"),
        ("CON.txt", "_CON.txt"),
        ("nul", "_nul"),
        ("lpt1.tar.gz", "_lpt1.tar.gz"),
        ("bad\x00name\r\n.bin", "badname.bin"),
        ("file:with*illegal?chars<>|.pdf", "file_with_illegal_chars___.pdf"),
        ("..", "download"),
        ("   ", "download"),
    ],
)
def test_filename_sanitizer(raw: str, expected: str) -> None:
    sanitized = sanitize_filename(raw)
    assert sanitized == expected
    assert "/" not in sanitized
    assert "\\" not in sanitized
    assert "\x00" not in sanitized


def test_filename_sanitizer_utf8_byte_cap() -> None:
    long_name = "é" * 180 + ".tar.gz"
    sanitized = sanitize_filename(long_name)
    assert len(sanitized.encode("utf-8")) <= 200
    assert sanitized.endswith(".tar.gz")


def test_symlink_escape_rejected_on_paths_categories_and_open_file(tmp_path: Path) -> None:
    dl_root = tmp_path / "downloads"
    dl_root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    secret_file = outside / "secret.txt"
    secret_file.write_text("top-secret", encoding="utf-8")

    # Symlink directory inside downloads pointing outside
    sym_dir = dl_root / "Documents"
    sym_dir.symlink_to(outside)

    with pytest.raises(PathSafetyError):
        resolve_category_dir(dl_root, "documents")
    with pytest.raises(PathSafetyError):
        validate_custom_category_dirs(dl_root, {"other": "../outside"})
    with pytest.raises(PathSafetyError):
        resolve_contained_path(dl_root, "Documents", "evil.txt")

    # Symlink file directly inside downloads pointing outside
    sym_file = dl_root / "link.txt"
    sym_file.symlink_to(secret_file)
    launched: list[list[str]] = []
    opener = FileOpener(dl_root, launcher=launched.append)
    with pytest.raises(PathSafetyError):
        opener.open_file(state="COMPLETED", final_path_raw=str(sym_file))
    assert not launched

    # Valid regular file inside root opens via argv list (never shell string)
    good_file = dl_root / "ok.txt"
    good_file.write_text("safe", encoding="utf-8")
    opener.open_file(state="COMPLETED", final_path_raw=str(good_file))
    assert len(launched) == 1
    assert isinstance(launched[0], list)
    assert str(good_file.resolve()) in launched[0][-1]

    # Non-COMPLETED file rejected
    with pytest.raises(Exception) as exc_info:
        opener.open_file(state="DOWNLOADING", final_path_raw=str(good_file))
    assert getattr(exc_info.value, "code", None) == "DOWNLOAD_NOT_COMPLETED"

    # Dashboard URL rejects non-loopback
    with pytest.raises(PathSafetyError):
        open_dashboard_url("https://evil.example/phish", browser_open=lambda _u: True)


def test_token_storage_permissions_and_constant_time(tmp_path: Path) -> None:
    token_path = tmp_path / "data" / "auth.token"
    tok = load_or_create_token(token_path)
    assert len(tok) >= 32
    assert verify_token(tok, tok)
    assert not verify_token("wrong", tok)
    assert not verify_token(None, tok)
    if os.name == "posix":
        mode = stat.S_IMODE(token_path.stat().st_mode)
        assert mode == 0o600
    assert load_or_create_token(token_path) == tok
    rotated = rotate_token(token_path)
    assert rotated != tok
    assert not verify_token(tok, rotated)


def test_host_cors_auth_body_limit_and_ws_security(test_settings: AppSettings) -> None:
    test_settings.extension_id = "abcdefghijklmnopabcdefghijklmnop"
    app = create_app(test_settings, enforce_port_check=True)

    with TestClient(app, base_url="http://127.0.0.1:47620") as client:
        token = load_or_create_token(test_settings.effective_token_path)

        # Health endpoint is unauthenticated and minimal
        health = client.get("/api/v1/health")
        assert health.status_code == 200
        assert health.json()["status"] == "ok"
        assert health.headers["x-content-type-options"] == "nosniff"
        assert health.headers["x-frame-options"] == "DENY"
        assert health.headers["cache-control"] == "no-store"

        # DNS rebinding Host rejected
        bad_host = client.get("/api/v1/health", headers={"Host": "evil.example:47620"})
        assert bad_host.status_code == 403
        assert bad_host.json()["error"]["code"] == "INVALID_HOST"

        bad_port = client.get("/api/v1/health", headers={"Host": "127.0.0.1:9999"})
        assert bad_port.status_code == 403

        # Foreign Origin and 'null' Origin rejected
        for bad_origin in ("https://evil.example", "null", "chrome-extension://otherext"):
            resp = client.get("/api/v1/health", headers={"Origin": bad_origin})
            assert resp.status_code == 403
            assert resp.json()["error"]["code"] == "ORIGIN_NOT_ALLOWED"

        # Allowed origin gets exact CORS header
        ok_cors = client.options(
            "/api/v1/downloads",
            headers={
                "Origin": "http://127.0.0.1:3000",
                "Access-Control-Request-Method": "POST",
            },
        )
        assert ok_cors.status_code == 204
        assert ok_cors.headers["access-control-allow-origin"] == "http://127.0.0.1:3000"

        ext_cors = client.get(
            "/api/v1/health",
            headers={"Origin": f"chrome-extension://{test_settings.extension_id}"},
        )
        assert ext_cors.status_code == 200

        # Auth required on protected routes; query token rejected
        assert client.get("/api/v1/downloads").status_code == 401
        assert client.get(f"/api/v1/downloads?token={token}").status_code == 401
        assert (
            client.get("/api/v1/downloads", headers={"Authorization": "Bearer nope"}).status_code
            == 401
        )
        assert (
            client.get("/api/v1/downloads", headers={"X-Yoink-Token": token}).status_code == 200
        )

        # Oversize body (>1 MiB) rejected with 413
        oversized = "a" * (test_settings.max_request_body_bytes + 128)
        big_resp = client.post(
            "/api/v1/downloads",
            content=oversized,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
        )
        assert big_resp.status_code == 413
        assert big_resp.json()["error"]["code"] == "PAYLOAD_TOO_LARGE"

        # DB file permissions 0o600
        if os.name == "posix":
            db_mode = stat.S_IMODE(test_settings.effective_db_path.stat().st_mode)
            assert db_mode == 0o600

        # WebSocket: DNS-rebinding Host rejected (4403)
        with pytest.raises(WebSocketDisconnect) as exc_host:
            with client.websocket_connect(
                "/api/v1/events", headers={"Host": "evil.example:47620"}
            ):
                pass
        assert exc_host.value.code == 4403

        ws_host = {"Host": "127.0.0.1:47620"}

        # WebSocket: foreign Origin rejected (4403)
        with pytest.raises(WebSocketDisconnect) as exc_origin:
            with client.websocket_connect(
                "/api/v1/events", headers={**ws_host, "Origin": "https://evil.example"}
            ):
                pass
        assert exc_origin.value.code == 4403

        # WebSocket: invalid first-message auth -> 4401
        with client.websocket_connect("/api/v1/events", headers=ws_host) as ws:
            ws.send_json({"type": "auth", "token": "wrong-token-value-123456"})
            with pytest.raises(WebSocketDisconnect) as exc_auth:
                ws.receive_json()
            assert exc_auth.value.code == 4401

        # WebSocket: no auth message before timeout -> 4401
        with client.websocket_connect("/api/v1/events", headers=ws_host) as ws:
            with pytest.raises(WebSocketDisconnect) as exc_timeout:
                ws.receive_json()
            assert exc_timeout.value.code == 4401

        # WebSocket: valid token auth -> auth_ok + snapshot + ping/pong
        with client.websocket_connect(
            "/api/v1/events", headers={**ws_host, "Origin": "http://127.0.0.1:3000"}
        ) as ws:
            ws.send_json({"type": "auth", "token": token})
            auth_ok = ws.receive_json()
            assert auth_ok["type"] == "auth_ok"
            snapshot = ws.receive_json()
            assert snapshot["type"] == "snapshot"
            ws.send_json({"type": "ping"})
            pong = ws.receive_json()
            assert pong["type"] == "pong"

        # WebSocket: single-use ticket works once and fails replay with 4401
        ticket_resp = client.post(
            "/api/v1/auth/ws-ticket", headers={"Authorization": f"Bearer {token}"}
        )
        assert ticket_resp.status_code == 200
        ticket = ticket_resp.json()["ticket"]

        with client.websocket_connect("/api/v1/events", headers=ws_host) as ws:
            ws.send_json({"type": "auth", "ticket": ticket})
            assert ws.receive_json()["type"] == "auth_ok"
            assert ws.receive_json()["type"] == "snapshot"

        with client.websocket_connect("/api/v1/events", headers=ws_host) as ws:
            ws.send_json({"type": "auth", "ticket": ticket})
            with pytest.raises(WebSocketDisconnect) as exc_replay:
                ws.receive_json()
            assert exc_replay.value.code == 4401
