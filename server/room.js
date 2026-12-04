"use strict";
const crypto = require("crypto");
const { World, LEVELS, W, H, PLAYER_W, PLAYER_H } = require("./sim");
const sec = require("./security");

const MAX_PLAYERS = 6; // verified with 6 simultaneous browsers (see README / test/)
const GRACE_MS = 60_000;        // how long a dropped player keeps their slot
const RESPAWN_MS = 900;
const SIM_STEP = 1 / 60;
const ENV_WARN_MS = 3000, ENV_DUR_MS = 6000;
const ENV_KINDS = ["dark", "wind", "invert", "moon"];

const COLORS = [
  { name: "purple", hex: "#9b5cff" },
  { name: "red", hex: "#e8333a" },
  { name: "gray", hex: "#8d939e" },
  { name: "magenta", hex: "#ff2bd0" },
  { name: "orange", hex: "#ff8a1f" },
  { name: "neon green", hex: "#39ff14" },
];

class Room {
  constructor(code, { pinRec, chaos }) {
    this.code = code;
    this.pinRec = pinRec;            // {salt,hash} or null  (the PIN itself is never stored)
    this.chaos = !!chaos;
    this.locked = false;
    this.phase = "lobby";            // lobby | playing | ended
    this.players = new Map();
    this.hostId = null;
    this.startLevel = 0;
    this.levelIndex = 0;
    this.levelSeq = 0;
    this.world = null;
    this.deaths = 0;
    this.nextId = 1;
    this.clearAt = 0;                // >0 while the "level cleared" banner runs
    this.env = null;
    this.nextEnvAt = 0;
    this.lastBroadcast = 0;
    this.createdAt = Date.now();
    this.emptySince = 0;
    this.pinFails = { n: 0, until: 0 };
  }

  // ------------------------------------------------------------ players
  connectedPlayers() { return [...this.players.values()].filter((p) => p.connected); }
  freeColor() {
    const used = new Set([...this.players.values()].map((p) => p.color));
    for (let i = 0; i < COLORS.length; i++) if (!used.has(i)) return i;
    return -1;
  }
  uniqueName(name) {
    const names = new Set([...this.players.values()].map((p) => p.name.toLowerCase()));
    if (!names.has(name.toLowerCase())) return name;
    for (let i = 2; i < 20; i++) { const n = `${name.slice(0, 11)} ${i}`; if (!names.has(n.toLowerCase())) return n; }
    return `${name.slice(0, 8)}${crypto.randomInt(1000)}`;
  }
  isFull() { return this.players.size >= MAX_PLAYERS; }

  addPlayer(name, ws, ip) {
    const token = sec.newToken();
    const p = {
      id: this.nextId++, name: this.uniqueName(sec.cleanName(name)), color: this.freeColor(),
      tokenHash: sec.sha256(token), ws, ip, connected: true, lastSeen: Date.now(), disconnectedAt: 0,
      state: "play", x: 0, y: 0, vx: 0, vy: 0, face: 1, grounded: false, respawnAt: 0, deaths: 0,
      joinedAt: Date.now(), lastDeathAt: 0, posAt: 0,
    };
    this.players.set(p.id, p);
    if (this.hostId == null) this.hostId = p.id;
    this.emptySince = 0;
    if (this.phase === "playing") this.placeAtSpawn(p);
    return { p, token };
  }

  placeAtSpawn(p) {
    const s = this.world.spawn;
    p.x = s.x; p.y = s.y; p.vx = p.vy = 0; p.grounded = false; p.state = "play";
  }

  removePlayer(id, reason) {
    const p = this.players.get(id);
    if (!p) return;
    this.players.delete(id);
    if (p.ws) { try { p.ws.send(JSON.stringify({ t: "kicked", reason })); } catch {} try { p.ws.close(4000, reason); } catch {} p.ws = null; }
    if (this.hostId === id) {
      const next = [...this.players.values()].sort((a, b) => (b.connected - a.connected) || (a.joinedAt - b.joinedAt))[0];
      this.hostId = next ? next.id : null;
    }
    this.broadcastRoom();
    if (this.phase === "playing") this.checkLevelClear();
  }

  markDisconnected(p, ws) {
    if (p.ws !== ws) return; // stale socket (already resumed on a new one)
    p.ws = null; p.connected = false; p.disconnectedAt = Date.now();
    if (!this.connectedPlayers().length) this.emptySince = Date.now();
    this.broadcastRoom();
    if (this.phase === "playing") this.checkLevelClear();
  }

  resume(p, ws) {
    p.ws = ws; p.connected = true; p.disconnectedAt = 0; p.lastSeen = Date.now();
    this.emptySince = 0;
    if (this.phase === "playing" && p.state !== "finished") { p.state = "dead"; p.respawnAt = Date.now() + 300; }
  }

  // ------------------------------------------------------------ messaging
  send(p, obj) {
    if (!p.ws || p.ws.readyState !== 1) return;
    if (p.ws.bufferedAmount > 1_000_000) { try { p.ws.terminate(); } catch {} return; }
    p.ws.send(typeof obj === "string" ? obj : JSON.stringify(obj));
  }
  broadcast(obj) {
    const s = JSON.stringify(obj);
    for (const p of this.players.values()) this.send(p, s);
  }
  roomInfo() {
    return {
      t: "room", code: this.code, phase: this.phase, locked: this.locked, hostId: this.hostId,
      hasPin: !!this.pinRec, chaos: this.chaos, max: MAX_PLAYERS, startLevel: this.startLevel,
      levelCount: LEVELS.length,
      players: [...this.players.values()].map((p) => ({
        id: p.id, name: p.name, color: p.color, connected: p.connected, state: p.state, deaths: p.deaths,
      })),
    };
  }
  broadcastRoom() { this.broadcast(this.roomInfo()); }
  levelMsg(extra = {}) {
    return { t: "level", idx: this.levelIndex, seq: this.levelSeq, name: LEVELS[this.levelIndex].name, deaths: this.deaths, ...extra };
  }
  envMsg() {
    if (!this.env) return null;
    const now = Date.now();
    return { t: "env", id: this.env.id, kind: this.env.kind, dir: this.env.dir, phase: this.env.phase,
      warnMs: Math.max(0, this.env.warnEnd - now), leftMs: Math.max(0, this.env.end - now) };
  }
  /** Everything a (re)connecting client needs to be in sync. */
  syncFor(p) {
    this.send(p, this.roomInfo());
    if (this.phase === "lobby") return;
    this.send(p, this.levelMsg({ sync: true, you: p.id }));
    this.send(p, { t: "snap", st: Date.now(), ...this.world.full(), p: this.posList(), states: this.stateList() });
    const e = this.envMsg(); if (e) this.send(p, e);
  }

  // ------------------------------------------------------------ match flow
  startMatch(levelIdx) {
    this.phase = "playing";
    this.deaths = 0;
    for (const p of this.players.values()) p.deaths = 0;
    this.loadLevel(levelIdx);
  }

  loadLevel(idx, { reset = false } = {}) {
    this.levelIndex = idx;
    this.levelSeq++;
    this.world = new World(idx);
    this.clearAt = 0;
    const keepFinished = reset;
    for (const p of this.players.values()) {
      if (keepFinished && p.state === "finished") continue;
      this.placeAtSpawn(p);
    }
    if (this.env) { this.broadcast({ t: "env", id: this.env.id, phase: "off", kind: this.env.kind }); this.env = null; }
    this.scheduleEnv(20_000, 35_000);
    this.broadcast(this.levelMsg({ reset }));
    this.broadcastRoom();
  }

  scheduleEnv(minMs, maxMs) { this.nextEnvAt = Date.now() + minMs + crypto.randomInt(maxMs - minMs); }

  checkLevelClear() {
    if (this.phase !== "playing" || this.clearAt) return;
    const conn = this.connectedPlayers();
    if (!conn.length) return;
    if (conn.every((p) => p.state === "finished")) {
      this.clearAt = Date.now() + 1100;
      const last = this.levelIndex + 1 >= LEVELS.length;
      this.broadcast({ t: "clear", idx: this.levelIndex, last });
    }
  }

  onFinish(p) {
    if (this.phase !== "playing" || !p.connected || this.clearAt) return;
    if (p.state !== "play") { this.send(p, { t: "youare", state: p.state }); return; }
    // server-side check: the player must actually be at the (authoritative) door
    const r = this.world.doorRect();
    const pr = { x: p.x, y: p.y, w: PLAYER_W, h: PLAYER_H };
    const atDoor = pr.x < r.x + r.w && pr.x + pr.w > r.x && pr.y < r.y + r.h && pr.y + pr.h > r.y;
    if (!this.world.doorOpenForWin() || !atDoor) { this.send(p, { t: "youare", state: "play" }); return; }
    p.state = "finished";
    this.broadcast({ t: "fin", id: p.id });
    this.broadcastRoom();
    this.checkLevelClear();
  }

  onDeath(p, x, y, cause) {
    if (this.phase !== "playing" || !p.connected) return;
    if (p.state !== "play") { this.send(p, { t: "youare", state: p.state }); return; } // client is out of sync: tell it where it stands
    const now = Date.now();
    if (now - p.lastDeathAt < 250) return;
    p.lastDeathAt = now;
    p.state = "dead";
    p.respawnAt = now + RESPAWN_MS;
    p.deaths++; this.deaths++;
    const cx = Number.isFinite(x) ? Math.max(0, Math.min(W, x)) : p.x;
    const cy = Number.isFinite(y) ? Math.max(0, Math.min(H, y)) : p.y;
    this.broadcast({ t: "died", id: p.id, x: Math.round(cx), y: Math.round(cy), cause: cause === "restart" ? "restart" : "trap", deaths: this.deaths });
    this.broadcastRoom();
  }

  onPos(p, m) {
    if (p.state !== "play" || this.phase !== "playing") return;
    const n = (v, lo, hi) => (typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : null);
    const x = n(m.x, -100, W + 100), y = n(m.y, -400, H + 400);
    if (x === null || y === null) return;
    p.x = x; p.y = y;
    p.vx = n(m.vx, -2000, 2000) ?? 0; p.vy = n(m.vy, -2000, 2000) ?? 0;
    p.face = m.f === -1 ? -1 : 1; p.grounded = !!m.g; p.posAt = Date.now();
  }

  // ------------------------------------------------------------ host commands
  hostCommand(p, m) {
    if (p.id !== this.hostId) return { error: "not_host" };
    switch (m.t) {
      case "start": {
        const lvl = Number.isInteger(m.level) && m.level >= 0 && m.level < LEVELS.length ? m.level : 0;
        this.startLevel = lvl;
        this.startMatch(lvl);
        return {};
      }
      case "lock": this.locked = !!m.locked; this.broadcastRoom(); return {};
      case "kick": {
        const target = this.players.get(m.id);
        if (!target || target.id === p.id) return { error: "bad_target" };
        this.removePlayer(target.id, "removed_by_host");
        return {};
      }
      case "restart": this.startMatch(Number.isInteger(m.level) && m.level >= 0 && m.level < LEVELS.length ? m.level : this.startLevel); return {};
      case "resetlevel": if (this.phase === "playing") this.loadLevel(this.levelIndex); return {};
      case "tolobby": this.phase = "lobby"; this.env = null; this.broadcastRoom(); this.broadcast({ t: "lobby" }); return {};
      case "settings":
        if (typeof m.chaos === "boolean") this.chaos = m.chaos;
        if (Number.isInteger(m.startLevel) && m.startLevel >= 0 && m.startLevel < LEVELS.length) this.startLevel = m.startLevel;
        this.broadcastRoom();
        return {};
    }
    return { error: "unknown" };
  }

  // ------------------------------------------------------------ tick
  step(dt) {
    const now = Date.now();
    if (this.phase !== "playing") return;

    // respawns
    const dead = [...this.players.values()].filter((p) => p.connected && p.state === "dead");
    if (dead.length && dead.every((p) => now >= p.respawnAt)) {
      const anyAlive = this.connectedPlayers().some((p) => p.state === "play");
      if (!anyAlive) {
        // everyone is down at once: rebuild the traps so nobody is stuck in a broken level
        this.loadLevel(this.levelIndex, { reset: true });
      }
    }
    for (const p of dead) {
      if (p.state === "dead" && now >= p.respawnAt) {
        this.placeAtSpawn(p);
        this.broadcast({ t: "respawn", id: p.id, x: p.x, y: p.y });
        this.broadcastRoom();
      }
    }

    // level clear -> next level
    if (this.clearAt && now >= this.clearAt) {
      this.clearAt = 0;
      if (this.levelIndex + 1 >= LEVELS.length) {
        this.phase = "ended";
        this.broadcast({ t: "end", deaths: this.deaths });
        this.broadcastRoom();
        return;
      }
      this.loadLevel(this.levelIndex + 1);
      return;
    }

    // shared world
    const alive = [];
    for (const p of this.players.values()) {
      if (p.connected && p.state === "play") alive.push({ x: p.x, y: p.y, w: PLAYER_W, h: PLAYER_H, grounded: p.grounded });
    }
    this.world.step(dt, alive);

    this.tickEnv(now);
  }

  tickEnv(now) {
    if (!this.chaos || this.clearAt) return;
    if (!this.env) {
      if (now >= this.nextEnvAt && this.connectedPlayers().length) {
        const kind = ENV_KINDS[crypto.randomInt(ENV_KINDS.length)];
        this.env = { id: crypto.randomInt(1e9), kind, dir: crypto.randomInt(2) ? 1 : -1, phase: "warn",
          warnEnd: now + ENV_WARN_MS, end: now + ENV_WARN_MS + ENV_DUR_MS };
        this.broadcast(this.envMsg());
      }
      return;
    }
    if (this.env.phase === "warn" && now >= this.env.warnEnd) { this.env.phase = "on"; this.broadcast(this.envMsg()); }
    if (now >= this.env.end) {
      this.broadcast({ t: "env", id: this.env.id, kind: this.env.kind, phase: "off" });
      this.env = null;
      this.scheduleEnv(25_000, 45_000);
    }
  }

  posList() {
    const out = [];
    for (const p of this.players.values()) {
      if (p.connected && p.state === "play") out.push([p.id, +p.x.toFixed(1), +p.y.toFixed(1), Math.round(p.vx), Math.round(p.vy), p.face, p.grounded ? 1 : 0]);
    }
    return out;
  }
  stateList() { return [...this.players.values()].map((p) => [p.id, p.state, p.connected ? 1 : 0]); }

  broadcastSnapshot() {
    if (this.phase !== "playing" || !this.world) return;
    const d = this.world.delta();
    const p = this.posList();
    if (!d && !p.length) return;
    this.broadcast({ t: "snap", st: Date.now(), ...(d || {}), p });
  }

  /** Housekeeping: expire dropped players, report whether the room should be deleted. */
  housekeeping() {
    const now = Date.now();
    for (const p of [...this.players.values()]) {
      if (!p.connected && now - p.disconnectedAt > GRACE_MS) this.removePlayer(p.id, "timeout");
    }
    if (!this.players.size) return true;
    if (!this.connectedPlayers().length && this.emptySince && now - this.emptySince > GRACE_MS + 5000) return true;
    return false;
  }
}

module.exports = { Room, COLORS, MAX_PLAYERS, SIM_STEP, GRACE_MS };
