"""Download engine tests covering segmentation, fallbacks, resume, retries, and integrity."""

from __future__ import annotations

import asyncio
import time
from pathlib import Path

from mock_server import MockHttpServer, sha256_hex

from yoink.core.config import AppSettings
from yoink.engine.headers import (
    parse_content_disposition,
    parse_content_range,
    parse_etag,
    parse_sha256_digest,
)
from yoink.services.manager import DownloadManager


async def _wait_for_states(
    mgr: DownloadManager,
    download_id: str,
    states: set[str],
    timeout: float = 10.0,
) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        dto = await mgr.get_download_dto(download_id, include_details=True)
        if dto["state"] in states:
            return dto
        await asyncio.sleep(0.05)
    dto = await mgr.get_download_dto(download_id, include_details=True)
    raise AssertionError(
        f"Timed out waiting for {states}, got state={dto['state']} error={dto['error_code']}"
    )


def test_header_parsers() -> None:
    assert (
        parse_content_disposition(
            "attachment; filename=\"fallback.pdf\"; filename*=UTF-8''my%20file%202026.pdf"
        )
        == "my file 2026.pdf"
    )
    assert parse_content_disposition('attachment; filename="plain.zip"') == "plain.zip"

    strong = parse_etag('"abc123"')
    assert strong is not None and not strong.is_weak and strong.value == "abc123"
    weak = parse_etag('W/"abc123"')
    assert weak is not None and weak.is_weak

    cr = parse_content_range("bytes 0-99/1000")
    assert cr is not None and cr.start == 0 and cr.end == 99 and cr.total == 1000
    assert parse_content_range("bytes 100-50/1000") is None
    assert parse_content_range("bytes 0-1000/1000") is None
    assert parse_content_range("items 0-5/10") is None

    import base64
    import hashlib

    digest_hex = hashlib.sha256(b"hello").hexdigest()
    b64 = base64.b64encode(bytes.fromhex(digest_hex)).decode("ascii")
    assert parse_sha256_digest(f"sha-256=:{b64}:") == digest_hex
    assert parse_sha256_digest(None, f"SHA-256={b64}") == digest_hex


async def test_multi_segment_large_and_zero_byte_and_checksum(
    test_settings: AppSettings, mock_server: MockHttpServer
) -> None:
    mgr = DownloadManager(test_settings)
    await mgr.startup()
    try:
        # Large multi-segment download with Repr-Digest checksum verification
        created = await mgr.create_download(
            url=f"{mock_server.base_url}/large",
            max_connections=4,
            filename="large.bin",
        )
        done = await _wait_for_states(mgr, created["id"], {"COMPLETED", "FAILED"})
        assert done["state"] == "COMPLETED"
        assert done["supports_range"] is True
        assert len(done["segments"]) == 4
        assert done["checksum_verified"] is True
        assert done["actual_sha256"] == sha256_hex(mock_server.state.large_data)
        assert Path(done["final_path"]).read_bytes() == mock_server.state.large_data

        # Zero-byte file
        zero = await mgr.create_download(url=f"{mock_server.base_url}/zero", filename="empty.txt")
        zero_done = await _wait_for_states(mgr, zero["id"], {"COMPLETED", "FAILED"})
        assert zero_done["state"] == "COMPLETED"
        assert zero_done["total_bytes"] == 0
        assert zero_done["checksum_verified"] is None
        assert Path(zero_done["final_path"]).read_bytes() == b""

        # Mismatched Repr-Digest fails safely without committing corrupt file
        bad_sha = await mgr.create_download(
            url=f"{mock_server.base_url}/bad-checksum", filename="corrupt.bin"
        )
        bad_done = await _wait_for_states(mgr, bad_sha["id"], {"COMPLETED", "FAILED"})
        assert bad_done["state"] == "FAILED"
        assert bad_done["error_code"] == "CHECKSUM_MISMATCH"
        assert bad_done["checksum_verified"] is False
        assert bad_done["final_path"] is None
        assert not (test_settings.download_dir / "Other" / "corrupt.bin").exists()
    finally:
        await mgr.shutdown()


async def test_range_fallbacks_head_405_and_unknown_length(
    test_settings: AppSettings, mock_server: MockHttpServer
) -> None:
    mgr = DownloadManager(test_settings)
    await mgr.startup()
    try:
        for endpoint, fname in (
            ("/no-range", "norange.bin"),
            ("/bad-range", "badrange.bin"),
            ("/weak-etag", "weaketag.bin"),
        ):
            job = await mgr.create_download(
                url=f"{mock_server.base_url}{endpoint}", filename=fname, max_connections=4
            )
            done = await _wait_for_states(mgr, job["id"], {"COMPLETED", "FAILED"})
            assert done["state"] == "COMPLETED"
            assert done["supports_range"] is False
            assert len(done["segments"]) == 1
            expected_bytes = mock_server.state.large_data[: 64 * 1024]
            assert Path(done["final_path"]).read_bytes() == expected_bytes
            assert any(ev["event_type"] == "range_fallback" for ev in done["events"])

        # HEAD returns 405 -> falls back to GET Range 0-0
        no_head = await mgr.create_download(
            url=f"{mock_server.base_url}/no-head", filename="nohead.bin"
        )
        nh_done = await _wait_for_states(mgr, no_head["id"], {"COMPLETED", "FAILED"})
        assert nh_done["state"] == "COMPLETED"
        assert Path(nh_done["final_path"]).read_bytes() == mock_server.state.small_data

        # Unknown Content-Length chunked transfer
        unk = await mgr.create_download(
            url=f"{mock_server.base_url}/unknown-length", filename="chunked.bin"
        )
        unk_done = await _wait_for_states(mgr, unk["id"], {"COMPLETED", "FAILED"})
        assert unk_done["state"] == "COMPLETED"
        assert Path(unk_done["final_path"]).read_bytes() == mock_server.state.small_data
    finally:
        await mgr.shutdown()


async def test_redirects_and_cross_origin_header_stripping(
    test_settings: AppSettings, mock_server: MockHttpServer
) -> None:
    mgr = DownloadManager(test_settings)
    await mgr.startup()
    try:
        same = await mgr.create_download(
            url=f"{mock_server.base_url}/redirect-same", filename="redir.bin"
        )
        same_done = await _wait_for_states(mgr, same["id"], {"COMPLETED", "FAILED"})
        assert same_done["state"] == "COMPLETED"
        assert Path(same_done["final_path"]).read_bytes() == mock_server.state.small_data

        # Cross-origin redirect must strip Authorization, Cookie, X-Api-Key
        cross = await mgr.create_download(
            url=f"{mock_server.base_url}/redirect-cross-origin",
            filename="echo.json",
            headers={
                "Authorization": "Bearer leak-check-token",
                "Cookie": "session=must-not-leak",
                "X-Api-Key": "secret-key",
            },
        )
        cross_done = await _wait_for_states(mgr, cross["id"], {"COMPLETED", "FAILED"})
        assert cross_done["state"] == "COMPLETED"
        # header_names exposes names only, never values
        assert "Authorization" in cross_done["header_names"]
        assert "leak-check-token" not in str(cross_done)
        echo_body = Path(cross_done["final_path"]).read_text(encoding="utf-8")
        assert '"has_authorization": false' in echo_body
        assert '"has_cookie": false' in echo_body
        assert '"has_api_key": false' in echo_body
    finally:
        await mgr.shutdown()


async def test_retries_permanent_errors_and_signed_url_expiry(
    test_settings: AppSettings, mock_server: MockHttpServer
) -> None:
    mgr = DownloadManager(test_settings)
    await mgr.startup()
    try:
        # Flaky stream drops once mid-flight then completes via Range retry
        flaky = await mgr.create_download(
            url=f"{mock_server.base_url}/flaky", filename="flaky.bin"
        )
        flaky_done = await _wait_for_states(mgr, flaky["id"], {"COMPLETED", "FAILED"})
        assert flaky_done["state"] == "COMPLETED"
        assert Path(flaky_done["final_path"]).read_bytes() == mock_server.state.small_data

        # 503 with Retry-After: 0 succeeds after 2 retries
        r503 = await mgr.create_download(
            url=f"{mock_server.base_url}/status-503", filename="r503.bin"
        )
        assert (await _wait_for_states(mgr, r503["id"], {"COMPLETED", "FAILED"}))["state"] == (
            "COMPLETED"
        )

        # 429 with Retry-After: 0 succeeds after retry
        r429 = await mgr.create_download(
            url=f"{mock_server.base_url}/status-429", filename="r429.bin"
        )
        assert (await _wait_for_states(mgr, r429["id"], {"COMPLETED", "FAILED"}))["state"] == (
            "COMPLETED"
        )

        # 404 fails immediately without retrying
        r404 = await mgr.create_download(
            url=f"{mock_server.base_url}/status-404", filename="missing.bin", max_retries=5
        )
        d404 = await _wait_for_states(mgr, r404["id"], {"COMPLETED", "FAILED"})
        assert d404["state"] == "FAILED"
        assert d404["retryable"] is False
        assert mock_server.state.request_counts.get("404", 0) <= 2  # HEAD + optional Range 0-0

        # Expired signed URL returns 403 -> SIGNED_URL_EXPIRED (non-retryable)
        signed = await mgr.create_download(
            url=(
                f"{mock_server.base_url}/signed-expired"
                "?X-Amz-Signature=deadbeef&Expires=1700000000"
            ),
            filename="signed.bin",
        )
        dsigned = await _wait_for_states(mgr, signed["id"], {"COMPLETED", "FAILED"})
        assert dsigned["state"] == "FAILED"
        assert dsigned["error_code"] == "SIGNED_URL_EXPIRED"
        assert "deadbeef" not in dsigned["display_url"]
        assert "deadbeef" not in str(dsigned)
    finally:
        await mgr.shutdown()


async def test_pause_resume_mutable_remote_change_and_secret_purge(
    test_settings: AppSettings, mock_server: MockHttpServer
) -> None:
    mgr = DownloadManager(test_settings)
    await mgr.startup()
    try:
        # Pause & resume slow download preserving bytes and verifying integrity
        slow = await mgr.create_download(
            url=f"{mock_server.base_url}/slow", filename="slow.bin", max_connections=2
        )
        # Wait until some bytes have been downloaded
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            snap = await mgr.get_download_dto(slow["id"])
            if snap["state"] == "DOWNLOADING" and snap["downloaded_bytes"] > 0:
                break
            await asyncio.sleep(0.02)
        paused = await mgr.pause_download(slow["id"])
        assert paused["state"] == "PAUSED"
        assert paused["downloaded_bytes"] > 0

        resumed = await mgr.resume_download(slow["id"])
        assert resumed["state"] in ("QUEUED", "PROBING", "DOWNLOADING", "COMPLETED")
        done = await _wait_for_states(mgr, slow["id"], {"COMPLETED", "FAILED"})
        assert done["state"] == "COMPLETED"
        assert Path(done["final_path"]).read_bytes() == mock_server.state.slow_data

        # Changing ETag between pause and resume must fail with REMOTE_FILE_CHANGED
        mut = await mgr.create_download(
            url=f"{mock_server.base_url}/mutable", filename="mut.bin", max_connections=2
        )
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            snap = await mgr.get_download_dto(mut["id"])
            if snap["state"] == "DOWNLOADING" and snap["downloaded_bytes"] > 0:
                break
            await asyncio.sleep(0.02)
        await mgr.pause_download(mut["id"])
        mock_server.state.mutable_version = 2
        await mgr.resume_download(mut["id"])
        mut_failed = await _wait_for_states(mgr, mut["id"], {"COMPLETED", "FAILED"})
        assert mut_failed["state"] == "FAILED"
        assert mut_failed["error_code"] == "REMOTE_FILE_CHANGED"

        # Authenticated download works and purges download_secrets on COMPLETED
        auth_dl = await mgr.create_download(
            url=f"{mock_server.base_url}/auth-required",
            filename="auth.bin",
            headers={"Authorization": "Bearer secret-test-token"},
        )
        auth_done = await _wait_for_states(mgr, auth_dl["id"], {"COMPLETED", "FAILED"})
        assert auth_done["state"] == "COMPLETED"
        async with mgr.db.session() as session:
            from yoink.db.repositories import load_secret_headers

            assert await load_secret_headers(session, auth_dl["id"]) == {}
    finally:
        await mgr.shutdown()


async def test_content_disposition_and_speed_limit(
    test_settings: AppSettings, mock_server: MockHttpServer
) -> None:
    mgr = DownloadManager(test_settings)
    await mgr.startup()
    try:
        rfc = await mgr.create_download(url=f"{mock_server.base_url}/disposition-rfc5987")
        rfc_done = await _wait_for_states(mgr, rfc["id"], {"COMPLETED", "FAILED"})
        assert rfc_done["state"] == "COMPLETED"
        assert rfc_done["filename"] == "report ✓ 2026.pdf"
        assert rfc_done["category"] == "documents"

        trav = await mgr.create_download(url=f"{mock_server.base_url}/disposition-traversal")
        trav_done = await _wait_for_states(mgr, trav["id"], {"COMPLETED", "FAILED"})
        assert trav_done["state"] == "COMPLETED"
        assert trav_done["filename"] == "authorized_keys.txt"
        assert Path(trav_done["final_path"]).resolve().is_relative_to(
            test_settings.download_dir.resolve()
        )

        # Speed limit enforcement: 64 KiB at 32 KiB/s? Account for burst cap: test 128 KiB slow
        mock_server.state.slow_delay_seconds = 0.0
        mock_server.state.slow_chunk_size = 16 * 1024
        # First fill doesn't wait beyond burst; test with global speed limit 64 KiB/s on 256 KiB
        await mgr.update_settings({"global_speed_limit_bps": 64 * 1024})
        t0 = time.monotonic()
        limited = await mgr.create_download(
            url=f"{mock_server.base_url}/large", filename="limited.bin", max_connections=1
        )
        lim_done = await _wait_for_states(mgr, limited["id"], {"COMPLETED", "FAILED"}, timeout=15.0)
        elapsed = time.monotonic() - t0
        assert lim_done["state"] == "COMPLETED"
        assert elapsed >= 1.5  # 256 KiB minus initial 64 KiB burst @ 64 KiB/s takes ~3s
    finally:
        await mgr.shutdown()
