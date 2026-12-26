"""ASGI entrypoint helper for Yoink."""

from __future__ import annotations

from yoink.api.app import create_app

app = create_app()

__all__ = ["app", "create_app"]
