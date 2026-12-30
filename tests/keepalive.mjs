// Each socket gets a serial number. Several replies deliberately leave the socket
// open so the next request can tell whether egress retired it.
import http from "node:http";
import { writeFileSync } from "node:fs";

const [port, ready] = process.argv.slice(2);
let serial = 0;
const calls = new Map();
const closed = new Set();
const server = http.createServer(async (req, res) => {
  const { socket, url } = req;
  const id = String(socket.id);
  const count = (calls.get(url) ?? 0) + 1;
  calls.set(url, count);
  let body = "";
  for await (const chunk of req) body += chunk;
  const reply = (version, headers, extra = "") =>
    "HTTP/" + version + " 200 OK\r\nContent-Length: " + id.length + "\r\n" + headers + "\r\n\r\n" + id + extra;
  switch (url) {
    case "/ai":
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ id }));
    case "/chunk":
      res.write(id);
      return res.end();
    case "/empty":
      res.writeHead(204);
      return res.end();
    case "/close": return socket.write(reply("1.1", "Connection: Keep-Alive, CLOSE"));
    case "/old": return socket.write(reply("1.0", "Connection: keep-alive"));
    case "/extra": return socket.write(reply("1.1", "Connection: keep-alive", "junk"));
    case "/stale": return socket.end(reply("1.1", "Connection: keep-alive"));
    case "/retry":
      if (count === 1) return socket.destroy();
      return res.end([id, count, body].join("/"));
    case "/partial": return socket.end("HTTP/1.");
    case "/interim": return socket.end("HTTP/1.1 103 Early Hints\r\n\r\n");
    case "/malformed":
      res.setHeader("Content-Encoding", "gzip");
      return res.end("not gzip");
    case "/upload": return socket.destroy();
    case "/uploads": return res.end(String(calls.get("/upload")));
    case "/cancel":
      res.setHeader("X-Connection", id);
      res.write(Buffer.alloc(1024 * 1024));
      return;
    case "/counts": return res.end([calls.get("/partial"), calls.get("/interim")].join("/"));
    default:
      if (url.startsWith("/closed/")) return res.end(String(closed.has(url.slice(8))));
      return res.end(id);
  }
});
server.on("connection", (socket) => {
  socket.id = ++serial;
  socket.on("close", () => closed.add(String(socket.id)));
});
server.listen(Number(port), "127.0.0.1", () => writeFileSync(ready, ""));
