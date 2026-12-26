"""Abstract interface and dataclasses for pluggable download engines."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, Protocol


@dataclass(frozen=True, slots=True)
class ProbeResult:
    final_url: str
    total_bytes: int | None
    supports_range: bool
    etag: str | None
    etag_is_weak: bool
    last_modified: str | None
    content_type: str | None
    content_disposition: str | None
    suggested_sha256: str | None
    redirect_count: int
    range_fallback_reason: str | None = None


@dataclass(slots=True)
class SegmentStateSnapshot:
    segment_index: int
    start_byte: int
    end_byte: int | None
    downloaded_bytes: int
    state: Literal["PENDING", "ACTIVE", "PAUSED", "COMPLETED", "FAILED"]
    temp_filename: str
    retry_count: int = 0
    last_error: str | None = None


@dataclass(frozen=True, slots=True)
class DownloadProgressUpdate:
    download_id: str
    downloaded_bytes: int
    total_bytes: int | None
    current_speed_bps: int
    active_connections: int
    segments: tuple[SegmentStateSnapshot, ...]


@dataclass(frozen=True, slots=True)
class EngineExecutionResult:
    status: Literal["completed", "paused", "cancelled"]
    final_url: str
    total_bytes: int | None
    downloaded_bytes: int
    supports_range: bool
    etag: str | None
    last_modified: str | None
    content_type: str | None
    final_path: Path | None = None
    actual_sha256: str | None = None
    checksum_verified: bool | None = None


@dataclass(slots=True)
class DownloadJobContext:
    download_id: str
    url: str
    headers: Mapping[str, str]
    target_dir: Path
    temp_dir: Path
    filename: str
    conflict_policy: Literal["rename", "skip", "overwrite"]
    max_connections: int
    max_retries: int
    speed_limit_bps: int | None
    expected_sha256: str | None
    # Persisted resume metadata
    is_resume: bool
    persisted_total_bytes: int | None
    persisted_supports_range: bool | None
    persisted_etag: str | None
    persisted_last_modified: str | None
    persisted_segments: list[SegmentStateSnapshot]
    # Cooperative control signals
    pause_event: asyncio.Event
    cancel_event: asyncio.Event
    explicit_filename: bool = False
    scale_event: asyncio.Event | None = None
    auto_tune: bool = False


ProgressCallback = Callable[[DownloadProgressUpdate], Awaitable[None]]
EventCallback = Callable[[str, str, dict[str, Any]], Awaitable[None]]
MetadataCallback = Callable[[ProbeResult, list[SegmentStateSnapshot], str], Awaitable[None]]


class DownloadEngine(Protocol):
    """Protocol allowing future engines (FTP, HTTP/3, etc.) to plug cleanly into manager."""

    async def probe(
        self,
        url: str,
        headers: Mapping[str, str] | None = None,
    ) -> ProbeResult: ...

    async def execute(
        self,
        ctx: DownloadJobContext,
        *,
        on_probe: MetadataCallback,
        on_progress: ProgressCallback,
        on_event: EventCallback,
        on_state_assembling: Callable[[], Awaitable[None]],
    ) -> EngineExecutionResult: ...
