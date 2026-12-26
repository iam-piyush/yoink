"""FastAPI application factory, REST routes (/api/v1/*), and WebSocket /api/v1/events."""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated, Any

import httpx
from fastapi import Depends, FastAPI, Query, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import ValidationError as PydanticValidationError

from yoink import __version__
from yoink.api.schemas import (
    BrowserHeartbeatRequest,
    BrowserStatusDTO,
    BulkActionResponse,
    ConnectionsRequest,
    CreateDownloadRequest,
    DownloadDTO,
    HealthDTO,
    OpenFileResponse,
    PriorityRequest,
    QueueDTO,
    SettingsDTO,
    SettingsUpdateRequest,
    StatisticsDTO,
    WsAuthMessage,
    WsPingMessage,
    WsTicketResponse,
)
from yoink.core.config import AppSettings
from yoink.core.errors import YoinkError
from yoink.core.logging import redact_text
from yoink.core.token import load_or_create_token, verify_token
from yoink.security.auth import WsTicketManager, require_auth
from yoink.security.middleware import (
    SecurityMiddleware,
    is_loopback_host_header,
    is_origin_allowed,
)
from yoink.security.ssrf import DnsResolver
from yoink.services.event_bus import build_event_envelope
from yoink.services.file_opener import CommandLauncher
from yoink.services.manager import DownloadManager

logger = logging.getLogger(__name__)


def _get_manager(request: Request) -> DownloadManager:
    return request.app.state.manager  # type: ignore[no-any-return]


def _get_tickets(request: Request) -> WsTicketManager:
    return request.app.state.ws_tickets  # type: ignore[no-any-return]


AuthDep = Annotated[None, Depends(require_auth)]
ManagerDep = Annotated[DownloadManager, Depends(_get_manager)]
TicketDep = Annotated[WsTicketManager, Depends(_get_tickets)]


def create_app(
    settings: AppSettings | None = None,
    *,
    manager: DownloadManager | None = None,
    auth_token: str | None = None,
    dns_resolver: DnsResolver | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
    file_opener_launcher: CommandLauncher | None = None,
    enforce_port_check: bool = True,
) -> FastAPI:
    """Create configured Yoink FastAPI app with strict security middleware."""
    cfg = settings if settings is not None else AppSettings()
    resolved_manager = (
        manager
        if manager is not None
        else DownloadManager(
            cfg,
            dns_resolver=dns_resolver,
            transport=transport,
            file_opener_launcher=file_opener_launcher,
        )
    )
    ws_tickets = WsTicketManager(ttl_seconds=30.0)
    max_ws_connections = 64
    active_ws_count = 0
    ws_count_lock = asyncio.Lock()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        cfg.ensure_directories()
        token = (
            auth_token
            if auth_token is not None
            else load_or_create_token(cfg.effective_token_path)
        )
        app.state.auth_token = token
        await resolved_manager.startup()
        try:
            yield
        finally:
            await resolved_manager.shutdown()

    app = FastAPI(
        title="Yoink Local Agent API",
        version=__version__,
        openapi_url="/openapi.json",
        docs_url="/docs",
        redoc_url="/redoc",
        lifespan=lifespan,
    )
    app.state.settings = cfg
    app.state.manager = resolved_manager
    app.state.ws_tickets = ws_tickets
    if auth_token is not None:
        app.state.auth_token = auth_token

    app.add_middleware(
        SecurityMiddleware,
        allowed_origins=cfg.effective_allowed_origins(),
        extension_id=cfg.extension_id,
        expected_port=cfg.port if enforce_port_check else None,
        max_body_bytes=cfg.max_request_body_bytes,
    )

    @app.exception_handler(YoinkError)
    async def handle_yoink_error(_request: Request, exc: YoinkError) -> JSONResponse:
        return JSONResponse(status_code=exc.http_status, content={"error": exc.to_payload()})

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(
        _request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        safe_errors = [
            {
                "loc": list(err.get("loc", ())),
                "msg": redact_text(str(err.get("msg", "Invalid value"))),
                "type": str(err.get("type", "value_error")),
            }
            for err in exc.errors()
        ]
        return JSONResponse(
            status_code=422,
            content={
                "error": {
                    "code": "VALIDATION_ERROR",
                    "message": "Request validation failed.",
                    "details": {"errors": safe_errors},
                }
            },
        )

    @app.exception_handler(Exception)
    async def handle_unexpected_error(_request: Request, exc: Exception) -> JSONResponse:
        logger.exception("Unhandled API exception: %s", type(exc).__name__)
        return JSONResponse(
            status_code=500,
            content={
                "error": {
                    "code": "INTERNAL_ERROR",
                    "message": "An unexpected internal error occurred.",
                }
            },
        )

    # ------------------------------------------------------------------
    # Unauthenticated minimal health endpoint
    # ------------------------------------------------------------------
    @app.get("/api/v1/health", response_model=HealthDTO, tags=["system"])
    async def health() -> dict[str, str]:
        return {"status": "ok", "version": __version__, "api_version": "v1"}

    # ------------------------------------------------------------------
    # WebSocket ticket minting
    # ------------------------------------------------------------------
    @app.post("/api/v1/auth/ws-ticket", response_model=WsTicketResponse, tags=["auth"])
    async def issue_ws_ticket(_auth: AuthDep, tickets: TicketDep) -> dict[str, Any]:
        ticket, ttl = await tickets.issue()
        return {"ticket": ticket, "expires_in_seconds": ttl}

    # ------------------------------------------------------------------
    # Bulk download routes MUST precede /{download_id}
    # ------------------------------------------------------------------
    @app.post(
        "/api/v1/downloads/pause-all",
        response_model=BulkActionResponse,
        tags=["downloads"],
    )
    async def pause_all(_auth: AuthDep, mgr: ManagerDep) -> dict[str, Any]:
        ids = await mgr.pause_all()
        return {"affected_ids": ids, "count": len(ids)}

    @app.post(
        "/api/v1/downloads/resume-all",
        response_model=BulkActionResponse,
        tags=["downloads"],
    )
    async def resume_all(_auth: AuthDep, mgr: ManagerDep) -> dict[str, Any]:
        ids = await mgr.resume_all()
        return {"affected_ids": ids, "count": len(ids)}

    # ------------------------------------------------------------------
    # Downloads CRUD & actions
    # ------------------------------------------------------------------
    @app.get("/api/v1/downloads", response_model=list[DownloadDTO], tags=["downloads"])
    async def list_downloads_endpoint(
        _auth: AuthDep,
        mgr: ManagerDep,
        state: Annotated[str | None, Query()] = None,
        category: Annotated[str | None, Query()] = None,
        search: Annotated[str | None, Query(max_length=200)] = None,
        q: Annotated[str | None, Query(max_length=200)] = None,
        limit: Annotated[int, Query(ge=1, le=500)] = 200,
        offset: Annotated[int, Query(ge=0)] = 0,
        sort: Annotated[str, Query(max_length=32)] = "created_desc",
    ) -> list[dict[str, Any]]:
        effective_search = search if search is not None else q
        return await mgr.list_download_dtos(
            state=state,
            category=category,
            search=effective_search,
            limit=limit,
            offset=offset,
            sort=sort,
        )

    @app.post(
        "/api/v1/downloads",
        response_model=DownloadDTO,
        status_code=201,
        tags=["downloads"],
    )
    async def create_download_endpoint(
        body: CreateDownloadRequest,
        _auth: AuthDep,
        mgr: ManagerDep,
    ) -> dict[str, Any]:
        return await mgr.create_download(
            url=body.url,
            filename=body.filename,
            category=body.category,
            priority=body.priority,
            max_connections=body.max_connections,
            max_retries=body.max_retries,
            speed_limit_bps=body.speed_limit_bps,
            conflict_policy=body.conflict_policy,
            expected_sha256=body.expected_sha256,
            headers=body.headers,
            source=body.source,
            scheduled_at=body.scheduled_at,
            start_paused=body.start_paused,
            allow_duplicate=body.allow_duplicate,
            mime_type=body.mime_type,
            content_disposition=body.content_disposition,
        )

    @app.get("/api/v1/downloads/{download_id}", response_model=DownloadDTO, tags=["downloads"])
    async def get_download_endpoint(
        download_id: uuid.UUID,
        _auth: AuthDep,
        mgr: ManagerDep,
    ) -> dict[str, Any]:
        return await mgr.get_download_dto(str(download_id), include_details=True)

    @app.delete("/api/v1/downloads/{download_id}", status_code=204, tags=["downloads"])
    async def delete_download_endpoint(
        download_id: uuid.UUID,
        _auth: AuthDep,
        mgr: ManagerDep,
        delete_file: Annotated[bool, Query()] = False,
    ) -> Response:
        await mgr.delete_download(str(download_id), delete_file=delete_file)
        return Response(status_code=204)

    @app.post(
        "/api/v1/downloads/{download_id}/pause",
        response_model=DownloadDTO,
        tags=["downloads"],
    )
    async def pause_download_endpoint(
        download_id: uuid.UUID, _auth: AuthDep, mgr: ManagerDep
    ) -> dict[str, Any]:
        return await mgr.pause_download(str(download_id))

    @app.post(
        "/api/v1/downloads/{download_id}/resume",
        response_model=DownloadDTO,
        tags=["downloads"],
    )
    async def resume_download_endpoint(
        download_id: uuid.UUID, _auth: AuthDep, mgr: ManagerDep
    ) -> dict[str, Any]:
        return await mgr.resume_download(str(download_id))

    @app.post(
        "/api/v1/downloads/{download_id}/cancel",
        response_model=DownloadDTO,
        tags=["downloads"],
    )
    async def cancel_download_endpoint(
        download_id: uuid.UUID, _auth: AuthDep, mgr: ManagerDep
    ) -> dict[str, Any]:
        return await mgr.cancel_download(str(download_id))

    @app.post(
        "/api/v1/downloads/{download_id}/retry",
        response_model=DownloadDTO,
        tags=["downloads"],
    )
    async def retry_download_endpoint(
        download_id: uuid.UUID, _auth: AuthDep, mgr: ManagerDep
    ) -> dict[str, Any]:
        return await mgr.retry_download(str(download_id))

    @app.post(
        "/api/v1/downloads/{download_id}/restart",
        response_model=DownloadDTO,
        tags=["downloads"],
    )
    async def restart_download_endpoint(
        download_id: uuid.UUID, _auth: AuthDep, mgr: ManagerDep
    ) -> dict[str, Any]:
        return await mgr.restart_download(str(download_id))

    @app.post(
        "/api/v1/downloads/{download_id}/priority",
        response_model=DownloadDTO,
        tags=["downloads"],
    )
    async def priority_download_endpoint(
        download_id: uuid.UUID,
        body: PriorityRequest,
        _auth: AuthDep,
        mgr: ManagerDep,
    ) -> dict[str, Any]:
        return await mgr.set_priority(str(download_id), body.priority)

    @app.post(
        "/api/v1/downloads/{download_id}/connections",
        response_model=DownloadDTO,
        tags=["downloads"],
    )
    async def connections_download_endpoint(
        download_id: uuid.UUID,
        body: ConnectionsRequest,
        _auth: AuthDep,
        mgr: ManagerDep,
    ) -> dict[str, Any]:
        return await mgr.set_connections(
            str(download_id), body.max_connections, auto_tune=body.auto_tune
        )

    @app.post(
        "/api/v1/downloads/{download_id}/open-file",
        response_model=OpenFileResponse,
        tags=["downloads"],
    )
    async def open_file_endpoint(
        download_id: uuid.UUID, _auth: AuthDep, mgr: ManagerDep
    ) -> dict[str, Any]:
        did = str(download_id)
        await mgr.open_file(did)
        return {"opened": True, "download_id": did}

    @app.post(
        "/api/v1/downloads/{download_id}/open-folder",
        response_model=OpenFileResponse,
        tags=["downloads"],
    )
    async def open_folder_endpoint(
        download_id: uuid.UUID, _auth: AuthDep, mgr: ManagerDep
    ) -> dict[str, Any]:
        did = str(download_id)
        await mgr.open_folder(did)
        return {"opened": True, "download_id": did}

    # ------------------------------------------------------------------
    # Queue, Settings, Browser, Statistics, Diagnostics
    # ------------------------------------------------------------------
    @app.get("/api/v1/queue", response_model=QueueDTO, tags=["queue"])
    async def get_queue_endpoint(_auth: AuthDep, mgr: ManagerDep) -> dict[str, Any]:
        return await mgr.get_queue_summary()

    @app.get("/api/v1/settings", response_model=SettingsDTO, tags=["settings"])
    async def get_settings_endpoint(_auth: AuthDep, mgr: ManagerDep) -> dict[str, Any]:
        return mgr.get_settings_dto()

    @app.put("/api/v1/settings", response_model=SettingsDTO, tags=["settings"])
    async def update_settings_endpoint(
        body: SettingsUpdateRequest,
        _auth: AuthDep,
        mgr: ManagerDep,
    ) -> dict[str, Any]:
        return await mgr.update_settings(body.model_dump(exclude_none=True))

    @app.get("/api/v1/browser/status", response_model=BrowserStatusDTO, tags=["browser"])
    async def get_browser_status(_auth: AuthDep, mgr: ManagerDep) -> dict[str, Any]:
        return mgr.browser_status.to_dto()

    @app.post("/api/v1/browser/heartbeat", response_model=BrowserStatusDTO, tags=["browser"])
    async def browser_heartbeat(
        body: BrowserHeartbeatRequest,
        _auth: AuthDep,
        mgr: ManagerDep,
    ) -> dict[str, Any]:
        return await mgr.record_browser_heartbeat(
            extension_version=body.extension_version,
            browser_name=body.browser_name,
            mode=body.mode,
            native_host_connected=body.native_host_connected,
        )

    @app.get("/api/v1/statistics", response_model=StatisticsDTO, tags=["analytics"])
    async def get_statistics(_auth: AuthDep, mgr: ManagerDep) -> dict[str, Any]:
        return await mgr.get_statistics()

    @app.get("/api/v1/diagnostics", tags=["system"])
    async def get_diagnostics(_auth: AuthDep, mgr: ManagerDep) -> dict[str, Any]:
        return await mgr.get_diagnostics()

    # ------------------------------------------------------------------
    # Authenticated WebSocket event stream (first-message auth)
    # ------------------------------------------------------------------
    @app.websocket("/api/v1/events")
    async def events_ws(websocket: WebSocket) -> None:
        nonlocal active_ws_count
        hosts = websocket.headers.getlist("host")
        origins = websocket.headers.getlist("origin")
        expected_port = cfg.port if enforce_port_check else None
        host_ok = len(hosts) == 1 and is_loopback_host_header(hosts[0], expected_port)
        origin_ok = len(origins) <= 1 and is_origin_allowed(
            origins[0] if origins else None,
            cfg.effective_allowed_origins(),
            extension_id=cfg.extension_id,
        )
        if not host_ok or not origin_ok:
            await websocket.close(code=4403, reason="Forbidden host or origin")
            return

        async with ws_count_lock:
            if active_ws_count >= max_ws_connections:
                await websocket.close(code=4429, reason="Too many connections")
                return
            active_ws_count += 1

        try:
            await websocket.accept()

            # Require first-message token or single-use ticket within ws_auth_timeout_seconds
            try:
                raw_auth = await asyncio.wait_for(
                    websocket.receive_text(),
                    timeout=cfg.ws_auth_timeout_seconds,
                )
                if len(raw_auth.encode("utf-8")) > 4096:
                    await websocket.close(code=4401, reason="Unauthorized")
                    return
                auth_payload = json.loads(raw_auth)
                auth_msg = WsAuthMessage.model_validate(auth_payload)
            except (
                TimeoutError,
                json.JSONDecodeError,
                PydanticValidationError,
                WebSocketDisconnect,
            ):
                try:
                    await websocket.close(code=4401, reason="Unauthorized")
                except RuntimeError:
                    pass
                return

            expected_token: str = websocket.app.state.auth_token
            authenticated = False
            if auth_msg.token is not None and verify_token(auth_msg.token, expected_token):
                authenticated = True
            elif auth_msg.ticket is not None and await ws_tickets.consume(auth_msg.ticket):
                authenticated = True

            if not authenticated:
                await websocket.close(code=4401, reason="Unauthorized")
                return

            queue = await resolved_manager.event_bus.subscribe()
            try:
                await websocket.send_json(build_event_envelope("auth_ok", {"authenticated": True}))
                snapshot = await resolved_manager.build_ws_snapshot()
                await websocket.send_json(build_event_envelope("snapshot", snapshot))

                async def sender() -> None:
                    try:
                        while True:
                            event = await queue.get()
                            await websocket.send_json(event)
                    except (WebSocketDisconnect, asyncio.CancelledError):
                        return

                async def receiver() -> None:
                    try:
                        while True:
                            raw = await websocket.receive_text()
                            if len(raw.encode("utf-8")) > 4096:
                                continue
                            try:
                                data = json.loads(raw)
                                WsPingMessage.model_validate(data)
                            except (json.JSONDecodeError, PydanticValidationError):
                                continue
                            await websocket.send_json(build_event_envelope("pong", {}))
                    except (WebSocketDisconnect, asyncio.CancelledError):
                        return

                send_task = asyncio.create_task(sender())
                recv_task = asyncio.create_task(receiver())
                done, pending = await asyncio.wait(
                    {send_task, recv_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for task in pending:
                    task.cancel()
                if pending:
                    await asyncio.gather(*pending, return_exceptions=True)
                for task in done:
                    if task.cancelled():
                        continue
                    exc = task.exception()
                    if exc is not None and not isinstance(exc, WebSocketDisconnect):
                        logger.debug("WebSocket closed with error: %s", type(exc).__name__)
            except WebSocketDisconnect:
                pass
            finally:
                await resolved_manager.event_bus.unsubscribe(queue)
        finally:
            async with ws_count_lock:
                active_ws_count = max(0, active_ws_count - 1)

    return app
