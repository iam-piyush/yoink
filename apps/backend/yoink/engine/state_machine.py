"""Strict download state machine enforcing valid lifecycle transitions."""

from __future__ import annotations

from enum import StrEnum

from yoink.core.errors import InvalidStateTransitionError


class DownloadState(StrEnum):
    PENDING = "PENDING"
    QUEUED = "QUEUED"
    PROBING = "PROBING"
    DOWNLOADING = "DOWNLOADING"
    PAUSING = "PAUSING"
    PAUSED = "PAUSED"
    ASSEMBLING = "ASSEMBLING"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"
    CANCELLED = "CANCELLED"


class SegmentState(StrEnum):
    PENDING = "PENDING"
    ACTIVE = "ACTIVE"
    PAUSED = "PAUSED"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"


TERMINAL_STATES: frozenset[DownloadState] = frozenset(
    {DownloadState.COMPLETED, DownloadState.CANCELLED}
)

ACTIVE_STATES: frozenset[DownloadState] = frozenset(
    {
        DownloadState.PROBING,
        DownloadState.DOWNLOADING,
        DownloadState.PAUSING,
        DownloadState.ASSEMBLING,
    }
)

ALLOWED_TRANSITIONS: dict[DownloadState, frozenset[DownloadState]] = {
    DownloadState.PENDING: frozenset({DownloadState.QUEUED, DownloadState.CANCELLED}),
    DownloadState.QUEUED: frozenset(
        {DownloadState.PROBING, DownloadState.PAUSED, DownloadState.CANCELLED}
    ),
    DownloadState.PROBING: frozenset(
        {
            DownloadState.DOWNLOADING,
            DownloadState.PAUSING,
            DownloadState.FAILED,
            DownloadState.CANCELLED,
        }
    ),
    DownloadState.DOWNLOADING: frozenset(
        {
            DownloadState.PAUSING,
            DownloadState.ASSEMBLING,
            DownloadState.FAILED,
            DownloadState.CANCELLED,
        }
    ),
    DownloadState.PAUSING: frozenset(
        {
            DownloadState.PAUSED,
            DownloadState.COMPLETED,
            DownloadState.FAILED,
            DownloadState.CANCELLED,
        }
    ),
    DownloadState.PAUSED: frozenset({DownloadState.QUEUED, DownloadState.CANCELLED}),
    DownloadState.ASSEMBLING: frozenset(
        {DownloadState.COMPLETED, DownloadState.FAILED, DownloadState.CANCELLED}
    ),
    DownloadState.FAILED: frozenset({DownloadState.QUEUED, DownloadState.CANCELLED}),
    DownloadState.COMPLETED: frozenset(),
    DownloadState.CANCELLED: frozenset(),
}


def coerce_state(state: DownloadState | str) -> DownloadState:
    return state if isinstance(state, DownloadState) else DownloadState(state)


def can_transition(current: DownloadState | str, target: DownloadState | str) -> bool:
    cur = coerce_state(current)
    tgt = coerce_state(target)
    return tgt in ALLOWED_TRANSITIONS[cur]


def validate_transition(
    current: DownloadState | str,
    target: DownloadState | str,
) -> DownloadState:
    cur = coerce_state(current)
    tgt = coerce_state(target)
    if tgt not in ALLOWED_TRANSITIONS[cur]:
        raise InvalidStateTransitionError(
            f"Cannot transition download from {cur.value} to {tgt.value}.",
            details={"from_state": cur.value, "to_state": tgt.value},
        )
    return tgt
