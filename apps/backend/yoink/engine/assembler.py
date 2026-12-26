"""Single-pass segment assembler with SHA-256 verification and atomic no-clobber commit."""

from __future__ import annotations

import errno
import hashlib
import os
import secrets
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


@dataclass(frozen=True, slots=True)
class AssemblyResult:
    final_path: Path
    total_bytes: int
    actual_sha256: str
    checksum_verified: bool | None


def _commit_no_clobber_rename(
    staging_path: Path,
    validated_target_dir: Path,
    allowed_download_root: Path,
    safe_name: str,
) -> Path:
    """Atomically link staging_path to the first unused filename (no TOCTOU race)."""
    root_resolved = allowed_download_root.resolve(strict=False)
    rel_dir = validated_target_dir.resolve(strict=False).relative_to(root_resolved)
    stem, ext = _split_filename_ext(safe_name)

    for counter in range(0, 10_000):
        if counter == 0:
            candidate_name = safe_name
        else:
            suffix = f" ({counter})"
            max_stem = 240 - len(suffix.encode("utf-8")) - len(ext.encode("utf-8"))
            candidate_name = f"{_truncate_utf8(stem, max_stem)}{suffix}{ext}"
        candidate = resolve_contained_path(allowed_download_root, *rel_dir.parts, candidate_name)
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


def assemble_segments_sync(
    *,
    segment_paths: Sequence[Path],
    temp_root: Path,
    allowed_download_root: Path,
    target_dir: Path,
    filename: str,
    conflict_policy: Literal["rename", "skip", "overwrite"],
    expected_total_bytes: int | None,
    expected_sha256: str | None,
    chunk_size: int = 65_536,
) -> AssemblyResult:
    """Stream segment .part files into 0o600 staging file, verify size & SHA-256, commit."""
    validated_target_dir = validate_contained_existing_path(allowed_download_root, target_dir)
    validated_target_dir.mkdir(parents=True, exist_ok=True)

    validated_parts: list[Path] = [
        validate_contained_existing_path(temp_root, part) for part in segment_paths
    ]

    # Unique short staging filename inside target_dir guarantees same-filesystem link/replace
    staging_path = validated_target_dir / f".ff-{secrets.token_hex(8)}.yoink.tmp"
    hasher = hashlib.sha256()
    bytes_written = 0

    try:
        out_fd = open_nofollow(staging_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(out_fd, "wb") as out_file:
            for part_path in validated_parts:
                in_fd = open_nofollow(part_path, os.O_RDONLY)
                with os.fdopen(in_fd, "rb") as in_file:
                    while True:
                        chunk = in_file.read(chunk_size)
                        if not chunk:
                            break
                        out_file.write(chunk)
                        hasher.update(chunk)
                        bytes_written += len(chunk)
            out_file.flush()
            os.fsync(out_file.fileno())

        if expected_total_bytes is not None and bytes_written != expected_total_bytes:
            staging_path.unlink(missing_ok=True)
            raise RemoteHttpError(
                f"Assembled byte count mismatch: got {bytes_written}, expected "
                f"{expected_total_bytes}.",
                code="INCOMPLETE_DOWNLOAD",
                retryable=True,
                details={"actual_bytes": bytes_written, "expected_bytes": expected_total_bytes},
            )

        actual_sha256 = hasher.hexdigest().lower()
        checksum_verified: bool | None
        if expected_sha256:
            normalized_expected = expected_sha256.strip().lower()
            if actual_sha256 != normalized_expected:
                staging_path.unlink(missing_ok=True)
                raise ChecksumMismatchError(
                    "Downloaded file SHA-256 checksum does not match expected value.",
                    expected_sha256=normalized_expected,
                    actual_sha256=actual_sha256,
                )
            checksum_verified = True
        else:
            checksum_verified = None

        safe_name = sanitize_filename(filename)
        root_resolved = allowed_download_root.resolve(strict=False)
        rel_dir = validated_target_dir.resolve(strict=False).relative_to(root_resolved)

        if conflict_policy == "rename":
            final_path = _commit_no_clobber_rename(
                staging_path, validated_target_dir, allowed_download_root, safe_name
            )
        elif conflict_policy == "skip":
            candidate = resolve_contained_path(allowed_download_root, *rel_dir.parts, safe_name)
            try:
                os.link(staging_path, candidate)
                staging_path.unlink(missing_ok=True)
                final_path = candidate
            except FileExistsError as exc:
                staging_path.unlink(missing_ok=True)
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
            os.replace(staging_path, candidate)
            final_path = candidate

        return AssemblyResult(
            final_path=final_path,
            total_bytes=bytes_written,
            actual_sha256=actual_sha256,
            checksum_verified=checksum_verified,
        )
    except Exception:
        staging_path.unlink(missing_ok=True)
        raise
