"""WebSocket event hub with coalesced ~250ms progress batching."""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime
from typing import Any

logger = logging.getLogger(__name__)


def build_event_envelope(event_type: str, data: dict[str, Any]) -> dict[str, Any]:
    return {
        "type": event_type,
        "timestamp": datetime.now(UTC).isoformat(),
        "data": data,
    }


class EventBus:
    """In-memory pub/sub broadcasting events to authenticated WebSocket subscribers."""

    def __init__(self, *, coalesce_interval_seconds: float = 0.25) -> None:
        self._coalesce_interval = coalesce_interval_seconds
        self._subscribers: set[asyncio.Queue[dict[str, Any]]] = set()
        self._pending_progress: dict[str, dict[str, Any]] = {}
        self._lock = asyncio.Lock()
        self._flush_task: asyncio.Task[None] | None = None
        self._stop_event = asyncio.Event()

    async def start(self) -> None:
        if self._flush_task is not None and not self._flush_task.done():
            return
        self._stop_event.clear()
        self._flush_task = asyncio.create_task(self._flush_loop())

    async def stop(self) -> None:
        self._stop_event.set()
        if self._flush_task is not None:
            self._flush_task.cancel()
            await asyncio.gather(self._flush_task, return_exceptions=True)
            self._flush_task = None
        async with self._lock:
            self._pending_progress.clear()

    async def subscribe(self, max_queue_size: int = 256) -> asyncio.Queue[dict[str, Any]]:
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=max_queue_size)
        async with self._lock:
            self._subscribers.add(queue)
        return queue

    async def unsubscribe(self, queue: asyncio.Queue[dict[str, Any]]) -> None:
        async with self._lock:
            self._subscribers.discard(queue)

    @property
    def subscriber_count(self) -> int:
        return len(self._subscribers)

    async def publish(self, event_type: str, data: dict[str, Any]) -> None:
        """Broadcast an immediate discrete event to all connected clients."""
        envelope = build_event_envelope(event_type, data)
        async with self._lock:
            subscribers = list(self._subscribers)
        for queue in subscribers:
            if queue.full():
                # Drop oldest message for slow consumer so downloads never stall
                try:
                    queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            try:
                queue.put_nowait(envelope)
            except asyncio.QueueFull:
                logger.debug("Dropped event for saturated WebSocket subscriber queue.")

    async def queue_progress(self, download_id: str, payload: dict[str, Any]) -> None:
        """Coalesce high-frequency progress updates per download ID."""
        async with self._lock:
            self._pending_progress[download_id] = payload

    async def flush_progress(self) -> None:
        """Emit a single download.progress_batch event for all dirty downloads."""
        async with self._lock:
            if not self._pending_progress:
                return
            items = list(self._pending_progress.values())
            self._pending_progress.clear()
        await self.publish("download.progress_batch", {"items": items})

    async def _flush_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                await asyncio.sleep(self._coalesce_interval)
                await self.flush_progress()
            except asyncio.CancelledError:
                break
            except Exception:
                logger.exception("Error while flushing coalesced progress events.")
