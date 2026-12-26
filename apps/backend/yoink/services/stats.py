"""Real SQLite-backed download statistics and disk usage aggregation."""

from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from yoink.db.models import DownloadRow
from yoink.db.repositories import get_recent_speed_samples


async def compute_statistics(
    session: AsyncSession,
    *,
    download_dir: Path,
    current_aggregate_speed_bps: int,
    active_count: int,
    sample_limit: int = 120,
) -> dict[str, Any]:
    """Compute aggregate counts, bytes, categories, disk usage, and speed history."""
    state_rows = await session.execute(
        select(DownloadRow.state, func.count(DownloadRow.id)).group_by(DownloadRow.state)
    )
    counts_by_state = {str(state): int(count) for state, count in state_rows.all()}

    total_downloads = sum(counts_by_state.values())
    completed_bytes_res = await session.execute(
        select(func.coalesce(func.sum(DownloadRow.downloaded_bytes), 0)).where(
            DownloadRow.state == "COMPLETED"
        )
    )
    total_completed_bytes = int(completed_bytes_res.scalar_one())

    all_bytes_res = await session.execute(
        select(func.coalesce(func.sum(DownloadRow.downloaded_bytes), 0))
    )
    total_downloaded_bytes = int(all_bytes_res.scalar_one())

    avg_speed_res = await session.execute(
        select(func.coalesce(func.avg(DownloadRow.avg_speed_bps), 0)).where(
            DownloadRow.state == "COMPLETED", DownloadRow.avg_speed_bps > 0
        )
    )
    average_completed_speed_bps = int(avg_speed_res.scalar_one() or 0)

    cat_rows = await session.execute(
        select(
            DownloadRow.category,
            func.count(DownloadRow.id),
            func.coalesce(func.sum(DownloadRow.downloaded_bytes), 0),
        ).group_by(DownloadRow.category)
    )
    categories = [
        {
            "category": str(category),
            "count": int(count),
            "total_bytes": int(total_bytes),
        }
        for category, count, total_bytes in cat_rows.all()
    ]

    probe_dir = download_dir.resolve(strict=False)
    while not probe_dir.exists() and probe_dir != probe_dir.parent:
        probe_dir = probe_dir.parent
    usage = shutil.disk_usage(probe_dir)

    samples = await get_recent_speed_samples(session, limit=sample_limit)
    speed_history = [
        {
            "recorded_at": sample.recorded_at.isoformat(),
            "aggregate_speed_bps": sample.aggregate_speed_bps,
            "active_count": sample.active_count,
        }
        for sample in samples
    ]

    return {
        "total_downloads": total_downloads,
        "counts_by_state": counts_by_state,
        "active_downloads": active_count,
        "current_speed_bps": current_aggregate_speed_bps,
        "average_completed_speed_bps": average_completed_speed_bps,
        "total_completed_bytes": total_completed_bytes,
        "total_downloaded_bytes": total_downloaded_bytes,
        "categories": categories,
        "disk": {
            "total_bytes": usage.total,
            "used_bytes": usage.used,
            "free_bytes": usage.free,
        },
        "speed_history": speed_history,
    }
