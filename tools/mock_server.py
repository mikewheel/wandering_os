#!/usr/bin/env python3
"""Tiny mock backend for Basic Event Producer — pure stdlib, no dependencies.

    python3 tools/mock_server.py [port]        # default 8080

Endpoints:
  POST /produce   accepts multipart/form-data in both dialects — the v0.1.0
                  `event` + `blob` parts and the canonical §3.2 `events` +
                  `attachment` parts — prints the event JSON, saves binaries to
                  ./received_blobs/, and returns {"id": "<uuid>"}. An event that
                  names an upload in `attachment.uploadKey` gets 409 with code
                  `upload_missing` until its file has been PUT.
  POST /uploads   returns an upload link for one attachment over 4 MB, with the
                  type and size checks of the real API. The link points back at
                  this server.
  PUT  /uploads/<eventId>/attachment.<ext>
                  saves the body to ./received_blobs/uploads/ and answers 403
                  when its length or content type differs from the link's, as
                  S3 does.
  GET  /consume   returns a small sample array of incoming events (for the Inbox).

Point the app's Settings at http://<your-mac-LAN-ip>:<port>/produce and
/consume, with the phone on the same Wi-Fi network. The app derives /uploads
from the produce URL.
"""
import datetime
import json
import math
import os
import re
import sys
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BLOB_DIR = "received_blobs"
MIB = 1024 * 1024
CHUNK_BYTES = 64 * 1024

"""
Content types an upload link is issued for, each with its key extension and
size cap. services/api/src/attachments.ts holds the list the real API uses.
"""
UPLOAD_TYPES = {
    "image/jpeg": ("jpg", 50 * MIB),
    "image/png": ("png", 50 * MIB),
    "image/heic": ("heic", 50 * MIB),
    "video/mp4": ("mp4", 250 * MIB),
    "video/quicktime": ("mov", 250 * MIB),
    "video/x-m4v": ("m4v", 250 * MIB),
    "audio/mp4": ("m4a", 250 * MIB),
    "audio/m4a": ("m4a", 250 * MIB),
    "audio/x-m4a": ("m4a", 250 * MIB),
    "application/octet-stream": ("bin", 250 * MIB),
}
UPLOAD_EXTENSIONS = sorted({ext for ext, _ in UPLOAD_TYPES.values()})
UUID_PATTERN = r"[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}"
UPLOAD_KEY_RE = re.compile(rf"uploads/({UUID_PATTERN})/attachment\.({'|'.join(UPLOAD_EXTENSIONS)})")

"""
The latest link issued for each upload key, as (content type, bytes). A PUT
has to match it, which stands in for the signature S3 checks.
"""
ISSUED_LINKS = {}
ISSUED_LINKS_LOCK = threading.Lock()


def _split_multipart(body: bytes, boundary: bytes):
    marker = b"--" + boundary
    for part in body.split(marker):
        part = part.strip(b"\r\n")
        if not part or part == b"--":
            continue
        header_blob, _, payload = part.partition(b"\r\n\r\n")
        headers = header_blob.decode("utf-8", "replace")
        yield headers, payload


def _upload_path(upload_key):
    """Return the local file for an upload key, or None for a key no link is issued for."""
    match = UPLOAD_KEY_RE.fullmatch(upload_key) if isinstance(upload_key, str) else None

    if match is None:
        return None

    return os.path.join(BLOB_DIR, "uploads", match.group(1), f"attachment.{match.group(2)}")


def _reference_refusal(event):
    """Return the (status, body) that refuses an event's upload reference, or None when it holds.

    Only canonical envelopes carry a reference, as in the real API.
    """
    if not isinstance(event, dict) or "schema" not in event:
        return None

    attachment = event.get("attachment")

    if not isinstance(attachment, dict):
        return None

    upload_key = attachment.get("uploadKey")
    path = _upload_path(upload_key)

    if path is None or UPLOAD_KEY_RE.fullmatch(upload_key).group(1) != event.get("eventId"):
        return 400, {"error": "attachment.uploadKey does not belong to this event"}

    if not os.path.isfile(path):
        print(f"attachment: {upload_key} has not been uploaded")

        return 409, {
            "error": "attachment upload not found — ask /v1/uploads for a new link and upload it again",
            "code": "upload_missing",
        }

    print(f"attachment: {upload_key} ({os.path.getsize(path)} bytes, uploaded)")

    return None


class Handler(BaseHTTPRequestHandler):
    def _json(self, code, obj):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _route(self):
        return self.path.split("?", 1)[0].rstrip("/")

    def _issue_upload_link(self):
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length)
        print(f"\n=== POST {self.path}  ({length} bytes) ===")

        try:
            request = json.loads(body)
        except json.JSONDecodeError:
            request = None

        fields = request if isinstance(request, dict) else {}
        event_id = fields.get("eventId")
        content_type = fields.get("contentType")
        size = fields.get("bytes")
        print("upload request:", json.dumps(fields))

        if (
            not isinstance(event_id, str)
            or re.fullmatch(UUID_PATTERN, event_id) is None
            or not isinstance(content_type, str)
            or not content_type
            or type(size) is not int
            or size <= 0
        ):
            self._json(
                400,
                {"error": "upload request needs eventId (a UUID), contentType and bytes (a positive integer)"},
            )

            return

        accepted = UPLOAD_TYPES.get(content_type.strip().lower())

        if accepted is None:
            self._json(
                415,
                {"error": f"content type {content_type} is not accepted — send one of: {', '.join(UPLOAD_TYPES)}"},
            )

            return

        ext, cap = accepted

        if size > cap:
            megabytes = math.ceil(size / MIB * 10) / 10
            self._json(
                413,
                {
                    "error": f"attachment is {megabytes:g} MB — the cap is {cap // MIB} MB; "
                    "trim or compress it, or keep the original in Photos"
                },
            )

            return

        signed_type = content_type.strip().lower()
        upload_key = f"uploads/{event_id}/attachment.{ext}"

        with ISSUED_LINKS_LOCK:
            ISSUED_LINKS[upload_key] = (signed_type, size)

        host = self.headers.get("Host") or f"localhost:{self.server.server_port}"
        expires = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=1)
        self._json(
            200,
            {
                "uploadKey": upload_key,
                "url": f"http://{host}/{upload_key}",
                "method": "PUT",
                "headers": {"content-type": signed_type},
                "expiresAt": expires.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            },
        )

    def _refuse_upload(self, code, reason, unread):
        """Answer a PUT with a refusal, after reading the rest of its body so the client gets the answer."""
        while unread > 0:
            chunk = self.rfile.read(min(CHUNK_BYTES, unread))

            if not chunk:
                break

            unread -= len(chunk)

        print(f"upload refused ({code}): {reason}")
        self._json(code, {"error": reason})

    def do_PUT(self):
        upload_key = self._route().lstrip("/")
        length_header = self.headers.get("Content-Length")
        print(f"\n=== PUT {self.path}  ({length_header} bytes) ===")

        if length_header is None or not length_header.isdigit():
            self.close_connection = True
            self._refuse_upload(411, "a PUT to an upload link needs a Content-Length", 0)

            return

        length = int(length_header)
        path = _upload_path(upload_key)

        with ISSUED_LINKS_LOCK:
            issued = ISSUED_LINKS.get(upload_key)

        if path is None or issued is None:
            self._refuse_upload(403, "no upload link was issued for this path", length)

            return

        signed_type, signed_bytes = issued
        content_type = self.headers.get("Content-Type", "").strip()

        if length != signed_bytes or content_type != signed_type:
            self._refuse_upload(
                403,
                f"the link is for {signed_bytes} bytes of {signed_type}; "
                f"this request has {length} bytes of {content_type or 'no content type'}",
                length,
            )

            return

        os.makedirs(os.path.dirname(path), exist_ok=True)
        unread = length

        with open(path, "wb") as fh:
            while unread > 0:
                chunk = self.rfile.read(min(CHUNK_BYTES, unread))

                if not chunk:
                    break

                fh.write(chunk)
                unread -= len(chunk)

        if unread > 0:
            os.remove(path)
            self.close_connection = True
            print(f"upload: connection closed with {unread} bytes missing, nothing saved")

            return

        print(f"upload: saved {path} ({length} bytes)")
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        if self._route().endswith("/uploads"):
            self._issue_upload_link()

            return

        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length)
        ctype = self.headers.get("Content-Type", "")
        print(f"\n=== POST {self.path}  ({length} bytes) ===")
        auth = self.headers.get("Authorization")
        if auth:
            print("Authorization:", auth)

        events = []
        match = re.search(r"boundary=(.+)$", ctype)
        if match:
            boundary = match.group(1).strip().encode()
            for headers, payload in _split_multipart(body, boundary):
                # v0.1.0 sends `event` + `blob`; the canonical §3.2 transport
                # sends `event`/`events` + `attachment` — accept both dialects.
                if 'name="event"' in headers or 'name="events"' in headers:
                    label = "events" if 'name="events"' in headers else "event"
                    try:
                        parsed = json.loads(payload)
                        print(f"{label}:", json.dumps(parsed, indent=2))
                        events.extend(parsed if isinstance(parsed, list) else [parsed])
                    except json.JSONDecodeError:
                        print(f"{label} (raw):", payload[:500])
                elif 'name="blob"' in headers or 'name="attachment"' in headers:
                    os.makedirs(BLOB_DIR, exist_ok=True)
                    name = f"blob-{uuid.uuid4().hex}.bin"
                    with open(os.path.join(BLOB_DIR, name), "wb") as fh:
                        fh.write(payload)
                    print(f"attachment: saved {name} ({len(payload)} bytes)")
        else:
            print("body:", body[:500])

        for event in events:
            refusal = _reference_refusal(event)

            if refusal is not None:
                self._json(*refusal)

                return

        self._json(200, {"id": str(uuid.uuid4()), "status": "accepted"})

    def do_GET(self):
        print(f"\n=== GET {self.path} ===")
        sample = [
            {
                "id": "srv-1",
                "type": "note",
                "text": "hello from the mock consume endpoint",
                "createdAt": "2026-07-01T12:00:00.000Z",
            },
            {
                "id": "srv-2",
                "type": "command",
                "text": "example inbound event you could act on later",
                "createdAt": "2026-07-01T12:00:05.000Z",
            },
        ]
        self._json(200, sample)

    def log_message(self, *args):
        pass  # keep stdout to our own prints


def main():
    try:
        sys.stdout.reconfigure(line_buffering=True)  # print events as they arrive
    except AttributeError:
        pass
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    print(f"Mock server listening on http://0.0.0.0:{port}")
    print(f"  POST /produce   POST /uploads   GET /consume   (blobs -> ./{BLOB_DIR}/)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
