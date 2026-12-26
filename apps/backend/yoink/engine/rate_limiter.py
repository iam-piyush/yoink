"""Async token-bucket rate limiter supporting dynamic runtime speed limits."""

from __future__ import annotations

import asyncio
import time


class TokenBucketRateLimiter:
    """Thread/task-safe async token bucket limiting throughput in bytes per second."""

    def __init__(self, rate_bps: int = 0) -> None:
        self._rate_bps = max(0, int(rate_bps))
        self._capacity = float(max(65_536, self._rate_bps)) if self._rate_bps > 0 else 0.0
        self._tokens = self._capacity
        self._last_refill = time.monotonic()
        self._lock = asyncio.Lock()

    @property
    def rate_bps(self) -> int:
        return self._rate_bps

    def set_rate_bps(self, rate_bps: int) -> None:
        new_rate = max(0, int(rate_bps))
        self._rate_bps = new_rate
        if new_rate > 0:
            # Keep burst cap responsive (~0.5s burst, at least 64 KiB)
            self._capacity = float(max(65_536, min(new_rate, max(65_536, new_rate // 2))))
            self._tokens = min(self._tokens, self._capacity)
            self._last_refill = time.monotonic()
        else:
            self._capacity = 0.0
            self._tokens = 0.0

    async def acquire(self, num_bytes: int) -> None:
        """Wait until tokens for num_bytes are available; returns immediately if unlimited."""
        if num_bytes <= 0 or self._rate_bps <= 0:
            return

        remaining = float(num_bytes)
        while remaining > 0:
            wait_seconds = 0.0
            async with self._lock:
                rate = self._rate_bps
                if rate <= 0:
                    return
                now = time.monotonic()
                elapsed = max(0.0, now - self._last_refill)
                self._last_refill = now
                self._tokens = min(self._capacity, self._tokens + elapsed * rate)

                # Consume at most bucket capacity per iteration so requests > capacity never stall
                chunk = min(remaining, self._capacity)
                if self._tokens >= chunk:
                    self._tokens -= chunk
                    remaining -= chunk
                    if remaining <= 0:
                        return
                else:
                    deficit = chunk - self._tokens
                    wait_seconds = deficit / rate
            await asyncio.sleep(min(wait_seconds, 0.25))


class CompositeRateLimiter:
    """Applies both a global limiter and an optional per-download limiter."""

    def __init__(
        self,
        global_limiter: TokenBucketRateLimiter,
        job_limiter: TokenBucketRateLimiter | None = None,
    ) -> None:
        self._global = global_limiter
        self._job = job_limiter

    async def acquire(self, num_bytes: int) -> None:
        if num_bytes <= 0:
            return
        if self._job is not None and self._job.rate_bps > 0:
            await self._job.acquire(num_bytes)
        if self._global.rate_bps > 0:
            await self._global.acquire(num_bytes)
