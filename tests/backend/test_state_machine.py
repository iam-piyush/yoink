"""Tests for Yoink download state machine transitions."""

from __future__ import annotations

import pytest

from yoink.core.errors import InvalidStateTransitionError
from yoink.engine.state_machine import (
    ALLOWED_TRANSITIONS,
    TERMINAL_STATES,
    DownloadState,
    can_transition,
    validate_transition,
)


def test_valid_lifecycle_paths() -> None:
    assert can_transition(DownloadState.PENDING, DownloadState.QUEUED)
    assert can_transition(DownloadState.QUEUED, DownloadState.PROBING)
    assert can_transition(DownloadState.PROBING, DownloadState.DOWNLOADING)
    assert can_transition(DownloadState.DOWNLOADING, DownloadState.ASSEMBLING)
    assert can_transition(DownloadState.ASSEMBLING, DownloadState.COMPLETED)

    assert can_transition(DownloadState.DOWNLOADING, DownloadState.PAUSING)
    assert can_transition(DownloadState.PAUSING, DownloadState.PAUSED)
    assert can_transition(DownloadState.PAUSED, DownloadState.QUEUED)

    assert can_transition(DownloadState.FAILED, DownloadState.QUEUED)
    assert can_transition(DownloadState.FAILED, DownloadState.CANCELLED)


def test_terminal_states_allow_no_outgoing_transitions() -> None:
    for terminal in TERMINAL_STATES:
        assert ALLOWED_TRANSITIONS[terminal] == frozenset()
        for target in DownloadState:
            assert not can_transition(terminal, target)
            with pytest.raises(InvalidStateTransitionError):
                validate_transition(terminal, target)


def test_illegal_transitions_raise_structured_error() -> None:
    illegal_pairs = [
        (DownloadState.PENDING, DownloadState.DOWNLOADING),
        (DownloadState.PENDING, DownloadState.COMPLETED),
        (DownloadState.QUEUED, DownloadState.COMPLETED),
        (DownloadState.QUEUED, DownloadState.ASSEMBLING),
        (DownloadState.PROBING, DownloadState.COMPLETED),
        (DownloadState.PAUSED, DownloadState.DOWNLOADING),
        (DownloadState.FAILED, DownloadState.COMPLETED),
        (DownloadState.ASSEMBLING, DownloadState.PAUSED),
    ]
    for source, target in illegal_pairs:
        assert not can_transition(source, target)
        with pytest.raises(InvalidStateTransitionError) as exc_info:
            validate_transition(source, target)
        assert exc_info.value.code == "INVALID_STATE_TRANSITION"
        assert exc_info.value.http_status == 409
