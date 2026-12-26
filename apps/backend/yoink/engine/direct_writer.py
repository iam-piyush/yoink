"""Single-file direct-offset storage writer using os.pwrite() for huge downloads.

Eliminates the end-of-download `.part` concatenation copy (instant O(1) atomic commit when no
expected SHA-256 is supplied) and halves peak disk space required (1x instead of 2x).
"""

from __future__ import annotations

import errno
import hashlib
import os
import threading
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from yoink.core.errors import (
    ChecksumMismatchError,
    FileSkippedError,
    PathSafetyError,
    RemoteHttpError,
)
from yoink.core.paths import (
    _split_filename_ext,
    _truncate_utf8,
    open_nofollow,
    resolve_contained_path,
    sanitize_filename,
    validate_contained_existing_path,
)
from yoink.engine.base import SegmentStateSnapshot

DIRECT_TEMP_MARKER = "payload.direct"
_HASH_CHUNK_SIZE = 4 * 1024 * 1024  # 4 MiB sequential streaming hash pass


def direct_staging_filename(download_id: str) -> str:
    """Deterministic hidden staging filename inside target_dir for crash-safe resume/cleanup."""
    short = "".join(ch for ch in download_id if ch.isalnum())[:32] or "job"
    return f".ff-{short}.direct.part"


def direct_staging_path(allowed_download_root: Path, target_dir: Path, download_id: str) -> Path:
    """Return strictly contained path for a job's direct-offset staging file."""
    validated_dir = validate_contained_existing_path(allowed_download_root, target_dir)
    root_resolved = allowed_download_root.resolve(strict=False)
    rel_dir = validated_dir.resolve(strict=False).relative_to(root_resolved)
    return resolve_contained_path(
        allowed_download_root,
        *rel_dir.parts,
        direct_staging_filename(download_id),
        reject_existing_symlink=True,
    )


def verify_contiguous_coverage(
    segments: Sequence[SegmentStateSnapshot],
    total_bytes: int,
) -> None:
    """Verify segments form an exact, gap-free, overlap-free partition of [0, total_bytes - 1]."""
    if total_bytes == 0:
        return
    ordered = sorted(segments, key=lambda s: s.start_byte)
    cursor = 0
    for seg in ordered:
        if seg.end_byte is None:
            raise RemoteHttpError(
                "Direct-offset download missing segment end byte.",
                code="INCOMPLETE_DOWNLOAD",
                retryable=True,
            )
        expected_len = seg.end_byte - seg.start_byte + 1
        if seg.start_byte != cursor or seg.downloaded_bytes != expected_len:
            raise RemoteHttpError(
                f"Incomplete or non-contiguous segment coverage at byte {cursor} "
                f"(seg #{seg.segment_index}: {seg.start_byte}-{seg.end_byte}, "
                f"got {seg.downloaded_bytes}/{expected_len}).",
                code="INCOMPLETE_DOWNLOAD",
                retryable=True,
            )
        cursor = seg.end_byte + 1
    if cursor != total_bytes:
        raise RemoteHttpError(
            f"Direct-offset byte coverage ended at {cursor}, expected {total_bytes}.",
            code="INCOMPLETE_DOWNLOAD",
            retryable=True,
        )


@dataclass(frozen=True, slots=True)
class DirectCommitResult:
    final_path: Path
    total_bytes: int
    actual_sha256: str | None
    checksum_verified: bool | None


class DirectFileWriter:
    """Thread-safe direct-offset writer backed by one sparse/preallocated file descriptor."""

    def __init__(self, path: Path, total_bytes: int, *, truncate_fresh: bool) -> None:
        self.path = path
        self.total_bytes = total_bytes
        self._lock = threading.Lock()
        self._closed = False
        path.parent.mkdir(parents=True, exist_ok=True)
        flags = os.O_RDWR | os.O_CREAT | (os.O_TRUNC if truncate_fresh else 0)
        self._fd = open_nofollow(path, flags, 0o600)
        try:
            current_size = os.fstat(self._fd).st_size
            if truncate_fresh or current_size < total_bytes:
                os.ftruncate(self._fd, total_bytes)
        except Exception:
            os.close(self._fd)
            self._closed = True
            raise

    def write_at(self, offset: int, data: bytes | bytearray | memoryview) -> None:
        """Write exact bytes at offset without mutating a shared file seek cursor."""
        if not data:
            return
        view = memoryview(data)
        if offset < 0 or offset + len(view) > self.total_bytes:
            raise PathSafetyError(
                f"Direct write out of bounds: offset={offset}, len={len(view)}, "
                f"total={self.total_bytes}."
            )
        if self._closed:
            raise OSError(errno.EBADF, "DirectFileWriter is closed.")

        if hasattr(os, "pwrite"):
            written_total = 0
            while written_total < len(view):
                n = os.pwrite(self._fd, view[written_total:], offset + written_total)
                if n <= 0:
                    raise OSError(errno.EIO, "Short pwrite returned 0 bytes.")
                written_total += n
            return

        # Windows fallback: serialize lseek + write on the single descriptor
        with self._lock:
            os.lseek(self._fd, offset, os.SEEK_SET)
            written_total = 0
            while written_total < len(view):
                n = os.write(self._fd, view[written_total:])
                if n <= 0:
                    raise OSError(errno.EIO, "Short write returned 0 bytes.")
                written_total += n

    def fsync(self) -> None:
        if not self._closed:
            os.fsync(self._fd)

    def close(self) -> None:
        if not self._closed:
            try:
                os.fsync(self._fd)
            except OSError:
                pass
            os.close(self._fd)
            self._closed = True

    def __enter__(self) -> DirectFileWriter:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()


def _commit_no_clobber_link(
    staging_path: Path,
    allowed_download_root: Path,
    rel_dir_parts: tuple[str, ...],
    safe_name: str,
) -> Path:
    stem, ext = _split_filename_ext(safe_name)
    for counter in range(0, 10_000):
        if counter == 0:
            candidate_name = safe_name
        else:
            suffix = f" ({counter})"
            max_stem = 240 - len(suffix.encode("utf-8")) - len(ext.encode("utf-8"))
            candidate_name = f"{_truncate_utf8(stem, max_stem)}{suffix}{ext}"
        candidate = resolve_contained_path(allowed_download_root, *rel_dir_parts, candidate_name)
        try:
            os.link(staging_path, candidate)
            staging_path.unlink(missing_ok=True)
            return candidate
        except FileExistsError:
            continue
        except OSError as exc:
            if exc.errno == errno.EEXIST:
                continue
            raise
    raise PathSafetyError("Unable to find non-conflicting filename after 9999 attempts.")


def finalize_direct_file_sync(
    *,
    staging_path: Path,
    allowed_download_root: Path,
    target_dir: Path,
    filename: str,
    conflict_policy: Literal["rename", "skip", "overwrite"],
    total_bytes: int,
    segments: Sequence[SegmentStateSnapshot],
    expected_sha256: str | None,
) -> DirectCommitResult:
    """Verify exact range coverage, optionally check SHA-256, and atomically commit in O(1)."""
    validated_target_dir = validate_contained_existing_path(allowed_download_root, target_dir)
    validated_staging = validate_contained_existing_path(allowed_download_root, staging_path)

    verify_contiguous_coverage(segments, total_bytes)
    actual_size = validated_staging.stat().st_size
    if actual_size != total_bytes:
        raise RemoteHttpError(
            f"Direct staging file size mismatch: got {actual_size}, expected {total_bytes}.",
            code="INCOMPLETE_DOWNLOAD",
            retryable=True,
        )

    actual_sha256: str | None = None
    checksum_verified: bool | None = None
    if expected_sha256:
        hasher = hashlib.sha256()
        in_fd = open_nofollow(validated_staging, os.O_RDONLY)
        with os.fdopen(in_fd, "rb") as in_file:
            while True:
                chunk = in_file.read(_HASH_CHUNK_SIZE)
                if not chunk:
                    break
                hasher.update(chunk)
        actual_sha256 = hasher.hexdigest().lower()
        normalized_expected = expected_sha256.strip().lower()
        if actual_sha256 != normalized_expected:
            raise ChecksumMismatchError(
                "Downloaded file SHA-256 checksum does not match expected value.",
                expected_sha256=normalized_expected,
                actual_sha256=actual_sha256,
            )
        checksum_verified = True

    safe_name = sanitize_filename(filename)
    root_resolved = allowed_download_root.resolve(strict=False)
    rel_dir = validated_target_dir.resolve(strict=False).relative_to(root_resolved)

    if conflict_policy == "rename":
        final_path = _commit_no_clobber_link(
            validated_staging, allowed_download_root, rel_dir.parts, safe_name
        )
    elif conflict_policy == "skip":
        candidate = resolve_contained_path(allowed_download_root, *rel_dir.parts, safe_name)
        try:
            os.link(validated_staging, candidate)
            validated_staging.unlink(missing_ok=True)
            final_path = candidate
        except FileExistsError as exc:
            validated_staging.unlink(missing_ok=True)
            raise FileSkippedError(
                f"File '{candidate.name}' already exists and conflict policy is 'skip'.",
                details={"existing_filename": candidate.name},
            ) from exc
    else:  # overwrite
        candidate = resolve_contained_path(allowed_download_root, *rel_dir.parts, safe_name)
        if candidate.is_symlink():
            raise PathSafetyError("Destination path is a symlink and cannot be written.")
        if candidate.exists() and not candidate.is_file():
            raise PathSafetyError("Destination path is not a regular file.")
        os.replace(validated_staging, candidate)
        final_path = candidate

    return DirectCommitResult(
        final_path=final_path,
        total_bytes=total_bytes,
        actual_sha256=actual_sha256,
        checksum_verified=checksum_verified,
    )
