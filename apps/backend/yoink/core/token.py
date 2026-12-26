"""CSPRNG local authentication token storage and constant-time comparison."""

from __future__ import annotations

import hmac
import os
import secrets
from pathlib import Path

from yoink.core.errors import PathSafetyError
from yoink.core.paths import chmod_private, open_nofollow

TOKEN_ENTROPY_BYTES = 32  # 256-bit


def generate_token() -> str:
    """Generate a URL-safe 256-bit CSPRNG token."""
    return secrets.token_urlsafe(TOKEN_ENTROPY_BYTES)


def _write_token_atomic(token_path: Path, token: str) -> None:
    token_path.parent.mkdir(parents=True, exist_ok=True)
    chmod_private(token_path.parent, 0o700)
    if token_path.is_symlink():
        raise PathSafetyError("Auth token path must not be a symlink.")

    tmp_path = token_path.parent / f".{token_path.name}.{secrets.token_hex(8)}.tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    fd = open_nofollow(tmp_path, flags, 0o600)
    try:
        if os.name == "posix" and hasattr(os, "fchmod"):
            os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(f"{token}\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, token_path)
        chmod_private(token_path, 0o600)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def load_or_create_token(token_path: Path) -> str:
    """Load existing auth token from disk or generate a new 0o600 token file."""
    if token_path.is_symlink():
        raise PathSafetyError("Auth token path must not be a symlink.")

    if token_path.exists():
        fd = open_nofollow(token_path, os.O_RDONLY)
        with os.fdopen(fd, "r", encoding="utf-8") as handle:
            existing = handle.read().strip()
        if existing and len(existing) >= 16:
            chmod_private(token_path, 0o600)
            return existing

    token = generate_token()
    _write_token_atomic(token_path, token)
    return token


def rotate_token(token_path: Path) -> str:
    """Generate and persist a brand-new auth token."""
    token = generate_token()
    _write_token_atomic(token_path, token)
    return token


def verify_token(provided: str | None, expected: str) -> bool:
    """Verify token in constant time using hmac.compare_digest."""
    if not provided or not expected:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))
