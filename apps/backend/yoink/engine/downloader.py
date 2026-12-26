"""Native async segmented HTTP/HTTPS download engine built on httpx streaming."""

from __future__ import annotations

import asyncio
import os
import secrets
import shutil
import time
from collections import deque
from collections.abc import Awaitable, Callable, Mapping
from pathlib import Path
from urllib.parse import urljoin

import httpx

from yoink.core.errors import (
    FileTooLargeError,
    RemoteFileChangedError,
    RemoteHttpError,
    SignedUrlExpiredError,
    YoinkError,
)
from yoink.core.paths import check_disk_space, open_nofollow, resolve_contained_path
from yoink.engine.assembler import assemble_segments_sync
from yoink.engine.auto_tuner import ConnectionAutoTuner
from yoink.engine.base import (
    DownloadJobContext,
    DownloadProgressUpdate,
    EngineExecutionResult,
    EventCallback,
    MetadataCallback,
    ProbeResult,
    ProgressCallback,
    SegmentStateSnapshot,
)
from yoink.engine.direct_writer import (
    DIRECT_TEMP_MARKER,
    DirectFileWriter,
    direct_staging_path,
    finalize_direct_file_sync,
)
from yoink.engine.headers import (
    choose_filename,
    classify_http_status,
    parse_content_length,
    parse_content_range,
    parse_etag,
    parse_retry_after,
    parse_sha256_digest,
)
from yoink.engine.rate_limiter import CompositeRateLimiter, TokenBucketRateLimiter
from yoink.security.ssrf import (
    DnsResolver,
    PinnedAsyncHTTPTransport,
    is_same_origin,
    strip_cross_origin_headers,
    validate_url,
)


async def _read_error_snippet(response: httpx.Response, limit: int = 512) -> str:
    """Read at most limit bytes from an error response stream to prevent memory exhaustion."""
    chunks: list[bytes] = []
    remaining = limit
    async for chunk in response.aiter_bytes(chunk_size=None):
        if not chunk:
            continue
        take = chunk[:remaining]
        chunks.append(take)
        remaining -= len(take)
        if remaining <= 0:
            break
    return b"".join(chunks).decode("utf-8", errors="replace")


def _same_filesystem(path_a: Path, path_b: Path) -> bool:
    def _nearest_dev(path: Path) -> int:
        probe = path.resolve(strict=False)
        while not probe.exists() and probe != probe.parent:
            probe = probe.parent
        return os.stat(probe).st_dev

    try:
        return _nearest_dev(path_a) == _nearest_dev(path_b)
    except OSError:
        return True

_REDIRECT_STATUSES: frozenset[int] = frozenset({301, 302, 303, 307, 308})
_RNG = secrets.SystemRandom()
_SPEED_WINDOW_SECONDS = 2.0


class _RangeFallbackSignal(Exception):
    """Internal control signal triggering automatic fallback to single-stream download."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class _StopSignal(Exception):
    """Internal control signal for cooperative pause or cancel."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class _SpeedTracker:
    """Computes real rolling throughput in bytes/second from measured network reads."""

    def __init__(self, window_seconds: float = _SPEED_WINDOW_SECONDS) -> None:
        self._window = window_seconds
        self._samples: deque[tuple[float, int]] = deque()
        self._total = 0

    def add(self, num_bytes: int) -> None:
        now = time.monotonic()
        self._samples.append((now, num_bytes))
        self._total += num_bytes
        self._prune(now)

    def _prune(self, now: float) -> None:
        cutoff = now - self._window
        while self._samples and self._samples[0][0] < cutoff:
            _, old = self._samples.popleft()
            self._total -= old

    def speed_bps(self) -> int:
        now = time.monotonic()
        self._prune(now)
        if not self._samples or self._total <= 0:
            return 0
        span = max(0.1, now - self._samples[0][0])
        return int(self._total / span)


def plan_segments(
    *,
    total_bytes: int | None,
    supports_range: bool,
    max_connections: int,
    min_segment_size_bytes: int,
    direct_mode: bool = False,
) -> list[SegmentStateSnapshot]:
    """Partition a download into verified byte ranges or a single stream segment."""
    if total_bytes == 0:
        return [
            SegmentStateSnapshot(
                segment_index=0,
                start_byte=0,
                end_byte=None,
                downloaded_bytes=0,
                state="COMPLETED",
                temp_filename="seg_0000.part",
            )
        ]

    if (
        total_bytes is None
        or not supports_range
        or max_connections <= 1
        or total_bytes < min_segment_size_bytes * 2
    ):
        end_byte = (total_bytes - 1) if total_bytes is not None else None
        temp_name = (
            DIRECT_TEMP_MARKER if (direct_mode and end_byte is not None) else "seg_0000.part"
        )
        return [
            SegmentStateSnapshot(
                segment_index=0,
                start_byte=0,
                end_byte=end_byte,
                downloaded_bytes=0,
                state="PENDING",
                temp_filename=temp_name,
            )
        ]

    count = min(max_connections, max(1, total_bytes // min_segment_size_bytes))
    if count <= 1:
        return [
            SegmentStateSnapshot(
                segment_index=0,
                start_byte=0,
                end_byte=total_bytes - 1,
                downloaded_bytes=0,
                state="PENDING",
                temp_filename=DIRECT_TEMP_MARKER if direct_mode else "seg_0000.part",
            )
        ]

    base_size, remainder = divmod(total_bytes, count)
    segments: list[SegmentStateSnapshot] = []
    offset = 0
    for idx in range(count):
        seg_len = base_size + (1 if idx < remainder else 0)
        end_byte = offset + seg_len - 1
        segments.append(
            SegmentStateSnapshot(
                segment_index=idx,
                start_byte=offset,
                end_byte=end_byte,
                downloaded_bytes=0,
                state="PENDING",
                temp_filename=DIRECT_TEMP_MARKER if direct_mode else f"seg_{idx:04d}.part",
            )
        )
        offset = end_byte + 1
    return segments


def try_split_largest_segment(
    segments: list[SegmentStateSnapshot],
    *,
    next_segment_index: int,
    min_segment_size_bytes: int,
    direct_mode: bool = False,
) -> SegmentStateSnapshot | None:
    """IDM-style dynamic work-stealing: split the largest unfinished ranged segment in half.

    Safe on single-threaded asyncio because there is no await between computing the split point
    and updating donor.end_byte. Running workers re-read seg.end_byte on every chunk.
    """
    best_donor: SegmentStateSnapshot | None = None
    best_remaining = 0
    min_split_remaining = max(min_segment_size_bytes * 2, 1_048_576)

    for seg in segments:
        if seg.end_byte is None or seg.state not in ("ACTIVE", "PENDING"):
            continue
        cursor = seg.start_byte + seg.downloaded_bytes
        remaining = seg.end_byte - cursor + 1
        if remaining >= min_split_remaining and remaining > best_remaining:
            best_remaining = remaining
            best_donor = seg

    if best_donor is None or best_donor.end_byte is None:
        return None

    cursor = best_donor.start_byte + best_donor.downloaded_bytes
    half = best_remaining // 2
    if half < max(min_segment_size_bytes, 524_288):
        return None
    mid = cursor + half - 1
    old_end = best_donor.end_byte
    if mid < cursor or mid >= old_end:
        return None

    new_seg = SegmentStateSnapshot(
        segment_index=next_segment_index,
        start_byte=mid + 1,
        end_byte=old_end,
        downloaded_bytes=0,
        state="PENDING",
        temp_filename=DIRECT_TEMP_MARKER if direct_mode else f"seg_{next_segment_index:04d}.part",
    )
    best_donor.end_byte = mid
    segments.append(new_seg)
    return new_seg


async def _sleep_interruptible(
    seconds: float,
    pause_event: asyncio.Event,
    cancel_event: asyncio.Event,
) -> None:
    if seconds <= 0:
        if cancel_event.is_set():
            raise _StopSignal("cancelled")
        if pause_event.is_set():
            raise _StopSignal("paused")
        return

    wait_pause = asyncio.create_task(pause_event.wait())
    wait_cancel = asyncio.create_task(cancel_event.wait())
    try:
        done, pending = await asyncio.wait(
            {wait_pause, wait_cancel},
            timeout=seconds,
            return_when=asyncio.FIRST_COMPLETED,
        )
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        if cancel_event.is_set():
            raise _StopSignal("cancelled")
        if pause_event.is_set():
            raise _StopSignal("paused")
    except asyncio.CancelledError:
        for task in (wait_pause, wait_cancel):
            task.cancel()
        await asyncio.gather(wait_pause, wait_cancel, return_exceptions=True)
        raise


def _segment_expected_length(seg: SegmentStateSnapshot) -> int | None:
    if seg.end_byte is None:
        return None
    return (seg.end_byte - seg.start_byte) + 1


def _build_remote_error(
    status_code: int,
    url: str,
    headers: httpx.Headers,
    body_snippet: str = "",
) -> YoinkError:
    code, message, retryable = classify_http_status(status_code, url, body_snippet)
    if code == "SIGNED_URL_EXPIRED":
        return SignedUrlExpiredError(message, details={"remote_status": status_code})
    retry_after = (
        parse_retry_after(headers.get("retry-after")) if status_code in (429, 503) else None
    )
    return RemoteHttpError(
        message,
        remote_status=status_code,
        code=code,
        retryable=retryable,
        retry_after_seconds=retry_after,
    )


def _validators_conflict(
    *,
    persisted_etag: str | None,
    persisted_last_modified: str | None,
    persisted_total_bytes: int | None,
    probe: ProbeResult,
) -> bool:
    if persisted_total_bytes is not None and probe.total_bytes is not None:
        if probe.total_bytes != persisted_total_bytes:
            return True

    if persisted_etag:
        if probe.etag is None:
            # Server stopped providing ETag validator; cannot verify byte equivalence safely
            return True
        if probe.etag != persisted_etag:
            return True
        return False

    if persisted_last_modified:
        if probe.last_modified is None:
            return True
        if probe.last_modified != persisted_last_modified:
            return True
        return False

    return False


class HttpDownloadEngine:
    """Segmented HTTP/HTTPS download engine with SSRF protection and safe resume."""

    def __init__(
        self,
        *,
        allowed_download_root: Path,
        temp_root: Path,
        global_rate_limiter: TokenBucketRateLimiter,
        allow_private_network: bool = False,
        min_segment_size_bytes: int = 2_097_152,
        max_file_size_bytes: int = 107_374_182_400,
        min_free_disk_bytes: int = 104_857_600,
        max_redirects: int = 10,
        request_timeout_seconds: float = 30.0,
        connect_timeout_seconds: float = 10.0,
        chunk_size_bytes: int = 65_536,
        segment_persist_interval_seconds: float = 0.25,
        dns_resolver: DnsResolver | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.allowed_download_root = allowed_download_root
        self.temp_root = temp_root
        self.global_rate_limiter = global_rate_limiter
        self.allow_private_network = allow_private_network
        self.min_segment_size_bytes = min_segment_size_bytes
        self.max_file_size_bytes = max_file_size_bytes
        self.min_free_disk_bytes = min_free_disk_bytes
        self.max_redirects = max_redirects
        self.request_timeout_seconds = request_timeout_seconds
        self.connect_timeout_seconds = connect_timeout_seconds
        self.chunk_size_bytes = chunk_size_bytes
        self.segment_persist_interval_seconds = segment_persist_interval_seconds
        self.dns_resolver = dns_resolver
        self.transport = transport

    def _create_client(self, max_connections: int) -> httpx.AsyncClient:
        timeout = httpx.Timeout(
            timeout=self.request_timeout_seconds,
            connect=self.connect_timeout_seconds,
            read=self.request_timeout_seconds,
            write=self.request_timeout_seconds,
        )
        limits = httpx.Limits(
            max_connections=max(64, max_connections) + 4,
            max_keepalive_connections=max(64, max_connections),
        )
        transport: httpx.AsyncBaseTransport = (
            self.transport
            if self.transport is not None
            else PinnedAsyncHTTPTransport(
                allow_private_network=self.allow_private_network,
                dns_resolver=self.dns_resolver,
                limits=limits,
                verify=True,
            )
        )
        return httpx.AsyncClient(
            follow_redirects=False,
            trust_env=False,
            timeout=timeout,
            limits=limits,
            transport=transport,
        )

    async def _send_with_redirects(
        self,
        client: httpx.AsyncClient,
        method: str,
        url: str,
        headers: Mapping[str, str],
        *,
        stream: bool = False,
    ) -> tuple[httpx.Response, str, int, dict[str, str]]:
        """Execute HTTP request following redirects manually with SSRF & header stripping."""
        current_url = url
        current_headers = dict(headers)
        current_method = method.upper()
        redirects = 0

        while True:
            validated = await validate_url(
                current_url,
                allow_private_network=self.allow_private_network,
                resolver=self.dns_resolver,
            )
            current_url = validated.url

            request = client.build_request(current_method, current_url, headers=current_headers)
            response = await client.send(request, stream=stream)

            if response.status_code in _REDIRECT_STATUSES:
                location = response.headers.get("location")
                await response.aclose()
                if not location:
                    raise RemoteHttpError(
                        f"Redirect response (HTTP {response.status_code}) missing Location header.",
                        remote_status=response.status_code,
                        code="INVALID_REDIRECT",
                        retryable=False,
                    )
                redirects += 1
                if redirects > self.max_redirects:
                    raise RemoteHttpError(
                        f"Exceeded maximum redirect limit ({self.max_redirects}).",
                        code="TOO_MANY_REDIRECTS",
                        retryable=False,
                    )
                next_url = urljoin(current_url, location.strip())
                # Strip credentials and cookies before crossing origins
                if not is_same_origin(current_url, next_url):
                    current_headers = strip_cross_origin_headers(current_headers)
                if response.status_code == 303 and current_method not in ("GET", "HEAD"):
                    current_method = "GET"
                current_url = next_url
                continue

            return response, current_url, redirects, current_headers

    async def _probe_with_client(
        self,
        client: httpx.AsyncClient,
        url: str,
        headers: Mapping[str, str] | None = None,
    ) -> ProbeResult:
        base_headers = dict(headers or {})
        base_headers["Accept-Encoding"] = "identity"

        total_bytes: int | None = None
        supports_range = False
        etag_raw: str | None = None
        etag_is_weak = False
        last_modified: str | None = None
        content_type: str | None = None
        content_disposition: str | None = None
        suggested_sha256: str | None = None
        final_url = url
        redirect_count = 0
        range_fallback_reason: str | None = None
        need_range_get = False

        head_resp: httpx.Response | None = None
        try:
            head_resp, final_url, redirect_count, _ = await self._send_with_redirects(
                client,
                "HEAD",
                url,
                base_headers,
                stream=True,
            )
            if 200 <= head_resp.status_code < 300:
                etag_info = parse_etag(head_resp.headers.get("etag"))
                if etag_info is not None:
                    etag_raw = etag_info.raw
                    etag_is_weak = etag_info.is_weak
                last_modified = head_resp.headers.get("last-modified")
                content_type = head_resp.headers.get("content-type")
                content_disposition = head_resp.headers.get("content-disposition")
                suggested_sha256 = parse_sha256_digest(
                    head_resp.headers.get("repr-digest"),
                    head_resp.headers.get("digest"),
                )
                content_encoding = (head_resp.headers.get("content-encoding") or "").strip().lower()
                if content_encoding in ("", "identity"):
                    total_bytes = parse_content_length(head_resp.headers.get("content-length"))
                accept_ranges = (head_resp.headers.get("accept-ranges") or "").strip().lower()
                if etag_is_weak:
                    supports_range = False
                    range_fallback_reason = (
                        "Server returned a weak ETag; using single-stream download for safety."
                    )
                elif accept_ranges == "bytes" and content_encoding in ("", "identity"):
                    need_range_get = True
                else:
                    need_range_get = total_bytes is None
            elif head_resp.status_code in (400, 403, 405, 501):
                # Some servers reject HEAD; fall back cleanly to GET Range: bytes=0-0
                need_range_get = True
            else:
                body_snippet = await _read_error_snippet(head_resp, 512)
                raise _build_remote_error(
                    head_resp.status_code, final_url, head_resp.headers, body_snippet
                )
        finally:
            if head_resp is not None:
                await head_resp.aclose()

        if need_range_get:
            range_headers = dict(base_headers)
            range_headers["Range"] = "bytes=0-0"
            range_resp: httpx.Response | None = None
            try:
                range_resp, range_final_url, range_redirects, _ = await self._send_with_redirects(
                    client,
                    "GET",
                    url,
                    range_headers,
                    stream=True,
                )
                final_url = range_final_url
                redirect_count = max(redirect_count, range_redirects)

                if range_resp.status_code == 206:
                    range_info = parse_content_range(range_resp.headers.get("content-range"))
                    r_etag = parse_etag(range_resp.headers.get("etag"))
                    r_lm = range_resp.headers.get("last-modified")
                    r_encoding = (range_resp.headers.get("content-encoding") or "").strip().lower()

                    if r_etag is not None:
                        if etag_raw is not None and r_etag.raw != etag_raw:
                            supports_range = False
                            range_fallback_reason = (
                                "ETag differed between HEAD and Range probe; "
                                "falling back to single-stream."
                            )
                        etag_raw = r_etag.raw
                        etag_is_weak = r_etag.is_weak
                    if r_lm and not last_modified:
                        last_modified = r_lm
                    if not content_type:
                        content_type = range_resp.headers.get("content-type")
                    if not content_disposition:
                        content_disposition = range_resp.headers.get("content-disposition")
                    if not suggested_sha256:
                        suggested_sha256 = parse_sha256_digest(
                            range_resp.headers.get("repr-digest"),
                            range_resp.headers.get("digest"),
                        )

                    if r_encoding not in ("", "identity"):
                        supports_range = False
                        range_fallback_reason = (
                            "Server applied Content-Encoding on Range probe; "
                            "falling back to single-stream."
                        )
                    elif etag_is_weak:
                        supports_range = False
                        range_fallback_reason = (
                            "Server returned a weak ETag; using single-stream download for safety."
                        )
                    elif range_info is None or range_info.start != 0 or range_info.end != 0:
                        supports_range = False
                        range_fallback_reason = (
                            "Server returned invalid or mismatched Content-Range; "
                            "falling back to single-stream."
                        )
                    elif range_info.total is None:
                        supports_range = False
                        range_fallback_reason = (
                            "Server omitted total size in Content-Range; "
                            "falling back to single-stream."
                        )
                    elif total_bytes is not None and range_info.total != total_bytes:
                        supports_range = False
                        range_fallback_reason = (
                            "Content-Range total size differed from Content-Length; "
                            "falling back to single-stream."
                        )
                        total_bytes = range_info.total
                    else:
                        if range_fallback_reason is None:
                            supports_range = True
                        total_bytes = range_info.total
                elif range_resp.status_code == 200:
                    supports_range = False
                    if not etag_raw:
                        r_etag = parse_etag(range_resp.headers.get("etag"))
                        if r_etag is not None:
                            etag_raw = r_etag.raw
                            etag_is_weak = r_etag.is_weak
                    if not last_modified:
                        last_modified = range_resp.headers.get("last-modified")
                    if not content_type:
                        content_type = range_resp.headers.get("content-type")
                    if not content_disposition:
                        content_disposition = range_resp.headers.get("content-disposition")
                    if not suggested_sha256:
                        suggested_sha256 = parse_sha256_digest(
                            range_resp.headers.get("repr-digest"),
                            range_resp.headers.get("digest"),
                        )
                    r_encoding = (range_resp.headers.get("content-encoding") or "").strip().lower()
                    if total_bytes is None and r_encoding in ("", "identity"):
                        total_bytes = parse_content_length(range_resp.headers.get("content-length"))
                    range_fallback_reason = (
                        "Server ignored Range header (returned HTTP 200); using single-stream."
                    )
                elif range_resp.status_code == 416:
                    # Check if remote file is empty (Content-Range: bytes */0)
                    cr_raw = (range_resp.headers.get("content-range") or "").strip().lower()
                    if cr_raw == "bytes */0":
                        total_bytes = 0
                        supports_range = False
                    else:
                        raise _build_remote_error(
                            range_resp.status_code, final_url, range_resp.headers
                        )
                else:
                    snippet = await _read_error_snippet(range_resp, 512)
                    raise _build_remote_error(
                        range_resp.status_code, final_url, range_resp.headers, snippet
                    )
            finally:
                if range_resp is not None:
                    await range_resp.aclose()

        if total_bytes is not None and total_bytes > self.max_file_size_bytes:
            raise FileTooLargeError(
                f"Remote file size ({total_bytes} bytes) exceeds configured limit "
                f"({self.max_file_size_bytes} bytes).",
                details={"total_bytes": total_bytes, "max_bytes": self.max_file_size_bytes},
            )

        return ProbeResult(
            final_url=final_url,
            total_bytes=total_bytes,
            supports_range=supports_range,
            etag=etag_raw,
            etag_is_weak=etag_is_weak,
            last_modified=last_modified,
            content_type=content_type,
            content_disposition=content_disposition,
            suggested_sha256=suggested_sha256,
            redirect_count=redirect_count,
            range_fallback_reason=range_fallback_reason,
        )

    async def probe(
        self,
        url: str,
        headers: Mapping[str, str] | None = None,
    ) -> ProbeResult:
        """Probe remote resource with SSRF validation, HEAD, and explicit Range 0-0 check."""
        async with self._create_client(max_connections=2) as client:
            try:
                return await self._probe_with_client(client, url, headers)
            except (
                httpx.TimeoutException,
                httpx.TransportError,
                httpx.RemoteProtocolError,
            ) as exc:
                raise RemoteHttpError(
                    f"Network error while probing remote server: {type(exc).__name__}",
                    code="NETWORK_ERROR",
                    retryable=True,
                ) from exc

    def _reconcile_segments_on_disk(
        self,
        ctx: DownloadJobContext,
        segments: list[SegmentStateSnapshot],
    ) -> list[SegmentStateSnapshot]:
        ctx.temp_dir.mkdir(parents=True, exist_ok=True)
        for seg in segments:
            part_path = resolve_contained_path(self.temp_root, ctx.download_id, seg.temp_filename)
            if not part_path.exists():
                seg.downloaded_bytes = 0
                seg.state = "PENDING"
                continue
            disk_size = part_path.stat().st_size
            reconciled = min(seg.downloaded_bytes, disk_size)
            expected_len = _segment_expected_length(seg)
            if expected_len is not None:
                reconciled = min(reconciled, expected_len)
            if disk_size > reconciled:
                fd = open_nofollow(part_path, os.O_WRONLY)
                try:
                    os.ftruncate(fd, reconciled)
                finally:
                    os.close(fd)
            seg.downloaded_bytes = reconciled
            if expected_len is not None and reconciled == expected_len:
                seg.state = "COMPLETED"
            else:
                seg.state = "PAUSED" if reconciled > 0 else "PENDING"
        return segments

    def _clear_temp_parts(self, ctx: DownloadJobContext) -> None:
        job_temp = resolve_contained_path(self.temp_root, ctx.download_id)
        if job_temp.exists():
            shutil.rmtree(job_temp, ignore_errors=True)
        job_temp.mkdir(parents=True, exist_ok=True)

    async def _download_segment(
        self,
        client: httpx.AsyncClient,
        ctx: DownloadJobContext,
        seg: SegmentStateSnapshot,
        *,
        use_range: bool,
        expected_etag: str | None,
        expected_last_modified: str | None,
        rate_limiter: CompositeRateLimiter,
        speed_tracker: _SpeedTracker,
        active_counter: dict[str, int],
        on_segment_activity: Callable[[], None],
        direct_writer: DirectFileWriter | None = None,
        throttle_state: dict[str, bool] | None = None,
    ) -> None:
        expected_len = _segment_expected_length(seg)
        if expected_len is not None and seg.downloaded_bytes >= expected_len:
            seg.state = "COMPLETED"
            return

        part_path = (
            None
            if direct_writer is not None
            else resolve_contained_path(self.temp_root, ctx.download_id, seg.temp_filename)
        )
        attempt = 0

        while True:
            if ctx.cancel_event.is_set():
                raise _StopSignal("cancelled")
            if ctx.pause_event.is_set():
                raise _StopSignal("paused")

            req_headers = dict(ctx.headers)
            req_headers["Accept-Encoding"] = "identity"

            start_offset = seg.start_byte + seg.downloaded_bytes
            requested_end = seg.end_byte
            if use_range:
                if requested_end is not None and start_offset > requested_end:
                    seg.state = "COMPLETED"
                    seg.last_error = None
                    on_segment_activity()
                    return
                if requested_end is not None:
                    req_headers["Range"] = f"bytes={start_offset}-{requested_end}"
                else:
                    req_headers["Range"] = f"bytes={start_offset}-"
                validator = expected_etag or expected_last_modified
                if validator:
                    req_headers["If-Range"] = validator

            response: httpx.Response | None = None
            counted_active = False
            try:
                seg.state = "ACTIVE"
                response, resp_url, _, _ = await self._send_with_redirects(
                    client,
                    "GET",
                    ctx.url,
                    req_headers,
                    stream=True,
                )

                # Validate server validator consistency on every live segment response
                resp_etag = parse_etag(response.headers.get("etag"))
                resp_lm = response.headers.get("last-modified")
                if expected_etag and resp_etag is not None and resp_etag.raw != expected_etag:
                    raise RemoteFileChangedError(
                        "Remote file ETag changed during download.",
                        details={"expected_etag": expected_etag, "actual_etag": resp_etag.raw},
                    )
                if (
                    not expected_etag
                    and expected_last_modified
                    and resp_lm is not None
                    and resp_lm != expected_last_modified
                ):
                    raise RemoteFileChangedError(
                        "Remote file Last-Modified changed during download."
                    )

                # Reject non-identity Content-Encoding since byte ranges/sizes would be corrupted
                resp_encoding = (response.headers.get("content-encoding") or "").strip().lower()
                if resp_encoding not in ("", "identity"):
                    if use_range:
                        raise _RangeFallbackSignal(
                            f"Server applied Content-Encoding '{resp_encoding}'; "
                            "falling back to single-stream."
                        )
                    raise RemoteHttpError(
                        f"Remote server ignored Accept-Encoding: identity ({resp_encoding}).",
                        code="UNSUPPORTED_CONTENT_ENCODING",
                        retryable=False,
                    )

                if use_range:
                    if response.status_code == 200:
                        if (
                            expected_etag
                            and resp_etag is not None
                            and resp_etag.raw != expected_etag
                        ):
                            raise RemoteFileChangedError("Remote file changed during range fetch.")
                        raise _RangeFallbackSignal(
                            "Server returned HTTP 200 instead of 206 during segmented transfer; "
                            "falling back to single-stream."
                        )
                    if response.status_code == 416:
                        if expected_len is not None and seg.downloaded_bytes == expected_len:
                            seg.state = "COMPLETED"
                            return
                        raise _RangeFallbackSignal(
                            "Server returned HTTP 416 for incomplete range; "
                            "falling back to single-stream."
                        )
                    if response.status_code != 206:
                        if response.status_code in (429, 503) and throttle_state is not None:
                            throttle_state["hit_rate_limit"] = True
                            throttle_state["cooldown_until"] = time.monotonic() + 30.0  # type: ignore[assignment]
                        snippet = await _read_error_snippet(response, 512)
                        raise _build_remote_error(
                            response.status_code, resp_url, response.headers, snippet
                        )
                    if resp_etag is not None and resp_etag.is_weak:
                        raise _RangeFallbackSignal(
                            "Server returned weak ETag during segmented transfer; "
                            "falling back to single-stream."
                        )
                    range_info = parse_content_range(response.headers.get("content-range"))
                    if range_info is None or range_info.start != start_offset:
                        raise _RangeFallbackSignal(
                            "Server returned mismatched Content-Range during segmented transfer; "
                            "falling back to single-stream."
                        )
                    if requested_end is not None and range_info.end != requested_end:
                        if range_info.end > requested_end or range_info.end < start_offset:
                            raise _RangeFallbackSignal(
                                "Server returned invalid Content-Range end byte; "
                                "falling back to single-stream."
                            )
                    # Check if another worker stole bytes while this GET was in flight
                    current_expected = _segment_expected_length(seg)
                    if current_expected is not None and seg.downloaded_bytes >= current_expected:
                        seg.state = "COMPLETED"
                        seg.last_error = None
                        on_segment_activity()
                        return
                else:
                    if not (200 <= response.status_code < 300):
                        snippet = await _read_error_snippet(response, 512)
                        raise _build_remote_error(
                            response.status_code, resp_url, response.headers, snippet
                        )
                    # Single-stream download always starts from byte 0
                    seg.downloaded_bytes = 0

                active_counter["count"] += 1
                counted_active = True

                if direct_writer is not None:
                    # Direct-offset pwrite path: coalesce up to 512 KiB per atomic kernel write
                    write_buf = bytearray()
                    buf_flush_bytes = 524_288
                    last_flush = time.monotonic()
                    last_notify = last_flush

                    def _flush_direct_buf(buf: bytearray = write_buf) -> None:
                        if not buf:
                            return
                        write_offset = seg.start_byte + seg.downloaded_bytes
                        direct_writer.write_at(write_offset, buf)
                        seg.downloaded_bytes += len(buf)
                        buf.clear()

                    try:
                        async for chunk in response.aiter_bytes(chunk_size=None):
                            if ctx.cancel_event.is_set():
                                _flush_direct_buf()
                                raise _StopSignal("cancelled")
                            if ctx.pause_event.is_set():
                                _flush_direct_buf()
                                raise _StopSignal("paused")
                            if not chunk:
                                continue

                            # Dynamic boundary check (work-stealing may shrink seg.end_byte)
                            expected_len = _segment_expected_length(seg)
                            if expected_len is not None:
                                remaining = expected_len - (seg.downloaded_bytes + len(write_buf))
                                if remaining <= 0:
                                    break
                                if len(chunk) > remaining:
                                    chunk = chunk[:remaining]

                            if seg.start_byte + seg.downloaded_bytes + len(write_buf) + len(
                                chunk
                            ) > self.max_file_size_bytes:
                                _flush_direct_buf()
                                raise FileTooLargeError(
                                    f"Download exceeded maximum allowed file size "
                                    f"({self.max_file_size_bytes} bytes)."
                                )

                            await rate_limiter.acquire(len(chunk))
                            write_buf.extend(chunk)
                            speed_tracker.add(len(chunk))

                            now = time.monotonic()
                            if (
                                len(write_buf) >= buf_flush_bytes
                                or now - last_flush >= self.segment_persist_interval_seconds
                            ):
                                _flush_direct_buf()
                                last_flush = now
                            if now - last_notify >= 0.25:
                                on_segment_activity()
                                last_notify = now
                    finally:
                        # Flush committed bytes (clamping if donor shrunk while awaiting acquire)
                        expected_now = _segment_expected_length(seg)
                        if expected_now is not None and write_buf:
                            allow = max(0, expected_now - seg.downloaded_bytes)
                            if len(write_buf) > allow:
                                del write_buf[allow:]
                        _flush_direct_buf()
                else:
                    assert part_path is not None
                    # Open .part file safely (O_NOFOLLOW) with 256 KiB write buffer
                    if seg.downloaded_bytes > 0:
                        fd = open_nofollow(part_path, os.O_RDWR | os.O_CREAT, 0o600)
                        file_ctx = os.fdopen(fd, "r+b", buffering=262_144)
                    else:
                        fd = open_nofollow(part_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                        file_ctx = os.fdopen(fd, "wb", buffering=262_144)
                    with file_ctx as handle:
                        handle.seek(seg.downloaded_bytes)
                        if seg.downloaded_bytes > 0:
                            handle.truncate(seg.downloaded_bytes)

                        last_flush = time.monotonic()
                        last_notify = last_flush
                        # chunk_size=None yields bytes as soon as received for live speed & pause
                        async for chunk in response.aiter_bytes(chunk_size=None):
                            if ctx.cancel_event.is_set():
                                handle.flush()
                                raise _StopSignal("cancelled")
                            if ctx.pause_event.is_set():
                                handle.flush()
                                raise _StopSignal("paused")
                            if not chunk:
                                continue

                            # Dynamic boundary check (work-stealing may shrink seg.end_byte)
                            expected_len = _segment_expected_length(seg)
                            if expected_len is not None:
                                remaining = expected_len - seg.downloaded_bytes
                                if remaining <= 0:
                                    break
                                if len(chunk) > remaining:
                                    chunk = chunk[:remaining]

                            if seg.start_byte + seg.downloaded_bytes + len(chunk) > (
                                self.max_file_size_bytes
                            ):
                                handle.flush()
                                raise FileTooLargeError(
                                    f"Download exceeded maximum allowed file size "
                                    f"({self.max_file_size_bytes} bytes)."
                                )

                            await rate_limiter.acquire(len(chunk))
                            handle.write(chunk)
                            seg.downloaded_bytes += len(chunk)
                            speed_tracker.add(len(chunk))

                            now = time.monotonic()
                            if now - last_notify >= 0.25:
                                on_segment_activity()
                                last_notify = now
                            if now - last_flush >= self.segment_persist_interval_seconds:
                                handle.flush()
                                last_flush = now

                        handle.flush()

                expected_len = _segment_expected_length(seg)
                if expected_len is not None and seg.downloaded_bytes < expected_len:
                    raise RemoteHttpError(
                        f"Stream ended prematurely at {seg.downloaded_bytes}/{expected_len} bytes.",
                        code="PREMATURE_EOF",
                        retryable=True,
                    )

                seg.state = "COMPLETED"
                seg.last_error = None
                on_segment_activity()
                return

            except (_StopSignal, _RangeFallbackSignal):
                raise
            except (RemoteFileChangedError, FileTooLargeError, SignedUrlExpiredError):
                seg.state = "FAILED"
                raise
            except YoinkError as exc:
                seg.last_error = exc.message
                if not exc.retryable or attempt >= ctx.max_retries:
                    seg.state = "FAILED"
                    raise
                attempt += 1
                seg.retry_count += 1
                delay = (
                    exc.retry_after_seconds
                    if isinstance(exc, RemoteHttpError) and exc.retry_after_seconds is not None
                    else min(30.0, 0.5 * (2 ** (attempt - 1))) * _RNG.uniform(0.5, 1.0)
                )
                await _sleep_interruptible(delay, ctx.pause_event, ctx.cancel_event)
            except (httpx.TimeoutException, httpx.TransportError, httpx.RemoteProtocolError) as exc:
                seg.last_error = f"Network error: {type(exc).__name__}"
                if attempt >= ctx.max_retries:
                    seg.state = "FAILED"
                    raise RemoteHttpError(
                        f"Network error after {attempt} retries: {type(exc).__name__}",
                        code="NETWORK_ERROR",
                        retryable=True,
                    ) from exc
                attempt += 1
                seg.retry_count += 1
                delay = min(30.0, 0.5 * (2 ** (attempt - 1))) * _RNG.uniform(0.5, 1.0)
                await _sleep_interruptible(delay, ctx.pause_event, ctx.cancel_event)
            finally:
                if counted_active:
                    active_counter["count"] = max(0, active_counter["count"] - 1)
                if response is not None:
                    await response.aclose()

    async def execute(
        self,
        ctx: DownloadJobContext,
        *,
        on_probe: MetadataCallback,
        on_progress: ProgressCallback,
        on_event: EventCallback,
        on_state_assembling: Callable[[], Awaitable[None]],
    ) -> EngineExecutionResult:
        """Probe, download (segmented with safe fallback), verify, and atomically assemble."""
        ctx.temp_dir.mkdir(parents=True, exist_ok=True)
        job_limiter = (
            TokenBucketRateLimiter(ctx.speed_limit_bps)
            if ctx.speed_limit_bps and ctx.speed_limit_bps > 0
            else None
        )
        rate_limiter = CompositeRateLimiter(self.global_rate_limiter, job_limiter)
        speed_tracker = _SpeedTracker()
        active_counter = {"count": 0}

        async with self._create_client(max_connections=ctx.max_connections) as client:
            probe_attempt = 0
            while True:
                try:
                    probe = await self._probe_with_client(client, ctx.url, ctx.headers)
                    break
                except (
                    httpx.TimeoutException,
                    httpx.TransportError,
                    httpx.RemoteProtocolError,
                ) as exc:
                    if probe_attempt >= ctx.max_retries:
                        raise RemoteHttpError(
                            f"Network error while probing after {probe_attempt} retries: "
                            f"{type(exc).__name__}",
                            code="NETWORK_ERROR",
                            retryable=True,
                        ) from exc
                    probe_attempt += 1
                    delay = min(30.0, 0.5 * (2 ** (probe_attempt - 1))) * _RNG.uniform(0.5, 1.0)
                    try:
                        await _sleep_interruptible(delay, ctx.pause_event, ctx.cancel_event)
                    except _StopSignal as stop:
                        persisted_sum = sum(s.downloaded_bytes for s in ctx.persisted_segments)
                        return EngineExecutionResult(
                            status="cancelled" if stop.reason == "cancelled" else "paused",
                            final_url=ctx.url,
                            total_bytes=ctx.persisted_total_bytes,
                            downloaded_bytes=persisted_sum,
                            supports_range=bool(ctx.persisted_supports_range),
                            etag=ctx.persisted_etag,
                            last_modified=ctx.persisted_last_modified,
                            content_type=None,
                        )

            if ctx.cancel_event.is_set():
                return EngineExecutionResult(
                    status="cancelled",
                    final_url=probe.final_url,
                    total_bytes=probe.total_bytes,
                    downloaded_bytes=sum(s.downloaded_bytes for s in ctx.persisted_segments),
                    supports_range=probe.supports_range,
                    etag=probe.etag,
                    last_modified=probe.last_modified,
                    content_type=probe.content_type,
                )

            if ctx.pause_event.is_set():
                return EngineExecutionResult(
                    status="paused",
                    final_url=probe.final_url,
                    total_bytes=probe.total_bytes,
                    downloaded_bytes=sum(s.downloaded_bytes for s in ctx.persisted_segments),
                    supports_range=probe.supports_range,
                    etag=probe.etag,
                    last_modified=probe.last_modified,
                    content_type=probe.content_type,
                )

            # Decide filename (respect explicit user name; otherwise update from probe headers)
            chosen_filename = (
                ctx.filename
                if ctx.explicit_filename
                else choose_filename(
                    explicit_name=None,
                    content_disposition=probe.content_disposition,
                    url=probe.final_url,
                    content_type=probe.content_type,
                )
            )
            ctx.filename = chosen_filename

            supports_range = probe.supports_range
            segments: list[SegmentStateSnapshot]

            if ctx.is_resume and ctx.persisted_segments:
                # Re-validate remote resource identity before reusing any partial bytes
                if _validators_conflict(
                    persisted_etag=ctx.persisted_etag,
                    persisted_last_modified=ctx.persisted_last_modified,
                    persisted_total_bytes=ctx.persisted_total_bytes,
                    probe=probe,
                ):
                    raise RemoteFileChangedError(
                        "Remote file changed since download was paused; "
                        "cannot safely resume partial data.",
                        details={
                            "persisted_etag": ctx.persisted_etag,
                            "current_etag": probe.etag,
                            "persisted_total_bytes": ctx.persisted_total_bytes,
                            "current_total_bytes": probe.total_bytes,
                        },
                    )

                if not supports_range and len(ctx.persisted_segments) > 1:
                    self._clear_temp_parts(ctx)
                    segments = plan_segments(
                        total_bytes=probe.total_bytes,
                        supports_range=False,
                        max_connections=1,
                        min_segment_size_bytes=self.min_segment_size_bytes,
                    )
                    await on_event(
                        "range_fallback",
                        "Server no longer supports Range requests on resume; "
                        "restarting single-stream.",
                        {},
                    )
                elif not supports_range:
                    # Single-stream server cannot resume mid-stream reliably
                    self._clear_temp_parts(ctx)
                    segments = plan_segments(
                        total_bytes=probe.total_bytes,
                        supports_range=False,
                        max_connections=1,
                        min_segment_size_bytes=self.min_segment_size_bytes,
                    )
                    await on_event(
                        "range_fallback",
                        "Single-stream server does not support Range resume; "
                        "restarting from byte 0.",
                        {},
                    )
                else:
                    is_existing_direct = any(
                        s.temp_filename == DIRECT_TEMP_MARKER for s in ctx.persisted_segments
                    )
                    if is_existing_direct and probe.total_bytes is not None:
                        segments = list(ctx.persisted_segments)
                        direct_path = direct_staging_path(
                            self.allowed_download_root, ctx.target_dir, ctx.download_id
                        )
                        actual_disk = direct_path.stat().st_size if direct_path.exists() else 0
                        if actual_disk < probe.total_bytes:
                            for seg in segments:
                                seg.downloaded_bytes = 0
                                seg.state = "PENDING"
                    else:
                        segments = self._reconcile_segments_on_disk(
                            ctx, list(ctx.persisted_segments)
                        )
                    await on_event(
                        "resumed",
                        "Validated remote file identity and resumed transfer.",
                        {},
                    )
            else:
                self._clear_temp_parts(ctx)
                use_direct_new = (
                    supports_range and probe.total_bytes is not None and probe.total_bytes > 0
                )
                segments = plan_segments(
                    total_bytes=probe.total_bytes,
                    supports_range=supports_range,
                    max_connections=ctx.max_connections,
                    min_segment_size_bytes=self.min_segment_size_bytes,
                    direct_mode=use_direct_new,
                )

            direct_mode = (
                supports_range
                and probe.total_bytes is not None
                and probe.total_bytes > 0
                and any(s.temp_filename == DIRECT_TEMP_MARKER for s in segments)
            )

            if probe.range_fallback_reason:
                await on_event("range_fallback", probe.range_fallback_reason, {})

            # Direct-offset pwrite needs only 1x remaining disk space (no 2x copy on finalize!)
            already_bytes = sum(s.downloaded_bytes for s in segments)
            remaining_bytes = (
                max(0, probe.total_bytes - already_bytes) if probe.total_bytes is not None else 0
            )
            if direct_mode:
                check_disk_space(ctx.target_dir, remaining_bytes, self.min_free_disk_bytes)
            elif _same_filesystem(ctx.target_dir, ctx.temp_dir):
                check_disk_space(ctx.target_dir, remaining_bytes * 2, self.min_free_disk_bytes)
            else:
                check_disk_space(ctx.target_dir, remaining_bytes, self.min_free_disk_bytes)
                check_disk_space(ctx.temp_dir, remaining_bytes, self.min_free_disk_bytes)

            await on_probe(probe, segments, chosen_filename)

            # Open direct-offset single file only after on_probe updates categorized ctx.target_dir
            direct_writer: DirectFileWriter | None = None
            direct_stage_file: Path | None = None
            if direct_mode and probe.total_bytes is not None:
                direct_stage_file = direct_staging_path(
                    self.allowed_download_root, ctx.target_dir, ctx.download_id
                )
                truncate_fresh = not (ctx.is_resume and direct_stage_file.exists())
                direct_writer = DirectFileWriter(
                    direct_stage_file,
                    probe.total_bytes,
                    truncate_fresh=truncate_fresh,
                )

            # Handle zero-byte remote file directly
            if probe.total_bytes == 0:
                part_path = resolve_contained_path(
                    self.temp_root, ctx.download_id, segments[0].temp_filename
                )
                fd = open_nofollow(part_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                os.close(fd)
                segments[0].state = "COMPLETED"
            else:
                # Download segments concurrently with automatic fallback to single-stream
                use_range = supports_range and len(segments) > 1
                if supports_range and len(segments) == 1 and segments[0].downloaded_bytes > 0:
                    use_range = True

                while True:
                    progress_dirty = asyncio.Event()

                    def mark_dirty(dirty_ev: asyncio.Event = progress_dirty) -> None:
                        dirty_ev.set()

                    reporter_stop = asyncio.Event()

                    async def report_loop(
                        dirty_ev: asyncio.Event = progress_dirty,
                        stop_ev: asyncio.Event = reporter_stop,
                        current_segments: list[SegmentStateSnapshot] = segments,
                    ) -> None:
                        report_interval = max(0.25, self.segment_persist_interval_seconds)
                        while not stop_ev.is_set():
                            try:
                                await asyncio.wait_for(
                                    dirty_ev.wait(),
                                    timeout=report_interval,
                                )
                                dirty_ev.clear()
                            except TimeoutError:
                                pass
                            await on_progress(
                                DownloadProgressUpdate(
                                    download_id=ctx.download_id,
                                    downloaded_bytes=sum(
                                        s.downloaded_bytes for s in current_segments
                                    ),
                                    total_bytes=probe.total_bytes,
                                    current_speed_bps=speed_tracker.speed_bps(),
                                    active_connections=active_counter["count"],
                                    segments=tuple(
                                        SegmentStateSnapshot(
                                            segment_index=s.segment_index,
                                            start_byte=s.start_byte,
                                            end_byte=s.end_byte,
                                            downloaded_bytes=s.downloaded_bytes,
                                            state=s.state,
                                            temp_filename=s.temp_filename,
                                            retry_count=s.retry_count,
                                            last_error=s.last_error,
                                        )
                                        for s in current_segments
                                    ),
                                )
                            )
                            # Coalesce rapid chunk notifications to avoid SQLite commit thrashing
                            await asyncio.sleep(report_interval)

                    reporter_task = asyncio.create_task(report_loop())
                    next_seg_index = max((s.segment_index for s in segments), default=-1) + 1
                    throttle_state: dict[str, float | bool] = {
                        "hit_rate_limit": False,
                        "cooldown_until": 0.0,
                    }
                    scale_ev = ctx.scale_event if ctx.scale_event is not None else asyncio.Event()
                    auto_tuner = ConnectionAutoTuner(window_seconds=10.0, min_gain_ratio=0.10)
                    last_auto_enabled = ctx.auto_tune

                    def _spawn_worker(
                        target_seg: SegmentStateSnapshot,
                        cur_use_range: bool = use_range,
                        on_activity: Callable[[], None] = mark_dirty,
                        dw: DirectFileWriter | None = direct_writer,
                        ts: dict[str, float | bool] = throttle_state,
                    ) -> asyncio.Task[None]:
                        return asyncio.create_task(
                            self._download_segment(
                                client,
                                ctx,
                                target_seg,
                                use_range=cur_use_range,
                                expected_etag=probe.etag,
                                expected_last_modified=probe.last_modified,
                                rate_limiter=rate_limiter,
                                speed_tracker=speed_tracker,
                                active_counter=active_counter,
                                on_segment_activity=on_activity,
                                direct_writer=dw,
                                throttle_state=ts,  # type: ignore[arg-type]
                            )
                        )

                    pending_tasks: set[asyncio.Task[None]] = {
                        _spawn_worker(seg) for seg in segments if seg.state != "COMPLETED"
                    }

                    def _maybe_split_more(
                        cur_use_range: bool = use_range,
                        ts: dict[str, float | bool] = throttle_state,
                        tasks: set[asyncio.Task[None]] = pending_tasks,
                        cur_segments: list[SegmentStateSnapshot] = segments,
                        cur_direct: bool = direct_mode,
                        on_activity: Callable[[], None] = mark_dirty,
                    ) -> None:
                        nonlocal next_seg_index
                        if not cur_use_range:
                            return
                        cooldown_until = float(ts["cooldown_until"])
                        if ts["hit_rate_limit"]:
                            if time.monotonic() < cooldown_until:
                                return
                            ts["hit_rate_limit"] = False
                            ts["cooldown_until"] = 0.0
                        max_total = max(32, ctx.max_connections * 4)
                        while len(tasks) < ctx.max_connections and len(cur_segments) < max_total:
                            stolen = try_split_largest_segment(
                                cur_segments,
                                next_segment_index=next_seg_index,
                                min_segment_size_bytes=self.min_segment_size_bytes,
                                direct_mode=cur_direct,
                            )
                            if stolen is None:
                                break
                            next_seg_index += 1
                            tasks.add(_spawn_worker(stolen))
                            on_activity()

                    _maybe_split_more()

                    fallback_reason: str | None = None
                    stop_status: str | None = None
                    first_error: BaseException | None = None

                    try:
                        while pending_tasks:
                            scale_task = asyncio.create_task(scale_ev.wait())
                            wait_set: set[asyncio.Task[object]] = set(pending_tasks)
                            wait_set.add(scale_task)
                            done, _ = await asyncio.wait(
                                wait_set,
                                timeout=2.0 if ctx.auto_tune else None,
                                return_when=asyncio.FIRST_COMPLETED,
                            )
                            if scale_task in done:
                                scale_ev.clear()
                                if not ctx.auto_tune:
                                    # Explicit manual selection overrides any prior 429 cooldown
                                    throttle_state["hit_rate_limit"] = False
                                    throttle_state["cooldown_until"] = 0.0
                                if ctx.auto_tune and not last_auto_enabled:
                                    auto_tuner.reset_window(
                                        time.monotonic(),
                                        sum(s.downloaded_bytes for s in segments),
                                        sum(s.retry_count for s in segments),
                                    )
                                last_auto_enabled = ctx.auto_tune
                                _maybe_split_more()
                            else:
                                scale_task.cancel()
                                await asyncio.gather(scale_task, return_exceptions=True)

                            for task in done:
                                if task is scale_task:
                                    continue
                                pending_tasks.discard(task)  # type: ignore[arg-type]
                                if task.cancelled():
                                    continue
                                exc = task.exception()
                                if exc is None:
                                    continue
                                if isinstance(exc, _RangeFallbackSignal):
                                    fallback_reason = exc.reason
                                elif isinstance(exc, _StopSignal):
                                    stop_status = exc.reason
                                elif first_error is None:
                                    first_error = exc

                            if fallback_reason or stop_status or first_error:
                                for task in pending_tasks:
                                    task.cancel()
                                if pending_tasks:
                                    await asyncio.gather(*pending_tasks, return_exceptions=True)
                                pending_tasks.clear()
                                break

                            if ctx.auto_tune and use_range and not auto_tuner.locked:
                                decision = auto_tuner.evaluate(
                                    now=time.monotonic(),
                                    downloaded_bytes=sum(s.downloaded_bytes for s in segments),
                                    retry_count=sum(s.retry_count for s in segments),
                                    current_connections=ctx.max_connections,
                                    hit_rate_limit=bool(throttle_state["hit_rate_limit"]),
                                )
                                if decision.action == "scale_up":
                                    ctx.max_connections = decision.new_connections
                                    await on_event(
                                        "auto_tune_scale",
                                        decision.reason,
                                        {
                                            "new_connections": decision.new_connections,
                                            "window_bps": decision.window_bps,
                                        },
                                    )
                                elif decision.action == "converge":
                                    ctx.max_connections = decision.new_connections
                                    await on_event(
                                        "auto_tune_converged",
                                        decision.reason,
                                        {
                                            "best_connections": decision.new_connections,
                                            "best_bps": decision.best_bps,
                                        },
                                    )
                                elif decision.action == "backoff":
                                    ctx.max_connections = decision.new_connections
                                    await on_event(
                                        "auto_tune_backoff",
                                        decision.reason,
                                        {"new_connections": decision.new_connections},
                                    )

                            _maybe_split_more()
                    finally:
                        reporter_stop.set()
                        progress_dirty.set()
                        reporter_task.cancel()
                        await asyncio.gather(reporter_task, return_exceptions=True)
                        if direct_writer is not None and (
                            fallback_reason or stop_status or first_error
                        ):
                            direct_writer.close()

                    if stop_status == "cancelled" or ctx.cancel_event.is_set():
                        return EngineExecutionResult(
                            status="cancelled",
                            final_url=probe.final_url,
                            total_bytes=probe.total_bytes,
                            downloaded_bytes=sum(s.downloaded_bytes for s in segments),
                            supports_range=supports_range,
                            etag=probe.etag,
                            last_modified=probe.last_modified,
                            content_type=probe.content_type,
                        )

                    if stop_status == "paused" or ctx.pause_event.is_set():
                        for seg in segments:
                            if seg.state == "ACTIVE":
                                seg.state = "PAUSED"
                        await on_progress(
                            DownloadProgressUpdate(
                                download_id=ctx.download_id,
                                downloaded_bytes=sum(s.downloaded_bytes for s in segments),
                                total_bytes=probe.total_bytes,
                                current_speed_bps=0,
                                active_connections=0,
                                segments=tuple(segments),
                            )
                        )
                        return EngineExecutionResult(
                            status="paused",
                            final_url=probe.final_url,
                            total_bytes=probe.total_bytes,
                            downloaded_bytes=sum(s.downloaded_bytes for s in segments),
                            supports_range=supports_range,
                            etag=probe.etag,
                            last_modified=probe.last_modified,
                            content_type=probe.content_type,
                        )

                    if first_error is not None and (
                        fallback_reason is None
                        or isinstance(
                            first_error,
                            (
                                RemoteFileChangedError,
                                FileTooLargeError,
                                SignedUrlExpiredError,
                            ),
                        )
                        or getattr(first_error, "code", None) == "SSRF_BLOCKED"
                    ):
                        raise first_error

                    if fallback_reason is not None:
                        if not use_range:
                            # Already in single-stream mode; treat as failure
                            raise RemoteHttpError(
                                fallback_reason,
                                code="RANGE_FALLBACK_FAILED",
                                retryable=False,
                            )
                        supports_range = False
                        use_range = False
                        if direct_writer is not None:
                            direct_writer.close()
                            direct_writer = None
                        if direct_stage_file is not None:
                            direct_stage_file.unlink(missing_ok=True)
                            direct_stage_file = None
                        direct_mode = False
                        self._clear_temp_parts(ctx)
                        segments = plan_segments(
                            total_bytes=probe.total_bytes,
                            supports_range=False,
                            max_connections=1,
                            min_segment_size_bytes=self.min_segment_size_bytes,
                        )
                        await on_event("range_fallback", fallback_reason, {})
                        await on_probe(
                            ProbeResult(
                                final_url=probe.final_url,
                                total_bytes=probe.total_bytes,
                                supports_range=False,
                                etag=probe.etag,
                                etag_is_weak=probe.etag_is_weak,
                                last_modified=probe.last_modified,
                                content_type=probe.content_type,
                                content_disposition=probe.content_disposition,
                                suggested_sha256=probe.suggested_sha256,
                                redirect_count=probe.redirect_count,
                                range_fallback_reason=fallback_reason,
                            ),
                            segments,
                            chosen_filename,
                        )
                        continue

                    if first_error is not None:
                        raise first_error

                    # All segment workers completed cleanly!
                    break

            await on_progress(
                DownloadProgressUpdate(
                    download_id=ctx.download_id,
                    downloaded_bytes=sum(s.downloaded_bytes for s in segments),
                    total_bytes=probe.total_bytes,
                    current_speed_bps=speed_tracker.speed_bps(),
                    active_connections=0,
                    segments=tuple(segments),
                )
            )

            if ctx.cancel_event.is_set():
                return EngineExecutionResult(
                    status="cancelled",
                    final_url=probe.final_url,
                    total_bytes=probe.total_bytes,
                    downloaded_bytes=sum(s.downloaded_bytes for s in segments),
                    supports_range=supports_range,
                    etag=probe.etag,
                    last_modified=probe.last_modified,
                    content_type=probe.content_type,
                )

            if ctx.pause_event.is_set():
                return EngineExecutionResult(
                    status="paused",
                    final_url=probe.final_url,
                    total_bytes=probe.total_bytes,
                    downloaded_bytes=sum(s.downloaded_bytes for s in segments),
                    supports_range=supports_range,
                    etag=probe.etag,
                    last_modified=probe.last_modified,
                    content_type=probe.content_type,
                )

            await on_state_assembling()
            expected_sha = ctx.expected_sha256 or probe.suggested_sha256

            if (
                direct_mode
                and direct_writer is not None
                and direct_stage_file is not None
                and probe.total_bytes is not None
            ):
                direct_writer.close()
                direct_writer = None
                commit = await asyncio.to_thread(
                    finalize_direct_file_sync,
                    staging_path=direct_stage_file,
                    allowed_download_root=self.allowed_download_root,
                    target_dir=ctx.target_dir,
                    filename=ctx.filename,
                    conflict_policy=ctx.conflict_policy,
                    total_bytes=probe.total_bytes,
                    segments=segments,
                    expected_sha256=expected_sha,
                )
                job_temp = resolve_contained_path(self.temp_root, ctx.download_id)
                shutil.rmtree(job_temp, ignore_errors=True)
                return EngineExecutionResult(
                    status="completed",
                    final_url=probe.final_url,
                    total_bytes=commit.total_bytes,
                    downloaded_bytes=commit.total_bytes,
                    supports_range=supports_range,
                    etag=probe.etag,
                    last_modified=probe.last_modified,
                    content_type=probe.content_type,
                    final_path=commit.final_path,
                    actual_sha256=commit.actual_sha256,
                    checksum_verified=commit.checksum_verified,
                )

            segment_paths = [
                resolve_contained_path(self.temp_root, ctx.download_id, seg.temp_filename)
                for seg in sorted(segments, key=lambda s: s.start_byte)
            ]

            assembly = await asyncio.to_thread(
                assemble_segments_sync,
                segment_paths=segment_paths,
                temp_root=self.temp_root,
                allowed_download_root=self.allowed_download_root,
                target_dir=ctx.target_dir,
                filename=ctx.filename,
                conflict_policy=ctx.conflict_policy,
                expected_total_bytes=probe.total_bytes,
                expected_sha256=expected_sha,
                chunk_size=max(1_048_576, self.chunk_size_bytes),
            )

            # Cleanup temp part directory after atomic commit succeeds
            job_temp = resolve_contained_path(self.temp_root, ctx.download_id)
            shutil.rmtree(job_temp, ignore_errors=True)

            return EngineExecutionResult(
                status="completed",
                final_url=probe.final_url,
                total_bytes=assembly.total_bytes,
                downloaded_bytes=assembly.total_bytes,
                supports_range=supports_range,
                etag=probe.etag,
                last_modified=probe.last_modified,
                content_type=probe.content_type,
                final_path=assembly.final_path,
                actual_sha256=assembly.actual_sha256,
                checksum_verified=assembly.checksum_verified,
            )
