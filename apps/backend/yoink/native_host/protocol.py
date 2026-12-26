"""Chrome Native Messaging 4-byte LE framing and strict Pydantic v2 protocol schemas."""

from __future__ import annotations

import json
import struct
from collections.abc import Mapping
from typing import Any, BinaryIO, Literal

from pydantic import BaseModel, ConfigDict, Field

from yoink.core.errors import ProtocolError

PROTOCOL_VERSION: Literal["1.0"] = "1.0"
MAX_MESSAGE_BYTES = 1_048_576  # 1 MiB cap per Chrome Native Messaging spec

MessageType = Literal[
    "ping",
    "get_status",
    "enqueue_download",
    "get_recent_downloads",
    "open_dashboard",
]


class NativeRequestEnvelope(BaseModel):
    model_config = ConfigDict(extra="forbid")

    protocol_version: Literal["1.0"]
    request_id: str = Field(min_length=1, max_length=128)
    type: MessageType
    payload: dict[str, Any] = Field(default_factory=dict)


class EnqueueDownloadPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str = Field(min_length=8, max_length=8192)
    filename: str | None = Field(default=None, max_length=255)
    mime_type: str | None = Field(default=None, max_length=255)
    referrer: str | None = Field(default=None, max_length=8192)
    total_bytes: int | None = Field(default=None, ge=0)
    content_disposition: str | None = Field(default=None, max_length=1024)
    source: Literal["extension"] = "extension"


class RecentDownloadsPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    limit: int = Field(default=10, ge=1, le=50)


class EmptyPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")


class NativeError(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str
    message: str


class NativeResponseEnvelope(BaseModel):
    model_config = ConfigDict(extra="forbid")

    protocol_version: Literal["1.0"] = "1.0"
    request_id: str
    ok: bool
    data: dict[str, Any] | None = None
    error: NativeError | None = None


def _read_exact(stream: BinaryIO, size: int) -> bytes:
    chunks: list[bytes] = []
    remaining = size
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def read_message(stream: BinaryIO) -> dict[str, Any] | None:
    """Read one 4-byte LE length-prefixed JSON object frame; return None on clean EOF."""
    header = _read_exact(stream, 4)
    if not header:
        return None
    if len(header) != 4:
        raise ProtocolError("Truncated Native Messaging length prefix.")

    (length,) = struct.unpack("<I", header)
    if length == 0:
        raise ProtocolError("Empty Native Messaging frame is invalid.")
    if length > MAX_MESSAGE_BYTES:
        raise ProtocolError(
            f"Native Messaging frame exceeds maximum size ({MAX_MESSAGE_BYTES} bytes)."
        )

    body = _read_exact(stream, length)
    if len(body) != length:
        raise ProtocolError("Truncated Native Messaging JSON body.")

    try:
        decoded = body.decode("utf-8")
        parsed = json.loads(decoded)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ProtocolError("Invalid UTF-8 JSON in Native Messaging frame.") from exc

    if not isinstance(parsed, dict):
        raise ProtocolError("Native Messaging frame root must be a JSON object.")
    return parsed


def write_message(stream: BinaryIO, payload: Mapping[str, Any]) -> None:
    """Write one 4-byte LE length-prefixed JSON frame enforcing the 1 MiB cap."""
    encoded = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(encoded) > MAX_MESSAGE_BYTES:
        raise ProtocolError(
            f"Outbound Native Messaging frame exceeds maximum size ({MAX_MESSAGE_BYTES} bytes)."
        )
    stream.write(struct.pack("<I", len(encoded)))
    stream.write(encoded)
    stream.flush()
