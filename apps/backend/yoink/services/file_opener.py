"""Safe OS file/folder opener restricted to verified COMPLETED download records."""

from __future__ import annotations

import shutil
import subprocess  # noqa: S404
import sys
import webbrowser
from collections.abc import Callable
from pathlib import Path
from urllib.parse import urlsplit

from yoink.core.errors import ConflictError, NotFoundError, PathSafetyError
from yoink.core.paths import validate_contained_existing_path

CommandLauncher = Callable[[list[str]], None]


def _default_launcher(argv: list[str]) -> None:
    subprocess.Popen(  # noqa: S603
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        shell=False,
        start_new_session=True,
    )


def build_open_command(target: Path, *, reveal_in_folder: bool) -> list[str]:
    """Construct OS-native argv vector without shell=True, preferring fixed system paths."""
    platform = sys.platform
    if platform == "darwin":
        fixed = Path("/usr/bin/open")
        opener = str(fixed) if fixed.is_file() else (shutil.which("open") or "/usr/bin/open")
        return [opener, "-R", str(target)] if reveal_in_folder else [opener, str(target)]
    if platform.startswith("linux"):
        fixed = Path("/usr/bin/xdg-open")
        opener = (
            str(fixed)
            if fixed.is_file()
            else (shutil.which("xdg-open") or "/usr/bin/xdg-open")
        )
        dest = target.parent if reveal_in_folder else target
        return [opener, str(dest)]
    if platform == "win32":
        explorer = shutil.which("explorer.exe") or "explorer.exe"
        if reveal_in_folder:
            return [explorer, f"/select,{target}"]
        return [explorer, str(target)]
    raise PathSafetyError(f"Opening local files is unsupported on platform '{platform}'.")


class FileOpener:
    """Validates root containment and opens only recorded completed download paths."""

    def __init__(
        self,
        download_root: Path,
        *,
        launcher: CommandLauncher | None = None,
    ) -> None:
        self.download_root = download_root
        self._launcher = launcher if launcher is not None else _default_launcher

    def validate_completed_path(self, *, state: str, final_path_raw: str | None) -> Path:
        if state != "COMPLETED":
            raise ConflictError(
                "Only completed downloads can be opened.",
                code="DOWNLOAD_NOT_COMPLETED",
                details={"state": state},
            )
        if not final_path_raw:
            raise NotFoundError("Download record has no finalized file path.")

        candidate = Path(final_path_raw)
        resolved = validate_contained_existing_path(self.download_root, candidate)
        if not resolved.exists():
            raise NotFoundError("Downloaded file no longer exists on disk.")
        if not resolved.is_file():
            raise PathSafetyError("Recorded download target is not a regular file.")
        return resolved

    def open_file(self, *, state: str, final_path_raw: str | None) -> Path:
        resolved = self.validate_completed_path(state=state, final_path_raw=final_path_raw)
        argv = build_open_command(resolved, reveal_in_folder=False)
        self._launcher(argv)
        return resolved

    def open_folder(self, *, state: str, final_path_raw: str | None) -> Path:
        resolved = self.validate_completed_path(state=state, final_path_raw=final_path_raw)
        argv = build_open_command(resolved, reveal_in_folder=True)
        self._launcher(argv)
        return resolved


def open_dashboard_url(
    dashboard_url: str,
    *,
    browser_open: Callable[[str], bool] | None = None,
) -> None:
    """Open strictly the configured loopback dashboard URL (never arbitrary client URLs)."""
    parts = urlsplit(dashboard_url)
    host = (parts.hostname or "").lower()
    if (
        parts.scheme.lower() not in ("http", "https")
        or parts.username is not None
        or parts.password is not None
        or host not in ("127.0.0.1", "localhost", "::1")
    ):
        raise PathSafetyError("Dashboard URL must be a loopback http/https URL without userinfo.")
    opener = browser_open if browser_open is not None else webbrowser.open
    opener(dashboard_url)
