"""Application settings loaded from environment variables (YOINK_*)."""

from __future__ import annotations

from pathlib import Path
from typing import Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

ConflictPolicy = Literal["rename", "skip", "overwrite"]


def _default_data_dir() -> Path:
    return Path.home() / ".yoink"


def _default_download_dir() -> Path:
    return Path.home() / "Downloads" / "Yoink"


class AppSettings(BaseSettings):
    """Runtime configuration for the Yoink local agent."""

    model_config = SettingsConfigDict(
        env_prefix="YOINK_",
        env_file=None,
        extra="ignore",
        case_sensitive=False,
    )

    host: str = "127.0.0.1"
    port: int = Field(default=47620, ge=1, le=65535)
    dashboard_url: str = "http://127.0.0.1:3000"

    data_dir: Path = Field(default_factory=_default_data_dir)
    download_dir: Path = Field(default_factory=_default_download_dir)
    temp_dir: Path | None = None
    db_path: Path | None = None
    token_path: Path | None = None

    allow_private_network: bool = False
    max_concurrent_downloads: int = Field(default=3, ge=1, le=32)
    max_connections_per_download: int = Field(default=8, ge=1, le=64)
    min_segment_size_bytes: int = Field(default=2_097_152, ge=1024)
    max_file_size_bytes: int = Field(default=107_374_182_400, ge=1)
    min_free_disk_bytes: int = Field(default=104_857_600, ge=0)
    global_speed_limit_bps: int = Field(default=0, ge=0)

    max_retries: int = Field(default=5, ge=0, le=20)
    max_redirects: int = Field(default=10, ge=0, le=30)
    request_timeout_seconds: float = Field(default=30.0, gt=0.0, le=600.0)
    connect_timeout_seconds: float = Field(default=10.0, gt=0.0, le=120.0)
    chunk_size_bytes: int = Field(default=65_536, ge=1024, le=4_194_304)
    segment_persist_interval_seconds: float = Field(default=0.5, ge=0.01, le=10.0)
    progress_broadcast_interval_seconds: float = Field(default=0.25, ge=0.05, le=10.0)

    max_request_body_bytes: int = Field(default=1_048_576, ge=1024, le=10_485_760)
    ws_auth_timeout_seconds: float = Field(default=5.0, ge=0.1, le=30.0)

    speed_sample_interval_seconds: float = Field(default=1.0, ge=0.1, le=60.0)
    speed_sample_retention_days: int = Field(default=7, ge=1, le=365)
    speed_sample_max_rows: int = Field(default=100_000, ge=100, le=1_000_000)

    default_conflict_policy: ConflictPolicy = "rename"
    allowed_origins: list[str] = Field(
        default_factory=lambda: [
            "http://127.0.0.1:3000",
            "http://localhost:3000",
        ]
    )
    extension_id: str | None = None
    log_level: str = "INFO"
    auto_start_scheduler: bool = True

    @field_validator("data_dir", "download_dir", mode="before")
    @classmethod
    def _expand_path(cls, value: str | Path) -> Path:
        return Path(value).expanduser()

    @field_validator("temp_dir", "db_path", "token_path", mode="before")
    @classmethod
    def _expand_optional_path(cls, value: str | Path | None) -> Path | None:
        if value is None or value == "":
            return None
        return Path(value).expanduser()

    @property
    def effective_temp_dir(self) -> Path:
        return self.temp_dir if self.temp_dir is not None else self.data_dir / "temp"

    @property
    def effective_db_path(self) -> Path:
        return self.db_path if self.db_path is not None else self.data_dir / "yoink.db"

    @property
    def effective_token_path(self) -> Path:
        return self.token_path if self.token_path is not None else self.data_dir / "auth.token"

    def effective_allowed_origins(self) -> list[str]:
        origins = [origin.rstrip("/") for origin in self.allowed_origins if origin.strip()]
        if self.extension_id:
            ext_origin = f"chrome-extension://{self.extension_id.strip()}"
            if ext_origin not in origins:
                origins.append(ext_origin)
        return origins

    def ensure_directories(self) -> None:
        """Create required runtime directories with safe permissions."""
        from yoink.core.paths import chmod_private

        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.effective_temp_dir.mkdir(parents=True, exist_ok=True)
        self.download_dir.mkdir(parents=True, exist_ok=True)
        if not self.data_dir.is_symlink():
            chmod_private(self.data_dir, 0o700)
        if not self.effective_temp_dir.is_symlink():
            chmod_private(self.effective_temp_dir, 0o700)
