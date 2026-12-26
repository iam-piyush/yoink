"""Automatic file categorization and validated category directory resolution."""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path
from typing import Literal

from yoink.core.errors import PathSafetyError
from yoink.core.paths import resolve_contained_path

DownloadCategory = Literal[
    "documents",
    "videos",
    "music",
    "archives",
    "software",
    "images",
    "other",
]

ALL_CATEGORIES: tuple[DownloadCategory, ...] = (
    "documents",
    "videos",
    "music",
    "archives",
    "software",
    "images",
    "other",
)

DEFAULT_CATEGORY_DIRS: dict[DownloadCategory, str] = {
    "documents": "Documents",
    "videos": "Videos",
    "music": "Music",
    "archives": "Archives",
    "software": "Software",
    "images": "Images",
    "other": "Other",
}

_EXT_CATEGORY: dict[str, DownloadCategory] = {
    # Documents
    ".pdf": "documents",
    ".doc": "documents",
    ".docx": "documents",
    ".xls": "documents",
    ".xlsx": "documents",
    ".ppt": "documents",
    ".pptx": "documents",
    ".txt": "documents",
    ".md": "documents",
    ".csv": "documents",
    ".rtf": "documents",
    ".odt": "documents",
    ".ods": "documents",
    ".epub": "documents",
    ".json": "documents",
    ".xml": "documents",
    # Videos
    ".mp4": "videos",
    ".mkv": "videos",
    ".webm": "videos",
    ".mov": "videos",
    ".avi": "videos",
    ".wmv": "videos",
    ".flv": "videos",
    ".m4v": "videos",
    ".mpeg": "videos",
    ".mpg": "videos",
    # Music / Audio
    ".mp3": "music",
    ".flac": "music",
    ".wav": "music",
    ".aac": "music",
    ".m4a": "music",
    ".ogg": "music",
    ".opus": "music",
    ".wma": "music",
    ".weba": "music",
    # Archives
    ".zip": "archives",
    ".tar": "archives",
    ".gz": "archives",
    ".tgz": "archives",
    ".bz2": "archives",
    ".xz": "archives",
    ".7z": "archives",
    ".rar": "archives",
    ".zst": "archives",
    # Software / Installers
    ".exe": "software",
    ".msi": "software",
    ".dmg": "software",
    ".pkg": "software",
    ".deb": "software",
    ".rpm": "software",
    ".appimage": "software",
    ".apk": "software",
    ".iso": "software",
    ".whl": "software",
    ".jar": "software",
    # Images
    ".jpg": "images",
    ".jpeg": "images",
    ".png": "images",
    ".gif": "images",
    ".webp": "images",
    ".svg": "images",
    ".bmp": "images",
    ".tiff": "images",
    ".tif": "images",
    ".avif": "images",
    ".heic": "images",
    ".ico": "images",
}


def categorize_download(filename: str, content_type: str | None = None) -> DownloadCategory:
    """Determine category from filename extension and fallback MIME type."""
    ext = Path(filename).suffix.lower()
    if ext in _EXT_CATEGORY:
        return _EXT_CATEGORY[ext]

    if content_type:
        media = content_type.split(";", 1)[0].strip().lower()
        if media.startswith("video/"):
            return "videos"
        if media.startswith("audio/"):
            return "music"
        if media.startswith("image/"):
            return "images"
        if media in (
            "application/pdf",
            "text/plain",
            "text/markdown",
            "text/csv",
            "application/msword",
        ) or "officedocument" in media:
            return "documents"
        if any(
            marker in media
            for marker in ("zip", "gzip", "tar", "bzip", "xz", "7z", "rar", "compressed")
        ):
            return "archives"
        if any(
            marker in media
            for marker in (
                "apple-diskimage",
                "msdownload",
                "msi",
                "debian",
                "rpm",
                "iso9660",
                "apk",
            )
        ):
            return "software"

    return "other"


def resolve_category_dir(
    download_root: Path,
    category: str,
    custom_category_dirs: Mapping[str, str] | None = None,
) -> Path:
    """Resolve and strictly contain a category directory inside download_root."""
    norm_cat: DownloadCategory = (
        category if category in ALL_CATEGORIES else "other"  # type: ignore[assignment]
    )
    rel_name = DEFAULT_CATEGORY_DIRS[norm_cat]
    if custom_category_dirs and norm_cat in custom_category_dirs:
        candidate_raw = custom_category_dirs[norm_cat].strip()
        if not candidate_raw:
            raise PathSafetyError(f"Custom directory for category '{norm_cat}' cannot be empty.")
        if candidate_raw == ".":
            return resolve_contained_path(download_root, reject_existing_symlink=True)
        rel_path = Path(candidate_raw)
        if rel_path.is_absolute():
            # Allow only absolute paths strictly inside download_root
            root_resolved = download_root.resolve(strict=False)
            cand_resolved = rel_path.resolve(strict=False)
            if not cand_resolved.is_relative_to(root_resolved):
                raise PathSafetyError(
                    f"Custom directory for '{norm_cat}' must stay inside the download root."
                )
            rel_name = str(cand_resolved.relative_to(root_resolved))
        else:
            rel_name = candidate_raw

    resolved = resolve_contained_path(download_root, rel_name, reject_existing_symlink=True)
    return resolved


def validate_custom_category_dirs(
    download_root: Path,
    custom_dirs: Mapping[str, str],
) -> dict[str, str]:
    """Validate every configured custom category directory before saving settings."""
    validated: dict[str, str] = {}
    root_resolved = download_root.resolve(strict=False)
    for key, raw_value in custom_dirs.items():
        if key not in ALL_CATEGORIES:
            raise PathSafetyError(f"Unknown category '{key}'.")
        resolved = resolve_category_dir(download_root, key, {key: raw_value})
        rel = resolved.relative_to(root_resolved)
        validated[key] = str(rel) if str(rel) != "" else "."
    return validated
