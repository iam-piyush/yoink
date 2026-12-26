"""Safe filename sanitization, path containment, symlink checks, and disk utilities."""

from __future__ import annotations

import errno
import os
import re
import shutil
from pathlib import Path
from typing import Literal
from urllib.parse import unquote

from yoink.core.errors import DiskSpaceError, PathSafetyError

WINDOWS_RESERVED_NAMES: frozenset[str] = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)

_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")
_FORBIDDEN_CHARS_RE = re.compile(r'[<>:"|?*]')
_PATH_SPLIT_RE = re.compile(r"[/\\]+")
_MAX_FILENAME_UTF8_BYTES = 200


def _is_shared_system_dir(path: Path) -> bool:
    """Return True for shared/system root dirs that must never be chmodded to 0o700."""
    resolved = path.resolve(strict=False)
    shared = {
        Path("/").resolve(strict=False),
        Path("/tmp").resolve(strict=False),  # noqa: S108
        Path("/var/tmp").resolve(strict=False),  # noqa: S108
        Path.home().resolve(strict=False),
    }
    return resolved in shared


def chmod_private(path: Path, mode: int = 0o600) -> None:
    """Apply restrictive POSIX permissions safely (never follows symlinks or shared roots)."""
    if os.name != "posix":
        return
    if path.is_symlink():
        raise PathSafetyError("Refused to change permissions on a symbolic link.")
    if path.is_dir() and _is_shared_system_dir(path):
        return
    try:
        os.chmod(path, mode)
    except OSError as exc:
        if exc.errno not in (errno.ENOTSUP, errno.EINVAL):
            raise


def _truncate_utf8(text: str, max_bytes: int) -> str:
    if max_bytes <= 0:
        return ""
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    return encoded[:max_bytes].decode("utf-8", errors="ignore")


_COMPOUND_EXTENSIONS: tuple[str, ...] = (
    ".tar.gz",
    ".tar.bz2",
    ".tar.xz",
    ".tar.zst",
)


def _split_filename_ext(name: str) -> tuple[str, str]:
    lower = name.lower()
    for compound in _COMPOUND_EXTENSIONS:
        if lower.endswith(compound) and len(name) > len(compound):
            idx = len(name) - len(compound)
            return name[:idx], name[idx:]
    dot_idx = name.rfind(".")
    if dot_idx > 0:
        return name[:dot_idx], name[dot_idx:]
    return name, ""


def sanitize_filename(raw: str | None, fallback: str = "download") -> str:
    """Sanitize an untrusted filename against traversal, control chars, and reserved names."""
    if not raw:
        return fallback

    # Decode percent-encoded traversal sequences repeatedly (bounded) before stripping separators
    candidate = raw
    for _ in range(2):
        decoded = unquote(candidate)
        if decoded == candidate:
            break
        candidate = decoded

    candidate = _CONTROL_CHARS_RE.sub("", candidate).strip()
    if not candidate:
        return fallback

    # Take only the final path component across both POSIX and Windows separators
    segments = [seg.strip() for seg in _PATH_SPLIT_RE.split(candidate) if seg.strip()]
    if not segments:
        return fallback
    name = segments[-1]

    # Reject relative directory segments
    if name in (".", ".."):
        return fallback

    name = _FORBIDDEN_CHARS_RE.sub("_", name)
    name = name.replace("..", "_")
    # Strip trailing dots and spaces (invalid on Windows) and leading whitespace
    name = name.strip().rstrip(". ")
    if not name or name in (".", ".."):
        return fallback

    # Split stem and extension safely (preserving compound archive extensions like .tar.gz)
    stem, ext = _split_filename_ext(name)

    # Prefix Windows reserved device names (case-insensitive, checked before first dot)
    first_part = stem.split(".", 1)[0].upper()
    if first_part in WINDOWS_RESERVED_NAMES:
        stem = f"_{stem}"

    # Enforce UTF-8 byte budget while preserving extension
    ext_bytes = ext.encode("utf-8")
    if len(ext_bytes) > 32:
        ext = _truncate_utf8(ext, 32)
        ext_bytes = ext.encode("utf-8")
    max_stem_bytes = _MAX_FILENAME_UTF8_BYTES - len(ext_bytes)
    stem = _truncate_utf8(stem, max_stem_bytes).rstrip(". ")
    if not stem:
        stem = fallback

    result = f"{stem}{ext}"
    if "/" in result or "\\" in result or "\x00" in result or result in (".", ".."):
        return fallback
    return result


def ensure_no_symlink_components(base_dir: Path, candidate: Path) -> None:
    """Verify no path component strictly inside base_dir is a symlink."""
    base_resolved = base_dir.resolve(strict=False)
    try:
        rel = candidate.relative_to(base_dir)
    except ValueError:
        try:
            rel = candidate.relative_to(base_resolved)
        except ValueError as exc:
            raise PathSafetyError("Path escapes allowed root directory.") from exc

    current = base_resolved
    for part in rel.parts:
        if part in ("", "."):
            continue
        if part == "..":
            raise PathSafetyError("Path traversal segment rejected.")
        current = current / part
        if current.is_symlink():
            raise PathSafetyError("Symlink path component rejected.")


def resolve_contained_path(
    base_dir: Path,
    *parts: str,
    reject_existing_symlink: bool = True,
) -> Path:
    """Join parts under base_dir and guarantee containment with no symlink escape."""
    base_resolved = base_dir.resolve(strict=False)
    candidate = base_resolved
    for part in parts:
        if not part or "\x00" in part:
            raise PathSafetyError("Invalid empty or null path component.")
        rel_part = Path(part)
        if rel_part.is_absolute():
            raise PathSafetyError("Absolute path component rejected.")
        if ".." in rel_part.parts:
            raise PathSafetyError("Path traversal component rejected.")
        candidate = candidate / rel_part

    if reject_existing_symlink:
        ensure_no_symlink_components(base_resolved, candidate)

    resolved = candidate.resolve(strict=False)
    if not resolved.is_relative_to(base_resolved):
        raise PathSafetyError("Resolved path escapes allowed directory.")
    return resolved


def validate_contained_existing_path(base_dir: Path, candidate: Path) -> Path:
    """Validate candidate resides strictly inside base_dir with NO symlink anywhere inside."""
    base_resolved = base_dir.resolve(strict=False)
    if candidate.is_symlink():
        raise PathSafetyError("Symlink target rejected for security reasons.")

    # Never resolve candidate before computing relative path (blocks external symlinks looping in)
    rel: Path | None = None
    for anchor in (base_resolved, base_dir):
        try:
            rel = candidate.relative_to(anchor)
            break
        except ValueError:
            continue
    if rel is None:
        raise PathSafetyError("Path escapes allowed download directory.")

    current = base_resolved
    for part in rel.parts:
        if part in ("", "."):
            continue
        if part == "..":
            raise PathSafetyError("Path traversal segment rejected.")
        current = current / part
        if current.is_symlink():
            raise PathSafetyError("Symlink target rejected for security reasons.")

    resolved = current.resolve(strict=False)
    if not resolved.is_relative_to(base_resolved):
        raise PathSafetyError("Resolved path escapes allowed download directory.")
    return resolved


def open_nofollow(path: Path, flags: int, mode: int = 0o600) -> int:
    """Open a file descriptor refusing to follow symlinks where supported by the OS."""
    nofollow_flag = getattr(os, "O_NOFOLLOW", 0)
    cloexec_flag = getattr(os, "O_CLOEXEC", 0)
    try:
        return os.open(path, flags | nofollow_flag | cloexec_flag, mode)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise PathSafetyError("Refused to follow symbolic link.") from exc
        raise


def resolve_file_conflict(
    target_dir: Path,
    filename: str,
    policy: Literal["rename", "skip", "overwrite"],
    *,
    allowed_root: Path | None = None,
) -> tuple[Path, bool]:
    """Apply conflict policy (rename/skip/overwrite) safely inside target_dir.

    Returns (resolved_path, should_skip).
    """
    safe_name = sanitize_filename(filename)
    root = allowed_root if allowed_root is not None else target_dir
    root_resolved = root.resolve(strict=False)
    try:
        rel_dir = target_dir.resolve(strict=False).relative_to(root_resolved)
    except ValueError as exc:
        raise PathSafetyError("Target directory escapes allowed download root.") from exc
    base_path = resolve_contained_path(root, *rel_dir.parts, safe_name)

    if not base_path.exists() and not base_path.is_symlink():
        return base_path, False

    if base_path.is_symlink():
        raise PathSafetyError("Destination path is a symlink and cannot be written.")
    if base_path.is_dir():
        if policy == "skip":
            return base_path, True
        if policy == "overwrite":
            raise PathSafetyError("Destination path is a directory and cannot be overwritten.")

    if policy == "skip":
        return base_path, True

    if policy == "overwrite":
        return base_path, False

    # Default: rename -> "name (1).ext" (preserving compound archive extensions like .tar.gz)
    stem, ext = _split_filename_ext(safe_name)

    for counter in range(1, 10_000):
        suffix = f" ({counter})"
        max_stem = 240 - len(suffix.encode("utf-8")) - len(ext.encode("utf-8"))
        candidate_name = f"{_truncate_utf8(stem, max_stem)}{suffix}{ext}"
        candidate = resolve_contained_path(root, *rel_dir.parts, candidate_name)
        if not candidate.exists() and not candidate.is_symlink():
            return candidate, False

    raise PathSafetyError("Unable to find non-conflicting filename after 9999 attempts.")


def check_disk_space(directory: Path, required_bytes: int, min_free_bytes: int) -> None:
    """Ensure target filesystem has enough free space for required_bytes + reserve."""
    probe = directory.resolve(strict=False)
    while not probe.exists() and probe != probe.parent:
        probe = probe.parent
    usage = shutil.disk_usage(probe)
    needed = max(0, required_bytes) + max(0, min_free_bytes)
    if usage.free < needed:
        raise DiskSpaceError(
            f"Insufficient disk space: {usage.free} bytes free, need {needed} bytes.",
            details={"free_bytes": usage.free, "required_bytes": needed},
        )
