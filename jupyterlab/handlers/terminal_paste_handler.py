# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.

"""Tornado handler for saving pasted or dropped terminal images to local temp files."""

from __future__ import annotations

import base64
import binascii
import json
import os
import secrets
import tempfile
import time
from pathlib import Path

from jupyter_server.base.handlers import APIHandler
from tornado import web

terminal_paste_image_path = r"/lab/api/terminal-paste-image"

MAX_IMAGE_BYTES = 25 * 1024 * 1024
MAX_FILE_AGE_SECONDS = 24 * 60 * 60

ALLOWED_MIME_EXTENSIONS: dict[str, str] = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/bmp": ".bmp",
    "image/tiff": ".tiff",
    "image/svg+xml": ".svg",
}


def _get_paste_dir() -> Path:
    """Return the per-user temp directory used to store pasted terminal images."""
    paste_dir = Path(tempfile.gettempdir()) / "jupyterlab-terminal-paste"
    paste_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    return paste_dir


def _cleanup_old_files(paste_dir: Path, now: float) -> None:
    """Remove pasted image files older than MAX_FILE_AGE_SECONDS."""
    try:
        for entry in paste_dir.iterdir():
            if not entry.is_file():
                continue
            try:
                if now - entry.stat().st_mtime > MAX_FILE_AGE_SECONDS:
                    entry.unlink(missing_ok=True)
            except OSError:
                continue
    except OSError:
        return


def _decode_request_image(content_type: str, body: bytes) -> tuple[bytes, str]:
    """Extract raw image bytes and normalized MIME type from the request body."""
    normalized_ct = content_type.split(";", 1)[0].strip().lower()

    if normalized_ct in ALLOWED_MIME_EXTENSIONS:
        return body, normalized_ct

    if normalized_ct in ("", "application/json", "text/plain"):
        try:
            payload = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as err:
            raise web.HTTPError(400, "Invalid JSON payload for terminal image paste.") from err

        if not isinstance(payload, dict):
            raise web.HTTPError(400, "Expected JSON object payload.")

        raw_data = payload.get("data")
        mime_type = str(payload.get("mimeType") or "").split(";", 1)[0].strip().lower()
        if not isinstance(raw_data, str) or not raw_data:
            raise web.HTTPError(400, "Missing base64 image data.")

        if raw_data.startswith("data:"):
            header, _, b64_part = raw_data.partition(",")
            if not b64_part:
                raise web.HTTPError(400, "Malformed data URL.")
            if not mime_type and ";" in header:
                mime_type = header[5:].split(";", 1)[0].strip().lower()
            raw_data = b64_part

        if mime_type not in ALLOWED_MIME_EXTENSIONS:
            raise web.HTTPError(400, f"Unsupported image MIME type: {mime_type or 'unknown'}")

        try:
            image_bytes = base64.b64decode(raw_data, validate=True)
        except (binascii.Error, ValueError) as err:
            raise web.HTTPError(400, "Invalid base64 image encoding.") from err

        return image_bytes, mime_type

    raise web.HTTPError(400, f"Unsupported content type: {normalized_ct}")


class TerminalPasteImageHandler(APIHandler):
    """Save a clipboard-pasted or dropped image to a local temp file and return its path."""

    @web.authenticated
    def post(self) -> None:
        if not self.request.body:
            raise web.HTTPError(400, "Empty image payload.")

        # Base64 JSON expands payload by ~4/3 plus JSON overhead.
        if len(self.request.body) > int(MAX_IMAGE_BYTES * 1.45):
            raise web.HTTPError(413, "Image exceeds maximum allowed size (25 MB).")

        content_type = self.request.headers.get("Content-Type", "")
        image_bytes, mime_type = _decode_request_image(content_type, self.request.body)

        if not image_bytes:
            raise web.HTTPError(400, "Decoded image is empty.")
        if len(image_bytes) > MAX_IMAGE_BYTES:
            raise web.HTTPError(413, "Image exceeds maximum allowed size (25 MB).")

        ext = ALLOWED_MIME_EXTENSIONS[mime_type]
        now = time.time()
        paste_dir = _get_paste_dir()
        _cleanup_old_files(paste_dir, now)

        timestamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(now))
        token = secrets.token_hex(4)
        filename = f"paste-{timestamp}-{token}{ext}"
        dest = paste_dir / filename

        fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(image_bytes)
        except Exception:
            dest.unlink(missing_ok=True)
            raise

        self.set_header("Content-Type", "application/json")
        self.finish(
            json.dumps(
                {
                    "path": str(dest),
                    "filename": filename,
                    "size": len(image_bytes),
                    "mimeType": mime_type,
                }
            )
        )
