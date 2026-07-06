#!/usr/bin/env python3
"""Tiny mock backend for Basic Event Producer — pure stdlib, no dependencies.

    python3 tools/mock_server.py [port]        # default 8080

Endpoints:
  POST /produce   accepts multipart/form-data in both dialects — the v0.1.0
                  `event` + `blob` parts and the canonical §3.2 `events` +
                  `attachment` parts — prints the event JSON, saves binaries to
                  ./received_blobs/, and returns {"id": "<uuid>"}.
  GET  /consume   returns a small sample array of incoming events (for the Inbox).

Point the app's Settings at http://<your-mac-LAN-ip>:<port>/produce and
/consume, with the phone on the same Wi-Fi network.
"""
import json
import os
import re
import sys
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BLOB_DIR = "received_blobs"


def _split_multipart(body: bytes, boundary: bytes):
    marker = b"--" + boundary
    for part in body.split(marker):
        part = part.strip(b"\r\n")
        if not part or part == b"--":
            continue
        header_blob, _, payload = part.partition(b"\r\n\r\n")
        headers = header_blob.decode("utf-8", "replace")
        yield headers, payload


class Handler(BaseHTTPRequestHandler):
    def _json(self, code, obj):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length)
        ctype = self.headers.get("Content-Type", "")
        print(f"\n=== POST {self.path}  ({length} bytes) ===")
        auth = self.headers.get("Authorization")
        if auth:
            print("Authorization:", auth)

        match = re.search(r"boundary=(.+)$", ctype)
        if match:
            boundary = match.group(1).strip().encode()
            for headers, payload in _split_multipart(body, boundary):
                # v0.1.0 sends `event` + `blob`; the canonical §3.2 transport
                # sends `event`/`events` + `attachment` — accept both dialects.
                if 'name="event"' in headers or 'name="events"' in headers:
                    label = "events" if 'name="events"' in headers else "event"
                    try:
                        print(f"{label}:", json.dumps(json.loads(payload), indent=2))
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
    print(f"  POST /produce   GET /consume   (blobs -> ./{BLOB_DIR}/)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
