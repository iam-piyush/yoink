"""SQLAlchemy 2.x ORM models matching docs/architecture/DATABASE_SCHEMA.md."""

from __future__ import annotations

from datetime import UTC, datetime

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


def utcnow() -> datetime:
    """Return timezone-aware UTC timestamp."""
    return datetime.now(UTC)


class Base(DeclarativeBase):
    """Declarative base for Yoink ORM tables."""


class DownloadRow(Base):
    __tablename__ = "downloads"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    url: Mapped[str] = mapped_column(Text, nullable=False)
    display_url: Mapped[str] = mapped_column(Text, nullable=False)
    final_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    domain: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    filename: Mapped[str] = mapped_column(String(255), nullable=False)
    target_dir: Mapped[str] = mapped_column(Text, nullable=False)
    final_path: Mapped[str | None] = mapped_column(Text, nullable=True)
    category: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    state: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    priority: Mapped[int] = mapped_column(Integer, nullable=False, default=5)
    queue_order: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)

    total_bytes: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    downloaded_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    current_speed_bps: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    avg_speed_bps: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    active_connections: Mapped[int] = mapped_column(Integer, nullable=False, default=0)

    supports_range: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    etag: Mapped[str | None] = mapped_column(Text, nullable=True)
    last_modified: Mapped[str | None] = mapped_column(Text, nullable=True)
    content_type: Mapped[str | None] = mapped_column(String(255), nullable=True)

    expected_sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    actual_sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    checksum_verified: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    checksum_source: Mapped[str | None] = mapped_column(String(16), nullable=True)

    error_code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    retryable: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    retry_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    max_retries: Mapped[int] = mapped_column(Integer, nullable=False, default=5)

    max_connections: Mapped[int] = mapped_column(Integer, nullable=False, default=4)
    speed_limit_bps: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    conflict_policy: Mapped[str] = mapped_column(String(16), nullable=False, default="rename")
    headers_names_json: Mapped[str] = mapped_column(Text, nullable=False, default="[]")
    source: Mapped[str] = mapped_column(String(16), nullable=False, default="api")

    scheduled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utcnow
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow
    )

    segments: Mapped[list[DownloadSegmentRow]] = relationship(
        back_populates="download",
        cascade="all, delete-orphan",
        order_by="DownloadSegmentRow.segment_index",
    )
    events: Mapped[list[DownloadEventRow]] = relationship(
        back_populates="download",
        cascade="all, delete-orphan",
        order_by="DownloadEventRow.id",
    )
    secret: Mapped[DownloadSecretRow | None] = relationship(
        back_populates="download",
        cascade="all, delete-orphan",
        uselist=False,
    )


class DownloadSegmentRow(Base):
    __tablename__ = "download_segments"
    __table_args__ = (
        UniqueConstraint("download_id", "segment_index", name="uq_segment_download_idx"),
        Index("ix_download_segments_download_id", "download_id"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    download_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("downloads.id", ondelete="CASCADE"),
        nullable=False,
    )
    segment_index: Mapped[int] = mapped_column(Integer, nullable=False)
    start_byte: Mapped[int] = mapped_column(BigInteger, nullable=False)
    end_byte: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    downloaded_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    state: Mapped[str] = mapped_column(String(16), nullable=False, default="PENDING")
    temp_filename: Mapped[str] = mapped_column(String(64), nullable=False)
    retry_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow
    )

    download: Mapped[DownloadRow] = relationship(back_populates="segments")


class DownloadSecretRow(Base):
    __tablename__ = "download_secrets"

    download_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("downloads.id", ondelete="CASCADE"),
        primary_key=True,
    )
    headers_json: Mapped[str] = mapped_column(Text, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow
    )

    download: Mapped[DownloadRow] = relationship(back_populates="secret")


class DownloadEventRow(Base):
    __tablename__ = "download_events"
    __table_args__ = (Index("ix_download_events_download_id", "download_id"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    download_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("downloads.id", ondelete="CASCADE"),
        nullable=False,
    )
    event_type: Mapped[str] = mapped_column(String(64), nullable=False)
    message: Mapped[str] = mapped_column(Text, nullable=False)
    metadata_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utcnow
    )

    download: Mapped[DownloadRow] = relationship(back_populates="events")


class SettingRow(Base):
    __tablename__ = "settings"

    key: Mapped[str] = mapped_column(String(128), primary_key=True)
    value_json: Mapped[str] = mapped_column(Text, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow
    )


class SpeedSampleRow(Base):
    __tablename__ = "speed_samples"
    __table_args__ = (Index("ix_speed_samples_recorded_at", "recorded_at"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    recorded_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utcnow
    )
    aggregate_speed_bps: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    active_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
