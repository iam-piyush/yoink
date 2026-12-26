"""Central DownloadManager coordinating queue scheduling, engine execution, DB, and events."""

from __future__ import annotations

import asyncio
import json
import logging
import shutil
import time
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlsplit

import httpx

from yoink.core.config import AppSettings, ConflictPolicy
from yoink.core.errors import (
    ChecksumMismatchError,
    DuplicateDownloadError,
    InvalidStateTransitionError,
    NotFoundError,
    PathSafetyError,
    ValidationError,
    YoinkError,
)
from yoink.core.logging import redact_text
from yoink.core.paths import (
    resolve_contained_path,
    sanitize_filename,
    validate_contained_existing_path,
)
from yoink.db.database import Database
from yoink.db.models import DownloadRow, DownloadSegmentRow, utcnow
from yoink.db.repositories import (
    add_event,
    delete_secret_headers,
    find_duplicate_download,
    get_all_settings,
    get_download,
    get_segments,
    list_downloads,
    list_ready_queued_downloads,
    load_secret_headers,
    next_queue_order,
    prune_speed_samples,
    record_speed_sample,
    replace_segments,
    reset_active_downloads_to_paused,
    save_secret_headers,
    set_settings,
)
from yoink.engine.base import (
    DownloadEngine,
    DownloadJobContext,
    DownloadProgressUpdate,
    ProbeResult,
    SegmentStateSnapshot,
)
from yoink.engine.direct_writer import direct_staging_path
from yoink.engine.downloader import HttpDownloadEngine
from yoink.engine.headers import choose_filename
from yoink.engine.rate_limiter import TokenBucketRateLimiter
from yoink.engine.state_machine import (
    ACTIVE_STATES,
    DownloadState,
    validate_transition,
)
from yoink.security.ssrf import DnsResolver, validate_url
from yoink.services.categories import (
    categorize_download,
    resolve_category_dir,
    validate_custom_category_dirs,
)
from yoink.services.doctor import run_diagnostics
from yoink.services.event_bus import EventBus
from yoink.services.file_opener import CommandLauncher, FileOpener
from yoink.services.stats import compute_statistics

logger = logging.getLogger(__name__)

_BROWSER_HEARTBEAT_TTL_SECONDS = 60.0
_FORBIDDEN_CUSTOM_HEADERS: frozenset[str] = frozenset(
    {"host", "content-length", "range", "if-range", "connection", "transfer-encoding"}
)
_RUNTIME_SETTING_KEYS: frozenset[str] = frozenset(
    {
        "max_concurrent_downloads",
        "max_connections_per_download",
        "global_speed_limit_bps",
        "min_segment_size_bytes",
        "max_file_size_bytes",
        "min_free_disk_bytes",
        "max_retries",
        "default_conflict_policy",
        "custom_category_dirs",
        "interception_mode",
        "auto_categorize",
    }
)


@dataclass(slots=True)
class _RunningJob:
    download_id: str
    pause_event: asyncio.Event = field(default_factory=asyncio.Event)
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)
    scale_event: asyncio.Event = field(default_factory=asyncio.Event)
    ctx: DownloadJobContext | None = None
    task: asyncio.Task[None] | None = None
    current_speed_bps: int = 0
    active_connections: int = 0


@dataclass(slots=True)
class BrowserStatusState:
    last_heartbeat_at: datetime | None = None
    extension_version: str | None = None
    browser_name: str | None = None
    mode: Literal["always", "ask", "browser", "paused"] = "ask"
    native_host_connected: bool = False

    def to_dto(self) -> dict[str, Any]:
        now = datetime.now(UTC)
        connected = (
            self.last_heartbeat_at is not None
            and (now - self.last_heartbeat_at).total_seconds() <= _BROWSER_HEARTBEAT_TTL_SECONDS
        )
        return {
            "connected": connected,
            "last_heartbeat_at": (
                self.last_heartbeat_at.isoformat() if self.last_heartbeat_at else None
            ),
            "extension_version": self.extension_version,
            "browser_name": self.browser_name,
            "mode": self.mode,
            "native_host_connected": connected and self.native_host_connected,
        }


def serialize_segment(row: DownloadSegmentRow) -> dict[str, Any]:
    return {
        "id": row.id,
        "segment_index": row.segment_index,
        "start_byte": row.start_byte,
        "end_byte": row.end_byte,
        "downloaded_bytes": row.downloaded_bytes,
        "state": row.state,
        "retry_count": row.retry_count,
        "last_error": row.last_error,
        "updated_at": row.updated_at.isoformat(),
    }


def serialize_download(row: DownloadRow, *, include_details: bool = False) -> dict[str, Any]:
    progress_percent: float | None = None
    if row.total_bytes is not None:
        if row.total_bytes == 0:
            progress_percent = 100.0 if row.state == "COMPLETED" else 0.0
        else:
            ratio = (row.downloaded_bytes / row.total_bytes) * 100.0
            progress_percent = round(min(100.0, ratio), 2)

    eta_seconds: int | None = None
    if (
        row.total_bytes is not None
        and row.current_speed_bps > 0
        and row.state == "DOWNLOADING"
        and row.total_bytes >= row.downloaded_bytes
    ):
        eta_seconds = int((row.total_bytes - row.downloaded_bytes) / row.current_speed_bps)

    try:
        header_names = json.loads(row.headers_names_json)
        if not isinstance(header_names, list):
            header_names = []
    except json.JSONDecodeError:
        header_names = []

    dto: dict[str, Any] = {
        "id": row.id,
        "display_url": row.display_url,
        "domain": row.domain,
        "filename": row.filename,
        "target_dir": row.target_dir,
        "final_path": row.final_path,
        "category": row.category,
        "state": row.state,
        "priority": row.priority,
        "queue_order": row.queue_order,
        "total_bytes": row.total_bytes,
        "downloaded_bytes": row.downloaded_bytes,
        "progress_percent": progress_percent,
        "current_speed_bps": row.current_speed_bps,
        "avg_speed_bps": row.avg_speed_bps,
        "eta_seconds": eta_seconds,
        "active_connections": row.active_connections,
        "supports_range": row.supports_range,
        "etag": row.etag,
        "last_modified": row.last_modified,
        "content_type": row.content_type,
        "expected_sha256": row.expected_sha256,
        "actual_sha256": row.actual_sha256,
        "checksum_verified": row.checksum_verified,
        "checksum_source": row.checksum_source,
        "error_code": row.error_code,
        "error_message": row.error_message,
        "retryable": row.retryable,
        "retry_count": row.retry_count,
        "max_retries": row.max_retries,
        "max_connections": row.max_connections,
        "speed_limit_bps": row.speed_limit_bps,
        "conflict_policy": row.conflict_policy,
        "header_names": [str(name) for name in header_names],
        "source": row.source,
        "scheduled_at": row.scheduled_at.isoformat() if row.scheduled_at else None,
        "started_at": row.started_at.isoformat() if row.started_at else None,
        "completed_at": row.completed_at.isoformat() if row.completed_at else None,
        "created_at": row.created_at.isoformat(),
        "updated_at": row.updated_at.isoformat(),
    }

    if include_details:
        dto["segments"] = [serialize_segment(seg) for seg in row.segments]
        dto["events"] = [
            {
                "id": ev.id,
                "event_type": ev.event_type,
                "message": ev.message,
                "metadata": json.loads(ev.metadata_json) if ev.metadata_json else {},
                "created_at": ev.created_at.isoformat(),
            }
            for ev in row.events
        ]
    return dto


def _sanitize_custom_headers(headers: dict[str, str] | None) -> dict[str, str]:
    if not headers:
        return {}
    cleaned: dict[str, str] = {}
    for key, value in headers.items():
        clean_key = key.strip()
        if not clean_key or "\r" in clean_key or "\n" in clean_key:
            raise ValidationError("Invalid HTTP header name.")
        if "\r" in value or "\n" in value:
            raise ValidationError(f"Header '{clean_key}' contains forbidden newline characters.")
        if clean_key.lower() in _FORBIDDEN_CUSTOM_HEADERS:
            raise ValidationError(f"Overriding header '{clean_key}' is not permitted.")
        cleaned[clean_key] = value
    return cleaned


class DownloadManager:
    """High-level coordinator owning DB, engine, scheduler, rate limiter, events, and opener."""

    def __init__(
        self,
        settings: AppSettings,
        *,
        engine: DownloadEngine | None = None,
        dns_resolver: DnsResolver | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        file_opener_launcher: CommandLauncher | None = None,
    ) -> None:
        self.settings = settings
        self.db = Database(settings.effective_db_path)
        self.global_rate_limiter = TokenBucketRateLimiter(settings.global_speed_limit_bps)
        self.event_bus = EventBus(
            coalesce_interval_seconds=settings.progress_broadcast_interval_seconds
        )
        self.file_opener = FileOpener(settings.download_dir, launcher=file_opener_launcher)
        self.dns_resolver = dns_resolver
        self.engine: DownloadEngine = (
            engine
            if engine is not None
            else HttpDownloadEngine(
                allowed_download_root=settings.download_dir,
                temp_root=settings.effective_temp_dir,
                global_rate_limiter=self.global_rate_limiter,
                allow_private_network=settings.allow_private_network,
                min_segment_size_bytes=settings.min_segment_size_bytes,
                max_file_size_bytes=settings.max_file_size_bytes,
                min_free_disk_bytes=settings.min_free_disk_bytes,
                max_redirects=settings.max_redirects,
                request_timeout_seconds=settings.request_timeout_seconds,
                connect_timeout_seconds=settings.connect_timeout_seconds,
                chunk_size_bytes=settings.chunk_size_bytes,
                segment_persist_interval_seconds=settings.segment_persist_interval_seconds,
                dns_resolver=dns_resolver,
                transport=transport,
            )
        )
        self.browser_status = BrowserStatusState()
        self._runtime_config: dict[str, Any] = self._default_runtime_config()
        self._active_jobs: dict[str, _RunningJob] = {}
        self._scheduler_wake = asyncio.Event()
        self._stop_event = asyncio.Event()
        self._scheduler_task: asyncio.Task[None] | None = None
        self._sampler_task: asyncio.Task[None] | None = None
        self._scheduler_lock = asyncio.Lock()
        self._job_locks: dict[str, asyncio.Lock] = {}
        self._last_had_active = False

    def _default_runtime_config(self) -> dict[str, Any]:
        return {
            "max_concurrent_downloads": self.settings.max_concurrent_downloads,
            "max_connections_per_download": self.settings.max_connections_per_download,
            "global_speed_limit_bps": self.settings.global_speed_limit_bps,
            "min_segment_size_bytes": self.settings.min_segment_size_bytes,
            "max_file_size_bytes": self.settings.max_file_size_bytes,
            "min_free_disk_bytes": self.settings.min_free_disk_bytes,
            "max_retries": self.settings.max_retries,
            "default_conflict_policy": self.settings.default_conflict_policy,
            "custom_category_dirs": {},
            "interception_mode": "ask",
            "auto_categorize": True,
        }

    def _job_lock(self, download_id: str) -> asyncio.Lock:
        lock = self._job_locks.get(download_id)
        if lock is None:
            lock = asyncio.Lock()
            self._job_locks[download_id] = lock
        return lock

    def _apply_runtime_config_to_engine(self) -> None:
        self.global_rate_limiter.set_rate_bps(int(self._runtime_config["global_speed_limit_bps"]))
        if isinstance(self.engine, HttpDownloadEngine):
            self.engine.min_segment_size_bytes = int(self._runtime_config["min_segment_size_bytes"])
            self.engine.max_file_size_bytes = int(self._runtime_config["max_file_size_bytes"])
            self.engine.min_free_disk_bytes = int(self._runtime_config["min_free_disk_bytes"])

    def _reconcile_recovered_temp_bytes(
        self, download_id: str, segs: list[DownloadSegmentRow]
    ) -> int:
        temp_root = self.settings.effective_temp_dir
        total = 0
        for seg in segs:
            try:
                part_path = resolve_contained_path(temp_root, download_id, seg.temp_filename)
            except PathSafetyError:
                seg.downloaded_bytes = 0
                continue
            if not part_path.exists():
                seg.downloaded_bytes = 0
                continue
            disk_size = part_path.stat().st_size
            reconciled = min(seg.downloaded_bytes, disk_size)
            if seg.end_byte is not None:
                expected_len = (seg.end_byte - seg.start_byte) + 1
                reconciled = min(reconciled, expected_len)
            seg.downloaded_bytes = reconciled
            total += reconciled
        return total

    async def startup(self) -> None:
        """Initialize DB, load settings, recover interrupted downloads, start background tasks."""
        self.settings.ensure_directories()
        await self.db.initialize()

        async with self.db.session() as session:
            persisted = await get_all_settings(session)
            for key, value in persisted.items():
                if key in _RUNTIME_SETTING_KEYS:
                    self._runtime_config[key] = value
            self._apply_runtime_config_to_engine()

            if "interception_mode" in self._runtime_config:
                mode = self._runtime_config["interception_mode"]
                if mode in ("always", "ask", "browser", "paused"):
                    self.browser_status.mode = mode

            # Recover interrupted active jobs safely to PAUSED
            active_state_names = tuple(state.value for state in ACTIVE_STATES)
            recovered_ids = await reset_active_downloads_to_paused(session, active_state_names)
            for did in recovered_ids:
                segs = await get_segments(session, did)
                reconciled_total = self._reconcile_recovered_temp_bytes(did, segs)
                row = await get_download(session, did)
                if row is not None:
                    row.downloaded_bytes = reconciled_total
            await session.commit()

        await self.event_bus.start()
        self._stop_event.clear()
        if self.settings.auto_start_scheduler:
            self._scheduler_task = asyncio.create_task(self._scheduler_loop())
            self._sampler_task = asyncio.create_task(self._speed_sampler_loop())
            self._scheduler_wake.set()

    async def shutdown(self) -> None:
        """Cooperatively pause active transfers and dispose DB cleanly."""
        self._stop_event.set()
        self._scheduler_wake.set()

        for job in list(self._active_jobs.values()):
            job.pause_event.set()

        tasks_to_wait: list[asyncio.Task[Any]] = []
        if self._scheduler_task is not None:
            self._scheduler_task.cancel()
            tasks_to_wait.append(self._scheduler_task)
        if self._sampler_task is not None:
            self._sampler_task.cancel()
            tasks_to_wait.append(self._sampler_task)
        for job in list(self._active_jobs.values()):
            if job.task is not None:
                tasks_to_wait.append(job.task)

        if tasks_to_wait:
            done, pending = await asyncio.wait(tasks_to_wait, timeout=5.0)
            for task in pending:
                task.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)

        await self.event_bus.stop()
        await self.db.dispose()

    def current_aggregate_speed(self) -> tuple[int, int]:
        speed = sum(job.current_speed_bps for job in self._active_jobs.values())
        active = len(self._active_jobs)
        return speed, active

    async def _scheduler_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                await self.dispatch_queued()
                try:
                    await asyncio.wait_for(self._scheduler_wake.wait(), timeout=0.5)
                    self._scheduler_wake.clear()
                except TimeoutError:
                    pass
            except asyncio.CancelledError:
                break
            except Exception:
                logger.exception("Error in download scheduler loop.")
                await asyncio.sleep(0.5)

    async def _speed_sampler_loop(self) -> None:
        tick = 0
        while not self._stop_event.is_set():
            try:
                await asyncio.sleep(self.settings.speed_sample_interval_seconds)
                speed, active = self.current_aggregate_speed()
                should_record = active > 0 or self._last_had_active
                self._last_had_active = active > 0
                tick += 1
                if should_record or tick % 60 == 0:
                    async with self.db.session() as session:
                        if should_record:
                            await record_speed_sample(session, speed, active)
                        if tick % 60 == 0:
                            cutoff = utcnow() - timedelta(
                                days=self.settings.speed_sample_retention_days
                            )
                            await prune_speed_samples(
                                session,
                                cutoff=cutoff,
                                max_rows=self.settings.speed_sample_max_rows,
                            )
                        await session.commit()
            except asyncio.CancelledError:
                break
            except Exception:
                logger.exception("Error in speed sampler loop.")

    async def dispatch_queued(self) -> list[str]:
        """Start ready QUEUED jobs up to max_concurrent_downloads."""
        launched: list[str] = []
        async with self._scheduler_lock:
            cap = int(self._runtime_config["max_concurrent_downloads"])
            # Clean finished task handles first
            finished = [
                did for did, job in self._active_jobs.items() if job.task and job.task.done()
            ]
            for did in finished:
                self._active_jobs.pop(did, None)

            slots = cap - len(self._active_jobs)
            if slots <= 0:
                return []

            async with self.db.session() as session:
                ready = await list_ready_queued_downloads(session, utcnow(), slots)
                for row in ready:
                    if row.id in self._active_jobs:
                        continue
                    validate_transition(row.state, DownloadState.PROBING)
                    row.state = DownloadState.PROBING.value
                    row.error_code = None
                    row.error_message = None
                    row.updated_at = utcnow()
                    if row.started_at is None:
                        row.started_at = utcnow()
                    await add_event(session, row.id, "probing", "Probing remote resource headers.")
                    job = _RunningJob(download_id=row.id)
                    job.task = asyncio.create_task(self._run_job(job))
                    self._active_jobs[row.id] = job
                    launched.append(row.id)
                if launched:
                    await session.commit()

        if launched:
            await self.event_bus.publish("queue.updated", await self.get_queue_summary())
            for did in launched:
                dto = await self.get_download_dto(did)
                await self.event_bus.publish("download.updated", {"download": dto})
        return launched

    async def _run_job(self, job: _RunningJob) -> None:
        download_id = job.download_id
        transfer_started = time.monotonic()
        initial_bytes = 0
        explicit_filename = False

        try:
            async with self.db.session() as session:
                row = await get_download(session, download_id, with_details=True)
                if row is None:
                    return
                headers = await load_secret_headers(session, download_id)
                initial_bytes = row.downloaded_bytes
                is_resume = bool(row.segments) and (
                    row.etag is not None
                    or row.last_modified is not None
                    or row.downloaded_bytes > 0
                )
                persisted_segments = [
                    SegmentStateSnapshot(
                        segment_index=seg.segment_index,
                        start_byte=seg.start_byte,
                        end_byte=seg.end_byte,
                        downloaded_bytes=seg.downloaded_bytes,
                        state=seg.state,  # type: ignore[arg-type]
                        temp_filename=seg.temp_filename,
                        retry_count=seg.retry_count,
                        last_error=seg.last_error,
                    )
                    for seg in row.segments
                ]
                explicit_filename = any(
                    ev.event_type == "created"
                    and json.loads(ev.metadata_json or "{}").get("explicit_filename") is True
                    for ev in row.events
                )
                ctx = DownloadJobContext(
                    download_id=row.id,
                    url=row.url,
                    headers=headers,
                    target_dir=Path(row.target_dir),
                    temp_dir=resolve_contained_path(self.settings.effective_temp_dir, row.id),
                    filename=row.filename,
                    conflict_policy=row.conflict_policy,  # type: ignore[arg-type]
                    max_connections=row.max_connections,
                    max_retries=row.max_retries,
                    speed_limit_bps=row.speed_limit_bps,
                    expected_sha256=row.expected_sha256,
                    is_resume=is_resume,
                    persisted_total_bytes=row.total_bytes,
                    persisted_supports_range=row.supports_range,
                    persisted_etag=row.etag,
                    persisted_last_modified=row.last_modified,
                    persisted_segments=persisted_segments,
                    pause_event=job.pause_event,
                    cancel_event=job.cancel_event,
                    explicit_filename=explicit_filename,
                    scale_event=job.scale_event,
                )
                job.ctx = ctx

            async def on_probe(
                probe: ProbeResult,
                segments: list[SegmentStateSnapshot],
                chosen_filename: str,
            ) -> None:
                nonlocal ctx
                async with self.db.session() as session:
                    drow = await get_download(session, download_id)
                    if drow is None:
                        return
                    drow.final_url = probe.final_url
                    drow.total_bytes = probe.total_bytes
                    drow.supports_range = probe.supports_range
                    drow.etag = probe.etag
                    drow.last_modified = probe.last_modified
                    drow.content_type = probe.content_type
                    if drow.expected_sha256 is None and probe.suggested_sha256:
                        drow.expected_sha256 = probe.suggested_sha256
                        drow.checksum_source = "server_header"
                        ctx.expected_sha256 = probe.suggested_sha256

                    if not explicit_filename and not ctx.is_resume:
                        safe_name = sanitize_filename(chosen_filename)
                        drow.filename = safe_name
                        ctx.filename = safe_name
                        if self._runtime_config.get("auto_categorize", True):
                            new_cat = categorize_download(safe_name, probe.content_type)
                            drow.category = new_cat
                            new_dir = resolve_category_dir(
                                self.settings.download_dir,
                                new_cat,
                                self._runtime_config.get("custom_category_dirs"),
                            )
                            new_dir.mkdir(parents=True, exist_ok=True)
                            drow.target_dir = str(new_dir)
                            ctx.target_dir = new_dir

                    if drow.state == DownloadState.PROBING.value:
                        validate_transition(drow.state, DownloadState.DOWNLOADING)
                        drow.state = DownloadState.DOWNLOADING.value

                    drow.updated_at = utcnow()
                    db_segments = [
                        DownloadSegmentRow(
                            download_id=download_id,
                            segment_index=s.segment_index,
                            start_byte=s.start_byte,
                            end_byte=s.end_byte,
                            downloaded_bytes=s.downloaded_bytes,
                            state=s.state,
                            temp_filename=s.temp_filename,
                            retry_count=s.retry_count,
                            last_error=s.last_error,
                            updated_at=utcnow(),
                        )
                        for s in segments
                    ]
                    await replace_segments(session, download_id, db_segments)
                    await add_event(
                        session,
                        download_id,
                        "probed",
                        f"Probe succeeded: size={probe.total_bytes}, "
                        f"supports_range={probe.supports_range}, segments={len(segments)}.",
                        {
                            "total_bytes": probe.total_bytes,
                            "supports_range": probe.supports_range,
                            "segments": len(segments),
                            "redirects": probe.redirect_count,
                        },
                    )
                    await session.commit()
                    dto = serialize_download(drow)
                await self.event_bus.publish("download.updated", {"download": dto})

            async def on_progress(update: DownloadProgressUpdate) -> None:
                job.current_speed_bps = update.current_speed_bps
                job.active_connections = update.active_connections
                elapsed = max(0.001, time.monotonic() - transfer_started)
                session_bytes = max(0, update.downloaded_bytes - initial_bytes)
                live_avg_bps = int(session_bytes / elapsed) if session_bytes > 0 else 0
                serialized_segments: list[dict[str, Any]] = []
                async with self.db.session() as session:
                    drow = await get_download(session, download_id)
                    if drow is None:
                        return
                    drow.downloaded_bytes = update.downloaded_bytes
                    drow.current_speed_bps = update.current_speed_bps
                    drow.avg_speed_bps = live_avg_bps
                    drow.active_connections = update.active_connections
                    drow.updated_at = utcnow()
                    db_segs = await get_segments(session, download_id)
                    existing_by_idx = {db_seg.segment_index: db_seg for db_seg in db_segs}
                    for snap in sorted(update.segments, key=lambda s: s.start_byte):
                        db_seg = existing_by_idx.get(snap.segment_index)
                        if db_seg is not None:
                            db_seg.end_byte = snap.end_byte
                            db_seg.downloaded_bytes = snap.downloaded_bytes
                            db_seg.state = snap.state
                            db_seg.retry_count = snap.retry_count
                            db_seg.last_error = snap.last_error
                            db_seg.updated_at = utcnow()
                        else:
                            db_seg = DownloadSegmentRow(
                                download_id=download_id,
                                segment_index=snap.segment_index,
                                start_byte=snap.start_byte,
                                end_byte=snap.end_byte,
                                downloaded_bytes=snap.downloaded_bytes,
                                state=snap.state,
                                temp_filename=snap.temp_filename,
                                retry_count=snap.retry_count,
                                last_error=snap.last_error,
                                updated_at=utcnow(),
                            )
                            session.add(db_seg)
                            await session.flush()
                            existing_by_idx[snap.segment_index] = db_seg
                        serialized_segments.append(
                            {
                                "id": db_seg.id,
                                "segment_index": db_seg.segment_index,
                                "start_byte": db_seg.start_byte,
                                "end_byte": db_seg.end_byte,
                                "downloaded_bytes": db_seg.downloaded_bytes,
                                "state": db_seg.state,
                                "retry_count": db_seg.retry_count,
                                "last_error": db_seg.last_error,
                                "updated_at": db_seg.updated_at.isoformat(),
                            }
                        )
                    await session.commit()
                    dto = serialize_download(drow)
                await self.event_bus.queue_progress(
                    download_id,
                    {
                        "id": dto["id"],
                        "state": dto["state"],
                        "downloaded_bytes": dto["downloaded_bytes"],
                        "total_bytes": dto["total_bytes"],
                        "progress_percent": dto["progress_percent"],
                        "current_speed_bps": dto["current_speed_bps"],
                        "avg_speed_bps": dto["avg_speed_bps"],
                        "eta_seconds": dto["eta_seconds"],
                        "active_connections": dto["active_connections"],
                        "segments": serialized_segments,
                    },
                )

            async def on_event(event_type: str, message: str, metadata: dict[str, Any]) -> None:
                async with self.db.session() as session:
                    await add_event(session, download_id, event_type, message, metadata)
                    await session.commit()

            async def on_state_assembling() -> None:
                job.active_connections = 0
                async with self.db.session() as session:
                    drow = await get_download(session, download_id)
                    if drow is None:
                        return
                    if drow.state == DownloadState.DOWNLOADING.value:
                        validate_transition(drow.state, DownloadState.ASSEMBLING)
                        drow.state = DownloadState.ASSEMBLING.value
                    drow.active_connections = 0
                    drow.current_speed_bps = 0
                    drow.updated_at = utcnow()
                    await add_event(
                        session,
                        download_id,
                        "assembling",
                        "Assembling segments and verifying integrity.",
                    )
                    await session.commit()
                    dto = serialize_download(drow)
                await self.event_bus.publish("download.updated", {"download": dto})

            result = await self.engine.execute(
                ctx,
                on_probe=on_probe,
                on_progress=on_progress,
                on_event=on_event,
                on_state_assembling=on_state_assembling,
            )

            job.current_speed_bps = 0
            job.active_connections = 0

            # Guard terminal/paused state commit under per-job lock (matches pause/cancel)
            async with self._job_lock(download_id):
                async with self.db.session() as session:
                    drow = await get_download(session, download_id)
                    if drow is None:
                        return
                    if result.status == "completed":
                        validate_transition(drow.state, DownloadState.COMPLETED)
                        elapsed = max(0.001, time.monotonic() - transfer_started)
                        session_bytes = max(0, result.downloaded_bytes - initial_bytes)
                        drow.state = DownloadState.COMPLETED.value
                        drow.final_url = result.final_url
                        drow.total_bytes = result.total_bytes
                        drow.downloaded_bytes = result.downloaded_bytes
                        drow.final_path = str(result.final_path) if result.final_path else None
                        if result.final_path:
                            drow.filename = result.final_path.name
                        drow.actual_sha256 = result.actual_sha256
                        drow.checksum_verified = result.checksum_verified
                        drow.current_speed_bps = 0
                        drow.avg_speed_bps = (
                            int(session_bytes / elapsed) if session_bytes > 0 else 0
                        )
                        drow.active_connections = 0
                        drow.error_code = None
                        drow.error_message = None
                        drow.retryable = False
                        drow.completed_at = utcnow()
                        drow.updated_at = utcnow()
                        # Purge stored secret headers upon terminal state
                        await delete_secret_headers(session, download_id)
                        if result.checksum_verified is True:
                            await add_event(
                                session,
                                download_id,
                                "checksum_verified",
                                "SHA-256 checksum verified against expected digest.",
                                {
                                    "sha256": result.actual_sha256,
                                    "source": drow.checksum_source,
                                },
                            )
                        await add_event(
                            session,
                            download_id,
                            "completed",
                            f"Download completed ({result.downloaded_bytes} bytes).",
                            {
                                "checksum_verified": result.checksum_verified,
                                "checksum_source": drow.checksum_source,
                            },
                        )
                        await session.commit()
                        dto = serialize_download(drow)
                        event_name = "download.completed"

                    elif result.status == "paused":
                        if drow.state != DownloadState.PAUSED.value:
                            if drow.state in (
                                DownloadState.PROBING.value,
                                DownloadState.DOWNLOADING.value,
                            ):
                                validate_transition(drow.state, DownloadState.PAUSING)
                                drow.state = DownloadState.PAUSING.value
                            validate_transition(drow.state, DownloadState.PAUSED)
                            drow.state = DownloadState.PAUSED.value
                        drow.downloaded_bytes = result.downloaded_bytes
                        drow.current_speed_bps = 0
                        drow.active_connections = 0
                        drow.updated_at = utcnow()
                        await add_event(session, download_id, "paused", "Download paused.")
                        await session.commit()
                        dto = serialize_download(drow)
                        event_name = "download.updated"

                    else:  # cancelled
                        if drow.state != DownloadState.CANCELLED.value:
                            validate_transition(drow.state, DownloadState.CANCELLED)
                            drow.state = DownloadState.CANCELLED.value
                        drow.current_speed_bps = 0
                        drow.active_connections = 0
                        drow.updated_at = utcnow()
                        await delete_secret_headers(session, download_id)
                        self._remove_temp_dir(download_id)
                        await add_event(session, download_id, "cancelled", "Download cancelled.")
                        await session.commit()
                        dto = serialize_download(drow)
                        event_name = "download.updated"

            if result.status in ("completed", "cancelled"):
                lock = self._job_locks.get(download_id)
                if lock is not None and not lock.locked():
                    self._job_locks.pop(download_id, None)

            await self.event_bus.flush_progress()
            await self.event_bus.publish(event_name, {"download": dto})

        except ChecksumMismatchError as exc:
            await self._mark_failed(
                download_id,
                code=exc.code,
                message=exc.message,
                retryable=False,
                actual_sha256=exc.actual_sha256,
                checksum_verified=False,
            )
        except YoinkError as exc:
            await self._mark_failed(
                download_id,
                code=exc.code,
                message=exc.message,
                retryable=exc.retryable,
            )
        except asyncio.CancelledError:
            await self._handle_task_cancelled(download_id, job)
            raise
        except Exception as exc:
            logger.exception("Unexpected error in download worker %s", download_id)
            await self._mark_failed(
                download_id,
                code="INTERNAL_ENGINE_ERROR",
                message=redact_text(f"Unexpected transfer error: {type(exc).__name__}"),
                retryable=False,
            )
        finally:
            job.current_speed_bps = 0
            job.active_connections = 0
            self._active_jobs.pop(download_id, None)
            self._scheduler_wake.set()
            await self.event_bus.publish("queue.updated", await self.get_queue_summary())

    async def _handle_task_cancelled(self, download_id: str, job: _RunningJob) -> None:
        async with self.db.session() as session:
            row = await get_download(session, download_id)
            if row is None or row.state in ("COMPLETED", "CANCELLED", "PAUSED", "FAILED"):
                return
            if job.cancel_event.is_set():
                row.state = DownloadState.CANCELLED.value
                await delete_secret_headers(session, download_id)
                self._remove_temp_dir(download_id)
                await add_event(session, download_id, "cancelled", "Download cancelled.")
            else:
                row.state = DownloadState.PAUSED.value
                await add_event(session, download_id, "paused", "Download paused.")
            row.current_speed_bps = 0
            row.active_connections = 0
            row.updated_at = utcnow()
            await session.commit()

    async def _mark_failed(
        self,
        download_id: str,
        *,
        code: str,
        message: str,
        retryable: bool,
        actual_sha256: str | None = None,
        checksum_verified: bool | None = None,
    ) -> None:
        safe_message = redact_text(message)
        async with self.db.session() as session:
            row = await get_download(session, download_id)
            if row is None:
                return
            if row.state in ("COMPLETED", "CANCELLED"):
                return
            validate_transition(row.state, DownloadState.FAILED)
            row.state = DownloadState.FAILED.value
            row.error_code = code
            row.error_message = safe_message
            row.retryable = retryable
            row.current_speed_bps = 0
            row.active_connections = 0
            if actual_sha256 is not None:
                row.actual_sha256 = actual_sha256
            if checksum_verified is not None:
                row.checksum_verified = checksum_verified
            row.updated_at = utcnow()
            if checksum_verified is False:
                await add_event(
                    session,
                    download_id,
                    "checksum_verified",
                    "SHA-256 verification failed; staged file discarded.",
                    {"actual_sha256": actual_sha256},
                )
            await add_event(
                session,
                download_id,
                "failed",
                f"Download failed [{code}]: {safe_message}",
                {"code": code, "retryable": retryable},
            )
            await session.commit()
            dto = serialize_download(row)
        await self.event_bus.flush_progress()
        await self.event_bus.publish("download.failed", {"download": dto})

    def _remove_temp_dir(self, download_id: str, target_dir: str | None = None) -> None:
        try:
            job_temp = resolve_contained_path(self.settings.effective_temp_dir, download_id)
        except PathSafetyError:
            job_temp = None
        if job_temp is not None and job_temp.exists():
            shutil.rmtree(job_temp, ignore_errors=True)
        if target_dir:
            try:
                direct_file = direct_staging_path(
                    self.settings.download_dir, Path(target_dir), download_id
                )
                if direct_file.exists() and not direct_file.is_symlink():
                    direct_file.unlink(missing_ok=True)
            except PathSafetyError:
                pass

    async def create_download(
        self,
        *,
        url: str,
        filename: str | None = None,
        category: str | None = None,
        priority: int = 5,
        max_connections: int | None = None,
        max_retries: int | None = None,
        speed_limit_bps: int | None = None,
        conflict_policy: ConflictPolicy | None = None,
        expected_sha256: str | None = None,
        headers: dict[str, str] | None = None,
        source: Literal["web", "extension", "api", "cli"] = "api",
        scheduled_at: datetime | None = None,
        start_paused: bool = False,
        allow_duplicate: bool = False,
        mime_type: str | None = None,
        content_disposition: str | None = None,
    ) -> dict[str, Any]:
        """Validate, persist, and queue a new download job."""
        validated = await validate_url(
            url,
            allow_private_network=self.settings.allow_private_network,
            resolver=self.dns_resolver,
        )
        cleaned_headers = _sanitize_custom_headers(headers)

        normalized_sha: str | None = None
        if expected_sha256 is not None:
            candidate_sha = expected_sha256.strip().lower()
            if len(candidate_sha) != 64 or any(c not in "0123456789abcdef" for c in candidate_sha):
                raise ValidationError("expected_sha256 must be a 64-character hex SHA-256 digest.")
            normalized_sha = candidate_sha

        chosen_name = choose_filename(
            explicit_name=filename,
            content_disposition=content_disposition,
            url=validated.url,
            content_type=mime_type,
        )
        resolved_category = (
            category
            if category
            else (
                categorize_download(chosen_name, mime_type)
                if self._runtime_config.get("auto_categorize", True)
                else "other"
            )
        )
        target_dir = resolve_category_dir(
            self.settings.download_dir,
            resolved_category,
            self._runtime_config.get("custom_category_dirs"),
        )
        target_dir.mkdir(parents=True, exist_ok=True)

        domain = (urlsplit(validated.url).hostname or "").lower()
        effective_connections = (
            max_connections
            if max_connections is not None
            else int(self._runtime_config["max_connections_per_download"])
        )
        effective_retries = (
            max_retries if max_retries is not None else int(self._runtime_config["max_retries"])
        )
        effective_policy: ConflictPolicy = (
            conflict_policy
            if conflict_policy is not None
            else self._runtime_config["default_conflict_policy"]
        )

        download_id = str(uuid.uuid4())
        now = utcnow()
        sched_utc = (
            scheduled_at.astimezone(UTC)
            if scheduled_at is not None and scheduled_at.tzinfo is not None
            else (scheduled_at.replace(tzinfo=UTC) if scheduled_at is not None else None)
        )

        async with self.db.session() as session:
            if not allow_duplicate:
                dup = await find_duplicate_download(session, validated.url)
                if dup is not None:
                    raise DuplicateDownloadError(
                        "A download with this URL already exists.",
                        details={"existing_download_id": dup.id, "existing_state": dup.state},
                    )

            order = await next_queue_order(session)
            initial_state = DownloadState.PENDING.value
            row = DownloadRow(
                id=download_id,
                url=validated.url,
                display_url=validated.display_url,
                final_url=None,
                domain=domain,
                filename=chosen_name,
                target_dir=str(target_dir),
                final_path=None,
                category=resolved_category,
                state=initial_state,
                priority=priority,
                queue_order=order,
                total_bytes=None,
                downloaded_bytes=0,
                current_speed_bps=0,
                avg_speed_bps=0,
                active_connections=0,
                supports_range=None,
                etag=None,
                last_modified=None,
                content_type=mime_type,
                expected_sha256=normalized_sha,
                actual_sha256=None,
                checksum_verified=None,
                checksum_source="user" if normalized_sha is not None else None,
                error_code=None,
                error_message=None,
                retryable=False,
                retry_count=0,
                max_retries=effective_retries,
                max_connections=effective_connections,
                speed_limit_bps=speed_limit_bps,
                conflict_policy=effective_policy,
                headers_names_json=json.dumps(sorted(cleaned_headers.keys())),
                source=source,
                scheduled_at=sched_utc,
                started_at=None,
                completed_at=None,
                created_at=now,
                updated_at=now,
            )
            session.add(row)
            await session.flush()

            if cleaned_headers:
                await save_secret_headers(session, download_id, cleaned_headers)

            await add_event(
                session,
                download_id,
                "created",
                f"Created download from {source}.",
                {"explicit_filename": bool(filename), "source": source},
            )
            validate_transition(row.state, DownloadState.QUEUED)
            row.state = DownloadState.QUEUED.value
            await add_event(session, download_id, "queued", "Added to download queue.")
            if start_paused:
                validate_transition(row.state, DownloadState.PAUSED)
                row.state = DownloadState.PAUSED.value
                await add_event(session, download_id, "paused", "Created in paused state.")
            row.updated_at = utcnow()
            await session.commit()
            dto = serialize_download(row)

        await self.event_bus.publish("download.created", {"download": dto})
        await self.event_bus.publish("queue.updated", await self.get_queue_summary())
        if not start_paused:
            self._scheduler_wake.set()
            if self.settings.auto_start_scheduler:
                await self.dispatch_queued()
        return dto

    async def list_download_dtos(
        self,
        *,
        state: str | None = None,
        category: str | None = None,
        search: str | None = None,
        limit: int = 200,
        offset: int = 0,
        sort: str = "created_desc",
    ) -> list[dict[str, Any]]:
        states = [s.strip().upper() for s in state.split(",") if s.strip()] if state else None
        async with self.db.session() as session:
            rows = await list_downloads(
                session,
                states=states,
                category=category,
                search=search,
                limit=limit,
                offset=offset,
                sort=sort,
            )
            return [serialize_download(row) for row in rows]

    async def get_download_dto(
        self,
        download_id: str,
        *,
        include_details: bool = False,
    ) -> dict[str, Any]:
        async with self.db.session() as session:
            row = await get_download(session, download_id, with_details=include_details)
            if row is None:
                raise NotFoundError(f"Download '{download_id}' not found.")
            return serialize_download(row, include_details=include_details)

    async def pause_download(self, download_id: str) -> dict[str, Any]:
        wait_task: asyncio.Task[None] | None = None
        async with self._job_lock(download_id):
            async with self.db.session() as session:
                row = await get_download(session, download_id)
                if row is None:
                    raise NotFoundError(f"Download '{download_id}' not found.")
                cur = DownloadState(row.state)
                if cur == DownloadState.QUEUED:
                    validate_transition(cur, DownloadState.PAUSED)
                    row.state = DownloadState.PAUSED.value
                    row.current_speed_bps = 0
                    row.active_connections = 0
                    row.updated_at = utcnow()
                    await add_event(session, download_id, "paused", "Paused while queued.")
                    await session.commit()
                    dto = serialize_download(row)
                elif cur in (DownloadState.PROBING, DownloadState.DOWNLOADING):
                    validate_transition(cur, DownloadState.PAUSING)
                    row.state = DownloadState.PAUSING.value
                    row.updated_at = utcnow()
                    await session.commit()
                    running = self._active_jobs.get(download_id)
                    if running is not None:
                        running.pause_event.set()
                        wait_task = running.task
                    dto = serialize_download(row)
                elif cur == DownloadState.PAUSING:
                    running = self._active_jobs.get(download_id)
                    if running is not None:
                        running.pause_event.set()
                        wait_task = running.task
                    dto = serialize_download(row)
                else:
                    validate_transition(cur, DownloadState.PAUSED)
                    raise AssertionError("Unreachable")

        if wait_task is not None:
            try:
                await asyncio.wait_for(asyncio.shield(wait_task), timeout=5.0)
            except TimeoutError:
                logger.warning("Timed out waiting for job %s to finish pausing.", download_id)
            dto = await self.get_download_dto(download_id)

        await self.event_bus.publish("download.updated", {"download": dto})
        await self.event_bus.publish("queue.updated", await self.get_queue_summary())
        return dto

    async def resume_download(self, download_id: str) -> dict[str, Any]:
        async with self._job_lock(download_id):
            async with self.db.session() as session:
                row = await get_download(session, download_id)
                if row is None:
                    raise NotFoundError(f"Download '{download_id}' not found.")
                validate_transition(row.state, DownloadState.QUEUED)
                row.state = DownloadState.QUEUED.value
                row.error_code = None
                row.error_message = None
                row.updated_at = utcnow()
                await add_event(session, download_id, "queued", "Queued for resume.")
                await session.commit()
                dto = serialize_download(row)

        await self.event_bus.publish("download.updated", {"download": dto})
        self._scheduler_wake.set()
        if self.settings.auto_start_scheduler:
            await self.dispatch_queued()
            dto = await self.get_download_dto(download_id)
        return dto

    async def retry_download(self, download_id: str) -> dict[str, Any]:
        async with self._job_lock(download_id):
            async with self.db.session() as session:
                row = await get_download(session, download_id)
                if row is None:
                    raise NotFoundError(f"Download '{download_id}' not found.")
                if row.state != DownloadState.FAILED.value:
                    raise InvalidStateTransitionError(
                        f"Only FAILED downloads can be retried (current state: {row.state}).",
                        details={"from_state": row.state, "to_state": DownloadState.QUEUED.value},
                    )
                validate_transition(row.state, DownloadState.QUEUED)
                row.state = DownloadState.QUEUED.value
                row.error_code = None
                row.error_message = None
                row.retry_count += 1
                row.updated_at = utcnow()
                await add_event(
                    session,
                    download_id,
                    "retried",
                    f"Manual retry requested (attempt #{row.retry_count}).",
                )
                await session.commit()
                dto = serialize_download(row)

        await self.event_bus.publish("download.updated", {"download": dto})
        self._scheduler_wake.set()
        if self.settings.auto_start_scheduler:
            await self.dispatch_queued()
            dto = await self.get_download_dto(download_id)
        return dto

    async def restart_download(self, download_id: str) -> dict[str, Any]:
        """Reset a non-terminal download to byte 0 and re-queue it."""
        current = await self.get_download_dto(download_id)
        if current["state"] in (DownloadState.PROBING.value, DownloadState.DOWNLOADING.value):
            await self.pause_download(download_id)

        async with self._job_lock(download_id):
            async with self.db.session() as session:
                row = await get_download(session, download_id)
                if row is None:
                    raise NotFoundError(f"Download '{download_id}' not found.")
                if row.state != DownloadState.QUEUED.value:
                    validate_transition(row.state, DownloadState.QUEUED)
                self._remove_temp_dir(download_id, row.target_dir)
                await replace_segments(session, download_id, [])
                row.state = DownloadState.QUEUED.value
                row.downloaded_bytes = 0
                row.total_bytes = None
                row.supports_range = None
                row.etag = None
                row.last_modified = None
                if row.checksum_source == "server_header":
                    row.expected_sha256 = None
                    row.checksum_source = None
                row.actual_sha256 = None
                row.checksum_verified = None
                row.current_speed_bps = 0
                row.avg_speed_bps = 0
                row.active_connections = 0
                row.error_code = None
                row.error_message = None
                row.retry_count = 0
                row.updated_at = utcnow()
                await add_event(session, download_id, "queued", "Restarted download from byte 0.")
                await session.commit()
                dto = serialize_download(row)

        await self.event_bus.publish("download.updated", {"download": dto})
        self._scheduler_wake.set()
        if self.settings.auto_start_scheduler:
            await self.dispatch_queued()
            dto = await self.get_download_dto(download_id)
        return dto

    async def cancel_download(self, download_id: str) -> dict[str, Any]:
        running = self._active_jobs.get(download_id)
        if running is not None:
            running.cancel_event.set()
            if running.task is not None:
                try:
                    await asyncio.wait_for(asyncio.shield(running.task), timeout=5.0)
                except TimeoutError:
                    running.task.cancel()
                    await asyncio.gather(running.task, return_exceptions=True)

        async with self._job_lock(download_id):
            async with self.db.session() as session:
                row = await get_download(session, download_id)
                if row is None:
                    raise NotFoundError(f"Download '{download_id}' not found.")
                if row.state != DownloadState.CANCELLED.value:
                    validate_transition(row.state, DownloadState.CANCELLED)
                    row.state = DownloadState.CANCELLED.value
                    row.current_speed_bps = 0
                    row.active_connections = 0
                    row.updated_at = utcnow()
                    await delete_secret_headers(session, download_id)
                    self._remove_temp_dir(download_id, row.target_dir)
                    await add_event(session, download_id, "cancelled", "Download cancelled.")
                    await session.commit()
                dto = serialize_download(row)

        await self.event_bus.publish("download.updated", {"download": dto})
        await self.event_bus.publish("queue.updated", await self.get_queue_summary())
        return dto

    async def delete_download(self, download_id: str, *, delete_file: bool = False) -> None:
        running = self._active_jobs.get(download_id)
        if running is not None:
            running.cancel_event.set()
            if running.task is not None:
                try:
                    await asyncio.wait_for(asyncio.shield(running.task), timeout=5.0)
                except TimeoutError:
                    running.task.cancel()
                    await asyncio.gather(running.task, return_exceptions=True)

        async with self._job_lock(download_id):
            async with self.db.session() as session:
                row = await get_download(session, download_id)
                if row is None:
                    raise NotFoundError(f"Download '{download_id}' not found.")
                final_path_raw = row.final_path
                target_dir_raw = row.target_dir
                state = row.state
                await delete_secret_headers(session, download_id)
                await session.delete(row)
                await session.commit()

            self._remove_temp_dir(download_id, target_dir_raw)
            if delete_file and state == DownloadState.COMPLETED.value and final_path_raw:
                resolved = validate_contained_existing_path(
                    self.settings.download_dir, Path(final_path_raw)
                )
                if resolved.exists() and resolved.is_file() and not resolved.is_symlink():
                    resolved.unlink(missing_ok=True)
        self._job_locks.pop(download_id, None)
        await self.event_bus.publish("download.removed", {"id": download_id})
        await self.event_bus.publish("queue.updated", await self.get_queue_summary())

    async def set_priority(self, download_id: str, priority: int) -> dict[str, Any]:
        async with self.db.session() as session:
            row = await get_download(session, download_id)
            if row is None:
                raise NotFoundError(f"Download '{download_id}' not found.")
            row.priority = priority
            row.updated_at = utcnow()
            await add_event(
                session, download_id, "priority_changed", f"Priority set to {priority}."
            )
            await session.commit()
            dto = serialize_download(row)
        await self.event_bus.publish("download.updated", {"download": dto})
        await self.event_bus.publish("queue.updated", await self.get_queue_summary())
        return dto

    async def set_connections(
        self,
        download_id: str,
        max_connections: int,
        *,
        auto_tune: bool = False,
    ) -> dict[str, Any]:
        """Update per-download connection cap (or enable Auto-Tune) live."""
        async with self.db.session() as session:
            row = await get_download(session, download_id)
            if row is None:
                raise NotFoundError(f"Download '{download_id}' not found.")
            row.max_connections = max_connections
            row.updated_at = utcnow()
            event_msg = (
                f"Auto-tune enabled starting from {max_connections} connections."
                if auto_tune
                else f"Max connections set to {max_connections}."
            )
            await add_event(
                session,
                download_id,
                "connections_changed",
                event_msg,
                {"max_connections": max_connections, "auto_tune": auto_tune},
            )
            await session.commit()
            dto = serialize_download(row)

        running = self._active_jobs.get(download_id)
        if running is not None and running.ctx is not None:
            running.ctx.max_connections = max_connections
            running.ctx.auto_tune = auto_tune
            running.scale_event.set()

        await self.event_bus.publish("download.updated", {"download": dto})
        return dto

    async def pause_all(self) -> list[str]:
        rows = await self.list_download_dtos(state="QUEUED,PROBING,DOWNLOADING")
        paused: list[str] = []
        for item in rows:
            try:
                await self.pause_download(item["id"])
                paused.append(item["id"])
            except YoinkError:
                continue
        return paused

    async def resume_all(self) -> list[str]:
        rows = await self.list_download_dtos(state="PAUSED")
        resumed: list[str] = []
        for item in rows:
            try:
                await self.resume_download(item["id"])
                resumed.append(item["id"])
            except YoinkError:
                continue
        return resumed

    async def open_file(self, download_id: str) -> str:
        dto = await self.get_download_dto(download_id)
        resolved = self.file_opener.open_file(
            state=dto["state"],
            final_path_raw=dto["final_path"],
        )
        return str(resolved)

    async def open_folder(self, download_id: str) -> str:
        dto = await self.get_download_dto(download_id)
        resolved = self.file_opener.open_folder(
            state=dto["state"],
            final_path_raw=dto["final_path"],
        )
        return str(resolved)

    async def get_queue_summary(self) -> dict[str, Any]:
        active = await self.list_download_dtos(
            state="PROBING,DOWNLOADING,PAUSING,ASSEMBLING",
            sort="queue",
        )
        queued = await self.list_download_dtos(state="QUEUED", sort="priority_desc")
        paused = await self.list_download_dtos(state="PAUSED", sort="queue")
        speed, active_count = self.current_aggregate_speed()
        return {
            "max_concurrent_downloads": int(self._runtime_config["max_concurrent_downloads"]),
            "active_count": active_count,
            "queued_count": len(queued),
            "paused_count": len(paused),
            "aggregate_speed_bps": speed,
            "active": active,
            "queued": queued,
            "paused": paused,
        }

    def get_settings_dto(self) -> dict[str, Any]:
        return {
            **self._runtime_config,
            "download_dir": str(self.settings.download_dir),
            "allow_private_network": self.settings.allow_private_network,
            "extension_id": self.settings.extension_id,
            "bind_host": self.settings.host,
            "bind_port": self.settings.port,
        }

    async def update_settings(self, updates: dict[str, Any]) -> dict[str, Any]:
        filtered: dict[str, Any] = {}
        for key, value in updates.items():
            if value is None or key not in _RUNTIME_SETTING_KEYS:
                continue
            if key == "custom_category_dirs":
                value = validate_custom_category_dirs(self.settings.download_dir, value)
            filtered[key] = value

        if filtered:
            async with self.db.session() as session:
                await set_settings(session, filtered)
                await session.commit()
            self._runtime_config.update(filtered)
            self._apply_runtime_config_to_engine()
            if "interception_mode" in filtered:
                self.browser_status.mode = filtered["interception_mode"]
            self._scheduler_wake.set()

        dto = self.get_settings_dto()
        await self.event_bus.publish("settings.updated", {"settings": dto})
        return dto

    async def record_browser_heartbeat(
        self,
        *,
        extension_version: str | None = None,
        browser_name: str | None = None,
        mode: Literal["always", "ask", "browser", "paused"] | None = None,
        native_host_connected: bool = True,
    ) -> dict[str, Any]:
        self.browser_status.last_heartbeat_at = utcnow()
        if extension_version is not None:
            self.browser_status.extension_version = extension_version
        if browser_name is not None:
            self.browser_status.browser_name = browser_name
        if mode is not None:
            self.browser_status.mode = mode
            self._runtime_config["interception_mode"] = mode
        self.browser_status.native_host_connected = native_host_connected
        dto = self.browser_status.to_dto()
        await self.event_bus.publish("browser.status", dto)
        return dto

    async def get_statistics(self) -> dict[str, Any]:
        speed, active = self.current_aggregate_speed()
        async with self.db.session() as session:
            return await compute_statistics(
                session,
                download_dir=self.settings.download_dir,
                current_aggregate_speed_bps=speed,
                active_count=active,
            )

    async def get_diagnostics(self) -> dict[str, Any]:
        stats = await self.get_statistics()
        browser = self.browser_status.to_dto()
        return await run_diagnostics(
            self.settings,
            db=self.db,
            browser_connected=browser["connected"],
            counts_by_state=stats["counts_by_state"],
        )

    async def build_ws_snapshot(self) -> dict[str, Any]:
        downloads = await self.list_download_dtos(limit=200)
        queue = await self.get_queue_summary()
        return {
            "downloads": downloads,
            "queue": {
                "max_concurrent_downloads": queue["max_concurrent_downloads"],
                "active_count": queue["active_count"],
                "queued_count": queue["queued_count"],
                "paused_count": queue["paused_count"],
                "aggregate_speed_bps": queue["aggregate_speed_bps"],
            },
            "settings": self.get_settings_dto(),
            "browser_status": self.browser_status.to_dto(),
        }
