#!/usr/bin/env python3
"""Loopback smoke test for scripts/transfer.py.

The test starts an in-process stdlib HTTP mock only; it never contacts a real
remote host.  Run from the repository root with ``python test/transfer-client.py``.
"""

from __future__ import annotations

import hashlib
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
CLIENT = ROOT / "scripts" / "transfer.py"
TOKEN = "loopback-test-token"
UPLOAD_ID = "0123456789abcdef0123456789abcdef"
DOWNLOAD_ID = "fedcba9876543210fedcba9876543210"


class State:
    upload = b""
    upload_expected = b""
    download = b""
    download_offset = 0
    finish_count = 0


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: object) -> None:
        return

    def _send_json(self, status: int, value: dict[str, object]) -> None:
        body = json.dumps(value, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _auth_ok(self) -> bool:
        return self.headers.get("Authorization") == f"Bearer {TOKEN}"

    def _transfer_id(self) -> str:
        return urlsplit(self.path).path.rsplit("/", 1)[-1]

    def do_HEAD(self) -> None:
        if not self._auth_ok() or self.path not in {
            f"/base/transfer/{UPLOAD_ID}", f"/base/transfer/{DOWNLOAD_ID}"
        }:
            self.send_error(404)
            return
        if self._transfer_id() == UPLOAD_ID:
            offset, size = len(State.upload), len(State.upload_expected)
        else:
            offset, size = State.download_offset, len(State.download)
        self.send_response(200)
        self.send_header("Upload-Offset", str(offset))
        self.send_header("X-File-Size", str(size))
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_PUT(self) -> None:
        if not self._auth_ok() or self.path != f"/base/transfer/{UPLOAD_ID}":
            self.send_error(404)
            return
        offset = int(self.headers.get("Upload-Offset", "-1"))
        length = int(self.headers.get("Content-Length", "-1"))
        body = self.rfile.read(length)
        if offset != len(State.upload) or len(body) != length:
            self.send_error(409)
            return
        if hashlib.sha256(body).hexdigest() != self.headers.get("X-Chunk-SHA256"):
            self.send_error(400)
            return
        State.upload += body
        self._send_json(200, {"offset": len(State.upload)})

    def do_GET(self) -> None:
        if not self._auth_ok() or self.path != f"/base/transfer/{DOWNLOAD_ID}":
            self.send_error(404)
            return
        value = State.download
        header = self.headers.get("Range", "")
        if not header.startswith("bytes=") or "-" not in header:
            self.send_error(416)
            return
        start_text, end_text = header[6:].split("-", 1)
        start, end = int(start_text), int(end_text)
        if start < 0 or end < start or end >= len(value):
            self.send_error(416)
            return
        body = value[start:end + 1]
        self.send_response(206)
        self.send_header("Content-Range", f"bytes {start}-{end}/{len(value)}")
        self.send_header("X-Chunk-SHA256", hashlib.sha256(body).hexdigest())
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        if not self._auth_ok() or self.path not in {
            f"/base/transfer/{UPLOAD_ID}/finish", f"/base/transfer/{DOWNLOAD_ID}/finish"
        }:
            self.send_error(404)
            return
        length = int(self.headers.get("Content-Length", "-1"))
        body = json.loads(self.rfile.read(length))
        transfer_id = self._transfer_id()  # finish is the final path segment
        if self.path.startswith(f"/base/transfer/{UPLOAD_ID}"):
            expected = State.upload_expected
            actual = State.upload
        else:
            expected = State.download
            actual = State.download
        if body.get("sha256") != hashlib.sha256(expected).hexdigest() or actual != expected:
            self.send_error(400)
            return
        State.finish_count += 1
        self._send_json(200, {"status": "completed", "sha256_verified": True})


def run_client(command: str, path: Path, origin: str, task: dict[str, object]) -> dict[str, object]:
    result = subprocess.run(
        [sys.executable, "-I", "-B", str(CLIENT), command, str(path), "--origin", origin],
        input=json.dumps(task) + "\n",
        text=True,
        capture_output=True,
        cwd=ROOT,
        check=False,
        timeout=30,
    )
    if result.returncode != 0:
        raise AssertionError(f"client failed: {result.stderr}")
    return json.loads(result.stdout)


def main() -> int:
    State.upload = b""
    State.upload_expected = (b"upload-data-" * 400_000) + b"!"
    State.download = (b"download-data-" * 400_000) + b"?"
    State.download_offset = 123
    State.finish_count = 0
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    origin = f"http://127.0.0.1:{server.server_port}"
    try:
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            upload_path = folder / "upload.bin"
            upload_path.write_bytes(State.upload_expected)
            upload_digest = hashlib.sha256(State.upload_expected).hexdigest()
            upload_task = {
                "transfer_id": UPLOAD_ID, "action": "upload",
                "url": f"{origin}/base/transfer/{UPLOAD_ID}", "token": TOKEN,
                "size": len(State.upload_expected), "sha256": upload_digest,
                "chunk_size": 4 * 1024 * 1024, "offset": 0, "status": "waiting",
            }
            inspect = subprocess.run(
                [sys.executable, "-I", "-B", str(CLIENT), "inspect", str(upload_path)],
                text=True, capture_output=True, cwd=ROOT, check=False, timeout=30,
            )
            assert inspect.returncode == 0 and json.loads(inspect.stdout)["sha256"] == upload_digest
            assert run_client("upload", upload_path, origin, upload_task)["status"] == "completed"
            assert State.upload == State.upload_expected

            download_path = folder / "download.bin"
            part_path = folder / f".pc-mcp-{DOWNLOAD_ID}.part"
            part_path.write_bytes(State.download[:State.download_offset])
            download_digest = hashlib.sha256(State.download).hexdigest()
            download_task = {
                "transfer_id": DOWNLOAD_ID, "action": "download",
                "url": f"{origin}/base/transfer/{DOWNLOAD_ID}", "token": TOKEN,
                "size": len(State.download), "sha256": download_digest,
                "chunk_size": 4 * 1024 * 1024, "offset": State.download_offset,
                "status": "transferring",
            }
            assert run_client("download", download_path, origin, download_task)["status"] == "completed"
            assert download_path.read_bytes() == State.download
            assert not part_path.exists()
        print("transfer-client loopback smoke test: PASS")
        return 0
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
