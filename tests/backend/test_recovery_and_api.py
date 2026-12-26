"""Tests for crash/restart recovery, REST API lifecycle, duplicate/conflict rules, and CLI."""

from __future__ import annotations

import asyncio
import subprocess
import sys
import time
from pathlib import Path

import httpx
from mock_server import MockHttpServer

from yoink.api.app import create_app
from yoink.core.config import AppSettings
from yoink.core.token import load_or_create_token
from yoink.db.database import Database
from yoink.db.models import DownloadRow, DownloadSegmentRow, utcnow
from yoink.db.repositories import load_secret_headers
from yoink.services.manager import DownloadManager


async def _wait_completed_api(
    client: httpx.AsyncClient, headers: dict[str, str], download_id: str
) -> dict:
    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline:
        resp = await client.get(f"/api/v1/downloads/{download_id}", headers=headers)
        assert resp.status_code == 200
        body = resp.json()
        if body["state"] in ("COMPLETED", "FAILED", "CANCELLED"):
            return body
        await asyncio.sleep(0.05)
    raise AssertionError(f"Download {download_id} did not finish in time")


async def test_restart_recovery_pauses_active_and_clamps_temp_part(
    test_settings: AppSettings,
) -> None:
    test_settings.ensure_directories()
    db = Database(test_settings.effective_db_path)
    await db.initialize()

    did = "11111111-1111-4111-8111-111111111111"
    job_temp = test_settings.effective_temp_dir / did
    job_temp.mkdir(parents=True)
    # Disk has only 4000 bytes, DB claims 8000 bytes persisted -> must clamp to 4000
    (job_temp / "seg_0000.part").write_bytes(b"a" * 4000)
    # Disk has 9000 bytes, DB claims 5000 bytes -> must clamp to 5000
    (job_temp / "seg_0001.part").write_bytes(b"b" * 9000)

    async with db.session() as session:
        session.add(
            DownloadRow(
                id=did,
                url="http://127.0.0.1:9999/file.bin",
                display_url="http://127.0.0.1:9999/file.bin",
                domain="127.0.0.1",
                filename="file.bin",
                target_dir=str(test_settings.download_dir / "Other"),
                category="other",
                state="DOWNLOADING",
                priority=5,
                queue_order=1,
                total_bytes=20000,
                downloaded_bytes=13000,
                current_speed_bps=5000,
                avg_speed_bps=1000,
                active_connections=2,
                supports_range=True,
                etag='"recover-1"',
                retryable=False,
                retry_count=0,
                max_retries=5,
                max_connections=2,
                conflict_policy="rename",
                headers_names_json="[]",
                source="api",
                created_at=utcnow(),
                updated_at=utcnow(),
            )
        )
        session.add_all(
            [
                DownloadSegmentRow(
                    download_id=did,
                    segment_index=0,
                    start_byte=0,
                    end_byte=9999,
                    downloaded_bytes=8000,
                    state="ACTIVE",
                    temp_filename="seg_0000.part",
                    updated_at=utcnow(),
                ),
                DownloadSegmentRow(
                    download_id=did,
                    segment_index=1,
                    start_byte=10000,
                    end_byte=19999,
                    downloaded_bytes=5000,
                    state="ACTIVE",
                    temp_filename="seg_0001.part",
                    updated_at=utcnow(),
                ),
            ]
        )
        await session.commit()
    await db.dispose()

    mgr = DownloadManager(test_settings)
    await mgr.startup()
    try:
        dto = await mgr.get_download_dto(did, include_details=True)
        assert dto["state"] == "PAUSED"
        assert dto["current_speed_bps"] == 0
        assert dto["active_connections"] == 0
        assert dto["downloaded_bytes"] == 9000  # 4000 + 5000
        assert dto["segments"][0]["downloaded_bytes"] == 4000
        assert dto["segments"][0]["state"] == "PAUSED"
        assert dto["segments"][1]["downloaded_bytes"] == 5000
        assert dto["segments"][1]["state"] == "PAUSED"
        assert any("restart" in ev["message"].lower() for ev in dto["events"])
    finally:
        await mgr.shutdown()


async def test_rest_api_lifecycle_duplicates_conflicts_and_endpoints(
    test_settings: AppSettings, mock_server: MockHttpServer
) -> None:
    launched: list[list[str]] = []
    app = create_app(test_settings, file_opener_launcher=launched.append)

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://127.0.0.1:47620",
        ) as client,
    ):
        token = load_or_create_token(test_settings.effective_token_path)
        hdrs = {"Authorization": f"Bearer {token}"}

        # Create & complete
        r1 = await client.post(
            "/api/v1/downloads",
            json={"url": f"{mock_server.base_url}/small", "filename": "dup.bin"},
            headers=hdrs,
        )
        assert r1.status_code == 201
        id1 = r1.json()["id"]
        d1 = await _wait_completed_api(client, hdrs, id1)
        assert d1["state"] == "COMPLETED"

        # Open file & open folder (UUID only, argv list)
        assert (
            await client.post(f"/api/v1/downloads/{id1}/open-file", headers=hdrs)
        ).status_code == 200
        assert (
            await client.post(f"/api/v1/downloads/{id1}/open-folder", headers=hdrs)
        ).status_code == 200
        assert len(launched) == 2

        # Duplicate URL returns 409 unless allow_duplicate=True
        dup = await client.post(
            "/api/v1/downloads",
            json={"url": f"{mock_server.base_url}/small", "filename": "dup.bin"},
            headers=hdrs,
        )
        assert dup.status_code == 409
        assert dup.json()["error"]["code"] == "DUPLICATE_DOWNLOAD"

        # Conflict policy: rename -> "dup (1).bin"
        r2 = await client.post(
            "/api/v1/downloads",
            json={
                "url": f"{mock_server.base_url}/small",
                "filename": "dup.bin",
                "allow_duplicate": True,
                "conflict_policy": "rename",
            },
            headers=hdrs,
        )
        assert r2.status_code == 201
        d2 = await _wait_completed_api(client, hdrs, r2.json()["id"])
        assert d2["state"] == "COMPLETED"
        assert d2["filename"] == "dup (1).bin"

        # Conflict policy: skip -> fails safely with FILE_EXISTS_SKIPPED
        r3 = await client.post(
            "/api/v1/downloads",
            json={
                "url": f"{mock_server.base_url}/small",
                "filename": "dup.bin",
                "allow_duplicate": True,
                "conflict_policy": "skip",
            },
            headers=hdrs,
        )
        assert r3.status_code == 201
        d3 = await _wait_completed_api(client, hdrs, r3.json()["id"])
        assert d3["state"] == "FAILED"
        assert d3["error_code"] == "FILE_EXISTS_SKIPPED"

        # Conflict policy: overwrite -> replaces dup.bin atomically
        r4 = await client.post(
            "/api/v1/downloads",
            json={
                "url": f"{mock_server.base_url}/small",
                "filename": "dup.bin",
                "allow_duplicate": True,
                "conflict_policy": "overwrite",
            },
            headers=hdrs,
        )
        assert r4.status_code == 201
        d4 = await _wait_completed_api(client, hdrs, r4.json()["id"])
        assert d4["state"] == "COMPLETED"
        assert d4["filename"] == "dup.bin"

        # Pause/Resume/Priority/Cancel/Secret Purge
        r_paused = await client.post(
            "/api/v1/downloads",
            json={
                "url": f"{mock_server.base_url}/slow",
                "filename": "cancelme.bin",
                "start_paused": True,
                "headers": {"Authorization": "Bearer cancel-secret"},
            },
            headers=hdrs,
        )
        assert r_paused.status_code == 201
        cp_id = r_paused.json()["id"]
        assert r_paused.json()["state"] == "PAUSED"
        assert (
            (
                await client.post(
                    f"/api/v1/downloads/{cp_id}/priority", json={"priority": 9}, headers=hdrs
                )
            ).json()["priority"]
            == 9
        )
        assert (
            await client.post(f"/api/v1/downloads/{cp_id}/cancel", headers=hdrs)
        ).json()["state"] == "CANCELLED"
        # Completed download cannot be restarted (strict 409)
        assert (
            await client.post(f"/api/v1/downloads/{id1}/restart", headers=hdrs)
        ).status_code == 409

        # Pause-all / resume-all / queue
        p_job = await client.post(
            "/api/v1/downloads",
            json={
                "url": f"{mock_server.base_url}/no-head",
                "filename": "bulk.bin",
                "start_paused": True,
            },
            headers=hdrs,
        )
        assert p_job.status_code == 201
        assert (await client.get("/api/v1/queue", headers=hdrs)).json()["paused_count"] >= 1
        resumed_all = await client.post("/api/v1/downloads/resume-all", headers=hdrs)
        assert resumed_all.status_code == 200
        assert p_job.json()["id"] in resumed_all.json()["affected_ids"]
        await _wait_completed_api(client, hdrs, p_job.json()["id"])

        # Settings update persists
        upd = await client.put(
            "/api/v1/settings",
            json={"max_concurrent_downloads": 5, "interception_mode": "always"},
            headers=hdrs,
        )
        assert upd.status_code == 200
        assert upd.json()["max_concurrent_downloads"] == 5
        assert (
            await client.get("/api/v1/settings", headers=hdrs)
        ).json()["interception_mode"] == "always"

        # Browser heartbeat reports honest connection status
        hb = await client.post(
            "/api/v1/browser/heartbeat",
            json={
                "extension_version": "0.1.0",
                "browser_name": "Chrome",
                "mode": "always",
                "native_host_connected": True,
            },
            headers=hdrs,
        )
        assert hb.status_code == 200
        assert hb.json()["connected"] is True
        assert (
            await client.get("/api/v1/browser/status", headers=hdrs)
        ).json()["browser_name"] == "Chrome"

        # Statistics & diagnostics contain no token secrets
        stats = await client.get("/api/v1/statistics", headers=hdrs)
        assert stats.status_code == 200
        assert stats.json()["total_completed_bytes"] > 0
        diag = await client.get("/api/v1/diagnostics", headers=hdrs)
        assert diag.status_code == 200
        assert token not in diag.text
        assert diag.json()["database"]["journal_mode"] == "wal"

        # Retry on FAILED job moves it back through QUEUED
        d_fail = await _wait_completed_api(client, hdrs, d3["id"])
        assert d_fail["state"] == "FAILED"
        retry_resp = await client.post(f"/api/v1/downloads/{d3['id']}/retry", headers=hdrs)
        assert retry_resp.status_code == 200
        assert (await _wait_completed_api(client, hdrs, d3["id"]))["error_code"] == (
            "FILE_EXISTS_SKIPPED"
        )

        # Delete download with delete_file=True removes file inside download root
        file_path = Path(d1["final_path"])
        assert file_path.exists()
        del_resp = await client.delete(
            f"/api/v1/downloads/{id1}?delete_file=true", headers=hdrs
        )
        assert del_resp.status_code == 204
        assert not file_path.exists()

    # Verify cancelled job's secret row is gone
    mgr = DownloadManager(test_settings)
    await mgr.startup()
    try:
        async with mgr.db.session() as session:
            assert await load_secret_headers(session, cp_id) == {}
    finally:
        await mgr.shutdown()


def test_cli_refuses_non_loopback_and_doctor_redacts_token(tmp_path: Path) -> None:
    venv_py = sys.executable
    data_dir = tmp_path / "cli_data"
    dl_dir = tmp_path / "cli_dl"

    bad_bind = subprocess.run(  # noqa: S603
        [venv_py, "-m", "yoink.cli", "serve", "--host", "0.0.0.0"],  # noqa: S104
        capture_output=True,
        text=True,
        check=False,
    )
    assert bad_bind.returncode == 2
    assert "Refusing to bind non-loopback" in bad_bind.stderr

    tok_proc = subprocess.run(  # noqa: S603
        [venv_py, "-m", "yoink.cli", "token", "--data-dir", str(data_dir), "--raw"],
        capture_output=True,
        text=True,
        check=True,
    )
    raw_token = tok_proc.stdout.strip()
    assert len(raw_token) >= 32

    doc_proc = subprocess.run(  # noqa: S603
        [
            venv_py,
            "-m",
            "yoink.cli",
            "doctor",
            "--data-dir",
            str(data_dir),
            "--download-dir",
            str(dl_dir),
            "--json",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    assert raw_token not in doc_proc.stdout
    assert '"present": true' in doc_proc.stdout
