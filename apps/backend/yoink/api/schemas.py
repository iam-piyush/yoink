"""Pydantic v2 API schemas matching packages/shared-contracts/types.ts."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from yoink.core.config import ConflictPolicy
from yoink.services.categories import DownloadCategory

DownloadStateLiteral = Literal[
    "PENDING",
    "QUEUED",
    "PROBING",
    "DOWNLOADING",
    "PAUSING",
    "PAUSED",
    "ASSEMBLING",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
]
SegmentStateLiteral = Literal["PENDING", "ACTIVE", "PAUSED", "COMPLETED", "FAILED"]
DownloadSourceLiteral = Literal["web", "extension", "api", "cli"]
InterceptionModeLiteral = Literal["always", "ask", "browser", "paused"]


class DownloadSegmentDTO(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: int
    segment_index: int
    start_byte: int
    end_byte: int | None
    downloaded_bytes: int
    state: SegmentStateLiteral
    retry_count: int
    last_error: str | None
    updated_at: str


class DownloadEventDTO(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: int
    event_type: str
    message: str
    metadata: dict[str, Any]
    created_at: str


class DownloadDTO(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    display_url: str
    domain: str
    filename: str
    target_dir: str
    final_path: str | None
    category: DownloadCategory
    state: DownloadStateLiteral
    priority: int
    queue_order: int
    total_bytes: int | None
    downloaded_bytes: int
    progress_percent: float | None
    current_speed_bps: int
    avg_speed_bps: int
    eta_seconds: int | None
    active_connections: int
    supports_range: bool | None
    etag: str | None
    last_modified: str | None
    content_type: str | None
    expected_sha256: str | None
    actual_sha256: str | None
    checksum_verified: bool | None
    checksum_source: Literal["user", "server_header"] | None = None
    error_code: str | None
    error_message: str | None
    retryable: bool
    retry_count: int
    max_retries: int
    max_connections: int
    speed_limit_bps: int | None
    conflict_policy: ConflictPolicy
    header_names: list[str]
    source: DownloadSourceLiteral
    scheduled_at: str | None
    started_at: str | None
    completed_at: str | None
    created_at: str
    updated_at: str
    segments: list[DownloadSegmentDTO] | None = None
    events: list[DownloadEventDTO] | None = None


class CreateDownloadRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str = Field(min_length=8, max_length=8192)
    filename: str | None = Field(default=None, max_length=255)
    category: DownloadCategory | None = None
    priority: int = Field(default=5, ge=1, le=10)
    max_connections: int | None = Field(default=None, ge=1, le=64)
    max_retries: int | None = Field(default=None, ge=0, le=20)
    speed_limit_bps: int | None = Field(default=None, ge=0)
    conflict_policy: ConflictPolicy | None = None
    expected_sha256: str | None = Field(default=None, min_length=64, max_length=64)
    headers: dict[str, str] | None = None
    source: DownloadSourceLiteral = "api"
    scheduled_at: datetime | None = None
    start_paused: bool = False
    allow_duplicate: bool = False
    mime_type: str | None = Field(default=None, max_length=255)
    content_disposition: str | None = Field(default=None, max_length=1024)


class PriorityRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    priority: int = Field(ge=1, le=10)


class ConnectionsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    max_connections: int = Field(ge=1, le=64)
    auto_tune: bool = False


class SettingsUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    max_concurrent_downloads: int | None = Field(default=None, ge=1, le=32)
    max_connections_per_download: int | None = Field(default=None, ge=1, le=64)
    global_speed_limit_bps: int | None = Field(default=None, ge=0)
    min_segment_size_bytes: int | None = Field(default=None, ge=1024)
    max_file_size_bytes: int | None = Field(default=None, ge=1)
    min_free_disk_bytes: int | None = Field(default=None, ge=0)
    max_retries: int | None = Field(default=None, ge=0, le=20)
    default_conflict_policy: ConflictPolicy | None = None
    custom_category_dirs: dict[str, str] | None = None
    interception_mode: InterceptionModeLiteral | None = None
    auto_categorize: bool | None = None


class SettingsDTO(BaseModel):
    max_concurrent_downloads: int
    max_connections_per_download: int
    global_speed_limit_bps: int
    min_segment_size_bytes: int
    max_file_size_bytes: int
    min_free_disk_bytes: int
    max_retries: int
    default_conflict_policy: ConflictPolicy
    custom_category_dirs: dict[str, str]
    interception_mode: InterceptionModeLiteral
    auto_categorize: bool
    download_dir: str
    allow_private_network: bool
    extension_id: str | None
    bind_host: str
    bind_port: int


class BrowserHeartbeatRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    extension_version: str | None = Field(default=None, max_length=64)
    browser_name: str | None = Field(default=None, max_length=64)
    mode: InterceptionModeLiteral | None = None
    native_host_connected: bool = True


class BrowserStatusDTO(BaseModel):
    connected: bool
    last_heartbeat_at: str | None
    extension_version: str | None
    browser_name: str | None
    mode: InterceptionModeLiteral
    native_host_connected: bool


class QueueDTO(BaseModel):
    max_concurrent_downloads: int
    active_count: int
    queued_count: int
    paused_count: int
    aggregate_speed_bps: int
    active: list[DownloadDTO]
    queued: list[DownloadDTO]
    paused: list[DownloadDTO]


class HealthDTO(BaseModel):
    status: Literal["ok"]
    version: str
    api_version: str


class WsTicketResponse(BaseModel):
    ticket: str
    expires_in_seconds: int


class BulkActionResponse(BaseModel):
    affected_ids: list[str]
    count: int


class OpenFileResponse(BaseModel):
    opened: bool
    download_id: str


class CategoryStatDTO(BaseModel):
    category: str
    count: int
    total_bytes: int


class DiskStatDTO(BaseModel):
    total_bytes: int
    used_bytes: int
    free_bytes: int


class SpeedSampleDTO(BaseModel):
    recorded_at: str
    aggregate_speed_bps: int
    active_count: int


class StatisticsDTO(BaseModel):
    total_downloads: int
    counts_by_state: dict[str, int]
    active_downloads: int
    current_speed_bps: int
    average_completed_speed_bps: int
    total_completed_bytes: int
    total_downloaded_bytes: int
    categories: list[CategoryStatDTO]
    disk: DiskStatDTO
    speed_history: list[SpeedSampleDTO]


class WsAuthMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["auth"]
    token: str | None = Field(default=None, min_length=16, max_length=512)
    ticket: str | None = Field(default=None, min_length=16, max_length=512)


class WsPingMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["ping"]
