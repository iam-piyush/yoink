"""Tests for zero-copy direct-offset os.pwrite() storage writer and instant O(1) commit."""

from __future__ import annotations

import hashlib
import os
import stat
from pathlib import Path

import pytest

from yoink.core.errors import (
    ChecksumMismatchError,
    FileSkippedError,
    PathSafetyError,
    RemoteHttpError,
)
from yoink.engine.base import SegmentStateSnapshot
from yoink.engine.direct_writer import (
    DIRECT_TEMP_MARKER,
    DirectFileWriter,
    direct_staging_path,
    finalize_direct_file_sync,
    verify_contiguous_coverage,
)


def test_direct_writer_disjoint_pwrite_and_instant_commit(tmp_path: Path) -> None:
    root = tmp_path / "downloads"
    target_dir = root / "Videos"
    target_dir.mkdir(parents=True)

    payload = (b"YOINK-50GB-ENGINE-" * 250_000)[: 4 * 1024 * 1024]  # 4 MiB
    total = len(payload)
    expected_sha = hashlib.sha256(payload).hexdigest()

    stage = direct_staging_path(root, target_dir, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
    segs = [
        SegmentStateSnapshot(0, 0, total // 4 - 1, 0, "ACTIVE", DIRECT_TEMP_MARKER),
        SegmentStateSnapshot(1, total // 4, total // 2 - 1, 0, "ACTIVE", DIRECT_TEMP_MARKER),
        SegmentStateSnapshot(2, total // 2, 3 * total // 4 - 1, 0, "ACTIVE", DIRECT_TEMP_MARKER),
        SegmentStateSnapshot(3, 3 * total // 4, total - 1, 0, "ACTIVE", DIRECT_TEMP_MARKER),
    ]

    # Write segments OUT OF ORDER to prove positional pwrite safety
    with DirectFileWriter(stage, total, truncate_fresh=True) as writer:
        if os.name == "posix":
            assert stat.S_IMODE(stage.stat().st_mode) == 0o600
        for seg in (segs[3], segs[1], segs[2], segs[0]):
            assert seg.end_byte is not None
            chunk = payload[seg.start_byte : seg.end_byte + 1]
            mid = len(chunk) // 2
            writer.write_at(seg.start_byte, chunk[:mid])
            writer.write_at(seg.start_byte + mid, chunk[mid:])
            seg.downloaded_bytes = len(chunk)
            seg.state = "COMPLETED"

    # Without expected_sha256 -> instant O(1) commit without full-file hash pass
    commit = finalize_direct_file_sync(
        staging_path=stage,
        allowed_download_root=root,
        target_dir=target_dir,
        filename="huge.mkv",
        conflict_policy="rename",
        total_bytes=total,
        segments=segs,
        expected_sha256=None,
    )
    assert commit.final_path.name == "huge.mkv"
    assert not stage.exists()
    assert commit.actual_sha256 is None
    assert commit.checksum_verified is None
    assert commit.final_path.read_bytes() == payload

    # With matching expected_sha256 + conflict_policy="rename" -> "huge (1).mkv"
    stage2 = direct_staging_path(root, target_dir, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
    with DirectFileWriter(stage2, total, truncate_fresh=True) as writer:
        writer.write_at(0, payload)
    commit2 = finalize_direct_file_sync(
        staging_path=stage2,
        allowed_download_root=root,
        target_dir=target_dir,
        filename="huge.mkv",
        conflict_policy="rename",
        total_bytes=total,
        segments=segs,
        expected_sha256=expected_sha,
    )
    assert commit2.final_path.name == "huge (1).mkv"
    assert commit2.actual_sha256 == expected_sha
    assert commit2.checksum_verified is True

    # With conflict_policy="skip" -> raises FileSkippedError without clobbering
    stage3 = direct_staging_path(root, target_dir, "cccccccc-cccc-4ccc-8ccc-cccccccccccc")
    with DirectFileWriter(stage3, total, truncate_fresh=True) as writer:
        writer.write_at(0, b"X" * total)
    with pytest.raises(FileSkippedError):
        finalize_direct_file_sync(
            staging_path=stage3,
            allowed_download_root=root,
            target_dir=target_dir,
            filename="huge.mkv",
            conflict_policy="skip",
            total_bytes=total,
            segments=segs,
            expected_sha256=None,
        )
    assert commit.final_path.read_bytes() == payload
    assert not stage3.exists()


def test_direct_writer_guards_bounds_gaps_and_checksum_mismatch(tmp_path: Path) -> None:
    root = tmp_path / "downloads"
    target_dir = root / "Other"
    target_dir.mkdir(parents=True)
    stage = direct_staging_path(root, target_dir, "dddddddd-dddd-4ddd-8ddd-dddddddddddd")

    with DirectFileWriter(stage, 1024, truncate_fresh=True) as writer:
        with pytest.raises(PathSafetyError):
            writer.write_at(1000, b"A" * 50)
        with pytest.raises(PathSafetyError):
            writer.write_at(-1, b"A")
        writer.write_at(0, b"B" * 1024)

    # Gap rejected
    gapped = [
        SegmentStateSnapshot(0, 0, 499, 500, "COMPLETED", DIRECT_TEMP_MARKER),
        SegmentStateSnapshot(1, 501, 1023, 523, "COMPLETED", DIRECT_TEMP_MARKER),
    ]
    with pytest.raises(RemoteHttpError):
        verify_contiguous_coverage(gapped, 1024)

    # Wrong SHA-256 rejected
    full = [SegmentStateSnapshot(0, 0, 1023, 1024, "COMPLETED", DIRECT_TEMP_MARKER)]
    with pytest.raises(ChecksumMismatchError):
        finalize_direct_file_sync(
            staging_path=stage,
            allowed_download_root=root,
            target_dir=target_dir,
            filename="bad.bin",
            conflict_policy="rename",
            total_bytes=1024,
            segments=full,
            expected_sha256="0" * 64,
        )
