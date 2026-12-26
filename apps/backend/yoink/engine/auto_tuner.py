"""Hill-climbing connection auto-tuner driven strictly by real measured throughput."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

AUTO_TUNE_LADDER: tuple[int, ...] = (4, 8, 16, 24, 32, 48, 64)

TuneAction = Literal["wait", "scale_up", "converge", "backoff"]


@dataclass(frozen=True, slots=True)
class TuneDecision:
    action: TuneAction
    new_connections: int
    window_bps: int
    best_bps: int
    reason: str = ""


class ConnectionAutoTuner:
    """Safely steps connections up the ladder while real measured throughput improves.

    Backs off immediately on HTTP 429/503 rate-limit signals or retry spikes, and locks at
    the best measured rung once scaling yields less than ``min_gain_ratio`` speedup.
    """

    def __init__(
        self,
        *,
        window_seconds: float = 10.0,
        min_gain_ratio: float = 0.10,
        ladder: tuple[int, ...] = AUTO_TUNE_LADDER,
    ) -> None:
        self.window_seconds = window_seconds
        self.min_gain_ratio = min_gain_ratio
        self.ladder = ladder
        self.locked = False
        self.best_bps = 0
        self.best_connections = ladder[0]
        self._window_start_time: float | None = None
        self._window_start_bytes = 0
        self._window_start_retries = 0

    def reset_window(self, now: float, downloaded_bytes: int, retry_count: int) -> None:
        self._window_start_time = now
        self._window_start_bytes = downloaded_bytes
        self._window_start_retries = retry_count
        self.locked = False

    def _next_rung(self, current: int) -> int | None:
        for rung in self.ladder:
            if rung > current:
                return rung
        return None

    def _prev_rung(self, current: int) -> int:
        prev = self.ladder[0]
        for rung in self.ladder:
            if rung >= current:
                return prev
            prev = rung
        return prev

    def evaluate(
        self,
        *,
        now: float,
        downloaded_bytes: int,
        retry_count: int,
        current_connections: int,
        hit_rate_limit: bool,
    ) -> TuneDecision:
        if self.locked:
            return TuneDecision("wait", current_connections, 0, self.best_bps)

        if self._window_start_time is None:
            self._window_start_time = now
            self._window_start_bytes = downloaded_bytes
            self._window_start_retries = retry_count
            return TuneDecision("wait", current_connections, 0, self.best_bps)

        if hit_rate_limit:
            target = self._prev_rung(current_connections)
            self.locked = True
            return TuneDecision(
                action="backoff",
                new_connections=target,
                window_bps=0,
                best_bps=self.best_bps,
                reason=f"Auto-tune backed off to {target} conn after server 429/503 rate limit.",
            )

        elapsed = now - self._window_start_time
        if elapsed < self.window_seconds:
            return TuneDecision("wait", current_connections, 0, self.best_bps)

        delta_bytes = max(0, downloaded_bytes - self._window_start_bytes)
        delta_retries = max(0, retry_count - self._window_start_retries)
        window_bps = int(delta_bytes / elapsed) if elapsed > 0 else 0

        # Reset window for next evaluation if continuing
        self._window_start_time = now
        self._window_start_bytes = downloaded_bytes
        self._window_start_retries = retry_count

        retry_threshold = max(3, current_connections // 3)
        if delta_retries >= retry_threshold:
            target = self._prev_rung(current_connections)
            self.locked = True
            return TuneDecision(
                action="backoff",
                new_connections=target,
                window_bps=window_bps,
                best_bps=self.best_bps,
                reason=(
                    f"Auto-tune backed off {current_connections} -> {target} conn "
                    f"({delta_retries} retries in {elapsed:.0f}s)."
                ),
            )

        if self.best_bps == 0:
            if window_bps <= 0:
                return TuneDecision("wait", current_connections, 0, 0)
            self.best_bps = window_bps
            self.best_connections = current_connections
            nxt = self._next_rung(current_connections)
            if nxt is None:
                self.locked = True
                return TuneDecision(
                    action="converge",
                    new_connections=current_connections,
                    window_bps=window_bps,
                    best_bps=self.best_bps,
                    reason=(
                        f"Auto-tune at max rung {current_connections} conn "
                        f"({window_bps / 1_048_576:.2f} MB/s)."
                    ),
                )
            return TuneDecision(
                action="scale_up",
                new_connections=nxt,
                window_bps=window_bps,
                best_bps=self.best_bps,
                reason=(
                    f"Auto-tune baseline {window_bps / 1_048_576:.2f} MB/s at "
                    f"{current_connections} conn; probing {nxt} conn."
                ),
            )

        gain_ratio = (window_bps - self.best_bps) / max(1, self.best_bps)
        if gain_ratio >= self.min_gain_ratio:
            self.best_bps = window_bps
            self.best_connections = current_connections
            nxt = self._next_rung(current_connections)
            if nxt is None:
                self.locked = True
                return TuneDecision(
                    action="converge",
                    new_connections=current_connections,
                    window_bps=window_bps,
                    best_bps=self.best_bps,
                    reason=(
                        f"Auto-tune reached max {current_connections} conn "
                        f"({window_bps / 1_048_576:.2f} MB/s)."
                    ),
                )
            return TuneDecision(
                action="scale_up",
                new_connections=nxt,
                window_bps=window_bps,
                best_bps=self.best_bps,
                reason=(
                    f"Auto-tune scaled {current_connections} -> {nxt} conn "
                    f"({window_bps / 1_048_576:.2f} MB/s, +{gain_ratio * 100:.0f}%)."
                ),
            )

        # Speed plateaued or dropped -> settle at the best measured rung
        self.locked = True
        return TuneDecision(
            action="converge",
            new_connections=self.best_connections,
            window_bps=window_bps,
            best_bps=self.best_bps,
            reason=(
                f"Auto-tune settled at {self.best_connections} conn "
                f"(peak {self.best_bps / 1_048_576:.2f} MB/s; "
                f"{current_connections} conn measured {window_bps / 1_048_576:.2f} MB/s)."
            ),
        )
