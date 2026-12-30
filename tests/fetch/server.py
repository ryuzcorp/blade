#!/usr/bin/env python3
"""What tests/fetch talks to: server.py PORT."""
import gzip, hashlib, http.server, socketserver, sys, time, zlib

# Node brotliCompressSync at quality 11, including dictionary references.
BR = bytes.fromhex("1b520000250012984284818db1b3dcb54212dfd5549b1aaba0c28601")
BOMB = gzip.compress(bytes(10_000_000)) * 10


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args): pass

    def answer(self, status, headers=(), body=b""):
        self.send_response(status)
        for name, value in [*headers, ("content-length", str(len(body)))]: self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD": self.wfile.write(body)

    def pieces(self):
        chunked = self.headers.get("transfer-encoding") == "chunked"
        while True:
            size = int(self.rfile.readline(), 16) if chunked else int(self.headers.get("content-length", 0))
            if not size:
                if chunked: assert self.rfile.readline() == b"\r\n"
                return
            while size:
                data = self.rfile.read(min(size, 65536))
                if not data: raise EOFError("short body")
                yield data
                size -= len(data)
            if not chunked: return
            assert self.rfile.read(2) == b"\r\n"

    def handle_any(self):
        path = self.path
        if path == "/early":
            # Redirect after accepting the first chunk, with the rest still in flight.
            next(self.pieces())
            self.close_connection = True
            return self.answer(307, [("location", "/hash")])
        if path == "/pause":
            # Let the send buffer fill, then reply without reading another byte.
            self.close_connection = True
            time.sleep(0.45)
            self.answer(413)
            time.sleep(3)
            return
        if path in ("/reject", "/rewrite"):
            self.close_connection = True
            return self.answer(413 if path == "/reject" else 303, [("location", "/x")])
        if path in ("/hash", "/length") or path.startswith("/redirect/"):
            size, digest = 0, hashlib.sha256()
            for data in self.pieces():
                size += len(data)
                digest.update(data)
            if path == "/hash":
                framing = self.headers.get("transfer-encoding") or self.headers.get("content-length")
                return self.answer(200, [], f"{framing} {size} {digest.hexdigest()}".encode())
            if path == "/length": return self.answer(200, [], str(size).encode())
        else:
            body = b"".join(self.pieces())
        if path == "/headers":
            value = self.headers["x-echo"]
            # Echo the raw octets: the request line is Latin-1-decoded bytes, and the
            # worker reads the body as UTF-8, like workerd decodes field values.
            return self.answer(200, [("x-echo", value)], value.encode("latin-1"))
        if path.startswith("/redirect/"):
            status, target = path[len("/redirect/"):].split("/", 1)
            self.answer(int(status), [("location", target)])
        elif path == "/loop": self.answer(302, [("location", "/loop")])
        elif path == "/big":
            self.answer(200, [], b"0123456789abcdef" * 1_250_000)
        elif path == "/hang": time.sleep(30)
        elif path == "/drip":
            self.send_response(200); self.send_header("transfer-encoding", "chunked"); self.end_headers()
            for i in range(3): self.wfile.write(b"1\r\n%d\r\n" % i); self.wfile.flush(); time.sleep(0.2)
            self.wfile.write(b"0\r\n\r\n")
        elif path == "/broken":
            self.send_response(200); self.send_header("content-length", "10"); self.end_headers()
            self.wfile.write(b"half"); self.close_connection = True
        elif path == "/gzip":
            self.answer(200, [("content-encoding", "gzip")], gzip.compress(b"compressed text"))
        elif path in ("/br", "/bad-br"):
            self.answer(200, [("content-encoding", "br")], BR if path == "/br" else BR[:-1])
        elif path == "/deflate":
            self.answer(200, [("content-encoding", "deflate")], zlib.compress(b"deflated text"))
        elif path == "/accept-encoding":
            self.answer(200, body=self.headers.get("accept-encoding", "").encode())
        elif path in ("/zstd", "/bad-zstd"):
            frame = bytes.fromhex("28b52ffd240a51000068656c6c6f207a737464cfdb609c")
            self.answer(200, [("content-encoding", "zstd")], frame * 2 if path == "/zstd" else frame[:-1])
        elif path == "/bad-gzip":
            self.answer(200, [("content-encoding", "gzip")], gzip.compress(b"truncated")[:-4])
        elif path == "/bomb":
            self.answer(200, [("content-encoding", "gzip")], BOMB)
        elif path == "/reset":
            self.send_response(205); self.end_headers()
        else:
            lines = [f"{self.command} {path}", *(f"{k.lower()}: {v}" for k, v in self.headers.items()), body.decode()]
            self.answer(200, [("set-cookie", "a=1"), ("set-cookie", "b=2")], "\n".join(lines).encode())

    do_GET = do_POST = do_PUT = do_HEAD = handle_any


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    request_queue_size = 200


Server(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
