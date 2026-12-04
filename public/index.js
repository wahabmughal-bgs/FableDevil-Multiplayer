"use strict";
/* FableDevil multiplayer server: static files + WebSocket rooms on ONE port.
 * TLS is terminated by the hosting platform (Render/Fly/etc.), so clients use https:// and wss://. */
const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const sec = require("./security");
const { Room, MAX_PLAYERS, SIM_STEP } = require("./room");
const { LEVELS } = require("./sim");

const PORT = Number(process.env.PORT) || 3000;
const PROD = process.env.NODE_ENV === "production";
// Where to read the visitor IP from (used ONLY for rate limiting, never for authentication):
//   socket (default in dev) | xff-first (default in production; Render puts the visitor first)
//   xff-last | any header name, e.g. fly-client-ip
const CLIENT_IP_SOURCE = (process.env.CLIENT_IP_SOURCE || (PROD ? "xff-first" : "socket")).toLowerCase();
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 200;
const PUBLIC_DIR = path.join(__dirname, "..", "public");

const rooms = new Map();
const connsPerIp = new Map();
const createLimiter = new sec.WindowLimiter(8, 10 * 60_000);   // room creations per IP
const peekLimiter = new sec.WindowLimiter(40, 60_000);          // room lookups / join attempts per IP
const pinFails = new Map();                                      // `${ip}|${room}` -> {n, until}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".txt": "text/plain" };

function clientIp(req) {
  const xff = () => String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  let ip = null;
  if (CLIENT_IP_SOURCE === "xff-first") ip = xff()[0];
  else if (CLIENT_IP_SOURCE === "xff-last") { const l = xff(); ip = l[l.length - 1]; }
  else if (CLIENT_IP_SOURCE !== "socket") ip = String(req.headers[CLIENT_IP_SOURCE] || "").split(",")[0].trim();
  return ip || req.socket.remoteAddress || "?";
}
const isHttps = (req) => !PROD || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";

function securityHeaders(req) {
  const host = req.headers.host || "";
  const ws = `wss://${host} ws://${host}`;
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "geolocation=(), microphone=(), camera=()",
    "Content-Security-Policy": [
      "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src https://fonts.gstatic.com", "img-src 'self' data:", `connect-src 'self' ${ws}`,
      "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
    ].join("; "),
    ...(PROD ? { "Strict-Transport-Security": "max-age=31536000" } : {}),
  };
}

const server = http.createServer((req, res) => {
  if (PROD && !isHttps(req)) {
    res.writeHead(301, { Location: `https://${req.headers.host}${req.url}` });
    return res.end();
  }
  const headers = securityHeaders(req);
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/healthz") {
    res.writeHead(200, { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, headers); return res.end(); }
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400, headers); return res.end(); }
  if (rel === "/" || /^\/r\/[A-Za-z0-9]{4,10}\/?$/.test(rel)) rel = "/index.html";
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403, headers); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { ...headers, "Content-Type": "text/plain" }); return res.end("Not found"); }
    const ext = path.extname(file);
    res.writeHead(200, { ...headers, "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=300" });
    res.end(req.method === "HEAD" ? undefined : data);
  });
});

const wss = new WebSocketServer({
  noServer: true, maxPayload: 2048, perMessageDeflate: false,
});

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname !== "/ws") return socket.destroy();
  if (PROD && !isHttps(req)) return socket.destroy();
  const origin = req.headers.origin;
  if (origin) {
    let ok = false;
    try { ok = new URL(origin).host === req.headers.host; } catch {}
    if (!ok && ALLOWED_ORIGINS.includes(origin)) ok = true;
    if (!ok) { socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); return socket.destroy(); }
  }
  const ip = clientIp(req);
  if ((connsPerIp.get(ip) || 0) >= 30) { socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n"); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, ip));
});

function onConnection(ws, ip) {
  connsPerIp.set(ip, (connsPerIp.get(ip) || 0) + 1);
  const conn = { ws, ip, room: null, player: null, bucket: new sec.Bucket(240, 120), alive: true, queue: Promise.resolve(), strikes: 0 };
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    if (!conn.bucket.take()) { if (++conn.strikes > 20) ws.close(4008, "rate_limited"); return; }
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }
    if (!m || typeof m !== "object" || typeof m.t !== "string") return;
    // messages are processed in order (join/PIN checks are async)
    conn.queue = conn.queue.then(() => handle(conn, m)).catch((e) => console.error("handler error", e));
  });
  ws.on("close", () => {
    const n = (connsPerIp.get(ip) || 1) - 1;
    n <= 0 ? connsPerIp.delete(ip) : connsPerIp.set(ip, n);
    if (conn.room && conn.player) conn.room.markDisconnected(conn.player, ws);
  });
  ws.on("error", () => {});
}

const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
const fail = (conn, code, extra = {}) => send(conn.ws, { t: "error", code, ...extra });
const validCode = (c) => typeof c === "string" && /^[A-Za-z0-9]{4,10}$/.test(c);

function attach(conn, room, p, token) {
  // a second tab/socket resuming the same player replaces the old one
  if (p.ws && p.ws !== conn.ws) { try { p.ws.close(4001, "replaced"); } catch {} }
  room.resume(p, conn.ws);
  conn.room = room; conn.player = p;
  send(conn.ws, { t: "joined", room: room.code, id: p.id, token, name: p.name, color: p.color, hasPin: !!room.pinRec });
  room.broadcastRoom();
  room.syncFor(p);
}

async function handle(conn, m) {
  const { ws, ip } = conn;
  const room = conn.room, p = conn.player;

  // ---------------- not in a room yet
  if (!room) {
    switch (m.t) {
      case "peek": {
        if (!peekLimiter.hit(ip)) return fail(conn, "rate_limited");
        const r = validCode(m.room) && rooms.get(m.room.toUpperCase());
        if (!r) return send(ws, { t: "peeked", exists: false });
        return send(ws, { t: "peeked", exists: true, hasPin: !!r.pinRec, locked: r.locked, full: r.isFull(), phase: r.phase });
      }
      case "create": {
        if (!createLimiter.hit(ip)) return fail(conn, "rate_limited", { msg: "Too many rooms created. Try again later." });
        if (rooms.size >= MAX_ROOMS) return fail(conn, "server_full");
        const pin = m.pin ? String(m.pin) : "";
        if (pin && !sec.validPin(pin)) return fail(conn, "bad_pin", { msg: "PIN must be 4-10 letters or digits." });
        let code; do { code = sec.newRoomCode(); } while (rooms.has(code));
        const r = new Room(code, { pinRec: pin ? await sec.hashPin(pin) : null, chaos: m.chaos !== false });
        rooms.set(code, r);
        const { p: np, token } = r.addPlayer(m.name, ws, ip);
        return attach(conn, r, np, token);
      }
      case "join": {
        if (!peekLimiter.hit(ip)) return fail(conn, "rate_limited");
        const r = validCode(m.room) && rooms.get(m.room.toUpperCase());
        if (!r) return fail(conn, "no_room");
        if (r.locked) return fail(conn, "locked");
        if (r.isFull()) return fail(conn, "full");
        if (r.pinRec) {
          const key = `${ip}|${r.code}`;
          const f = pinFails.get(key) || { n: 0, until: 0 };
          const now = Date.now();
          if (f.until > now) return fail(conn, "pin_locked", { retryMs: f.until - now });
          if (r.pinFails.until > now) return fail(conn, "pin_locked", { retryMs: r.pinFails.until - now });
          if (typeof m.pin !== "string" || !m.pin) return fail(conn, "pin_required");
          if (!sec.validPin(m.pin) || !(await sec.checkPin(r.pinRec, m.pin))) {
            f.n++; r.pinFails.n++;
            if (f.n >= 5) { f.until = now + Math.min(15 * 60_000, 30_000 * 2 ** (f.n - 5)); }
            if (r.pinFails.n >= 20) { r.pinFails.until = now + 5 * 60_000; r.pinFails.n = 0; }
            pinFails.set(key, f);
            return fail(conn, "bad_pin_try", { left: Math.max(0, 5 - f.n) });
          }
          pinFails.delete(key);
        }
        if (r.isFull()) return fail(conn, "full");
        const { p: np, token } = r.addPlayer(m.name, ws, ip);
        return attach(conn, r, np, token);
      }
      case "resume": {
        if (!peekLimiter.hit(ip + "|resume")) return fail(conn, "rate_limited");
        const r = validCode(m.room) && rooms.get(m.room.toUpperCase());
        if (!r) return fail(conn, "no_room");
        const pl = Number.isInteger(m.id) ? r.players.get(m.id) : null;
        if (!pl || !sec.tokenOk(pl.tokenHash, m.token)) return fail(conn, "bad_session");
        return attach(conn, r, pl, m.token);
      }
      case "ping": return send(ws, { t: "pong", c: m.c, s: Date.now() });
    }
    return;
  }

  // ---------------- in a room
  p.lastSeen = Date.now();
  switch (m.t) {
    case "ping": return send(ws, { t: "pong", c: m.c, s: Date.now() });
    case "pos": return room.onPos(p, m);
    case "die": return room.onDeath(p, m.x, m.y, m.cause);
    case "finish": return room.onFinish(p);
    case "whoami": return room.send(p, { t: "youare", state: p.state });
    case "leave": { room.removePlayer(p.id, "left"); conn.room = null; conn.player = null; if (!room.players.size) rooms.delete(room.code); return; }
    case "start": case "lock": case "kick": case "restart": case "resetlevel": case "tolobby": case "settings": {
      const r = room.hostCommand(p, m);
      if (r.error) fail(conn, r.error);
      return;
    }
  }
}

// ---------------------------------------------------------------- loops
let acc = 0, lastT = process.hrtime.bigint();
setInterval(() => {
  const now = process.hrtime.bigint();
  acc = Math.min(0.25, acc + Number(now - lastT) / 1e9);
  lastT = now;
  while (acc >= SIM_STEP) {
    for (const r of rooms.values()) r.step(SIM_STEP);
    acc -= SIM_STEP;
  }
  const ms = Date.now();
  for (const r of rooms.values()) if (ms - r.lastBroadcast >= 32) { r.lastBroadcast = ms; r.broadcastSnapshot(); }
}, 8);

setInterval(() => {
  for (const [code, r] of rooms) if (r.housekeeping()) rooms.delete(code);
  createLimiter.sweep(); peekLimiter.sweep();
  const now = Date.now();
  for (const [k, f] of pinFails) if (f.until < now && f.n === 0) pinFails.delete(k);
}, 5000);

// detect dead connections so a dropped player enters the reconnect grace period promptly
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 15_000);

function shutdown() {
  for (const ws of wss.clients) { try { ws.close(1012, "server_restart"); } catch {} }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

if (require.main === module) {
  server.listen(PORT, () => console.log(`FableDevil multiplayer on :${PORT} (${PROD ? "production" : "dev"}, ${LEVELS.length} levels, max ${MAX_PLAYERS} players/room)`));
}
module.exports = { server, rooms };
