"""Local showcase server. Run from any directory: python3 emu/web/serve.py [port]."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys


WEB = Path(__file__).resolve().parent
ROMS = WEB.parents[1] / "roms"
FILES = {
    "/emu/web/index.html": (WEB / "index.html", "text/html; charset=utf-8"),
    "/emu/web/style.css": (WEB / "style.css", "text/css"),
    "/emu/web/chromatic.wasm": (WEB / "chromatic.wasm", "application/wasm"),
    **{f"/emu/web/{name}.js": (WEB / f"{name}.js", "text/javascript")
       for name in ("app", "shader", "audio-worklet")},
    **{f"/roms/{name}": (ROMS / name, "application/octet-stream")
       for name in ("kits-way-home.gbc", "signal-lost.gb")},
}


class Showcase(BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.partition("?")[0]
        if path in ("/", "/emu/web"):
            self.send_response(302)
            self.send_header("Location", "/emu/web/")
            self.end_headers()
            return
        if path == "/emu/web/":
            path += "index.html"
        if path not in FILES:
            self.send_error(404)
            return
        file, mime = FILES[path]
        try:
            data = file.read_bytes()
        except FileNotFoundError:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    do_HEAD = do_GET


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    with ThreadingHTTPServer(("127.0.0.1", port), Showcase) as server:
        print(f"http://127.0.0.1:{server.server_port}/emu/web/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
