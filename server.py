#!/usr/bin/env python3
"""Local static server + optional OpenAI-compatible proxy for DrawArm Studio."""

from __future__ import annotations

import argparse
import json
import mimetypes
import sys
import urllib.error
import urllib.request
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


APP_DIR = Path(__file__).resolve().parent
MAX_BODY_BYTES = 256 * 1024

SYSTEM_PROMPT = """You convert a requested word, glyph, or simple picture into clean single-line robot drawing strokes.
Return ONLY valid JSON, with no markdown fences and no explanation.
Schema:
{"strokes":[[[x,y],[x,y],...],[[x,y],...]]}

Rules:
- Coordinates are normalized from 0 to 1. x grows right; y grows down.
- Keep all coordinates within 0.06..0.94.
- Each stroke is one continuous pen path. Use 2 to 16 strokes and roughly 8 to 120 points per stroke.
- For Chinese characters, approximate the standard simplified character with smooth center-line strokes, not hollow outlines.
- Put the whole drawing in the center and make it large.
- Prefer simple, legible geometry over decorative detail.
- Never wrap the JSON in Markdown.
"""


class StudioHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(APP_DIR), **kwargs)

    def log_message(self, fmt: str, *args) -> None:
        sys.stdout.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def send_json(self, status: int, payload: dict) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:
        if self.path.rstrip("/") != "/api/ai":
            self.send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "接口不存在"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > MAX_BODY_BYTES:
                raise ValueError("请求体大小不正确")
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            endpoint = str(body.get("endpoint", "")).strip().rstrip("/")
            model = str(body.get("model", "")).strip()
            key = str(body.get("key", "")).strip()
            prompt = str(body.get("prompt", "")).strip()

            if not endpoint.startswith(("http://", "https://")):
                raise ValueError("接口地址必须以 http:// 或 https:// 开头")
            if not model:
                raise ValueError("缺少模型名")
            if not prompt:
                raise ValueError("缺少生成描述")

            url = endpoint if endpoint.endswith("/chat/completions") else endpoint + "/chat/completions"
            request_body = {
                "model": model,
                "temperature": 0.2,
                "messages": [
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {"role": "user", "content": prompt},
                ],
            }
            request = urllib.request.Request(
                url,
                data=json.dumps(request_body).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            if key:
                request.add_header("Authorization", f"Bearer {key}")

            try:
                with urllib.request.urlopen(request, timeout=75) as response:
                    upstream = json.loads(response.read().decode("utf-8"))
            except urllib.error.HTTPError as error:
                detail = error.read().decode("utf-8", errors="replace")[:1000]
                self.send_json(
                    HTTPStatus.BAD_GATEWAY,
                    {"ok": False, "error": f"上游接口 HTTP {error.code}: {detail}"},
                )
                return
            except urllib.error.URLError as error:
                self.send_json(
                    HTTPStatus.BAD_GATEWAY,
                    {"ok": False, "error": f"无法连接上游接口: {error.reason}"},
                )
                return

            choices = upstream.get("choices") or []
            if not choices:
                raise ValueError("上游响应中没有 choices")
            message = choices[0].get("message") or {}
            content = message.get("content", "")
            if isinstance(content, list):
                content = "".join(
                    part.get("text", "") if isinstance(part, dict) else str(part)
                    for part in content
                )
            if not isinstance(content, str) or not content.strip():
                raise ValueError("上游模型返回了空内容")

            self.send_json(HTTPStatus.OK, {"ok": True, "content": content})
        except (ValueError, json.JSONDecodeError) as error:
            self.send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(error)})
        except Exception as error:  # noqa: BLE001 - surface a clean local error
            self.send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"ok": False, "error": str(error)})


def main() -> None:
    parser = argparse.ArgumentParser(description="DrawArm Studio local server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()

    mimetypes.add_type("text/javascript", ".js")
    server = ThreadingHTTPServer((args.host, args.port), StudioHandler)
    print(f"DrawArm Studio: http://{args.host}:{args.port}/")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
