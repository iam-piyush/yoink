"""Async repository functions encapsulating SQLite queries."""

from __future__ import annotations

import json
from datetime import datetime
from typing import Any

from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from yoink.core.logging import redact_text
from yoink.db.models import (
    DownloadEventRow,
    DownloadRow,
    DownloadSecretRow,
    DownloadSegmentRow,
    SettingRow,
    SpeedSampleRow,
    utcnow,
)


async def next_queue_order(session: AsyncSession) -> int:
    result = await session.execute(select(func.coalesce(func.max(DownloadRow.queue_order), 0)))
    current = int(result.scalar_one())
    return current + 1


async def get_download(
    session: AsyncSession,
    download_id: str,
    *,
    with_details: bool = False,
) -> DownloadRow | None:
    stmt = select(DownloadRow).where(DownloadRow.id == download_id)
    if with_details:
        stmt = stmt.options(
            selectinload(DownloadRow.segments),
            selectinload(DownloadRow.events),
        )
    result = await session.execute(stmt)
    return result.scalar_one_or_none()


async def list_downloads(
    session: AsyncSession,
    *,
    states: list[str] | None = None,
    category: str | None = None,
    search: str | None = None,
    limit: int = 200,
    offset: int = 0,
    sort: str = "created_desc",
) -> list[DownloadRow]:
    stmt = select(DownloadRow)
    if states:
        stmt = stmt.where(DownloadRow.state.in_(states))
    if category:
        stmt = stmt.where(DownloadRow.category == category)
    if search:
        escaped = (
            search.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        )
        pattern = f"%{escaped}%"
        stmt = stmt.where(
            or_(
                DownloadRow.filename.ilike(pattern, escape="\\"),
                DownloadRow.domain.ilike(pattern, escape="\\"),
                DownloadRow.display_url.ilike(pattern, escape="\\"),
            )
        )

    order_map = {
        "created_desc": DownloadRow.created_at.desc(),
        "created_asc": DownloadRow.created_at.asc(),
        "priority_desc": DownloadRow.priority.desc(),
        "filename_asc": DownloadRow.filename.asc(),
        "size_desc": DownloadRow.total_bytes.desc(),
        "queue": DownloadRow.queue_order.asc(),
    }
    primary_order = order_map.get(sort, DownloadRow.created_at.desc())
    stmt = stmt.order_by(primary_order, DownloadRow.queue_order.asc()).limit(limit).offset(offset)
    result = await session.execute(stmt)
    return list(result.scalars().all())


async def find_duplicate_download(
    session: AsyncSession,
    url: str,
    *,
    exclude_states: tuple[str, ...] = ("CANCELLED",),
) -> DownloadRow | None:
    stmt = (
        select(DownloadRow)
        .where(DownloadRow.url == url, DownloadRow.state.notin_(exclude_states))
        .order_by(DownloadRow.created_at.desc())
        .limit(1)
    )
    result = await session.execute(stmt)
    return result.scalar_one_or_none()


async def list_ready_queued_downloads(
    session: AsyncSession,
    now: datetime,
    limit: int,
) -> list[DownloadRow]:
    stmt = (
        select(DownloadRow)
        .where(
            DownloadRow.state == "QUEUED",
            or_(DownloadRow.scheduled_at.is_(None), DownloadRow.scheduled_at <= now),
        )
        .order_by(DownloadRow.priority.desc(), DownloadRow.queue_order.asc())
        .limit(limit)
    )
    result = await session.execute(stmt)
    return list(result.scalars().all())


async def add_event(
    session: AsyncSession,
    download_id: str,
    event_type: str,
    message: str,
    metadata: dict[str, Any] | None = None,
) -> DownloadEventRow:
    row = DownloadEventRow(
        download_id=download_id,
        event_type=event_type,
        message=redact_text(message),
        metadata_json=json.dumps(metadata or {}, separators=(",", ":")),
        created_at=utcnow(),
    )
    session.add(row)
    return row


async def save_secret_headers(
    session: AsyncSession,
    download_id: str,
    headers: dict[str, str],
) -> None:
    if not headers:
        await delete_secret_headers(session, download_id)
        return
    existing = await session.get(DownloadSecretRow, download_id)
    serialized = json.dumps(headers, separators=(",", ":"))
    if existing is None:
        session.add(
            DownloadSecretRow(
                download_id=download_id,
                headers_json=serialized,
                updated_at=utcnow(),
            )
        )
    else:
        existing.headers_json = serialized
        existing.updated_at = utcnow()


async def load_secret_headers(session: AsyncSession, download_id: str) -> dict[str, str]:
    row = await session.get(DownloadSecretRow, download_id)
    if row is None:
        return {}
    parsed = json.loads(row.headers_json)
    if isinstance(parsed, dict):
        return {str(k): str(v) for k, v in parsed.items()}
    return {}


async def delete_secret_headers(session: AsyncSession, download_id: str) -> None:
    await session.execute(
        delete(DownloadSecretRow).where(DownloadSecretRow.download_id == download_id)
    )


async def get_segments(session: AsyncSession, download_id: str) -> list[DownloadSegmentRow]:
    stmt = (
        select(DownloadSegmentRow)
        .where(DownloadSegmentRow.download_id == download_id)
        .order_by(DownloadSegmentRow.segment_index.asc())
    )
    result = await session.execute(stmt)
    return list(result.scalars().all())


async def replace_segments(
    session: AsyncSession,
    download_id: str,
    segments: list[DownloadSegmentRow],
) -> None:
    await session.execute(
        delete(DownloadSegmentRow).where(DownloadSegmentRow.download_id == download_id)
    )
    session.add_all(segments)


async def get_all_settings(session: AsyncSession) -> dict[str, Any]:
    result = await session.execute(select(SettingRow))
    return {row.key: json.loads(row.value_json) for row in result.scalars().all()}


async def set_settings(session: AsyncSession, values: dict[str, Any]) -> None:
    now = utcnow()
    for key, value in values.items():
        serialized = json.dumps(value, separators=(",", ":"))
        existing = await session.get(SettingRow, key)
        if existing is None:
            session.add(SettingRow(key=key, value_json=serialized, updated_at=now))
        else:
            existing.value_json = serialized
            existing.updated_at = now


async def record_speed_sample(
    session: AsyncSession,
    aggregate_speed_bps: int,
    active_count: int,
) -> SpeedSampleRow:
    row = SpeedSampleRow(
        recorded_at=utcnow(),
        aggregate_speed_bps=max(0, int(aggregate_speed_bps)),
        active_count=max(0, int(active_count)),
    )
    session.add(row)
    return row


async def prune_speed_samples(
    session: AsyncSession,
    cutoff: datetime,
    max_rows: int,
) -> None:
    await session.execute(delete(SpeedSampleRow).where(SpeedSampleRow.recorded_at < cutoff))
    count_res = await session.execute(select(func.count(SpeedSampleRow.id)))
    total = int(count_res.scalar_one())
    if total > max_rows:
        excess = total - max_rows
        subq = (
            select(SpeedSampleRow.id)
            .order_by(SpeedSampleRow.id.asc())
            .limit(excess)
            .subquery()
        )
        await session.execute(delete(SpeedSampleRow).where(SpeedSampleRow.id.in_(select(subq))))


async def get_recent_speed_samples(
    session: AsyncSession,
    limit: int = 120,
) -> list[SpeedSampleRow]:
    stmt = select(SpeedSampleRow).order_by(SpeedSampleRow.id.desc()).limit(limit)
    result = await session.execute(stmt)
    rows = list(result.scalars().all())
    rows.reverse()
    return rows


async def reset_active_downloads_to_paused(
    session: AsyncSession, active_states: tuple[str, ...]
) -> list[str]:
    """Recovery helper: transition interrupted active downloads safely to PAUSED."""
    stmt = select(DownloadRow).where(DownloadRow.state.in_(active_states))
    result = await session.execute(stmt)
    rows = list(result.scalars().all())
    recovered_ids: list[str] = []
    now = utcnow()
    for row in rows:
        previous = row.state
        row.state = "PAUSED"
        row.current_speed_bps = 0
        row.active_connections = 0
        row.updated_at = now
        await session.execute(
            update(DownloadSegmentRow)
            .where(
                DownloadSegmentRow.download_id == row.id,
                DownloadSegmentRow.state == "ACTIVE",
            )
            .values(state="PAUSED", updated_at=now)
        )
        await add_event(
            session,
            row.id,
            "paused",
            f"Recovered from interrupted {previous} state after agent restart.",
            {"previous_state": previous},
        )
        recovered_ids.append(row.id)
    return recovered_ids
