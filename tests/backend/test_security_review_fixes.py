"""Focused regression tests for every security and contract review fix."""

from __future__ import annotations

import json
import os
import stat
from pathlib import Path

import httpcore
import httpx
import pytest
from fastapi.testclient import TestClient

from yoink.api.app import create_app
from yoink.cli import build_parser
from yoink.core.config import AppSettings
from yoink.core.errors import PathSafetyError, SSRFBlockedError
from yoink.core.logging import redact_text, redact_url
from yoink.core.paths import (
    chmod_private,
    resolve_file_conflict,
    validate_contained_existing_path,
)
from yoink.core.token import load_or_create_token, rotate_token
from yoink.engine.assembler import assemble_segments_sync
from yoink.engine.downloader import _read_error_snippet
from yoink.engine.headers import parse_content_length
from yoink.engine.state_machine import DownloadState, can_transition
from yoink.native_host.host import NativeMessagingHost
from yoink.security.ssrf import (
    CROSS_ORIGIN_STRIP_HEADERS,
    PinnedDnsNetworkBackend,
    is_same_origin,
    strip_cross_origin_headers,
    validate_url,
)
from yoink.services.categories import resolve_category_dir, validate_custom_category_dirs
from yoink.services.doctor import inspect_native_manifests, run_diagnostics
from yoink.services.file_opener import build_open_command, open_dashboard_url


@pytest.mark.parametrize(
    "blocked_url",
    [
        "http://[64:ff9b::127.0.0.1]/nat64",
        "http://[64:ff9b:1::1]/nat64-local",
        "http://[100::1]/discard",
        "http://[2002:7f00:0001::]/6to4",
        "http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/teredo",
    ],
)
async def test_ssrf_blocks_transition_ipv6_ranges(blocked_url: str) -> None:
    with pytest.raises(SSRFBlockedError):
        await validate_url(blocked_url, allow_private_network=False)


def test_is_same_origin_fails_closed_and_cross_origin_header_strip() -> None:
    assert is_same_origin("http://[::1]:bad/a", "http://[::1]/b") is False
    assert is_same_origin("https://a.example/x", "https://a.example:443/y") is True
    assert "x-amz-security-token" in CROSS_ORIGIN_STRIP_HEADERS
    assert "x-csrf-token" in CROSS_ORIGIN_STRIP_HEADERS
    assert "x-xsrf-token" in CROSS_ORIGIN_STRIP_HEADERS
    assert "set-cookie" not in CROSS_ORIGIN_STRIP_HEADERS

    stripped = strip_cross_origin_headers(
        {
            "X-Amz-Security-Token": "tok",
            "X-CSRF-Token": "csrf",
            "X-XSRF-Token": "xsrf",
            "Accept": "*/*",
        }
    )
    assert list(stripped.keys()) == ["Accept"]


async def test_pinned_dns_backend_prevents_toctou_rebinding() -> None:
    dns_calls = 0
    connected_targets: list[tuple[str, int]] = []

    class FakeInnerBackend(httpcore.AsyncNetworkBackend):
        async def connect_tcp(
            self, host, port, timeout=None, local_address=None, socket_options=None
        ):
            connected_targets.append((host, port))
            raise httpcore.ConnectError("stop-after-pin")

        async def connect_unix_socket(self, path, timeout=None, socket_options=None):
            raise AssertionError("unix socket forbidden")

        async def sleep(self, seconds: float) -> None:
            return None

    async def flipping_resolver(host: str, _port: int) -> list[str]:
        nonlocal dns_calls
        dns_calls += 1
        # First call returns public IP; second call (if ever called again) would rebind to loopback!
        return ["93.184.216.34"] if dns_calls == 1 else ["127.0.0.1"]

    backend = PinnedDnsNetworkBackend(
        allow_private_network=False,
        dns_resolver=flipping_resolver,
        inner=FakeInnerBackend(),
    )
    with pytest.raises(httpcore.ConnectError, match="stop-after-pin"):
        await backend.connect_tcp("rebind.example", 443)
    assert dns_calls == 1
    assert connected_targets == [("93.184.216.34", 443)]

    # Second connect hits loopback DNS -> SSRFBlockedError BEFORE connect_tcp!
    with pytest.raises(SSRFBlockedError):
        await backend.connect_tcp("rebind.example", 443)
    assert len(connected_targets) == 1


def test_log_redaction_multi_cookie_amz_and_fragments() -> None:
    msg = (
        "Cookie: a=1; session=secret123; csrf=secret456\n"
        "Set-Cookie: sid=topsecret; HttpOnly; Secure\n"
        "X-Amz-Security-Token: aws-temp-secret"
    )
    redacted = redact_text(msg)
    assert "secret123" not in redacted
    assert "secret456" not in redacted
    assert "topsecret" not in redacted
    assert "aws-temp-secret" not in redacted

    assert "abc" not in redact_url("https://example.com/page#access_token=abc")
    assert "xyz" not in redact_url("https://example.com/page#sig=xyz")
    assert "#overview" in redact_url("https://example.com/page#overview")


def test_path_hardening_symlinks_compound_conflict_and_chmod(tmp_path: Path) -> None:
    dl = tmp_path / "dl"
    dl.mkdir()
    real = dl / "real.bin"
    real.write_bytes(b"ok")

    # External symlink pointing BACK into dl must be rejected
    ext_link = tmp_path / "ext_link.bin"
    ext_link.symlink_to(real)
    with pytest.raises(PathSafetyError):
        validate_contained_existing_path(dl, ext_link)

    # Symlink chmod rejected
    with pytest.raises(PathSafetyError):
        chmod_private(ext_link, 0o600)

    # Shared system dir chmod is a safe no-op (on macOS /tmp is a symlink, which is rejected!)
    tmp_path_sys = Path("/tmp")  # noqa: S108
    if tmp_path_sys.is_symlink():
        with pytest.raises(PathSafetyError):
            chmod_private(tmp_path_sys, 0o700)
    chmod_private(tmp_path_sys.resolve(), 0o700)

    # Compound archive conflict rename: archive.tar.gz -> archive (1).tar.gz
    (dl / "archive.tar.gz").write_bytes(b"one")
    resolved, skipped = resolve_file_conflict(dl, "archive.tar.gz", "rename", allowed_root=dl)
    assert not skipped
    assert resolved.name == "archive (1).tar.gz"

    # Categories "." support
    validated = validate_custom_category_dirs(dl, {"other": "."})
    assert validated["other"] == "."
    assert resolve_category_dir(dl, "other", validated) == dl.resolve()

    # Dashboard URL rejects userinfo; open command prefers fixed system binary on darwin/linux
    with pytest.raises(PathSafetyError):
        open_dashboard_url("http://user:pass@127.0.0.1:3000", browser_open=lambda _u: True)
    argv = build_open_command(real, reveal_in_folder=False)
    assert argv[0].startswith("/")


def test_assembler_0600_staging_and_no_clobber_link(tmp_path: Path) -> None:
    dl = tmp_path / "dl"
    dl.mkdir()
    temp_root = tmp_path / "tmp"
    job_temp = temp_root / "job1"
    job_temp.mkdir(parents=True)
    part = job_temp / "seg_0000.part"
    part.write_bytes(b"payload-bytes")

    (dl / "pkg.tar.gz").write_bytes(b"existing-file")
    result = assemble_segments_sync(
        segment_paths=[part],
        temp_root=temp_root,
        allowed_download_root=dl,
        target_dir=dl,
        filename="pkg.tar.gz",
        conflict_policy="rename",
        expected_total_bytes=13,
        expected_sha256=None,
    )
    assert result.final_path.name == "pkg (1).tar.gz"
    assert (dl / "pkg.tar.gz").read_bytes() == b"existing-file"
    assert result.final_path.read_bytes() == b"payload-bytes"
    if os.name == "posix":
        assert stat.S_IMODE(result.final_path.stat().st_mode) == 0o600


async def test_headers_ascii_content_length_and_bounded_error_read() -> None:
    assert parse_content_length("1234") == 1234
    assert parse_content_length("١٢٣٤") is None  # Arabic-Indic digits rejected
    assert parse_content_length("-5") is None

    class HugeStream(httpx.AsyncByteStream):
        def __init__(self) -> None:
            self.yielded = 0

        async def __aiter__(self):
            for _ in range(100):
                self.yielded += 1024
                yield b"A" * 1024

        async def aclose(self) -> None:
            return None

    stream = HugeStream()
    resp = httpx.Response(500, stream=stream)
    snippet = await _read_error_snippet(resp, limit=512)
    assert len(snippet) == 512
    assert stream.yielded <= 1024  # Stopped after first chunk, never buffered 100 KiB


def test_state_machine_allows_pausing_to_completed() -> None:
    assert can_transition(DownloadState.PAUSING, DownloadState.COMPLETED)


def test_middleware_multi_headers_neg_len_delete_cap_and_uuid_and_q_alias(
    strict_settings: AppSettings,
) -> None:
    app = create_app(strict_settings, enforce_port_check=True)
    with TestClient(app, base_url="http://127.0.0.1:47620") as client:
        token = load_or_create_token(strict_settings.effective_token_path)
        hdrs = {"Authorization": f"Bearer {token}"}

        # CORS must NOT send Access-Control-Allow-Credentials
        preflight = client.options(
            "/api/v1/downloads",
            headers={
                "Origin": "http://127.0.0.1:3000",
                "Access-Control-Request-Method": "GET",
            },
        )
        assert preflight.status_code == 204
        assert "access-control-allow-credentials" not in preflight.headers

        # Negative Content-Length rejected with 400
        neg = client.get(
            "/api/v1/health",
            headers={"Content-Length": "-1"},
        )
        assert neg.status_code == 400
        assert neg.json()["error"]["code"] == "INVALID_CONTENT_LENGTH"

        # Oversized DELETE body rejected with 413
        oversized = "x" * (strict_settings.max_request_body_bytes + 64)
        big_del = client.request(
            "DELETE",
            "/api/v1/downloads/11111111-1111-4111-8111-111111111111",
            content=oversized,
            headers=hdrs,
        )
        assert big_del.status_code == 413

        # Non-UUID download_id rejected with 422
        bad_id = client.get("/api/v1/downloads/not-a-uuid", headers=hdrs)
        assert bad_id.status_code == 422

        # q alias works on GET /api/v1/downloads
        q_resp = client.get("/api/v1/downloads?q=report%25_test", headers=hdrs)
        assert q_resp.status_code == 200
        assert isinstance(q_resp.json(), list)

    # Duplicate Host / Origin headers rejected at ASGI layer
    import asyncio

    from yoink.security.middleware import SecurityMiddleware

    async def ok_app(_scope, _receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    mw = SecurityMiddleware(ok_app, allowed_origins=["http://127.0.0.1:3000"], expected_port=47620)

    async def run_mw(headers: list[tuple[bytes, bytes]]) -> int:
        status_holder: list[int] = []

        async def recv():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(msg):
            if msg["type"] == "http.response.start":
                status_holder.append(msg["status"])

        scope = {"type": "http", "method": "GET", "path": "/api/v1/health", "headers": headers}
        await mw(scope, recv, send)
        return status_holder[0]

    assert asyncio.run(run_mw([(b"host", b"127.0.0.1:47620"), (b"host", b"evil.example")])) == 403
    assert (
        asyncio.run(
            run_mw(
                [
                    (b"host", b"127.0.0.1:47620"),
                    (b"origin", b"http://127.0.0.1:3000"),
                    (b"origin", b"https://evil.example"),
                ]
            )
        )
        == 403
    )


async def test_doctor_lstat_wal_shm_and_native_manifests(tmp_path: Path) -> None:
    manifest = tmp_path / "com.yoink.native_host.json"
    manifest.write_text(
        json.dumps(
            {
                "name": "com.yoink.native_host",
                "type": "stdio",
                "path": "/opt/yoink/host",
                "allowed_origins": ["chrome-extension://abcdefghijklmnopabcdefghijklmnop/"],
            }
        ),
        encoding="utf-8",
    )
    manifests = inspect_native_manifests(
        [("chrome", manifest), ("edge", tmp_path / "missing.json")]
    )
    assert manifests == [
        {"browser": "chrome", "exists": True, "valid": True, "origin_count": 1},
        {"browser": "edge", "exists": False, "valid": False, "origin_count": 0},
    ]

    # Symlink token triggers warning without revealing token
    real_tok = tmp_path / "real.token"
    real_tok.write_text("secret-value-1234567890", encoding="utf-8")
    sym_tok = tmp_path / "data" / "auth.token"
    sym_tok.parent.mkdir(parents=True)
    sym_tok.symlink_to(real_tok)
    cfg = AppSettings(data_dir=tmp_path / "data", download_dir=tmp_path / "dl", token_path=sym_tok)
    report = await run_diagnostics(cfg, manifest_candidates=[("chrome", manifest)])
    assert report["auth_token"]["is_symlink"] is True
    assert any("symbolic link" in w.lower() for w in report["warnings"])
    assert "secret-value" not in json.dumps(report)


def test_native_host_token_rotation_heartbeat_non_json_and_cli_args(tmp_path: Path) -> None:
    token_path = tmp_path / "auth.token"
    old_tok = load_or_create_token(token_path)
    new_tok = rotate_token(token_path)
    seen_auth: list[str] = []
    heartbeats = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal heartbeats
        if request.url.path == "/api/v1/health":
            return httpx.Response(200, json={"status": "ok", "version": "0.1.0"})
        if request.url.path == "/api/v1/browser/heartbeat":
            heartbeats += 1
            return httpx.Response(200, json={"connected": True})
        auth = request.headers.get("authorization", "")
        seen_auth.append(auth)
        if request.url.path == "/api/v1/queue":
            if auth != f"Bearer {new_tok}":
                return httpx.Response(401, text="not-json-body")
            return httpx.Response(
                200,
                json={
                    "active_count": 2,
                    "queued_count": 1,
                    "paused_count": 3,
                    "aggregate_speed_bps": 4096,
                },
            )
        if request.url.path == "/api/v1/browser/status":
            return httpx.Response(200, text="<html>oops</html>")
        return httpx.Response(404)

    settings = AppSettings(token_path=token_path)
    client = httpx.Client(base_url="http://127.0.0.1:47620", transport=httpx.MockTransport(handler))
    host = NativeMessagingHost(settings, http_client=client, auth_token=old_tok)
    try:
        status = host.handle_raw_message(
            {"protocol_version": "1.0", "request_id": "s1", "type": "get_status", "payload": {}}
        )
        assert status.ok
        assert status.data["active_downloads"] == 2
        assert status.data["browser_status"] is None  # non-JSON safely handled
        assert heartbeats >= 1
        assert f"Bearer {old_tok}" in seen_auth
        assert f"Bearer {new_tok}" in seen_auth
    finally:
        client.close()

    # CLI accepts Chrome positional origin + --parent-window arg on native-host
    parser = build_parser()
    args, unknown = parser.parse_known_args(
        [
            "native-host",
            "chrome-extension://abcdefghijklmnopabcdefghijklmnop/",
            "--parent-window=12345",
        ]
    )
    assert args.command == "native-host"
    assert args.origin == "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
    assert args.parent_window == "12345"
    assert unknown == []


def test_dynamic_work_stealing_preserves_exact_byte_coverage() -> None:
    from yoink.engine.base import SegmentStateSnapshot
    from yoink.engine.downloader import try_split_largest_segment

    total = 10 * 1024 * 1024  # 10 MiB
    segs = [
        SegmentStateSnapshot(
            segment_index=0,
            start_byte=0,
            end_byte=total // 2 - 1,
            downloaded_bytes=total // 2 - 1,
            state="ACTIVE",
            temp_filename="seg_0000.part",
        ),
        SegmentStateSnapshot(
            segment_index=1,
            start_byte=total // 2,
            end_byte=total - 1,
            downloaded_bytes=512 * 1024,
            state="ACTIVE",
            temp_filename="seg_0001.part",
        ),
    ]
    stolen = try_split_largest_segment(
        segs, next_segment_index=2, min_segment_size_bytes=512 * 1024
    )
    assert stolen is not None
    assert stolen.segment_index == 2
    assert len(segs) == 3

    # Verify sorted ranges partition [0, total - 1] with zero overlap and zero gaps
    ordered = sorted(segs, key=lambda s: s.start_byte)
    expected_start = 0
    for seg in ordered:
        assert seg.start_byte == expected_start
        assert seg.end_byte is not None and seg.end_byte >= seg.start_byte + seg.downloaded_bytes
        expected_start = seg.end_byte + 1
    assert expected_start == total

    # Segments smaller than 2x min_segment_size must not split further
    tiny_stolen = try_split_largest_segment(
        segs, next_segment_index=3, min_segment_size_bytes=4 * 1024 * 1024
    )
    assert tiny_stolen is None
