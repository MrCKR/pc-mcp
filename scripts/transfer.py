#!/usr/bin/env python3
"""Reference client for the PC-MCP fs_transfer protocol.

This file intentionally uses only the Python 3.11+ standard library.  It is a
client, not a server: the transfer task is read as one JSON line from stdin for
upload/download commands.  Credentials are accepted only in memory and are
never included in progress, error, or success output.
"""

from __future__ import annotations

import argparse
import hashlib
from http.client import HTTPException
import ipaddress
import json
import os
from pathlib import Path
import re
import ssl
import stat
import sys
import time
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.parse import SplitResult, urlsplit
from urllib.request import HTTPSHandler, HTTPRedirectHandler, ProxyHandler, Request, build_opener


CHUNK_SIZE = 4 * 1024 * 1024
TASK_LIMIT = 64 * 1024
JSON_RESPONSE_LIMIT = 64 * 1024
REQUEST_TIMEOUT = 60
CHUNK_ATTEMPTS = 3
TRANSFER_ID_RE = re.compile(r"^[0-9a-f]{32}$")
TRANSFER_PATH_RE = re.compile(r"(?:^|/)transfer/([0-9a-f]{32})$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


class TransferError(Exception):
    """A safe, user-facing protocol or local error."""


class RedirectRejected(TransferError):
    pass


class NetworkError(TransferError):
    """A request failed before a trustworthy HTTP response was received."""


class HTTPStatusError(TransferError):
    def __init__(self, status: int, operation: str) -> None:
        super().__init__(f"{operation} failed with HTTP status {status}")
        self.status = status


class _NoRedirectHandler(HTTPRedirectHandler):
    def redirect_request(self, req: Request, fp: Any, code: int, msg: str,
                         headers: Any, newurl: str) -> None:
        raise RedirectRejected("redirect rejected")


def _opener() -> Any:
    # Do not honor process proxy variables for a user-authorized origin.  TLS
    # remains the stdlib verified default context; no unverified context exists.
    return build_opener(
        ProxyHandler({}),
        _NoRedirectHandler(),
        # Passing a verified context explicitly documents the security contract.
        # HTTPS hostname and certificate checks are enabled by default.
        HTTPSHandler(context=ssl.create_default_context()),
    )


def _fail(message: str) -> None:
    raise TransferError(message)


def _canonical_origin(value: str) -> tuple[str, str, int]:
    if not isinstance(value, str) or not value or any(ch.isspace() or ch in '\\?#' for ch in value):
        _fail("origin is required")
    try:
        parsed = urlsplit(value)
        if parsed.scheme not in {"http", "https"}:
            _fail("origin must use http or https")
        if parsed.username is not None or parsed.password is not None:
            _fail("origin credentials are not allowed")
        if parsed.query or parsed.fragment or parsed.path not in {"", "/"}:
            _fail("origin must contain only scheme and authority")
        host = parsed.hostname
        if not host:
            _fail("origin host is required")
        port = parsed.port
    except ValueError as exc:
        raise TransferError("invalid origin") from exc
    if port is None:
        port = 443 if parsed.scheme == "https" else 80
    if not 1 <= port <= 65535:
        _fail("invalid origin port")
    return parsed.scheme, host.lower(), port


def _host_is_allowed_for_http(host: str) -> bool:
    lowered = host.lower().rstrip(".")
    if lowered in {"localhost", "localhost.localdomain"}:
        return True
    try:
        address = ipaddress.ip_address(lowered)
    except ValueError:
        # Requiring a literal address (apart from localhost) prevents DNS from
        # turning an apparently public HTTP origin into an internal endpoint.
        return False
    if address.version != 4:
        return address.is_loopback
    return address.is_loopback or any(
        address in network
        for network in (
            ipaddress.ip_network("10.0.0.0/8"),
            ipaddress.ip_network("172.16.0.0/12"),
            ipaddress.ip_network("192.168.0.0/16"),
        )
    )


def _parse_url(value: Any) -> SplitResult:
    if not isinstance(value, str) or not value or any(ord(c)<33 or c in '\\?#' for c in value):
        _fail("transfer URL is invalid")
    try:
        parsed = urlsplit(value)
        # Accessing hostname/port forces malformed bracket/port errors now.
        _ = parsed.hostname
        _ = parsed.port
    except ValueError as exc:
        raise TransferError("transfer URL is invalid") from exc
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        _fail("transfer URL must use http or https")
    if parsed.username is not None or parsed.password is not None:
        _fail("transfer URL credentials are not allowed")
    if parsed.query or parsed.fragment or any(p in ('.','..') for p in parsed.path.split('/')):
        _fail("transfer URL query and fragment are not allowed")
    return parsed


def _validate_task(raw: bytes, action: str, origin: tuple[str, str, int]) -> dict[str, Any]:
    if len(raw) > TASK_LIMIT:
        _fail("transfer task is too large")
    try:
        task = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise TransferError("transfer task is not valid JSON") from exc
    if not isinstance(task, dict):
        _fail("transfer task must be a JSON object")

    transfer_id = task.get("transfer_id")
    if not isinstance(transfer_id, str) or not TRANSFER_ID_RE.fullmatch(transfer_id):
        _fail("transfer task has an invalid transfer_id")
    if task.get("action") != action:
        _fail("transfer task direction does not match the command")
    parsed_url = _parse_url(task.get("url"))
    path_match = TRANSFER_PATH_RE.search(parsed_url.path)
    if not path_match or path_match.group(1) != transfer_id:
        _fail("transfer URL must end in /transfer/<transfer_id>")

    try:
        task_origin = _canonical_origin(
            f"{parsed_url.scheme}://{parsed_url.netloc}"
        )
    except TransferError:
        raise TransferError("transfer URL origin is invalid")
    if task_origin != origin:
        _fail("transfer URL origin does not match --origin")
    if task_origin[0] == "http" and not _host_is_allowed_for_http(task_origin[1]):
        _fail("plain HTTP is allowed only for loopback or RFC1918 IPv4 origins")

    token = task.get("token")
    if (
        not isinstance(token, str)
        or not token
        or any(ord(char) < 0x21 or ord(char) > 0x7E for char in token)
    ):
        _fail("transfer task has an invalid token")
    size = task.get("size")
    if isinstance(size, bool) or not isinstance(size, int) or size < 0:
        _fail("transfer task has an invalid size")
    digest = task.get("sha256")
    if not isinstance(digest, str) or not SHA256_RE.fullmatch(digest):
        _fail("transfer task has an invalid sha256")
    chunk_size = task.get("chunk_size")
    if chunk_size != CHUNK_SIZE:
        _fail("unsupported chunk_size")
    offset = task.get("offset")
    if isinstance(offset, bool) or not isinstance(offset, int) or not 0 <= offset <= size:
        _fail("transfer task has an invalid offset")
    if task.get("status") not in {"waiting", "transferring"}:
        _fail("transfer task has an invalid status")
    return {
        "transfer_id": transfer_id,
        "action": action,
        "url": task["url"],
        "token": token,
        "size": size,
        "sha256": digest,
        "chunk_size": chunk_size,
        "offset": offset,
        "status": task["status"],
    }


def _auth_headers(task: dict[str, Any], extra: dict[str, str] | None = None) -> dict[str, str]:
    headers = {"Authorization": f"Bearer {task['token']}"}
    if extra:
        headers.update(extra)
    return headers


def _bounded_read(response: Any, limit: int) -> bytes:
    try:
        body = response.read(limit + 1)
    except (URLError, TimeoutError, OSError, HTTPException) as exc:
        raise NetworkError("response read failed") from exc
    if len(body) > limit:
        _fail("server response exceeds the allowed length")
    return body


def _json_body(response: Any, operation: str, limit: int = JSON_RESPONSE_LIMIT) -> dict[str, Any]:
    body = _bounded_read(response, limit)
    try:
        parsed = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise TransferError(f"{operation} returned invalid JSON") from exc
    if not isinstance(parsed, dict):
        _fail(f"{operation} returned an invalid JSON object")
    return parsed


def _request(opener: Any, task: dict[str, Any], method: str, url: str,
             *, headers: dict[str, str] | None = None,
             data: bytes | None = None) -> Any:
    request = Request(
        url,
        data=data,
        headers=_auth_headers(task, headers),
        method=method,
    )
    try:
        response = opener.open(request, timeout=REQUEST_TIMEOUT)
    except RedirectRejected:
        raise
    except HTTPError as exc:
        raise HTTPStatusError(exc.code, method) from exc
    except (URLError, TimeoutError, OSError, HTTPException) as exc:
        raise NetworkError(f"{method} request failed") from exc
    return response


def _head(opener: Any, task: dict[str, Any]) -> tuple[int, int]:
    response = _request(opener, task, "HEAD", task["url"])
    with response:
        if response.status != 200:
            raise HTTPStatusError(response.status, "HEAD")
        raw_offset = response.headers.get("Upload-Offset")
        raw_size = response.headers.get("X-File-Size")
        _bounded_read(response, 0)
    try:
        offset = int(raw_offset) if raw_offset is not None else -1
        remote_size = int(raw_size) if raw_size is not None else -1
    except ValueError as exc:
        raise TransferError("HEAD returned invalid transfer headers") from exc
    if offset < 0 or remote_size < 0:
        _fail("HEAD did not return Upload-Offset and X-File-Size")
    if remote_size != task["size"] or offset > remote_size:
        _fail("HEAD transfer metadata does not match the task")
    return offset, remote_size


def _is_transient(exc: BaseException) -> bool:
    return isinstance(exc, (NetworkError, URLError, TimeoutError, OSError)) or (
        isinstance(exc, HTTPStatusError)
        and exc.status in {408, 425, 429, 500, 502, 503, 504}
    )


def _chunk_retry(operation: str, func: Callable[[], Any]) -> Any:
    last: BaseException | None = None
    for attempt in range(1, CHUNK_ATTEMPTS + 1):
        try:
            return func()
        except TransferError as exc:
            last = exc
            if not _is_transient(exc) or attempt == CHUNK_ATTEMPTS:
                raise
            print(f"{operation}: transient failure, retry {attempt}/{CHUNK_ATTEMPTS - 1}", file=sys.stderr)
            time.sleep(0.25 * attempt)
    assert last is not None
    raise last


def _local_file(path_value: str) -> Path:
    path = Path(path_value).expanduser()
    try:
        info = path.lstat()
    except OSError as exc:
        raise TransferError("local path cannot be read") from exc
    if not stat.S_ISREG(info.st_mode):
        _fail("local path must be a regular file")
    return path


def _hash_open_file(handle: Any, expected_size: int | None = None) -> tuple[int, str]:
    digest = hashlib.sha256()
    size = 0
    try:
        while True:
            block = handle.read(1024 * 1024)
            if not block:
                break
            size += len(block)
            digest.update(block)
    except OSError as exc:
        raise TransferError("local file could not be read") from exc
    if expected_size is not None and size != expected_size:
        _fail("local file changed while it was read")
    return size, digest.hexdigest()


def _inspect(path_value: str) -> int:
    path = _local_file(path_value)
    try:
        handle_context = path.open("rb")
    except OSError as exc:
        raise TransferError("local file cannot be opened") from exc
    with handle_context as handle:
        size, digest = _hash_open_file(handle)
    print(json.dumps({
        "action": "upload",
        "size": size,
        "sha256": digest,
    }, sort_keys=True, separators=(",", ":")))
    return 0


def _finish(opener: Any, task: dict[str, Any]) -> None:
    body = json.dumps({"sha256": task["sha256"]}, separators=(",", ":")).encode("utf-8")
    try:
        response = _request(
            opener,
            task,
            "POST",
            task["url"].rstrip("/") + "/finish",
            headers={"Content-Type": "application/json", "Content-Length": str(len(body))},
            data=body,
        )
        with response:
            if response.status != 200:
                raise HTTPStatusError(response.status, "finish")
            result = _json_body(response, "finish")
    except HTTPStatusError as exc:
        raise TransferError(
            f"finish rejected with HTTP status {exc.status}; do not retry automatically; use MCP status if unclear"
        ) from exc
    except (NetworkError, URLError, TimeoutError, OSError, HTTPException) as exc:
        raise TransferError(
            "finish response was lost; do not retry automatically; use MCP status to confirm"
        ) from exc
    if result.get("status") != "completed" or result.get("sha256_verified") is not True:
        _fail("finish returned an invalid completion response")
    returned_sha = result.get("sha256")
    if returned_sha is not None and returned_sha != task["sha256"]:
        _fail("finish returned a mismatched sha256")


def _put_chunk(opener: Any, task: dict[str, Any], offset: int, data: bytes) -> int:
    chunk_digest = hashlib.sha256(data).hexdigest()
    response = _request(
        opener,
        task,
        "PUT",
        task["url"],
        headers={
            "Upload-Offset": str(offset),
            "X-Chunk-SHA256": chunk_digest,
            "Content-Type": "application/octet-stream",
            "Content-Length": str(len(data)),
        },
        data=data,
    )
    with response:
        if response.status != 200:
            raise HTTPStatusError(response.status, "PUT")
        result = _json_body(response, "PUT")
    next_offset = result.get("offset")
    if isinstance(next_offset, bool) or not isinstance(next_offset, int):
        _fail("PUT returned an invalid offset")
    expected = offset + len(data)
    if next_offset != expected:
        _fail("PUT returned an unexpected offset")
    return next_offset


def _upload(path_value: str, task: dict[str, Any]) -> int:
    path = _local_file(path_value)
    opener = _opener()
    try:
        handle_context = path.open("rb")
    except OSError as exc:
        raise TransferError("local file cannot be opened") from exc
    with handle_context as handle:
        try:
            stat_size = os.fstat(handle.fileno()).st_size
            if stat_size != task["size"]:
                _fail("local file size does not match the transfer task")
            size, digest = _hash_open_file(handle, expected_size=stat_size)
            if digest != task["sha256"]:
                _fail("local file sha256 does not match the transfer task")
            handle.seek(0)
        except OSError as exc:
            raise TransferError("local file cannot be read") from exc
        offset, _ = _head(opener, task)
        print(f"upload {task['transfer_id']}: {offset}/{size}", file=sys.stderr)
        try:
            handle.seek(offset)
        except OSError as exc:
            raise TransferError("local file cannot be positioned") from exc
        while offset < size:
            try:
                data = handle.read(min(CHUNK_SIZE, size - offset))
            except OSError as exc:
                raise TransferError("local file cannot be read") from exc
            if not data:
                _fail("local file ended before the expected size")
            current = offset
            offset = _chunk_retry(
                f"upload {task['transfer_id']} {current + len(data)}/{size}",
                lambda: _put_chunk(opener, task, current, data),
            )
            print(f"upload {task['transfer_id']}: {offset}/{size}", file=sys.stderr)
    _finish(opener, task)
    print(json.dumps({
        "status": "completed",
        "action": "upload",
        "transfer_id": task["transfer_id"],
        "path": str(path),
        "size": task["size"],
        "sha256": task["sha256"],
    }, sort_keys=True, separators=(",", ":")))
    return 0


def _parse_content_range(value: str | None) -> tuple[int, int, int]:
    if value is None:
        _fail("GET did not return Content-Range")
    match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", value)
    if not match:
        _fail("GET returned an invalid Content-Range")
    start, end, total = (int(part) for part in match.groups())
    if end < start:
        _fail("GET returned an invalid byte range")
    return start, end, total


def _get_chunk(opener: Any, task: dict[str, Any], start: int, end: int) -> bytes:
    expected_len = end - start + 1
    response = _request(
        opener,
        task,
        "GET",
        task["url"],
        headers={"Range": f"bytes={start}-{end}"},
    )
    with response:
        if response.status != 206:
            raise HTTPStatusError(response.status, "GET")
        content_range = _parse_content_range(response.headers.get("Content-Range"))
        if content_range != (start, end, task["size"]):
            _fail("GET returned an unexpected Content-Range")
        content_length = response.headers.get("Content-Length")
        if content_length is None or content_length.isdigit() is False or int(content_length) != expected_len:
            _fail("GET returned an invalid Content-Length")
        body = _bounded_read(response, expected_len)
        if len(body) != expected_len:
            _fail("GET returned an incomplete chunk")
        returned_digest = response.headers.get("X-Chunk-SHA256")
        if not isinstance(returned_digest, str) or not SHA256_RE.fullmatch(returned_digest):
            _fail("GET did not return a valid X-Chunk-SHA256")
        if hashlib.sha256(body).hexdigest() != returned_digest:
            _fail("GET chunk sha256 does not match the response")
    return body


def _publish_without_overwrite(temp_path: Path, target: Path) -> None:
    try:
        os.link(temp_path, target, follow_symlinks=False)
    except FileExistsError as exc:
        raise TransferError("destination appeared during transfer; refusing to overwrite it") from exc
    except OSError as exc:
        raise TransferError("cannot atomically publish the downloaded file without overwrite") from exc
    try:
        temp_path.unlink()
    except OSError as exc:
        # The destination is already a valid hard link.  Leave the part file in
        # place rather than risking a destructive cleanup.
        raise TransferError("download completed but temporary cleanup failed") from exc


def _download(path_value: str, task: dict[str, Any]) -> int:
    target = Path(path_value).expanduser()
    if os.path.lexists(target):
        _fail("download destination already exists; refusing to overwrite it")
    parent = target.parent
    if not parent.is_dir():
        _fail("download destination directory does not exist")
    temp_path = parent / f".pc-mcp-{task['transfer_id']}.part"
    if temp_path == target:
        _fail("download destination conflicts with the temporary path")
    opener = _opener()
    remote_offset, _ = _head(opener, task)
    try:
        prior = temp_path.lstat() if os.path.lexists(temp_path) else None
        if prior is not None and (not stat.S_ISREG(prior.st_mode) or prior.st_nlink != 1
                                  or prior.st_size > remote_offset or prior.st_size > task['size']):
            _fail('invalid local partial file; refusing to overwrite it')
        flags = os.O_RDWR | getattr(os,'O_NOFOLLOW',0) | getattr(os,'O_BINARY',0)
        if prior is None:
            flags |= os.O_CREAT | os.O_EXCL
        handle_context = os.fdopen(os.open(temp_path,flags,0o600),'r+b')
    except OSError as exc:
        raise TransferError("download temporary file cannot be opened") from exc
    with handle_context as handle:
        try:
            held = os.fstat(handle.fileno())
            if not stat.S_ISREG(held.st_mode) or held.st_nlink != 1 or (prior and not os.path.samestat(prior,held)):
                _fail('local partial file changed')
            offset = held.st_size
            if offset > remote_offset or offset > task['size']:
                _fail('local partial file is ahead of the server')
            print(f"download {task['transfer_id']}: {offset}/{task['size']}", file=sys.stderr)
            while offset < task["size"]:
                end = min(task["size"] - 1, offset + CHUNK_SIZE - 1)
                current = offset
                data = _chunk_retry(
                    f"download {task['transfer_id']} {current + (end - current + 1)}/{task['size']}",
                    lambda: _get_chunk(opener, task, current, end),
                )
                handle.seek(current)
                handle.write(data)
                handle.flush()
                offset += len(data)
                print(f"download {task['transfer_id']}: {offset}/{task['size']}", file=sys.stderr)
            handle.flush()
            os.fsync(handle.fileno())
            handle.seek(0)
            final_size, final_digest = _hash_open_file(handle,task['size'])
            final_stamp = os.fstat(handle.fileno())
        except OSError as exc:
            raise TransferError("download temporary file cannot be written") from exc

    if final_size != task["size"] or final_digest != task["sha256"]:
        _fail("downloaded file sha256 or size does not match the transfer task")
    current = temp_path.lstat()
    if (not os.path.samestat(current,final_stamp) or current.st_nlink!=1 or not stat.S_ISREG(current.st_mode)
            or current.st_size!=final_size or current.st_mtime_ns!=final_stamp.st_mtime_ns):
        _fail('local partial file changed before publication')
    _publish_without_overwrite(temp_path, target)
    try:
        _finish(opener, task)
    except TransferError as exc:
        raise TransferError('verified file saved locally; check MCP status before retrying finish') from exc
    print(json.dumps({
        "status": "completed",
        "action": "download",
        "transfer_id": task["transfer_id"],
        "path": str(target),
        "size": task["size"],
        "sha256": task["sha256"],
    }, sort_keys=True, separators=(",", ":")))
    return 0


def _read_task(action: str, origin_value: str) -> dict[str, Any]:
    origin = _canonical_origin(origin_value)
    if origin[0] == "http" and not _host_is_allowed_for_http(origin[1]):
        _fail("plain HTTP is allowed only for loopback or RFC1918 IPv4 origins")
    raw = sys.stdin.buffer.readline(TASK_LIMIT + 1)
    if not raw:
        _fail("read one transfer task JSON line from stdin")
    if len(raw) > TASK_LIMIT:
        _fail("transfer task is too large")
    return _validate_task(raw.rstrip(b"\r\n"), action, origin)


def _parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="PC-MCP fs_transfer reference client")
    subparsers = parser.add_subparsers(dest="command", required=True)
    inspect_parser = subparsers.add_parser("inspect", help="hash a local file for upload preparation")
    inspect_parser.add_argument("path")
    for name in ("upload", "download"):
        command_parser = subparsers.add_parser(name)
        command_parser.add_argument("path")
        command_parser.add_argument("--origin", required=True,
                                    help="user-confirmed http(s) origin without query or credentials")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(sys.argv[1:] if argv is None else argv)
    try:
        if args.command == "inspect":
            return _inspect(args.path)
        task = _read_task(args.command, args.origin)
        if args.command == "upload":
            return _upload(args.path, task)
        return _download(args.path, task)
    except TransferError as exc:
        print(f"transfer error: {exc}", file=sys.stderr)
        return 2
    except (ValueError,TypeError,RecursionError,OSError,HTTPException):
        print('transfer error: invalid input or local I/O failure',file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
