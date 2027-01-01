import { createServer } from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT || 8080);
const SOCKS_HOST = "127.0.0.1";
const SOCKS_PORT = Number(process.env.SOCKS_PORT || 9050);
const TOR_BIN = process.env.TOR_BIN || "tor";
const TOR_RC = process.env.TOR_RC || "/app/torrc";
const DATA_DIR = process.env.TOR_DATA || "/tmp/tor-data";
const MAX_CLIENTS = Number(process.env.MAX_CLIENTS || 40);
const MAX_STREAMS = Number(process.env.MAX_STREAMS || 64);
const BUFFER = 128;
const CONNECT_TIMEOUT = 90000;
const TOR_WAIT = 120000;
const WS_HIGH = 4 * 1024 * 1024;
const WS_LOW = 1024 * 1024;
const HOST_RE = /^(?:[a-z0-9-]{1,63}\.)*[a-z2-7]{56}\.onion$/;

const SOCKS_REASON = {
  1: 0x03, 2: 0x48, 3: 0x42, 4: 0x42, 5: 0x44, 6: 0x43, 7: 0x41, 8: 0x41,
  0xf0: 0x42, 0xf1: 0x42, 0xf2: 0x42, 0xf3: 0x42, 0xf4: 0x41, 0xf5: 0x41, 0xf6: 0x41, 0xf7: 0x43
};

const tor = { ready: false, progress: 0, proc: null, waiters: new Set() };
let clients = 0;

function setReady() {
  tor.ready = true;
  for (const w of tor.waiters) { clearTimeout(w.timer); w.resolve(true); }
  tor.waiters.clear();
}

function waitForTor(ms) {
  if (tor.ready) return Promise.resolve(true);
  return new Promise((resolve) => {
    const w = { resolve, timer: setTimeout(() => { tor.waiters.delete(w); resolve(false); }, ms) };
    tor.waiters.add(w);
  });
}

function startTor() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(DATA_DIR, 0o700);
  const p = spawn(TOR_BIN, ["-f", TOR_RC], { stdio: ["ignore", "pipe", "pipe"] });
  tor.proc = p;
  let buf = "";
  const onLine = (line) => {
    console.log("[tor]", line);
    const m = /Bootstrapped (\d+)%/.exec(line);
    if (m) {
      tor.progress = Number(m[1]);
      if (tor.progress === 100) setReady();
    }
  };
  const onData = (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      onLine(buf.slice(0, i).trimEnd());
      buf = buf.slice(i + 1);
    }
  };
  p.stdout.on("data", onData);
  p.stderr.on("data", onData);
  p.on("error", (e) => console.error("[tor] failed to start:", e.message));
  p.on("exit", (code) => {
    console.error("[tor] exited with code", code);
    tor.ready = false;
    tor.progress = 0;
    tor.proc = null;
    setTimeout(startTor, 3000);
  });
}

function socksConnect(host, port, auth) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: SOCKS_HOST, port: SOCKS_PORT });
    s.setNoDelay(true);
    let buf = Buffer.alloc(0);
    let need = 2;
    let step = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      s.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(Object.assign(new Error("connect timeout"), { wisp: 0x43 })), CONNECT_TIMEOUT);
    const bad = (msg, wisp = 0x03) => fail(Object.assign(new Error(msg), { wisp }));

    const advance = (c) => {
      if (step === 0) {
        if (c[0] !== 5 || c[1] !== 2) return bad("socks method rejected");
        const u = Buffer.from(auth.user);
        const p = Buffer.from(auth.pass);
        s.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
        step = 1;
        need = 2;
      } else if (step === 1) {
        if (c[1] !== 0) return bad("socks auth rejected");
        const h = Buffer.from(host);
        s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([port >> 8, port & 255])]));
        step = 2;
        need = 4;
      } else if (step === 2) {
        if (c[1] !== 0) return bad("socks reply " + c[1], SOCKS_REASON[c[1]] || 0x42);
        if (c[3] === 1) { need = 6; step = 4; }
        else if (c[3] === 4) { need = 18; step = 4; }
        else if (c[3] === 3) { need = 1; step = 3; }
        else return bad("socks bad address type");
      } else if (step === 3) {
        need = c[0] + 2;
        step = 4;
      } else {
        settled = true;
        clearTimeout(timer);
        s.removeListener("data", onData);
        s.pause();
        if (buf.length) s.unshift(buf);
        buf = Buffer.alloc(0);
        resolve(s);
      }
    };

    const onData = (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (!settled && buf.length >= need) {
        const chunk = buf.subarray(0, need);
        buf = buf.subarray(need);
        advance(chunk);
      }
    };

    s.on("connect", () => s.write(Buffer.from([5, 1, 2])));
    s.on("data", onData);
    s.on("error", () => bad("socks connection error"));
    s.on("close", () => bad("socks closed"));
  });
}

const server = createServer((req, res) => {
  const path = req.url.split("?")[0];
  if (path === "/health") {
    res.writeHead(200).end("ok");
  } else if (path === "/status") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tor: { ready: tor.ready, progress: tor.progress }, clients }));
  } else {
    res.writeHead(404).end();
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 22, perMessageDeflate: false });

server.on("upgrade", (req, socket, head) => {
  const path = req.url.split("?")[0];
  if (!path.startsWith("/wisp") || clients >= MAX_CLIENTS) {
    socket.end("HTTP/1.1 " + (path.startsWith("/wisp") ? "503 Service Unavailable" : "404 Not Found") + "\r\nConnection: close\r\n\r\n");
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

wss.on("connection", (ws) => {
  clients++;
  ws.alive = true;
  ws.on("pong", () => { ws.alive = true; });
  const auth = { user: crypto.randomBytes(12).toString("hex"), pass: crypto.randomBytes(12).toString("hex") };
  const streams = new Map();

  const send = (type, id, payload) => {
    if (ws.readyState !== 1) return;
    const head = Buffer.allocUnsafe(5);
    head[0] = type;
    head.writeUInt32LE(id, 1);
    ws.send(payload ? Buffer.concat([head, payload]) : head);
  };
  const cont = (id, left) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(left);
    send(3, id, b);
  };
  const end = (id, reason, notify = true) => {
    const st = streams.get(id);
    if (!st) return;
    streams.delete(id);
    st.closed = true;
    st.pending = [];
    if (st.sock) st.sock.destroy();
    if (notify) send(4, id, Buffer.from([reason]));
  };
  const put = (id, st, chunk) => {
    st.sock.write(chunk, () => {
      if (st.closed) return;
      st.inflight--;
      cont(id, BUFFER - st.inflight);
    });
  };

  const open = async (id, st, host, port) => {
    try {
      if (!(await waitForTor(TOR_WAIT))) return end(id, 0x42);
      const sock = await socksConnect(host, port, auth);
      if (st.closed) return sock.destroy();
      st.sock = sock;
      sock.on("data", (d) => {
        send(2, id, d);
        if (ws.bufferedAmount > WS_HIGH && !st.paused) {
          st.paused = true;
          sock.pause();
          const t = setInterval(() => {
            if (st.closed || ws.readyState !== 1) return clearInterval(t);
            if (ws.bufferedAmount < WS_LOW) {
              clearInterval(t);
              st.paused = false;
              sock.resume();
            }
          }, 40);
        }
      });
      sock.on("end", () => end(id, 0x02));
      sock.on("error", () => end(id, 0x03));
      sock.on("close", () => end(id, 0x02));
      sock.resume();
      const queued = st.pending;
      st.pending = [];
      for (const chunk of queued) put(id, st, chunk);
    } catch (e) {
      console.log("[wisp] connect failed:", host, e.message);
      end(id, e.wisp || 0x42);
    }
  };

  ws.on("message", (m, isBinary) => {
    try {
      if (!isBinary || m.length < 5) return;
      const type = m[0];
      const id = m.readUInt32LE(1);
      const p = m.subarray(5);
      if (type === 1) {
        if (streams.has(id)) return;
        if (streams.size >= MAX_STREAMS) return send(4, id, Buffer.from([0x49]));
        if (p.length < 4 || p[0] !== 1) return send(4, id, Buffer.from([0x41]));
        const port = p.readUInt16LE(1);
        const host = p.subarray(3).toString("utf8").toLowerCase();
        if (!port || host.length > 253 || !HOST_RE.test(host)) return send(4, id, Buffer.from([0x48]));
        const st = { sock: null, pending: [], inflight: 0, closed: false, paused: false };
        streams.set(id, st);
        open(id, st, host, port);
      } else if (type === 2) {
        const st = streams.get(id);
        if (!st) return;
        st.inflight++;
        if (st.inflight > BUFFER) return end(id, 0x41);
        if (st.sock) put(id, st, p);
        else st.pending.push(p);
      } else if (type === 4) {
        end(id, 0x02, false);
      }
    } catch (e) {
      console.error("[wisp] bad packet:", e.message);
    }
  });

  ws.on("error", () => {});
  ws.on("close", () => {
    clients--;
    for (const id of [...streams.keys()]) end(id, 0x02, false);
  });

  cont(0, BUFFER);
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 30000).unref();

process.on("uncaughtException", (e) => console.error("uncaught:", e));
process.on("unhandledRejection", (e) => console.error("unhandled:", e));
process.on("SIGTERM", () => {
  if (tor.proc) tor.proc.kill();
  process.exit(0);
});

startTor();
server.listen(PORT, "0.0.0.0", () => console.log("wisp server on", PORT));
