import { EmailMessage } from "cloudflare:email";
import { connect } from "cloudflare:sockets";

export default {
  async email(message, env, ctx) {
    if (!ctx.waitUntil) throw new Error("No execution context");
    const raw = await new Response(message.raw).text();
    await env.KV.put("received", message.to + ":" + raw.split("\r\n\r\n")[1]);
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = url.pathname.slice(1);
    try {
      if (route === "up") return new Response("ready");
      const peerPort = Number(url.searchParams.get("port"));
      const target = "https://127.0.0.1:" + peerPort;
      if (route === "h2-burst") {
        const replies = await Promise.all(Array.from({ length: 12 }, async () => (await fetch(target + "/identity")).json()));
        const stats = await (await fetch(target + "/stats")).json();
        return new Response([stats.handshakes, stats.sessions, stats.peak, stats.lastStream, replies.every(r => r.session === replies[0].session && r.peer === "none")].join(":"));
      }
      if (route === "h2-isolation") {
        const [anonymous, authenticated] = await Promise.all([
          fetch(target + "/identity").then(r => r.json()), env.CERT.fetch(target + "/identity").then(r => r.json()),
        ]);
        return new Response([anonymous.peer, authenticated.peer, anonymous.session !== authenticated.session].join(":"));
      }
      if (route === "h2-auth-first") {
        const authenticated = await (await env.CERT.fetch(target + "/identity")).json();
        const anonymous = await (await fetch(target + "/identity")).json();
        return new Response([anonymous.peer, authenticated.peer, anonymous.session !== authenticated.session].join(":"));
      }
      if (route === "h2-host") {
        const a = await (await fetch(target + "/identity")).json();
        const b = await (await fetch("https://localhost:" + peerPort + "/identity")).json();
        const c = await (await fetch("https://127.0.0.1:" + (peerPort + 4) + "/identity")).json();
        return new Response(String(new Set([a.session, b.session, c.session]).size));
      }
      if (route === "h2-large" || route === "h2-stream") {
        const response = await fetch(target + (route === "h2-large" ? "/large" : "/stream"));
        const data = new Uint8Array(await response.arrayBuffer());
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
        const hash = Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
        const valid = hash === response.headers.get("x-sha256");
        return new Response(data.length + ":" + valid);
      }
      if (["h2-upload", "h2-goaway", "h2-replay"].includes(route)) {
        const kept = route === "h2-goaway" ? env.CERT.fetch(target + "/keep").then(r => r.text()) : undefined;
        if (kept) await new Promise(resolve => setTimeout(resolve, 20));
        let chunks = 0;
        const body = new ReadableStream({
          pull(controller) {
            if (chunks++ === 64) controller.close();
            else controller.enqueue(new Uint8Array(16384));
          },
        });
        const path = route === "h2-goaway" ? "/goaway" : route === "h2-replay" ? "/same-origin" : "/echo";
        const response = await env.CERT.fetch(target + path, { method: "POST", body });
        return new Response(await response.text() + (kept ? ":" + await kept : ""));
      }
      if (route === "h2-denied" || route === "h2-cert-redirect") {
        return await (route === "h2-denied" ? fetch(target + "/redirect") : env.CERT.fetch(target + "/redirect"));
      }
      if (route === "mtls-ws" || route === "anonymous-ws") {
        const response = await (route === "mtls-ws" ? env.CERT.fetch(target, { headers: { Upgrade: "websocket" } }) : fetch(target, { headers: { Upgrade: "websocket" } }));
        const ws = response.webSocket;
        const message = new Promise((resolve, reject) => {
          ws.addEventListener("message", event => { resolve(event.data); ws.close(); });
          ws.addEventListener("error", reject);
          ws.addEventListener("close", () => reject(new Error("closed before message")));
        });
        ws.accept();
        return new Response(await message);
      }
      if (["mtls-tcp", "anonymous-tcp", "mtls-starttls", "mtls-off", "mtls-tcp-denied", "mtls-tcp-missing"].includes(route)) {
        const secureTransport = route === "mtls-starttls" ? "starttls" : route === "mtls-off" ? "off" : "on";
        const address = { hostname: "127.0.0.1", port: peerPort };
        let socket = route === "anonymous-tcp" ? connect(address, { secureTransport }) :
          (route === "mtls-tcp-missing" ? env.MISSING : env.CERT).connect(address, { secureTransport });
        await socket.opened;
        if (secureTransport === "starttls") {
          const writer = socket.writable.getWriter();
          await writer.write(new TextEncoder().encode("STARTTLS\n"));
          writer.releaseLock();
          const reader = socket.readable.getReader();
          await reader.read();
          reader.releaseLock();
          socket = socket.startTls();
          await socket.opened;
        }
        const writer = socket.writable.getWriter();
        await writer.write(new TextEncoder().encode("hello"));
        writer.releaseLock();
        const text = await new Response(socket.readable).text();
        await socket.close();
        return new Response(text);
      }
      if (route === "received") return new Response(await env.KV.get("received"));
      if (route === "version") return Response.json(env.VERSION);
      if (route === "RL" || route === "OLD") return Response.json(await env[route].limit({ key: url.search || "one" }));
      if (route === "fill") {
        const n = Number(url.searchParams.get("n") || "5000");
        const o = Number(url.searchParams.get("o") || "0");
        for (let i = o; i < o + n; i++) await env.RL.limit({ key: "fill-" + i });
        return new Response("filled " + n);
      }
      if (route === "bloat") {
        const blob = new Uint8Array(16384);
        const n = Number(url.searchParams.get("n") || "200");
        for (let i = 0; i < n; i++) env.METRICS.writeDataPoint({ indexes: ["b" + i], doubles: [i], blobs: [blob] });
        return new Response("bloated " + n);
      }
      if (route === "metrics") {
        const data = new Uint8Array([0, 1, 2, 255]);
        const result = env.METRICS.writeDataPoint({ indexes: ["ok"], doubles: [2.5], blobs: ["hi", data.subarray(1, 3), data.buffer] });
        data.fill(42);
        let rejected = 0;
        for (const point of [{ indexes: ["a", "b"] }, { indexes: ["é".repeat(49)] }, { doubles: Array(21).fill(1) },
          { blobs: Array(21).fill("") }, { blobs: [new ArrayBuffer(16384), "x"] }, { blobs: [false] }, { doubles: [NaN] }]) {
          try { env.METRICS.writeDataPoint(point); } catch { rejected++; }
        }
        return new Response(typeof result + ":" + rejected);
      }
      if (["CERT", "SECOND", "MISSING", "plain", "denied"].includes(route)) {
        const host = route === "denied" ? "localhost" : "127.0.0.1";
        const target = "https://" + host + ":" + url.searchParams.get("port") + (url.searchParams.has("bye") ? "/bye" : "/");
        const response = await (route === "plain" ? fetch(target) : env[route === "denied" ? "CERT" : route].fetch(target));
        return new Response(await response.text());
      }
      const from = route === "sender" ? "other@example.org" : "out@example.org";
      const to = route === "recipient" ? "other@example.org" : "in@example.org";
      const body = "From: " + from + "\r\nTo: " + to + "\r\nSubject: " + route + "\r\n\r\nbody";
      const raw = route === "missing" ? "no headers" : new Response(body).body;
      const mail = new EmailMessage(from, to, raw);
      const result = await (route === "local" || route === "webhook" ? env.LOCAL : env.MAIL).send(mail);
      if (!result.messageId) throw new Error("Missing id");
      if (route === "webhook" || route === "background") return new Response("sent");
      return new Response(await env.KV.get(route === "forward" ? "forwarded" : "received"));
    } catch (error) {
      return new Response("error " + error.message);
    }
  },
};
