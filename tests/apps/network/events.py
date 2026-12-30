"""Live SSE peer. A resumed connection stays open until the Worker cancels it."""
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Events(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/stats":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(f"{self.server.connections}/{self.server.closed}".encode())
            return
        if self.headers.get("Accept") != "text/event-stream":
            return self.send_error(400)
        self.server.connections += 1
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.end_headers()
        if self.path == "/stream" and "Last-Event-ID" not in self.headers:
            # Split a UTF-8 character, a CRLF and an event across reads.
            for piece in (b"\xef\xbb\xbf: hello\r\nretry: 10\rid: 42-\xe2\x98\x83\r\ndata: caf\xc3",
                          b"\xa9\r", b"\ndata: line two\r\n\r", b"\nevent: update\ndata: 2\n\n",
                          b"id: 7\r\ndata: go\r\n\r",
                          b"id: incomplete\ndata: missing terminator"):
                self.wfile.write(piece)
                time.sleep(0.02)
            return
        try:
            # Latin-1 up and back is the byte round trip; UTF-8 decodes like the wire,
            # so lone octets become U+FFFD exactly as they do on the way in.
            last = self.headers.get("Last-Event-ID", "none").encode("latin-1").decode("utf-8")
            self.wfile.write(f"data: {last}\n\ndata: after close\n\n".encode())
            for _ in range(250):
                time.sleep(0.02)
                self.wfile.write(b": alive\n\n")
        except (BrokenPipeError, ConnectionResetError):
            self.server.closed += 1


server = ThreadingHTTPServer(("127.0.0.1", 0), Events)
server.connections = server.closed = 0
print(server.server_port, flush=True)
server.serve_forever()
