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

# Sent on every response (200, 302, 403, 404, 501) via end_headers().
#
# COOP + COEP make the document cross-origin isolated, which is what exposes
# SharedArrayBuffer for the lock-free audio ring in audio-worklet.js. Keep both.
#
# CSP, checked against the shipped assets:
#   'wasm-unsafe-eval'       WebAssembly.instantiate in app.js
#   blob: in script/worker    AudioWorklet retry via addModule(blobUrl)
#   style-src 'unsafe-inline' inline style attributes emitted by app.js
#   img-src data:             SVG favicon and CSS data: SVG background
#   connect-src 'self' blob:  fetch of chromatic.wasm and bundled cartridges
SECURITY_HEADERS = (
    ("Content-Security-Policy",
     "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; "
     "worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; "
     "img-src 'self' data: blob:; connect-src 'self' blob:; "
     "object-src 'none'; base-uri 'self'; frame-ancestors 'none'"),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "no-referrer"),
    ("Cross-Origin-Resource-Policy", "same-origin"),
    ("Cross-Origin-Opener-Policy", "same-origin"),
    ("Cross-Origin-Embedder-Policy", "require-corp"),
)


def host_allowed(host):
    """True only for localhost, 127.0.0.1 or [::1], each with optional :port."""
    if not host:
        return False
    host = host.strip().lower()
    if host.startswith("["):  # IPv6 literal: [::1] or [::1]:port
        end = host.find("]")
        if end == -1:
            return False
        name, rest = host[1:end], host[end + 1:]
        if name != "::1":
            return False
        if rest and not (rest.startswith(":") and rest[1:].isdigit()):
            return False
        return True
    name, sep, port = host.partition(":")
    if sep and not port.isdigit():
        return False
    return name in ("localhost", "127.0.0.1")


class Showcase(BaseHTTPRequestHandler):
    def end_headers(self):
        for name, value in SECURITY_HEADERS:
            self.send_header(name, value)
        super().end_headers()

    def do_GET(self):
        # DNS rebinding guard: a hostile hostname resolving to 127.0.0.1 still
        # arrives with its own Host header. Fail closed before any routing.
        if not host_allowed(self.headers.get("Host")):
            self.send_error(403, "Forbidden")
            return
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
