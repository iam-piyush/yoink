"""Structured error taxonomy for Yoink."""

from __future__ import annotations

from typing import Any


class YoinkError(Exception):
    """Base error with machine-readable code and HTTP mapping."""

    code: str = "INTERNAL_ERROR"
    http_status: int = 500
    retryable: bool = False

    def __init__(
        self,
        message: str,
        *,
        code: str | None = None,
        http_status: int | None = None,
        retryable: bool | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        if code is not None:
            self.code = code
        if http_status is not None:
            self.http_status = http_status
        if retryable is not None:
            self.retryable = retryable
        self.details: dict[str, Any] = details if details is not None else {}

    def to_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
        }
        if self.details:
            payload["details"] = self.details
        return payload


class ValidationError(YoinkError):
    code = "VALIDATION_ERROR"
    http_status = 400


class UnauthorizedError(YoinkError):
    code = "UNAUTHORIZED"
    http_status = 401


class ForbiddenError(YoinkError):
    code = "FORBIDDEN"
    http_status = 403


class OriginNotAllowedError(YoinkError):
    code = "ORIGIN_NOT_ALLOWED"
    http_status = 403


class NotFoundError(YoinkError):
    code = "NOT_FOUND"
    http_status = 404


class ConflictError(YoinkError):
    code = "CONFLICT"
    http_status = 409


class InvalidStateTransitionError(ConflictError):
    code = "INVALID_STATE_TRANSITION"


class DuplicateDownloadError(ConflictError):
    code = "DUPLICATE_DOWNLOAD"


class FileSkippedError(ConflictError):
    code = "FILE_EXISTS_SKIPPED"


class RemoteFileChangedError(YoinkError):
    code = "REMOTE_FILE_CHANGED"
    http_status = 409
    retryable = False


class SSRFBlockedError(YoinkError):
    code = "SSRF_BLOCKED"
    http_status = 400
    retryable = False


class PathSafetyError(YoinkError):
    code = "PATH_SAFETY_ERROR"
    http_status = 400
    retryable = False


class PayloadTooLargeError(YoinkError):
    code = "PAYLOAD_TOO_LARGE"
    http_status = 413


class FileTooLargeError(YoinkError):
    code = "FILE_TOO_LARGE"
    http_status = 413
    retryable = False


class DiskSpaceError(YoinkError):
    code = "INSUFFICIENT_DISK_SPACE"
    http_status = 507
    retryable = False


class SignedUrlExpiredError(YoinkError):
    code = "SIGNED_URL_EXPIRED"
    http_status = 403
    retryable = False


class ChecksumMismatchError(YoinkError):
    code = "CHECKSUM_MISMATCH"
    http_status = 422
    retryable = False

    def __init__(
        self,
        message: str,
        *,
        expected_sha256: str,
        actual_sha256: str,
    ) -> None:
        super().__init__(
            message,
            details={
                "expected_sha256": expected_sha256,
                "actual_sha256": actual_sha256,
            },
        )
        self.expected_sha256 = expected_sha256
        self.actual_sha256 = actual_sha256


class RemoteHttpError(YoinkError):
    code = "REMOTE_HTTP_ERROR"
    http_status = 502

    def __init__(
        self,
        message: str,
        *,
        remote_status: int | None = None,
        code: str = "REMOTE_HTTP_ERROR",
        retryable: bool = False,
        retry_after_seconds: float | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        merged = dict(details) if details else {}
        if remote_status is not None:
            merged["remote_status"] = remote_status
        super().__init__(
            message,
            code=code,
            http_status=502,
            retryable=retryable,
            details=merged,
        )
        self.remote_status = remote_status
        self.retry_after_seconds = retry_after_seconds


class ProtocolError(YoinkError):
    code = "PROTOCOL_ERROR"
    http_status = 400
