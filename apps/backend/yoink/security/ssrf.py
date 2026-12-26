"""URL validation, SSRF protection, DNS resolution checks, and header/URL sanitization."""

from __future__ import annotations

import asyncio
import ipaddress
import re
import socket
import typing
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from urllib.parse import urlsplit

import httpcore
import httpx
from httpcore._backends.auto import AutoBackend

from yoink.core.errors import SSRFBlockedError
from yoink.core.logging import SENSITIVE_HEADER_NAMES, redact_url

ALLOWED_SCHEMES: frozenset[str] = frozenset({"http", "https"})
MAX_URL_LENGTH = 8192

CROSS_ORIGIN_STRIP_HEADERS: frozenset[str] = (
    (SENSITIVE_HEADER_NAMES - {"set-cookie"}) | {"x-csrf-token", "x-xsrf-token"}
)

_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")

_BLOCKED_NETWORKS: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...] = (
    # IPv4
    ipaddress.ip_network("0.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("100.64.0.0/10"),  # CGNAT (RFC 6598)
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("169.254.0.0/16"),  # link-local / cloud metadata
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.0.0.0/24"),
    ipaddress.ip_network("192.0.2.0/24"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("198.18.0.0/15"),
    ipaddress.ip_network("198.51.100.0/24"),
    ipaddress.ip_network("203.0.113.0/24"),
    ipaddress.ip_network("224.0.0.0/4"),  # multicast
    ipaddress.ip_network("240.0.0.0/4"),  # reserved
    ipaddress.ip_network("255.255.255.255/32"),
    # IPv6
    ipaddress.ip_network("::/128"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("64:ff9b::/96"),  # NAT64 well-known prefix (RFC 6052)
    ipaddress.ip_network("64:ff9b:1::/48"),  # NAT64 local-use prefix (RFC 8215)
    ipaddress.ip_network("100::/64"),  # discard-only (RFC 6666)
    ipaddress.ip_network("2001::/32"),  # Teredo tunneling (RFC 4380)
    ipaddress.ip_network("2002::/16"),  # 6to4 (RFC 3056)
    ipaddress.ip_network("fc00::/7"),  # unique local
    ipaddress.ip_network("fe80::/10"),  # link-local
    ipaddress.ip_network("ff00::/8"),  # multicast
    ipaddress.ip_network("2001:db8::/32"),  # documentation
)

DnsResolver = Callable[[str, int], Awaitable[list[str]]]


@dataclass(frozen=True, slots=True)
class ValidatedUrl:
    """Validated HTTP(S) URL with resolved host metadata."""

    url: str
    display_url: str
    scheme: str
    hostname: str
    port: int
    origin: str
    resolved_ips: tuple[str, ...]


def display_url(url: str) -> str:
    """Return URL safe for API responses, UI display, and logs."""
    return redact_url(url)


def is_ip_blocked(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """Return True if IP belongs to loopback, private, link-local, CGNAT, multicast, or reserved."""
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return is_ip_blocked(ip.ipv4_mapped)

    if (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    ):
        return True

    return any(ip in net for net in _BLOCKED_NETWORKS)


def _effective_port(scheme: str, port: int | None) -> int:
    if port is not None:
        return port
    return 443 if scheme == "https" else 80


def is_same_origin(url_a: str, url_b: str) -> bool:
    """Compare scheme, lowercase hostname, and effective port (fail closed on malformed URL)."""
    try:
        parts_a = urlsplit(url_a)
        parts_b = urlsplit(url_b)
        scheme_a = parts_a.scheme.lower()
        scheme_b = parts_b.scheme.lower()
        host_a = (parts_a.hostname or "").lower()
        host_b = (parts_b.hostname or "").lower()
        port_a = parts_a.port
        port_b = parts_b.port
    except ValueError:
        return False
    if not scheme_a or not scheme_b or not host_a or not host_b:
        return False
    return (
        scheme_a == scheme_b
        and host_a == host_b
        and _effective_port(scheme_a, port_a) == _effective_port(scheme_b, port_b)
    )


def strip_cross_origin_headers(headers: Mapping[str, str]) -> dict[str, str]:
    """Remove sensitive authentication/cookie headers when redirecting across origins."""
    return {
        key: value
        for key, value in headers.items()
        if key.strip().lower() not in CROSS_ORIGIN_STRIP_HEADERS
    }


async def default_dns_resolver(hostname: str, port: int) -> list[str]:
    """Resolve hostname to IP strings without blocking the asyncio event loop."""
    loop = asyncio.get_running_loop()
    infos = await loop.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
    ips: list[str] = []
    seen: set[str] = set()
    for info in infos:
        sockaddr = info[4]
        raw_ip = str(sockaddr[0])
        # Strip IPv6 zone identifier if present (e.g., fe80::1%lo0)
        clean_ip = raw_ip.split("%", 1)[0]
        if clean_ip not in seen:
            seen.add(clean_ip)
            ips.append(clean_ip)
    return ips


async def validate_url(
    raw_url: str,
    *,
    allow_private_network: bool = False,
    resolver: DnsResolver | None = None,
) -> ValidatedUrl:
    """Validate URL scheme, syntax, and DNS resolution against SSRF rules.

    Note: DNS resolution occurs per request and per redirect hop to minimize TOCTOU
    DNS-rebinding exposure. Full kernel-level socket pinning is out of scope for httpx.
    """
    if not isinstance(raw_url, str) or not raw_url.strip():
        raise SSRFBlockedError("URL must be a non-empty string.")
    if len(raw_url) > MAX_URL_LENGTH:
        raise SSRFBlockedError("URL exceeds maximum allowed length.")
    if _CONTROL_RE.search(raw_url):
        raise SSRFBlockedError("URL contains forbidden control characters.")

    try:
        parts = urlsplit(raw_url.strip())
    except ValueError as exc:
        raise SSRFBlockedError("Malformed URL.") from exc

    scheme = parts.scheme.lower()
    if scheme not in ALLOWED_SCHEMES:
        raise SSRFBlockedError(
            f"Unsupported URL scheme '{scheme or '<none>'}'; only http and https are allowed."
        )

    hostname = parts.hostname
    if not hostname:
        raise SSRFBlockedError("URL must include a valid hostname.")

    try:
        port = _effective_port(scheme, parts.port)
    except ValueError as exc:
        raise SSRFBlockedError("Invalid port in URL.") from exc
    if not (1 <= port <= 65535):
        raise SSRFBlockedError("URL port is out of valid range (1-65535).")

    # Handle IP literals directly without DNS lookup
    resolved_ips: list[str]
    host_for_parse = hostname.split("%", 1)[0]
    try:
        literal_ip = ipaddress.ip_address(host_for_parse)
        resolved_ips = [str(literal_ip)]
    except ValueError:
        dns_fn = resolver if resolver is not None else default_dns_resolver
        try:
            resolved_ips = await dns_fn(hostname, port)
        except OSError as exc:
            raise SSRFBlockedError(
                f"DNS resolution failed for host '{hostname}'.",
                details={"reason": str(exc)},
            ) from exc
        if not resolved_ips:
            raise SSRFBlockedError(
                f"Host '{hostname}' did not resolve to any IP address."
            ) from None

    if not allow_private_network:
        for ip_str in resolved_ips:
            clean = ip_str.split("%", 1)[0]
            try:
                parsed_ip = ipaddress.ip_address(clean)
            except ValueError as exc:
                raise SSRFBlockedError(f"Invalid resolved IP address '{clean}'.") from exc
            if is_ip_blocked(parsed_ip):
                raise SSRFBlockedError(
                    "Access to private, loopback, link-local, or reserved network addresses "
                    "is blocked.",
                    details={"hostname": hostname},
                )

    formatted_host = f"[{hostname}]" if ":" in hostname else hostname
    origin_port = (
        ""
        if (scheme == "http" and port == 80) or (scheme == "https" and port == 443)
        else f":{port}"
    )
    origin = f"{scheme}://{formatted_host.lower()}{origin_port}"
    return ValidatedUrl(
        url=raw_url.strip(),
        display_url=display_url(raw_url.strip()),
        scheme=scheme,
        hostname=hostname.lower(),
        port=port,
        origin=origin,
        resolved_ips=tuple(resolved_ips),
    )


def validate_url_syntax_sync(raw_url: str) -> str:
    """Fast synchronous check for HTTP(S) URL syntax (used in Native Messaging / DTOs)."""
    if not raw_url or len(raw_url) > MAX_URL_LENGTH or _CONTROL_RE.search(raw_url):
        raise SSRFBlockedError("Invalid URL format.")
    try:
        parts = urlsplit(raw_url.strip())
    except ValueError as exc:
        raise SSRFBlockedError("Malformed URL.") from exc
    if parts.scheme.lower() not in ALLOWED_SCHEMES or not parts.hostname:
        raise SSRFBlockedError("Only http and https URLs with a valid host are allowed.")
    return raw_url.strip()


class PinnedDnsNetworkBackend(httpcore.AsyncNetworkBackend):
    """Network backend resolving DNS once, validating every IP, and connecting to validated IP.

    Preserves httpcore's original origin host for TLS SNI/certificate checks and HTTP Host header,
    eliminating DNS-rebinding TOCTOU between validation and TCP connect.
    """

    def __init__(
        self,
        *,
        allow_private_network: bool = False,
        dns_resolver: DnsResolver | None = None,
        inner: httpcore.AsyncNetworkBackend | None = None,
    ) -> None:
        self._allow_private_network = allow_private_network
        self._dns_resolver = dns_resolver
        self._inner = inner if inner is not None else AutoBackend()

    async def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: typing.Iterable[typing.Any] | None = None,
    ) -> httpcore.AsyncNetworkStream:
        clean_host = host.strip().strip("[]")
        host_for_parse = clean_host.split("%", 1)[0]
        try:
            literal_ip = ipaddress.ip_address(host_for_parse)
            resolved_ips = [str(literal_ip)]
        except ValueError:
            dns_fn = self._dns_resolver if self._dns_resolver is not None else default_dns_resolver
            try:
                resolved_ips = await dns_fn(clean_host, port)
            except OSError as exc:
                raise SSRFBlockedError(
                    f"DNS resolution failed for host '{clean_host}'.",
                    details={"reason": str(exc)},
                ) from exc
            if not resolved_ips:
                raise SSRFBlockedError(
                    f"Host '{clean_host}' did not resolve to any IP address."
                ) from None

        if not self._allow_private_network:
            for ip_str in resolved_ips:
                cleaned_ip = ip_str.split("%", 1)[0]
                try:
                    parsed = ipaddress.ip_address(cleaned_ip)
                except ValueError as exc:
                    raise SSRFBlockedError(
                        f"Invalid resolved IP address '{cleaned_ip}'."
                    ) from exc
                if is_ip_blocked(parsed):
                    raise SSRFBlockedError(
                        "Access to private, loopback, link-local, or reserved network addresses "
                        "is blocked.",
                        details={"hostname": clean_host},
                    )

        last_exc: Exception | None = None
        for ip_str in resolved_ips:
            try:
                return await self._inner.connect_tcp(
                    ip_str,
                    port,
                    timeout=timeout,
                    local_address=local_address,
                    socket_options=socket_options,
                )
            except (OSError, httpcore.ConnectError, httpcore.ConnectTimeout) as exc:
                last_exc = exc
        if last_exc is not None:
            raise last_exc
        raise httpcore.ConnectError(f"Unable to connect to '{clean_host}:{port}'.")

    async def connect_unix_socket(
        self,
        path: str,
        timeout: float | None = None,
        socket_options: typing.Iterable[typing.Any] | None = None,
    ) -> httpcore.AsyncNetworkStream:
        raise SSRFBlockedError("Unix domain socket connections are disabled.")

    async def sleep(self, seconds: float) -> None:
        await self._inner.sleep(seconds)


def _map_httpcore_error(exc: Exception, request: httpx.Request) -> httpx.HTTPError | None:
    if isinstance(exc, httpcore.ConnectTimeout):
        return httpx.ConnectTimeout(str(exc), request=request)
    if isinstance(exc, httpcore.ReadTimeout):
        return httpx.ReadTimeout(str(exc), request=request)
    if isinstance(exc, httpcore.WriteTimeout):
        return httpx.WriteTimeout(str(exc), request=request)
    if isinstance(exc, httpcore.PoolTimeout):
        return httpx.PoolTimeout(str(exc), request=request)
    if isinstance(exc, httpcore.ConnectError):
        return httpx.ConnectError(str(exc), request=request)
    if isinstance(exc, httpcore.RemoteProtocolError):
        return httpx.RemoteProtocolError(str(exc), request=request)
    if isinstance(exc, httpcore.NetworkError):
        return httpx.NetworkError(str(exc), request=request)
    return None


class _PoolResponseStream(httpx.AsyncByteStream):
    def __init__(self, stream: typing.AsyncIterable[bytes], request: httpx.Request) -> None:
        self._stream = stream
        self._request = request

    async def __aiter__(self) -> typing.AsyncIterator[bytes]:
        try:
            async for part in self._stream:
                yield part
        except (
            httpcore.TimeoutException,
            httpcore.NetworkError,
            httpcore.RemoteProtocolError,
        ) as exc:
            mapped = _map_httpcore_error(exc, self._request)
            if mapped is not None:
                raise mapped from exc
            raise

    async def aclose(self) -> None:
        if hasattr(self._stream, "aclose"):
            await self._stream.aclose()


class PinnedAsyncHTTPTransport(httpx.AsyncBaseTransport):
    """httpx async transport backed by httpcore with DNS-pinning SSRF protection."""

    def __init__(
        self,
        *,
        allow_private_network: bool = False,
        dns_resolver: DnsResolver | None = None,
        limits: httpx.Limits | None = None,
        verify: bool = True,
        inner_backend: httpcore.AsyncNetworkBackend | None = None,
    ) -> None:
        pool_limits = limits if limits is not None else httpx.Limits()
        backend = PinnedDnsNetworkBackend(
            allow_private_network=allow_private_network,
            dns_resolver=dns_resolver,
            inner=inner_backend,
        )
        self._pool = httpcore.AsyncConnectionPool(
            ssl_context=httpx.create_ssl_context(verify=verify),
            max_connections=pool_limits.max_connections,
            max_keepalive_connections=pool_limits.max_keepalive_connections,
            keepalive_expiry=pool_limits.keepalive_expiry,
            network_backend=backend,
        )

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        if not isinstance(request.stream, httpx.AsyncByteStream):
            raise TypeError("Expected AsyncByteStream on httpx request.")
        req = httpcore.Request(
            method=request.method,
            url=httpcore.URL(
                scheme=request.url.raw_scheme,
                host=request.url.raw_host,
                port=request.url.port,
                target=request.url.raw_path,
            ),
            headers=request.headers.raw,
            content=request.stream,
            extensions=request.extensions,
        )
        try:
            resp = await self._pool.handle_async_request(req)
        except (
            httpcore.TimeoutException,
            httpcore.NetworkError,
            httpcore.RemoteProtocolError,
        ) as exc:
            mapped = _map_httpcore_error(exc, request)
            if mapped is not None:
                raise mapped from exc
            raise
        return httpx.Response(
            status_code=resp.status,
            headers=resp.headers,
            stream=_PoolResponseStream(resp.stream, request),
            extensions=resp.extensions,
        )

    async def aclose(self) -> None:
        await self._pool.aclose()
