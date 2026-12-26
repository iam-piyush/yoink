"""In-process engine & manager tests using httpx.MockTransport (no TCP sockets required)."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
from fastapi.testclient import TestClient
from mock_server import deterministic_bytes, repr_digest_header, sha256_hex

from yoink.api.app import create_app
from yoink.core.config import AppSettings
from yoink.core.token import load_or_create_token
from yoink.db.repositories import load_secret_headers
from yoink.services.manager import DownloadManager


class _AsyncChunkStream(httpx.AsyncByteStream):
    def __init__(self, data: bytes, chunk_size: int = 8192, delay: float = 0.0) -> None:
        self._data = data
        self._chunk_size = chunk_size
        self._delay = delay

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for idx in range(0, len(self._data), self._chunk_size):
            if self._delay > 0:
                await asyncio.sleep(self._delay)
            yield self._data[idx : idx + self._chunk_size]

    async def aclose(self) -> None:
        return None


def _parse_range(header: str, total: int) -> tuple[int, int] | None:
    if not header.lower().startswith("bytes="):
        return None
    spec = header[6:].strip()
    start_s, end_s = spec.split("-", 1)
    start = int(start_s)
    end = int(end_s) if end_s else total - 1
    if start < 0 or end < start or start >= total:
        return None
    return start, min(end, total - 1)


def _build_mock_transport() -> tuple[httpx.MockTransport, dict]:
    state: dict = {
        "large": deterministic_bytes(256 * 1024, b"inproc-large"),
        "small": deterministic_bytes(16 * 1024, b"inproc-small"),
        "slow": deterministic_bytes(128 * 1024, b"inproc-slow"),
        "mutable_ver": 1,
        "flaky_count": 0,
        "retry_503": 0,
        "retry_429": 0,
        "hits_404": 0,
        "slow_delay": 0.08,
    }

    def range_resp(
        request: httpx.Request,
        data: bytes,
        etag: str,
        *,
        content_type: str = "application/octet-stream",
        extra: dict[str, str] | None = None,
        delay: float = 0.0,
    ) -> httpx.Response:
        headers = {
            "Accept-Ranges": "bytes",
            "ETag": etag,
            "Content-Type": content_type,
        }
        if extra:
            headers.update(extra)
        if request.method == "HEAD":
            headers["Content-Length"] = str(len(data))
            return httpx.Response(200, headers=headers)
        rng = request.headers.get("Range")
        if rng:
            parsed = _parse_range(rng, len(data))
            if parsed is None:
                headers["Content-Range"] = f"bytes */{len(data)}"
                return httpx.Response(416, headers=headers)
            start, end = parsed
            body = data[start : end + 1]
            headers["Content-Range"] = f"bytes {start}-{end}/{len(data)}"
            headers["Content-Length"] = str(len(body))
            if delay > 0 and not (start == 0 and end == 0):
                return httpx.Response(
                    206, headers=headers, stream=_AsyncChunkStream(body, 8192, delay)
                )
            return httpx.Response(206, headers=headers, content=body)
        headers["Content-Length"] = str(len(data))
        return httpx.Response(200, headers=headers, content=data)

    async def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        host = request.url.host

        if host == "other.example" and path == "/echo-headers":
            payload = json.dumps(
                {
                    "has_authorization": "authorization" in request.headers,
                    "has_cookie": "cookie" in request.headers,
                    "has_api_key": "x-api-key" in request.headers,
                }
            ).encode("utf-8")
            return httpx.Response(
                200,
                headers={"Content-Type": "application/json", "Content-Length": str(len(payload))},
                content=payload if request.method != "HEAD" else b"",
            )

        if path == "/large":
            data = state["large"]
            return range_resp(
                request,
                data,
                f'"{sha256_hex(data)[:16]}"',
                extra={"Repr-Digest": repr_digest_header(data)},
            )
        if path == "/small":
            data = state["small"]
            return range_resp(
                request,
                data,
                f'"{sha256_hex(data)[:16]}"',
                extra={"Repr-Digest": repr_digest_header(data)},
            )
        if path == "/zero":
            return httpx.Response(
                200,
                headers={"Content-Length": "0", "Content-Type": "text/plain", "ETag": '"z0"'},
                content=b"",
            )
        if path == "/no-range":
            data = state["large"][: 64 * 1024]
            return httpx.Response(
                200,
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Length": str(len(data)),
                    "Content-Type": "application/octet-stream",
                },
                content=b"" if request.method == "HEAD" else data,
            )
        if path == "/bad-range":
            data = state["large"][: 64 * 1024]
            if request.method == "HEAD":
                return httpx.Response(
                    200,
                    headers={
                        "Accept-Ranges": "bytes",
                        "ETag": '"br"',
                        "Content-Length": str(len(data)),
                    },
                )
            if request.headers.get("Range"):
                return httpx.Response(
                    206,
                    headers={"ETag": '"br"', "Content-Range": "bytes 99-10/50"},
                    content=data[:1],
                )
            return httpx.Response(200, headers={"Content-Length": str(len(data))}, content=data)
        if path == "/weak-etag":
            return range_resp(request, state["large"][: 64 * 1024], 'W/"weak-1"')
        if path == "/no-head":
            if request.method == "HEAD":
                return httpx.Response(405)
            return range_resp(request, state["small"], '"nh-1"')
        if path == "/redirect-cross":
            return httpx.Response(302, headers={"Location": "https://other.example/echo-headers"})
        if path == "/status-503":
            if request.method == "HEAD" or request.headers.get("Range") == "bytes=0-0":
                return range_resp(request, state["small"], '"r503"')
            state["retry_503"] += 1
            if state["retry_503"] <= 2:
                return httpx.Response(503, headers={"Retry-After": "0"}, text="busy")
            return range_resp(request, state["small"], '"r503"')
        if path == "/status-429":
            if request.method == "HEAD" or request.headers.get("Range") == "bytes=0-0":
                return range_resp(request, state["small"], '"r429"')
            state["retry_429"] += 1
            if state["retry_429"] == 1:
                return httpx.Response(429, headers={"Retry-After": "0"}, text="limit")
            return range_resp(request, state["small"], '"r429"')
        if path == "/status-404":
            state["hits_404"] += 1
            return httpx.Response(404, text="missing")
        if path == "/signed-expired":
            return httpx.Response(403, text="Request has expired (SignatureDoesNotMatch)")
        if path == "/bad-checksum":
            return range_resp(
                request,
                state["small"],
                '"badsha"',
                extra={"Repr-Digest": repr_digest_header(b"wrong")},
            )
        if path == "/slow":
            return range_resp(
                request,
                state["slow"],
                f'"{sha256_hex(state["slow"])[:16]}"',
                delay=state["slow_delay"],
            )
        if path == "/mutable":
            ver = state["mutable_ver"]
            data = deterministic_bytes(64 * 1024, f"mut-{ver}".encode())
            return range_resp(request, data, f'"mut-v{ver}"', delay=0.08)
        if path == "/disp-rfc5987":
            return range_resp(
                request,
                b"pdfdata",
                '"d1"',
                content_type="application/pdf",
                extra={
                    "Content-Disposition": (
                        "attachment; filename=\"fallback.pdf\"; "
                        "filename*=UTF-8''report%20%E2%9C%93%202026.pdf"
                    )
                },
            )
        if path == "/disp-traversal":
            return range_resp(
                request,
                b"safe",
                '"d2"',
                content_type="text/plain",
                extra={
                    "Content-Disposition": 'attachment; filename="../../.ssh/authorized_keys"'
                },
            )
        if path == "/auth-required":
            if request.headers.get("Authorization") != "Bearer secret-test-token":
                return httpx.Response(401, text="unauth")
            return range_resp(request, state["small"], '"a1"')
        return httpx.Response(404)

    return httpx.MockTransport(handler), state


async def _public_dns(_host: str, _port: int) -> list[str]:
    return ["93.184.216.34"]


async def _wait_state(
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
        await asyncio.sleep(0.03)
    dto = await mgr.get_download_dto(download_id, include_details=True)
    raise AssertionError(
        f"Timed out waiting for {states}, got {dto['state']} ({dto['error_code']})"
    )


async def test_inprocess_full_engine_matrix(strict_settings: AppSettings) -> None:
    strict_settings.min_segment_size_bytes = 32 * 1024
    strict_settings.segment_persist_interval_seconds = 0.05
    strict_settings.progress_broadcast_interval_seconds = 0.05
    transport, state = _build_mock_transport()
    mgr = DownloadManager(
        strict_settings,
        dns_resolver=_public_dns,
        transport=transport,
    )
    await mgr.startup()
    try:
        # 1. Multi-segment verified checksum
        j_large = await mgr.create_download(
            url="https://cdn.example/large", filename="large.bin", max_connections=4
        )
        d_large = await _wait_state(mgr, j_large["id"], {"COMPLETED", "FAILED"})
        assert d_large["state"] == "COMPLETED"
        assert d_large["supports_range"] is True
        assert len(d_large["segments"]) == 4
        assert d_large["checksum_verified"] is True
        assert d_large["checksum_source"] == "server_header"
        assert Path(d_large["final_path"]).read_bytes() == state["large"]

        # 2. Zero byte file (no expected checksum -> None)
        j_zero = await mgr.create_download(url="https://cdn.example/zero", filename="zero.txt")
        d_zero = await _wait_state(mgr, j_zero["id"], {"COMPLETED", "FAILED"})
        assert d_zero["state"] == "COMPLETED"
        assert d_zero["checksum_verified"] is None
        assert Path(d_zero["final_path"]).read_bytes() == b""

        # 3. Bad checksum -> FAILED, checksum_verified=False, file not committed
        j_bad = await mgr.create_download(
            url="https://cdn.example/bad-checksum", filename="bad.bin"
        )
        d_bad = await _wait_state(mgr, j_bad["id"], {"COMPLETED", "FAILED"})
        assert d_bad["state"] == "FAILED"
        assert d_bad["error_code"] == "CHECKSUM_MISMATCH"
        assert d_bad["checksum_verified"] is False
        assert not (strict_settings.download_dir / "Other" / "bad.bin").exists()

        # 4. Range fallbacks: 200-ignoring, corrupted Content-Range, weak ETag, HEAD 405
        for ep in ("/no-range", "/bad-range", "/weak-etag"):
            job = await mgr.create_download(
                url=f"https://cdn.example{ep}",
                filename=f"{ep.lstrip('/')}.bin",
                max_connections=4,
            )
            done = await _wait_state(mgr, job["id"], {"COMPLETED", "FAILED"})
            assert done["state"] == "COMPLETED"
            assert done["supports_range"] is False
            assert len(done["segments"]) == 1
            assert Path(done["final_path"]).read_bytes() == state["large"][: 64 * 1024]
            assert any(ev["event_type"] == "range_fallback" for ev in done["events"])

        nh = await mgr.create_download(url="https://cdn.example/no-head", filename="nh.bin")
        nh_done = await _wait_state(mgr, nh["id"], {"COMPLETED", "FAILED"})
        assert nh_done["state"] == "COMPLETED"
        assert Path(nh_done["final_path"]).read_bytes() == state["small"]

        # 5. Cross-origin redirect strips Authorization, Cookie, X-Api-Key
        xr = await mgr.create_download(
            url="https://cdn.example/redirect-cross",
            filename="echo.json",
            headers={
                "Authorization": "Bearer do-not-leak",
                "Cookie": "sid=do-not-leak",
                "X-Api-Key": "secret-key",
            },
        )
        xr_done = await _wait_state(mgr, xr["id"], {"COMPLETED", "FAILED"})
        assert xr_done["state"] == "COMPLETED"
        assert "do-not-leak" not in str(xr_done)
        echo = json.loads(Path(xr_done["final_path"]).read_text(encoding="utf-8"))
        assert echo == {
            "has_authorization": False,
            "has_cookie": False,
            "has_api_key": False,
        }

        # 6. Retries on 503/429 & immediate stop on 404/signed-expired
        j503 = await mgr.create_download(url="https://cdn.example/status-503", filename="503.bin")
        assert (await _wait_state(mgr, j503["id"], {"COMPLETED", "FAILED"}))["state"] == (
            "COMPLETED"
        )
        j429 = await mgr.create_download(url="https://cdn.example/status-429", filename="429.bin")
        assert (await _wait_state(mgr, j429["id"], {"COMPLETED", "FAILED"}))["state"] == (
            "COMPLETED"
        )
        j404 = await mgr.create_download(url="https://cdn.example/status-404", filename="404.bin")
        d404 = await _wait_state(mgr, j404["id"], {"COMPLETED", "FAILED"})
        assert d404["state"] == "FAILED" and d404["retryable"] is False
        assert state["hits_404"] <= 2

        jsig = await mgr.create_download(
            url="https://cdn.example/signed-expired?X-Amz-Signature=deadbeef&Expires=1",
            filename="sig.bin",
        )
        dsig = await _wait_state(mgr, jsig["id"], {"COMPLETED", "FAILED"})
        assert dsig["state"] == "FAILED" and dsig["error_code"] == "SIGNED_URL_EXPIRED"
        assert "deadbeef" not in dsig["display_url"]

        # 7. Pause & resume preserving bytes
        jslow = await mgr.create_download(
            url="https://cdn.example/slow", filename="slow.bin", max_connections=2
        )
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            snap = await mgr.get_download_dto(jslow["id"])
            if snap["state"] == "DOWNLOADING" and snap["downloaded_bytes"] > 0:
                break
            await asyncio.sleep(0.01)
        paused = await mgr.pause_download(jslow["id"])
        assert paused["state"] == "PAUSED" and paused["downloaded_bytes"] > 0
        await mgr.resume_download(jslow["id"])
        done_slow = await _wait_state(mgr, jslow["id"], {"COMPLETED", "FAILED"})
        assert done_slow["state"] == "COMPLETED"
        assert Path(done_slow["final_path"]).read_bytes() == state["slow"]

        # 8. Mutable ETag change on resume -> REMOTE_FILE_CHANGED
        jmut = await mgr.create_download(
            url="https://cdn.example/mutable", filename="mut.bin", max_connections=2
        )
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            snap = await mgr.get_download_dto(jmut["id"])
            if snap["state"] == "DOWNLOADING" and snap["downloaded_bytes"] > 0:
                break
            await asyncio.sleep(0.01)
        await mgr.pause_download(jmut["id"])
        state["mutable_ver"] = 2
        await mgr.resume_download(jmut["id"])
        d_mut = await _wait_state(mgr, jmut["id"], {"COMPLETED", "FAILED"})
        assert d_mut["state"] == "FAILED" and d_mut["error_code"] == "REMOTE_FILE_CHANGED"

        # 9. Authenticated download purges secrets on completion
        jauth = await mgr.create_download(
            url="https://cdn.example/auth-required",
            filename="auth.bin",
            headers={"Authorization": "Bearer secret-test-token"},
        )
        dauth = await _wait_state(mgr, jauth["id"], {"COMPLETED", "FAILED"})
        assert dauth["state"] == "COMPLETED"
        async with mgr.db.session() as session:
            assert await load_secret_headers(session, jauth["id"]) == {}

        # 10. Content-Disposition RFC 5987 & traversal sanitization
        jrfc = await mgr.create_download(url="https://cdn.example/disp-rfc5987")
        drfc = await _wait_state(mgr, jrfc["id"], {"COMPLETED", "FAILED"})
        assert drfc["state"] == "COMPLETED"
        assert drfc["filename"] == "report ✓ 2026.pdf"
        assert drfc["category"] == "documents"

        jtrv = await mgr.create_download(url="https://cdn.example/disp-traversal")
        dtrv = await _wait_state(mgr, jtrv["id"], {"COMPLETED", "FAILED"})
        assert dtrv["state"] == "COMPLETED"
        assert dtrv["filename"] == "authorized_keys.txt"
        assert Path(dtrv["final_path"]).resolve().is_relative_to(
            strict_settings.download_dir.resolve()
        )
    finally:
        await mgr.shutdown()


def test_inprocess_rest_api_lifecycle(strict_settings: AppSettings) -> None:
    transport, _ = _build_mock_transport()
    launched: list[list[str]] = []
    app = create_app(
        strict_settings,
        dns_resolver=_public_dns,
        transport=transport,
        file_opener_launcher=launched.append,
    )

    with TestClient(app, base_url="http://127.0.0.1:47620") as client:
        token = load_or_create_token(strict_settings.effective_token_path)
        hdrs = {"Authorization": f"Bearer {token}"}

        def wait_done(did: str) -> dict:
            deadline = time.monotonic() + 10.0
            while time.monotonic() < deadline:
                body = client.get(f"/api/v1/downloads/{did}", headers=hdrs).json()
                if body["state"] in ("COMPLETED", "FAILED", "CANCELLED"):
                    return body
                time.sleep(0.03)
            raise AssertionError(f"Timeout waiting for {did}")

        r1 = client.post(
            "/api/v1/downloads",
            json={"url": "https://cdn.example/small", "filename": "dup.bin"},
            headers=hdrs,
        )
        assert r1.status_code == 201
        d1 = wait_done(r1.json()["id"])
        assert d1["state"] == "COMPLETED"

        assert (
            client.post(f"/api/v1/downloads/{d1['id']}/open-file", headers=hdrs).status_code == 200
        )
        assert (
            client.post(f"/api/v1/downloads/{d1['id']}/open-folder", headers=hdrs).status_code
            == 200
        )
        assert len(launched) == 2

        # Duplicate 409
        dup = client.post(
            "/api/v1/downloads",
            json={"url": "https://cdn.example/small", "filename": "dup.bin"},
            headers=hdrs,
        )
        assert dup.status_code == 409

        # rename / skip / overwrite
        r2 = client.post(
            "/api/v1/downloads",
            json={
                "url": "https://cdn.example/small",
                "filename": "dup.bin",
                "allow_duplicate": True,
                "conflict_policy": "rename",
            },
            headers=hdrs,
        )
        assert wait_done(r2.json()["id"])["filename"] == "dup (1).bin"

        r3 = client.post(
            "/api/v1/downloads",
            json={
                "url": "https://cdn.example/small",
                "filename": "dup.bin",
                "allow_duplicate": True,
                "conflict_policy": "skip",
            },
            headers=hdrs,
        )
        d3 = wait_done(r3.json()["id"])
        assert d3["state"] == "FAILED" and d3["error_code"] == "FILE_EXISTS_SKIPPED"

        r4 = client.post(
            "/api/v1/downloads",
            json={
                "url": "https://cdn.example/small",
                "filename": "dup.bin",
                "allow_duplicate": True,
                "conflict_policy": "overwrite",
            },
            headers=hdrs,
        )
        assert wait_done(r4.json()["id"])["filename"] == "dup.bin"

        # Heartbeat, settings, stats, diagnostics, retry, restart-409, delete
        hb = client.post(
            "/api/v1/browser/heartbeat",
            json={"extension_version": "0.1.0", "browser_name": "Chrome", "mode": "always"},
            headers=hdrs,
        )
        assert hb.status_code == 200 and hb.json()["connected"] is True

        upd = client.put(
            "/api/v1/settings",
            json={"max_concurrent_downloads": 5, "interception_mode": "always"},
            headers=hdrs,
        )
        assert upd.status_code == 200 and upd.json()["max_concurrent_downloads"] == 5

        stats = client.get("/api/v1/statistics", headers=hdrs)
        assert stats.status_code == 200 and stats.json()["total_completed_bytes"] > 0

        diag = client.get("/api/v1/diagnostics", headers=hdrs)
        assert diag.status_code == 200 and token not in diag.text
        assert diag.json()["database"]["journal_mode"] == "wal"

        assert client.post(f"/api/v1/downloads/{d1['id']}/restart", headers=hdrs).status_code == 409
        assert client.post(f"/api/v1/downloads/{d3['id']}/retry", headers=hdrs).status_code == 200
        # Wait for d3's skip-policy retry to settle before deleting d1's dup.bin
        assert wait_done(d3["id"])["error_code"] == "FILE_EXISTS_SKIPPED"

        fp = Path(d1["final_path"])
        assert fp.exists()
        assert (
            client.delete(
                f"/api/v1/downloads/{d1['id']}?delete_file=true", headers=hdrs
            ).status_code
            == 204
        )
        assert not fp.exists()
