import http2 from "node:http2";
import https from "node:https";
import tls from "node:tls";
import net from "node:net";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { readFileSync, writeFileSync } from "node:fs";

const [dir, rawPort] = process.argv.slice(2);
const port = Number(rawPort);
const options = {
  key: readFileSync(dir + "/srv.key"), cert: readFileSync(dir + "/srv.pem"),
  ca: readFileSync(dir + "/ca.pem"), minVersion: "TLSv1.3", requestCert: true,
};
let sessions = 0;
let handshakes = 0;
let active = 0;
let peak = 0;
let goaway = false;
let kept = 0;
const ids = new WeakMap();
const plain = Buffer.alloc(1024 * 1024, 97);
const streamed = Buffer.alloc(2 * 1024 * 1024);
for (let i = 0; i < 128; i++) streamed.fill(i, i * 16384, (i + 1) * 16384);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const peer = socket => socket.getPeerCertificate().subject?.CN ?? "none";
const server = http2.createSecureServer({ ...options, rejectUnauthorized: false, settings: { maxConcurrentStreams: 4, initialWindowSize: 16384 } });
server.on("secureConnection", () => handshakes++);
server.on("session", session => {
  ids.set(session, ++sessions);
  session.on("error", () => {});
});
server.on("stream", async (stream, headers) => {
  stream.on("error", () => {});
  const session = stream.session;
  const path = headers[":path"];
  if (path === "/goaway" && !goaway) {
    goaway = true;
    stream.once("data", () => session.goaway(0, Math.max(0, stream.id - 2)));
    return;
  }
  if (path === "/stats") {
    stream.respond({ ":status": 200 });
    stream.end(JSON.stringify({ handshakes, sessions, peak, lastStream: stream.id }));
    return;
  }
  active++;
  peak = Math.max(peak, active);
  stream.once("close", () => active--);
  if (path === "/keep") {
    const attempt = ++kept;
    setTimeout(() => { if (!stream.destroyed) { stream.respond({ ":status": 200 }); stream.end(String(attempt)); } }, 200);
    return;
  }
  if (path === "/redirect") {
    stream.respond({ ":status": 302, location: `https://localhost:${port}/identity` });
    stream.end();
    return;
  }
  if (path === "/same-origin") {
    stream.respond({ ":status": 307, location: "/echo" });
    stream.end();
    return;
  }
  const bytes = await new Promise(resolve => {
    let received = 0;
    stream.on("data", chunk => received += chunk.length);
    stream.on("end", () => resolve(received));
  });
  if (path === "/echo" || path === "/goaway") {
    stream.respond({ ":status": 200 });
    stream.end(String(bytes));
    return;
  }
  if (path === "/large") {
    stream.respond({ ":status": 200, "content-encoding": "gzip", "x-sha256": digest(plain) });
    stream.end(gzipSync(plain));
    return;
  }
  if (path === "/stream") {
    stream.respond({ ":status": 200, "x-sha256": digest(streamed) });
    for (let i = 0; i < 128; i++) {
      if (!stream.write(streamed.subarray(i * 16384, (i + 1) * 16384))) await new Promise(resolve => stream.once("drain", resolve));
    }
    stream.end();
    return;
  }
  setTimeout(() => {
    if (stream.destroyed) return;
    stream.respond({ ":status": 200 });
    stream.end(JSON.stringify({ session: ids.get(session), peer: peer(session.socket), authority: headers[":authority"] }));
  }, 50);
});
server.listen(port, "127.0.0.1");
const second = http2.createSecureServer({ ...options, rejectUnauthorized: false });
second.on("session", session => { ids.set(session, ++sessions); session.on("error", () => {}); });
second.on("stream", server.listeners("stream")[0]);
second.listen(port + 4, "127.0.0.1");

const ws = https.createServer({ ...options, rejectUnauthorized: true });
ws.on("upgrade", (req, socket) => {
  const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  const text = Buffer.from(peer(socket));
  socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
  socket.on("data", () => socket.end(Buffer.from([0x88, 2, 3, 232])));
  socket.on("error", () => {});
});
ws.listen(port + 1, "127.0.0.1");
const echo = socket => {
  socket.on("error", () => {});
  socket.on("data", data => socket.end(peer(socket) + ":" + data));
};
tls.createServer({ ...options, rejectUnauthorized: true }, echo).listen(port + 2, "127.0.0.1");
const context = tls.createSecureContext(options);
net.createServer(socket => {
  socket.on("error", () => {});
  socket.once("data", data => {
    if (data.toString() !== "STARTTLS\n") return socket.destroy();
    socket.write("READY\n", () => {
      const secured = new tls.TLSSocket(socket, { isServer: true, secureContext: context, requestCert: true, rejectUnauthorized: true });
      secured.on("error", () => {});
      secured.once("secure", () => echo(secured));
    });
  });
}).listen(port + 3, "127.0.0.1", () => writeFileSync(dir + "/transport-ready", ""));
