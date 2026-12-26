"""Unit tests for ConnectionAutoTuner hill-climbing and rate-limit backoff."""

from __future__ import annotations

from yoink.engine.auto_tuner import ConnectionAutoTuner


def test_auto_tuner_scales_up_then_converges_at_peak() -> None:
    tuner = ConnectionAutoTuner(window_seconds=10.0, min_gain_ratio=0.10)
    mb = 1_048_576

    # First call initializes window
    d0 = tuner.evaluate(
        now=0.0,
        downloaded_bytes=0,
        retry_count=0,
        current_connections=4,
        hit_rate_limit=False,
    )
    assert d0.action == "wait"

    # Baseline 2 MB/s at 4 conn -> scales to 8
    d1 = tuner.evaluate(
        now=10.0,
        downloaded_bytes=20 * mb,
        retry_count=0,
        current_connections=4,
        hit_rate_limit=False,
    )
    assert d1.action == "scale_up"
    assert d1.new_connections == 8

    # 3.5 MB/s at 8 conn (+75%) -> scales to 16
    d2 = tuner.evaluate(
        now=20.0,
        downloaded_bytes=55 * mb,
        retry_count=0,
        current_connections=8,
        hit_rate_limit=False,
    )
    assert d2.action == "scale_up"
    assert d2.new_connections == 16

    # 3.6 MB/s at 16 conn (+2.8% < 10%) -> settles at 8 conn
    d3 = tuner.evaluate(
        now=30.0,
        downloaded_bytes=91 * mb,
        retry_count=0,
        current_connections=16,
        hit_rate_limit=False,
    )
    assert d3.action == "converge"
    assert d3.new_connections == 8
    assert tuner.locked is True


def test_auto_tuner_backs_off_on_rate_limit_and_retry_spikes() -> None:
    tuner = ConnectionAutoTuner(window_seconds=10.0)
    tuner.evaluate(
        now=0.0,
        downloaded_bytes=0,
        retry_count=0,
        current_connections=32,
        hit_rate_limit=False,
    )
    d = tuner.evaluate(
        now=3.0,
        downloaded_bytes=5_000_000,
        retry_count=0,
        current_connections=32,
        hit_rate_limit=True,
    )
    assert d.action == "backoff"
    assert d.new_connections == 24
    assert tuner.locked is True

    tuner2 = ConnectionAutoTuner(window_seconds=10.0)
    tuner2.evaluate(
        now=0.0,
        downloaded_bytes=0,
        retry_count=0,
        current_connections=16,
        hit_rate_limit=False,
    )
    d2 = tuner2.evaluate(
        now=10.0,
        downloaded_bytes=10_000_000,
        retry_count=6,  # >= max(3, 16//3=5)
        current_connections=16,
        hit_rate_limit=False,
    )
    assert d2.action == "backoff"
    assert d2.new_connections == 8
    assert tuner2.locked is True
