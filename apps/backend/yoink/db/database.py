"""Async SQLite engine setup with WAL mode, foreign keys, busy_timeout, and 0o600 permissions."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from sqlalchemy import event, text
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from yoink.core.paths import chmod_private
from yoink.db.models import Base


def _configure_sqlite_pragmas(dbapi_connection: Any, _connection_record: Any) -> None:
    cursor = dbapi_connection.cursor()
    try:
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.execute("PRAGMA busy_timeout=5000")
        cursor.execute("PRAGMA synchronous=NORMAL")
    finally:
        cursor.close()


class Database:
    """Manages SQLAlchemy async engine and sessions for SQLite."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self.engine: AsyncEngine | None = None
        self.session_factory: async_sessionmaker[AsyncSession] | None = None

    def _secure_db_files(self) -> None:
        for candidate in (
            self.db_path,
            Path(f"{self.db_path}-wal"),
            Path(f"{self.db_path}-shm"),
        ):
            if candidate.exists() and not candidate.is_symlink():
                chmod_private(candidate, 0o600)

    async def initialize(self) -> None:
        """Create DB directory, initialize schema, enable WAL, and enforce 0o600 perms."""
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        if not self.db_path.parent.is_symlink():
            chmod_private(self.db_path.parent, 0o700)

        db_url = URL.create("sqlite+aiosqlite", database=str(self.db_path))
        self.engine = create_async_engine(
            db_url,
            future=True,
            connect_args={"timeout": 5.0},
        )
        event.listen(self.engine.sync_engine, "connect", _configure_sqlite_pragmas)
        self.session_factory = async_sessionmaker(
            self.engine,
            class_=AsyncSession,
            expire_on_commit=False,
        )

        async with self.engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        self._secure_db_files()

    def session(self) -> AsyncSession:
        if self.session_factory is None:
            raise RuntimeError("Database has not been initialized.")
        return self.session_factory()

    async def get_journal_mode(self) -> str:
        if self.engine is None:
            return "uninitialized"
        async with self.engine.connect() as conn:
            result = await conn.execute(text("PRAGMA journal_mode"))
            row = result.scalar_one_or_none()
            return str(row).lower() if row is not None else "unknown"

    async def dispose(self) -> None:
        if self.engine is not None:
            self._secure_db_files()
            await self.engine.dispose()
            self.engine = None
            self.session_factory = None
