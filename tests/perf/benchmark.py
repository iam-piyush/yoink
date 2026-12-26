"""Reproducible local loopback benchmark for Yoink download engine."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import shutil
import socket
import tempfile
import time
import tracemalloc
from pathlib import Path

from aiohttp import web

from yoink.core.config import AppSettings
from yoink.services.manager import DownloadManager


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _make_payload(size_bytes: int) -> bytes:
    seed = hashlib.sha256(b"YoinkBench").digest()
    repeats = (size_bytes // len(seed)) + 1
    return (seed * repeats)[:size_bytes]


async def _start_bench_server(payload: bytes, latency_ms: float) -> tuple[web.AppRunner, str]:
    port = _free_port()
    etag = f'"{hashlib.sha256(payload).hexdigest()[:16]}"'

    async def handle_file(request: web.Request) -> web.StreamResponse:
        headers = {
            "Accept-Ranges": "bytes",
            "ETag": etag,
            "Content-Type": "application/octet-stream",
        }
        if request.method == "HEAD":
            headers["Content-Length"] = str(len(payload))
            return web.Response(status=200, headers=headers)

        rng = request.headers.get("Range")
        if rng and rng.startswith("bytes="):
            start_s, end_s = rng[6:].split("-", 1)
            start = int(start_s)
            end = int(end_s) if end_s else len(payload) - 1
            end = min(end, len(payload) - 1)
            chunk = payload[start : end + 1]
            headers["Content-Range"] = f"bytes {start}-{end}/{len(payload)}"
            headers["Content-Length"] = str(len(chunk))
            if latency_ms > 0 and not (start == 0 and end == 0):
                # Stream chunks with simulated RTT delay per 256 KiB chunk
                resp = web.StreamResponse(status=206, headers=headers)
                await resp.prepare(request)
                pos = 0
                step = 256 * 1024
                while pos < len(chunk):
                    await asyncio.sleep(latency_ms / 1000.0)
                    await resp.write(chunk[pos : pos + step])
                    pos += step
                await resp.write_eof()
                return resp
            return web.Response(status=206, body=chunk, headers=headers)

        headers["Content-Length"] = str(len(payload))
        return web.Response(status=200, body=payload, headers=headers)

    app = web.Application()
    app.router.add_route("*", "/payload.bin", handle_file)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", port)
    await site.start()
    return runner, f"http://127.0.0.1:{port}/payload.bin"


async def _wait_all(mgr: DownloadManager, ids: list[str]) -> None:
    pending = set(ids)
    while pending:
        for did in list(pending):
            dto = await mgr.get_download_dto(did)
            if dto["state"] == "COMPLETED":
                pending.remove(did)
            elif dto["state"] == "FAILED":
                raise RuntimeError(
                    f"Benchmark job failed: {dto['error_code']} {dto['error_message']}"
                )
        if pending:
            await asyncio.sleep(0.02)


async def run_benchmarks(size_mb: int, latency_ms: float, concurrent_files: int) -> None:
    size_bytes = size_mb * 1024 * 1024
    payload = _make_payload(size_bytes)
    runner, url = await _start_bench_server(payload, latency_ms)
    results: list[tuple[str, float, float, float]] = []

    try:
        for conns in (1, 2, 4, 8):
            tmp = Path(tempfile.mkdtemp(prefix="ff-bench-"))
            try:
                settings = AppSettings(
                    data_dir=tmp / "data",
                    download_dir=tmp / "dl",
                    allow_private_network=True,
                    max_connections_per_download=conns,
                    min_segment_size_bytes=max(256 * 1024, size_bytes // 16),
                    min_free_disk_bytes=1024,
                    progress_broadcast_interval_seconds=0.25,
                )
                mgr = DownloadManager(settings)
                await mgr.startup()
                try:
                    tracemalloc.start()
                    t0 = time.perf_counter()
                    job = await mgr.create_download(
                        url=url,
                        filename=f"bench_{conns}.bin",
                        max_connections=conns,
                    )
                    await _wait_all(mgr, [job["id"]])
                    elapsed = time.perf_counter() - t0
                    _, peak_bytes = tracemalloc.get_traced_memory()
                    tracemalloc.stop()
                    throughput = size_mb / elapsed if elapsed > 0 else 0.0
                    results.append(
                        (
                            f"Single file ({conns} conn{'s' if conns > 1 else ''})",
                            elapsed,
                            throughput,
                            peak_bytes / (1024 * 1024),
                        )
                    )
                finally:
                    await mgr.shutdown()
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

        # Concurrent multi-file download test
        tmp = Path(tempfile.mkdtemp(prefix="ff-bench-conc-"))
        try:
            settings = AppSettings(
                data_dir=tmp / "data",
                download_dir=tmp / "dl",
                allow_private_network=True,
                max_concurrent_downloads=concurrent_files,
                max_connections_per_download=4,
                min_segment_size_bytes=max(256 * 1024, size_bytes // 16),
                min_free_disk_bytes=1024,
            )
            mgr = DownloadManager(settings)
            await mgr.startup()
            try:
                tracemalloc.start()
                t0 = time.perf_counter()
                ids: list[str] = []
                for idx in range(concurrent_files):
                    job = await mgr.create_download(
                        url=url,
                        filename=f"conc_{idx}.bin",
                        max_connections=4,
                        allow_duplicate=True,
                    )
                    ids.append(job["id"])
                await _wait_all(mgr, ids)
                elapsed = time.perf_counter() - t0
                _, peak_bytes = tracemalloc.get_traced_memory()
                tracemalloc.stop()
                total_mb = size_mb * concurrent_files
                throughput = total_mb / elapsed if elapsed > 0 else 0.0
                results.append(
                    (
                        f"{concurrent_files} concurrent files (4 conns each)",
                        elapsed,
                        throughput,
                        peak_bytes / (1024 * 1024),
                    )
                )
            finally:
                await mgr.shutdown()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
    finally:
        await runner.cleanup()

    print(f"\n### Yoink Engine Benchmark ({size_mb} MiB/file, {latency_ms} ms/256KiB delay)\n")
    print("| Scenario | Elapsed (s) | Throughput (MiB/s) | Peak Python RAM (MiB) |")
    print("|---|---:|---:|---:|")
    for label, elapsed, mib_s, peak_mb in results:
        print(f"| {label} | {elapsed:.3f} | {mib_s:.2f} | {peak_mb:.2f} |")


def main() -> None:
    parser = argparse.ArgumentParser(description="Yoink loopback download benchmark.")
    parser.add_argument("--size-mb", type=int, default=8, help="Payload size per file in MiB.")
    parser.add_argument(
        "--latency-ms",
        type=float,
        default=5.0,
        help="Simulated per-256KiB latency in milliseconds.",
    )
    parser.add_argument("--concurrent", type=int, default=3, help="Concurrent multi-file count.")
    args = parser.parse_args()
    asyncio.run(run_benchmarks(args.size_mb, args.latency_ms, args.concurrent))


if __name__ == "__main__":
    main()
