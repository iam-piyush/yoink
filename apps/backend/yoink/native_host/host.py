"""Chrome Native Messaging stdio host forwarding validated requests to loopback API."""

from __future__ import annotations

import logging
import os
import sys
from collections.abc import Callable
from typing import Any, BinaryIO

import httpx
from pydantic import ValidationError as PydanticValidationError

from yoink import __version__
from yoink.core.config import AppSettings
from yoink.core.errors import ProtocolError, YoinkError
from yoink.core.logging import configure_logging, redact_text
from yoink.core.token import load_or_create_token
from yoink.native_host.protocol import (
    EmptyPayload,
    EnqueueDownloadPayload,
    NativeError,
    NativeRequestEnvelope,
    NativeResponseEnvelope,
    RecentDownloadsPayload,
    read_message,
    write_message,
)
from yoink.security.ssrf import validate_url_syntax_sync
from yoink.services.file_opener import open_dashboard_url

logger = logging.getLogger(__name__)


def _ok(request_id: str, data: dict[str, Any]) -> NativeResponseEnvelope:
    return NativeResponseEnvelope(request_id=request_id, ok=True, data=data, error=None)


def _err(request_id: str, code: str, message: str) -> NativeResponseEnvelope:
    return NativeResponseEnvelope(
        request_id=request_id,
        ok=False,
        data=None,
        error=NativeError(code=code, message=redact_text(message)),
    )


def _safe_json(resp: httpx.Response) -> dict[str, Any] | list[Any] | None:
    try:
        parsed = resp.json()
    except ValueError:
        return None
    if isinstance(parsed, (dict, list)):
        return parsed
    return None


def _http_error_response(request_id: str, resp: httpx.Response) -> NativeResponseEnvelope:
    body = _safe_json(resp)
    if isinstance(body, dict) and isinstance(body.get("error"), dict):
        err_obj = body["error"]
        return _err(
            request_id,
            str(err_obj.get("code", f"HTTP_{resp.status_code}")),
            str(err_obj.get("message", f"Backend returned HTTP {resp.status_code}.")),
        )
    if resp.status_code == 401:
        return _err(request_id, "UNAUTHORIZED", "Backend rejected authentication token (HTTP 401).")
    if resp.status_code == 403:
        return _err(request_id, "FORBIDDEN", "Backend denied request (HTTP 403).")
    if resp.status_code >= 500:
        return _err(
            request_id,
            "BACKEND_ERROR",
            f"Yoink local agent error (HTTP {resp.status_code}).",
        )
    return _err(
        request_id,
        f"HTTP_{resp.status_code}",
        f"Backend rejected request (HTTP {resp.status_code}).",
    )


class NativeMessagingHost:
    """Thin validated stdio host communicating strictly with Yoink's loopback REST API."""

    def __init__(
        self,
        settings: AppSettings | None = None,
        *,
        http_client: httpx.Client | None = None,
        auth_token: str | None = None,
        browser_open: Callable[[str], bool] | None = None,
    ) -> None:
        self.settings = settings if settings is not None else AppSettings()
        self._auth_token = auth_token
        self._browser_open = browser_open
        self._api_base = f"http://127.0.0.1:{self.settings.port}"
        self._owns_client = http_client is None
        self._client = (
            http_client
            if http_client is not None
            else httpx.Client(
                base_url=self._api_base,
                timeout=httpx.Timeout(10.0, connect=2.0),
                trust_env=False,
                follow_redirects=False,
            )
        )

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def _get_token(self, *, force_reload: bool = False) -> str:
        if self._auth_token is not None and not force_reload:
            return self._auth_token
        if force_reload or self._auth_token is None:
            self._auth_token = load_or_create_token(self.settings.effective_token_path)
        return self._auth_token

    def _auth_headers(self, *, force_reload: bool = False) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._get_token(force_reload=force_reload)}"}

    def _request_with_token_reload(
        self,
        method: str,
        path: str,
        **kwargs: Any,
    ) -> httpx.Response:
        resp = self._client.request(method, path, headers=self._auth_headers(), **kwargs)
        if resp.status_code == 401 and self._owns_client:
            # Support token rotation via `yoink token --rotate` without restarting Chrome
            resp = self._client.request(
                method, path, headers=self._auth_headers(force_reload=True), **kwargs
            )
        elif resp.status_code == 401:
            try:
                reloaded = load_or_create_token(self.settings.effective_token_path)
            except (OSError, YoinkError):
                return resp
            if reloaded != self._auth_token:
                self._auth_token = reloaded
                resp = self._client.request(
                    method,
                    path,
                    headers={"Authorization": f"Bearer {reloaded}"},
                    **kwargs,
                )
        return resp

    def _send_heartbeat_best_effort(self) -> None:
        """Notify local backend that extension + native host are alive (non-fatal)."""
        try:
            self._client.post(
                "/api/v1/browser/heartbeat",
                json={
                    "browser_name": "Chrome",
                    "native_host_connected": True,
                },
                headers=self._auth_headers(),
                timeout=1.5,
            )
        except (httpx.HTTPError, YoinkError, OSError) as exc:
            logger.debug("Best-effort browser heartbeat failed: %s", type(exc).__name__)

    def _backend_healthy(self) -> tuple[bool, dict[str, Any] | None]:
        try:
            resp = self._client.get("/api/v1/health")
            if resp.status_code == 200:
                parsed = _safe_json(resp)
                return True, parsed if isinstance(parsed, dict) else None
            return False, None
        except httpx.HTTPError:
            return False, None

    def handle_raw_message(self, raw: dict[str, Any]) -> NativeResponseEnvelope:
        """Validate envelope strictly and dispatch to allowlisted handler."""
        fallback_id = str(raw.get("request_id", "unknown"))[:128]
        try:
            envelope = NativeRequestEnvelope.model_validate(raw)
        except PydanticValidationError as exc:
            return _err(
                fallback_id,
                "INVALID_ENVELOPE",
                f"Invalid request envelope: {exc.errors()[0]['msg']}",
            )

        try:
            if envelope.type == "ping":
                EmptyPayload.model_validate(envelope.payload)
                reachable, health = self._backend_healthy()
                if reachable:
                    self._send_heartbeat_best_effort()
                return _ok(
                    envelope.request_id,
                    {
                        "pong": True,
                        "host_version": __version__,
                        "version": __version__,
                        "protocol_version": "1.0",
                        "backend_reachable": reachable,
                        "backend_version": health.get("version") if health else None,
                    },
                )

            if envelope.type == "get_status":
                EmptyPayload.model_validate(envelope.payload)
                reachable, health = self._backend_healthy()
                if not reachable:
                    return _ok(
                        envelope.request_id,
                        {
                            "backend_reachable": False,
                            "host_version": __version__,
                            "backend_version": None,
                            "active_downloads": 0,
                            "queued_downloads": 0,
                            "paused_count": 0,
                            "total_speed_bps": 0,
                            "browser_status": None,
                        },
                    )
                self._send_heartbeat_best_effort()
                queue_resp = self._request_with_token_reload("GET", "/api/v1/queue")
                if queue_resp.status_code != 200:
                    return _http_error_response(envelope.request_id, queue_resp)
                queue_data = _safe_json(queue_resp)
                if not isinstance(queue_data, dict):
                    return _err(
                        envelope.request_id,
                        "INVALID_BACKEND_RESPONSE",
                        "Backend returned invalid JSON for queue status.",
                    )
                status_resp = self._request_with_token_reload("GET", "/api/v1/browser/status")
                status_data = _safe_json(status_resp) if status_resp.status_code == 200 else None
                return _ok(
                    envelope.request_id,
                    {
                        "backend_reachable": True,
                        "host_version": __version__,
                        "backend_version": health.get("version") if health else __version__,
                        "active_downloads": queue_data.get("active_count", 0),
                        "queued_downloads": queue_data.get("queued_count", 0),
                        "paused_count": queue_data.get("paused_count", 0),
                        "total_speed_bps": queue_data.get("aggregate_speed_bps", 0),
                        "browser_status": status_data if isinstance(status_data, dict) else None,
                    },
                )

            if envelope.type == "enqueue_download":
                payload = EnqueueDownloadPayload.model_validate(envelope.payload)
                clean_url = validate_url_syntax_sync(payload.url)
                body: dict[str, Any] = {
                    "url": clean_url,
                    "source": "extension",
                }
                if payload.filename is not None:
                    body["filename"] = payload.filename
                if payload.mime_type is not None:
                    body["mime_type"] = payload.mime_type
                if payload.content_disposition is not None:
                    body["content_disposition"] = payload.content_disposition

                resp = self._request_with_token_reload("POST", "/api/v1/downloads", json=body)
                if resp.status_code in (200, 201):
                    created = _safe_json(resp)
                    if not isinstance(created, dict) or "id" not in created:
                        return _err(
                            envelope.request_id,
                            "INVALID_BACKEND_RESPONSE",
                            "Backend returned malformed download creation response.",
                        )
                    self._send_heartbeat_best_effort()
                    return _ok(
                        envelope.request_id,
                        {
                            "accepted": True,
                            "download_id": created["id"],
                            "filename": created.get("filename"),
                            "state": created.get("state"),
                        },
                    )
                return _http_error_response(envelope.request_id, resp)

            if envelope.type == "get_recent_downloads":
                payload = RecentDownloadsPayload.model_validate(envelope.payload)
                resp = self._request_with_token_reload(
                    "GET",
                    "/api/v1/downloads",
                    params={"limit": payload.limit, "sort": "created_desc"},
                )
                if resp.status_code != 200:
                    return _http_error_response(envelope.request_id, resp)
                items = _safe_json(resp)
                if not isinstance(items, list):
                    return _err(
                        envelope.request_id,
                        "INVALID_BACKEND_RESPONSE",
                        "Backend returned invalid JSON for recent downloads.",
                    )
                compact = [
                    {
                        "id": item["id"],
                        "filename": item["filename"],
                        "state": item["state"],
                        "progress_percent": item["progress_percent"],
                        "total_bytes": item["total_bytes"],
                        "downloaded_bytes": item["downloaded_bytes"],
                        "current_speed_bps": item["current_speed_bps"],
                    }
                    for item in items
                    if isinstance(item, dict) and "id" in item
                ]
                return _ok(envelope.request_id, {"downloads": compact})

            if envelope.type == "open_dashboard":
                EmptyPayload.model_validate(envelope.payload)
                open_dashboard_url(self.settings.dashboard_url, browser_open=self._browser_open)
                return _ok(envelope.request_id, {"opened": True})

            return _err(envelope.request_id, "UNSUPPORTED_TYPE", "Unsupported message type.")

        except PydanticValidationError as exc:
            return _err(
                envelope.request_id,
                "INVALID_PAYLOAD",
                f"Invalid payload: {exc.errors()[0]['msg']}",
            )
        except YoinkError as exc:
            return _err(envelope.request_id, exc.code, exc.message)
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.NetworkError) as exc:
            return _err(
                envelope.request_id,
                "BACKEND_OFFLINE",
                f"Yoink local agent is offline ({type(exc).__name__}).",
            )
        except httpx.HTTPError as exc:
            return _err(
                envelope.request_id,
                "BACKEND_ERROR",
                f"Yoink local agent request failed ({type(exc).__name__}).",
            )

    def _safe_write(self, out_stream: BinaryIO, payload: dict[str, Any]) -> bool:
        try:
            write_message(out_stream, payload)
            return True
        except (BrokenPipeError, OSError):
            logger.debug("Native Messaging stdout pipe closed by browser.")
            return False
        except ProtocolError as exc:
            logger.warning("Refused oversized outbound Native Messaging frame: %s", exc.message)
            try:
                req_id = str(payload.get("request_id", "unknown"))[:128]
                write_message(
                    out_stream,
                    _err(req_id, "RESPONSE_TOO_LARGE", exc.message).model_dump(),
                )
            except (BrokenPipeError, OSError, ProtocolError):
                return False
            return True

    def run_stdio(
        self,
        stdin: BinaryIO | None = None,
        stdout: BinaryIO | None = None,
    ) -> None:
        """Process length-prefixed Native Messaging frames until EOF."""
        if os.name == "nt" and stdin is None and stdout is None:
            import msvcrt

            msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
            msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)

        in_stream = stdin if stdin is not None else sys.stdin.buffer
        out_stream = stdout if stdout is not None else sys.stdout.buffer
        while True:
            try:
                raw = read_message(in_stream)
            except ProtocolError as exc:
                logger.warning("Native Messaging protocol error: %s", exc.message)
                self._safe_write(
                    out_stream,
                    _err("protocol", exc.code, exc.message).model_dump(),
                )
                break
            if raw is None:
                break
            response = self.handle_raw_message(raw)
            if not self._safe_write(out_stream, response.model_dump()):
                break


def main() -> None:
    configure_logging("WARNING")
    host = NativeMessagingHost()
    try:
        host.run_stdio()
    finally:
        host.close()
