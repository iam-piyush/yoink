"""Shared pytest fixtures for Yoink backend test suite."""

from __future__ import annotations

from collections.abc import AsyncIterator
from pathlib import Path

import pytest
import pytest_asyncio
from mock_server import MockHttpServer

from yoink.core.config import AppSettings


@pytest_asyncio.fixture
async def mock_server() -> AsyncIterator[MockHttpServer]:
    server = MockHttpServer()
    await server.start()
    try:
        yield server
    finally:
        await server.stop()


@pytest.fixture
def test_settings(tmp_path: Path) -> AppSettings:
    return AppSettings(
        host="127.0.0.1",
        port=47620,
        data_dir=tmp_path / "data",
        download_dir=tmp_path / "downloads",
        allow_private_network=True,
        max_concurrent_downloads=3,
        max_connections_per_download=4,
        min_segment_size_bytes=32 * 1024,  # Smaller threshold for deterministic unit tests
        min_free_disk_bytes=1024,
        segment_persist_interval_seconds=0.05,
        progress_broadcast_interval_seconds=0.05,
        speed_sample_interval_seconds=0.1,
        request_timeout_seconds=10.0,
        connect_timeout_seconds=5.0,
        ws_auth_timeout_seconds=1.0,
    )


@pytest.fixture
def strict_settings(tmp_path: Path) -> AppSettings:
    """Settings with allow_private_network=False for SSRF enforcement tests."""
    return AppSettings(
        host="127.0.0.1",
        port=47620,
        data_dir=tmp_path / "data_strict",
        download_dir=tmp_path / "downloads_strict",
        allow_private_network=False,
        min_free_disk_bytes=1024,
        ws_auth_timeout_seconds=0.5,
    )
