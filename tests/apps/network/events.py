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
                          b"id: incomplete\ndata: missing terminator"):
                self.wfile.write(piece)
                time.sleep(0.02)
            return
        try:
            # The client can only send an ASCII id back (Headers values are ByteStrings);
            # the reconnect still proves the id below was seen, since only /stream resumes.
            self.wfile.write(b"data: reconnected\n\ndata: after close\n\n")
            for _ in range(250):
                time.sleep(0.02)
                self.wfile.write(b": alive\n\n")
        except (BrokenPipeError, ConnectionResetError):
            self.server.closed += 1


server = ThreadingHTTPServer(("127.0.0.1", 0), Events)
server.connections = server.closed = 0
print(server.server_port, flush=True)
server.serve_forever()
