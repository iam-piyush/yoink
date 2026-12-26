"""Authentication dependencies and single-use WebSocket ticket manager."""

from __future__ import annotations

import asyncio
import hashlib
import secrets
import time
from dataclasses import dataclass

from fastapi import Request

from yoink.core.errors import UnauthorizedError
from yoink.core.token import verify_token


@dataclass(slots=True)
class _TicketEntry:
    expires_at: float


class WsTicketManager:
    """Issues short-lived, single-use WebSocket tickets hashed with SHA-256."""

    def __init__(self, *, ttl_seconds: float = 30.0, max_pending: int = 128) -> None:
        self._ttl_seconds = ttl_seconds
        self._max_pending = max_pending
        self._tickets: dict[str, _TicketEntry] = {}
        self._lock = asyncio.Lock()

    @staticmethod
    def _digest(ticket: str) -> str:
        return hashlib.sha256(ticket.encode("utf-8")).hexdigest()

    def _prune_locked(self, now: float) -> None:
        expired = [k for k, entry in self._tickets.items() if entry.expires_at <= now]
        for key in expired:
            del self._tickets[key]

    async def issue(self) -> tuple[str, int]:
        """Create and return (ticket, expires_in_seconds)."""
        now = time.monotonic()
        ticket = secrets.token_urlsafe(32)
        digest = self._digest(ticket)
        async with self._lock:
            self._prune_locked(now)
            if len(self._tickets) >= self._max_pending:
                # Evict oldest entry to bound memory usage
                oldest_key = min(self._tickets, key=lambda k: self._tickets[k].expires_at)
                del self._tickets[oldest_key]
            self._tickets[digest] = _TicketEntry(expires_at=now + self._ttl_seconds)
        return ticket, int(self._ttl_seconds)

    async def consume(self, ticket: str | None) -> bool:
        """Consume a valid unexpired ticket atomically; returns False if invalid or reused."""
        if not ticket or len(ticket) < 16 or len(ticket) > 512:
            return False
        now = time.monotonic()
        digest = self._digest(ticket)
        async with self._lock:
            self._prune_locked(now)
            entry = self._tickets.pop(digest, None)
            return entry is not None and entry.expires_at > now


def extract_token_from_request(request: Request) -> str | None:
    """Extract bearer or X-Yoink-Token header (never query parameters)."""
    auth_header = request.headers.get("authorization")
    if auth_header:
        parts = auth_header.strip().split(None, 1)
        if len(parts) == 2 and parts[0].lower() == "bearer":
            return parts[1].strip()
        return None
    header_token = request.headers.get("x-yoink-token")
    if header_token:
        return header_token.strip()
    return None


async def require_auth(request: Request) -> None:
    """FastAPI dependency enforcing constant-time auth token validation."""
    expected: str = request.app.state.auth_token
    provided = extract_token_from_request(request)
    if not verify_token(provided, expected):
        raise UnauthorizedError("Missing or invalid authentication token.")
