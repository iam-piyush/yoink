"""Secret-free environment, permission, native-manifest, and subsystem diagnostics."""

from __future__ import annotations

import json
import os
import platform
import shutil
import stat
import sys
from pathlib import Path
from typing import Any

from yoink import __version__
from yoink.core.config import AppSettings
from yoink.db.database import Database

NATIVE_MANIFEST_NAME = "com.yoink.native_host.json"


def _lstat_info(path: Path) -> tuple[bool, bool, str | None]:
    """Return (exists, is_symlink, mode_octal) using lstat without following symlinks."""
    try:
        st = os.lstat(path)
    except OSError:
        return False, False, None
    is_sym = stat.S_ISLNK(st.st_mode)
    mode = oct(stat.S_IMODE(st.st_mode)) if os.name == "posix" and not is_sym else None
    return True, is_sym, mode


def _dir_info(path: Path) -> dict[str, Any]:
    exists, is_sym, mode = _lstat_info(path)
    writable = os.access(path, os.W_OK) if (exists and not is_sym) else False
    free_bytes: int | None = None
    probe = path.resolve(strict=False)
    while not probe.exists() and probe != probe.parent:
        probe = probe.parent
    try:
        free_bytes = shutil.disk_usage(probe).free
    except OSError:
        free_bytes = None
    return {
        "path_configured": True,
        "exists": exists,
        "is_symlink": is_sym,
        "writable": writable,
        "mode": mode,
        "free_bytes": free_bytes,
    }


def _candidate_manifest_paths() -> list[tuple[str, Path]]:
    home = Path.home()
    if sys.platform == "darwin":
        base = home / "Library" / "Application Support"
        return [
            ("chrome", base / "Google" / "Chrome" / "NativeMessagingHosts" / NATIVE_MANIFEST_NAME),
            ("chromium", base / "Chromium" / "NativeMessagingHosts" / NATIVE_MANIFEST_NAME),
            (
                "brave",
                base
                / "BraveSoftware"
                / "Brave-Browser"
                / "NativeMessagingHosts"
                / NATIVE_MANIFEST_NAME,
            ),
            ("edge", base / "Microsoft Edge" / "NativeMessagingHosts" / NATIVE_MANIFEST_NAME),
        ]
    if sys.platform.startswith("linux"):
        cfg = home / ".config"
        return [
            ("chrome", cfg / "google-chrome" / "NativeMessagingHosts" / NATIVE_MANIFEST_NAME),
            ("chromium", cfg / "chromium" / "NativeMessagingHosts" / NATIVE_MANIFEST_NAME),
            (
                "brave",
                cfg
                / "BraveSoftware"
                / "Brave-Browser"
                / "NativeMessagingHosts"
                / NATIVE_MANIFEST_NAME,
            ),
            ("edge", cfg / "microsoft-edge" / "NativeMessagingHosts" / NATIVE_MANIFEST_NAME),
        ]
    if sys.platform == "win32":
        local_app = Path(os.environ.get("LOCALAPPDATA", home / "AppData" / "Local"))
        return [
            (
                "chrome",
                local_app / "Yoink" / "NativeMessagingHosts" / NATIVE_MANIFEST_NAME,
            )
        ]
    return []


def inspect_native_manifests(
    candidates: list[tuple[str, Path]] | None = None,
) -> list[dict[str, Any]]:
    """Inspect native messaging host manifests without exposing file paths or contents."""
    results: list[dict[str, Any]] = []
    for browser, path in candidates if candidates is not None else _candidate_manifest_paths():
        exists, is_sym, _ = _lstat_info(path)
        valid = False
        origin_count = 0
        if exists and not is_sym:
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if (
                    isinstance(data, dict)
                    and data.get("name") == "com.yoink.native_host"
                    and data.get("type") == "stdio"
                    and isinstance(data.get("path"), str)
                    and isinstance(data.get("allowed_origins"), list)
                ):
                    origins = [
                        o
                        for o in data["allowed_origins"]
                        if isinstance(o, str) and o.startswith("chrome-extension://")
                    ]
                    origin_count = len(origins)
                    valid = origin_count > 0
            except (OSError, json.JSONDecodeError, UnicodeDecodeError):
                valid = False
        results.append(
            {
                "browser": browser,
                "exists": exists,
                "valid": valid,
                "origin_count": origin_count,
            }
        )
    return results


async def run_diagnostics(
    settings: AppSettings,
    *,
    db: Database | None = None,
    browser_connected: bool = False,
    counts_by_state: dict[str, int] | None = None,
    manifest_candidates: list[tuple[str, Path]] | None = None,
) -> dict[str, Any]:
    """Collect safe runtime diagnostics without exposing tokens, cookies, or secret URLs."""
    token_path = settings.effective_token_path
    db_path = settings.effective_db_path
    wal_path = Path(f"{db_path}-wal")
    shm_path = Path(f"{db_path}-shm")

    token_exists, token_sym, token_mode = _lstat_info(token_path)
    db_exists, db_sym, db_mode = _lstat_info(db_path)
    wal_exists, wal_sym, wal_mode = _lstat_info(wal_path)
    shm_exists, shm_sym, shm_mode = _lstat_info(shm_path)

    data_info = _dir_info(settings.data_dir)
    dl_info = _dir_info(settings.download_dir)
    temp_info = _dir_info(settings.effective_temp_dir)
    journal_mode = await db.get_journal_mode() if db is not None else "not_initialized"

    warnings: list[str] = []
    if settings.allow_private_network:
        warnings.append("allow_private_network is enabled (SSRF private CIDR guard relaxed).")
    if settings.host not in ("127.0.0.1", "localhost", "::1"):
        warnings.append(f"Agent configured to bind non-loopback host '{settings.host}'.")
    if token_sym:
        warnings.append("Auth token path is a symbolic link (security risk).")
    if db_sym or wal_sym or shm_sym:
        warnings.append("Database or WAL/SHM path is a symbolic link (security risk).")
    if data_info["is_symlink"] or dl_info["is_symlink"] or temp_info["is_symlink"]:
        warnings.append("One or more configured Yoink directories is a symbolic link.")
    if os.name == "posix" and token_mode not in (None, "0o600"):
        warnings.append(f"Auth token file permissions are {token_mode}; expected 0o600.")
    if os.name == "posix" and db_mode not in (None, "0o600"):
        warnings.append(f"Database file permissions are {db_mode}; expected 0o600.")
    if os.name == "posix" and wal_mode not in (None, "0o600"):
        warnings.append(f"Database WAL file permissions are {wal_mode}; expected 0o600.")
    if os.name == "posix" and shm_mode not in (None, "0o600"):
        warnings.append(f"Database SHM file permissions are {shm_mode}; expected 0o600.")

    native_manifests = inspect_native_manifests(manifest_candidates)

    return {
        "version": __version__,
        "api_version": "v1",
        "python_version": sys.version.split(" ", 1)[0],
        "platform": platform.platform(),
        "loopback_only": settings.host in ("127.0.0.1", "localhost", "::1"),
        "bind_host": settings.host,
        "bind_port": settings.port,
        "allow_private_network": settings.allow_private_network,
        "extension_id_configured": bool(settings.extension_id),
        "browser_connected": browser_connected,
        "auth_token": {
            "present": token_exists,
            "is_symlink": token_sym,
            "mode": token_mode,
        },
        "database": {
            "exists": db_exists,
            "is_symlink": db_sym,
            "mode": db_mode,
            "wal_mode": wal_mode if wal_exists else None,
            "shm_mode": shm_mode if shm_exists else None,
            "journal_mode": journal_mode,
        },
        "directories": {
            "data_dir": data_info,
            "download_dir": dl_info,
            "temp_dir": temp_info,
        },
        "native_manifests": native_manifests,
        "counts_by_state": counts_by_state or {},
        "warnings": warnings,
    }
