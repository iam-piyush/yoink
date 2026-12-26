"""Yoink CLI: serve, native-host, token, and doctor commands."""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

import uvicorn

from yoink import __version__
from yoink.api.app import create_app
from yoink.core.config import AppSettings
from yoink.core.logging import configure_logging
from yoink.core.token import load_or_create_token, rotate_token
from yoink.db.database import Database
from yoink.native_host.host import NativeMessagingHost
from yoink.services.doctor import run_diagnostics

_LOOPBACK_BIND_HOSTS: frozenset[str] = frozenset({"127.0.0.1", "localhost", "::1"})


def _apply_common_overrides(args: argparse.Namespace) -> AppSettings:
    overrides: dict[str, object] = {}
    if getattr(args, "data_dir", None):
        overrides["data_dir"] = Path(args.data_dir)
    if getattr(args, "download_dir", None):
        overrides["download_dir"] = Path(args.download_dir)
    if getattr(args, "port", None) is not None:
        overrides["port"] = args.port
    if getattr(args, "host", None) is not None:
        overrides["host"] = args.host
    if getattr(args, "allow_private_network", False):
        overrides["allow_private_network"] = True
    if getattr(args, "log_level", None):
        overrides["log_level"] = args.log_level
    return AppSettings(**overrides)  # type: ignore[arg-type]


def _cmd_serve(args: argparse.Namespace) -> int:
    settings = _apply_common_overrides(args)
    if settings.host not in _LOOPBACK_BIND_HOSTS and not args.unsafe_bind_container:
        print(
            f"Refusing to bind non-loopback address '{settings.host}'. "
            "Pass --unsafe-bind-container only inside an isolated container network.",
            file=sys.stderr,
        )
        return 2

    if settings.host not in _LOOPBACK_BIND_HOSTS:
        print(
            f"WARNING: Binding Yoink API to non-loopback host '{settings.host}' "
            "because --unsafe-bind-container was explicitly supplied.",
            file=sys.stderr,
        )

    configure_logging(settings.log_level)
    settings.ensure_directories()
    load_or_create_token(settings.effective_token_path)

    app = create_app(settings)
    uvicorn.run(
        app,
        host=settings.host,
        port=settings.port,
        log_level=settings.log_level.lower(),
        access_log=False,
        ws_max_size=65536,
    )
    return 0


def _cmd_native_host(args: argparse.Namespace) -> int:
    settings = _apply_common_overrides(args)
    configure_logging("WARNING")
    host = NativeMessagingHost(settings)
    try:
        host.run_stdio()
    finally:
        host.close()
    return 0


def _cmd_token(args: argparse.Namespace) -> int:
    settings = _apply_common_overrides(args)
    token_path = settings.effective_token_path
    token = rotate_token(token_path) if args.rotate else load_or_create_token(token_path)
    if args.path_only:
        print(token_path)
    elif args.raw:
        print(token)
    else:
        print(f"token_path: {token_path}")
        print(f"token: {token}")
    return 0


async def _run_doctor(settings: AppSettings) -> dict[str, object]:
    db: Database | None = None
    db_path = settings.effective_db_path
    if db_path.exists():
        db = Database(db_path)
        await db.initialize()
    try:
        return await run_diagnostics(settings, db=db)
    finally:
        if db is not None:
            await db.dispose()


def _cmd_doctor(args: argparse.Namespace) -> int:
    settings = _apply_common_overrides(args)
    report = asyncio.run(_run_doctor(settings))
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(f"Yoink v{report['version']} (API {report['api_version']})")
        print(f"Python: {report['python_version']} | Platform: {report['platform']}")
        print(
            f"Bind: {report['bind_host']}:{report['bind_port']} "
            f"(loopback={report['loopback_only']})"
        )
        print(f"Allow private network: {report['allow_private_network']}")
        token_info = report["auth_token"]
        assert isinstance(token_info, dict)
        print(f"Auth token present: {token_info['present']} (mode={token_info['mode']})")
        db_info = report["database"]
        assert isinstance(db_info, dict)
        print(
            f"Database exists: {db_info['exists']} "
            f"(mode={db_info['mode']}, journal={db_info['journal_mode']})"
        )
        warnings = report["warnings"]
        assert isinstance(warnings, list)
        if warnings:
            print("Warnings:")
            for warning in warnings:
                print(f"  - {warning}")
        else:
            print("Warnings: none")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="yoink",
        description="Yoink local-first HTTP/HTTPS download manager agent.",
    )
    parser.add_argument("--version", action="version", version=f"yoink {__version__}")

    subparsers = parser.add_subparsers(dest="command", required=True)

    serve = subparsers.add_parser("serve", help="Run the loopback REST and WebSocket agent.")
    serve.add_argument("--host", default=None, help="Bind host (default: 127.0.0.1)")
    serve.add_argument("--port", type=int, default=None, help="Bind port (default: 47620)")
    serve.add_argument("--data-dir", default=None, help="State/DB/token directory")
    serve.add_argument("--download-dir", default=None, help="Allowed download root directory")
    serve.add_argument(
        "--allow-private-network",
        action="store_true",
        help="Allow private/loopback target URLs (testing/LAN only).",
    )
    serve.add_argument(
        "--unsafe-bind-container",
        action="store_true",
        help="Explicit opt-in required to bind a non-loopback host.",
    )
    serve.add_argument("--log-level", default=None, help="Log level (DEBUG/INFO/WARNING/ERROR)")
    serve.set_defaults(func=_cmd_serve)

    native = subparsers.add_parser(
        "native-host",
        help="Run the Chrome Native Messaging stdio host bridge.",
    )
    native.add_argument(
        "origin",
        nargs="?",
        default=None,
        help="Optional caller extension origin passed by Chrome.",
    )
    native.add_argument("--port", type=int, default=None, help="Local agent port (default: 47620)")
    native.add_argument("--data-dir", default=None, help="State/DB/token directory")
    native.add_argument(
        "--parent-window",
        default=None,
        help="Optional window handle passed by Chrome on Windows.",
    )
    native.set_defaults(func=_cmd_native_host)

    token = subparsers.add_parser("token", help="Show or rotate the local CSPRNG auth token.")
    token.add_argument("--data-dir", default=None, help="State/DB/token directory")
    token.add_argument("--rotate", action="store_true", help="Generate and persist a new token.")
    token.add_argument("--raw", action="store_true", help="Print only the raw token string.")
    token.add_argument("--path-only", action="store_true", help="Print only the token file path.")
    token.set_defaults(func=_cmd_token)

    doctor = subparsers.add_parser("doctor", help="Inspect environment and security diagnostics.")
    doctor.add_argument("--data-dir", default=None, help="State/DB/token directory")
    doctor.add_argument("--download-dir", default=None, help="Allowed download root directory")
    doctor.add_argument("--json", action="store_true", help="Output JSON diagnostics report.")
    doctor.set_defaults(func=_cmd_doctor)

    return parser


def main(argv: list[str] | None = None) -> None:
    parser = build_parser()
    args, unknown = parser.parse_known_args(argv)
    # Ignore extra Chrome --parent-window / extension origin args only for native-host
    if args.command != "native-host" and unknown:
        parser.error(f"unrecognized arguments: {' '.join(unknown)}")
    code = int(args.func(args))
    raise SystemExit(code)


if __name__ == "__main__":
    main()
