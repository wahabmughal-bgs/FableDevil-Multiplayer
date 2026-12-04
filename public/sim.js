"use strict";
/* Server-side world simulation.
 * public/world.js (the SAME file the browser uses) is evaluated in a sandbox with
 * stubbed audio/particle hooks, so trap + level logic has a single source of truth. */
const vm = require("vm");
const fs = require("fs");
const path = require("path");

const noop = () => {};
const sandbox = {
  AudioFX: new Proxy({}, { get: () => noop }),
  spawnDust: noop,
  spawnPoof: noop,
};
vm.createContext(sandbox);
const WORLD_SRC = fs.readFileSync(path.join(__dirname, "..", "public", "world.js"), "utf8");
const { LEVELS, W, H, aabb, R } = vm.runInContext(WORLD_SRC + "\n;({ LEVELS, W, H, aabb, R })", sandbox);

const PLAYER_W = 26, PLAYER_H = 32;
const r3 = (k, v) => (typeof v === "number" ? Math.round(v * 1000) / 1000 : v);
const keyStrings = (obj) => {
  const o = {};
  for (const k of Object.keys(obj)) o[k] = JSON.stringify(obj[k], r3) ?? "null";
  return o;
};
const diffKeys = (cur, prev) => {
  let d = null;
  for (const k in cur) if (cur[k] !== prev[k]) (d ||= {})[k] = JSON.parse(cur[k]);
  return d;
};

class World {
  constructor(levelIndex) { this.load(levelIndex); }

  load(i) {
    this.index = i;
    this.flags = {};
    this.level = LEVELS[i].build();
    this.items = [...this.level.traps, this.level.door]; // door is the last item
    this.baseline = this.items.map(keyStrings);
    this.sent = this.baseline.map((b) => ({ ...b }));
    this.sentFlags = "{}";
    this.alive = [];
    const self = this;
    this.ctx = {
      authority: true,
      player: null,
      invertControls: false,
      flags: this.flags,
      get players() { return self.alive; },
      hit: (r) => self.alive.some((p) => aabb(p, r)),
      nearest: (x) => {
        let best = null, bd = Infinity;
        for (const p of self.alive) { const d = Math.abs(p.x + p.w / 2 - x); if (d < bd) { bd = d; best = p; } }
        return best;
      },
      shake: noop,
    };
  }

  get spawn() { return this.level.spawn; }

  /** players: [{x,y,w,h,grounded}] of living, connected players */
  step(dt, players) {
    this.alive = players;
    for (const t of this.level.traps) t.update(dt, this.ctx);
    this.level.door.update(dt, this.ctx);
  }

  /** Changes since the previous call (shared by all clients). Returns null if nothing changed. */
  delta() {
    const tr = {};
    let any = false;
    this.items.forEach((it, i) => {
      const cur = keyStrings(it);
      const d = diffKeys(cur, this.sent[i]);
      if (d) { tr[i] = d; any = true; this.sent[i] = cur; }
    });
    const fl = JSON.stringify(this.flags);
    const out = { tr };
    if (fl !== this.sentFlags) { out.fl = { ...this.flags }; this.sentFlags = fl; any = true; }
    return any ? out : null;
  }

  /** Everything that differs from a freshly built level (for late joiners / reconnects). */
  full() {
    const tr = {};
    this.items.forEach((it, i) => {
      const d = diffKeys(keyStrings(it), this.baseline[i]);
      if (d) tr[i] = d;
    });
    return { tr, fl: { ...this.flags }, full: true };
  }

  doorRect() {
    const d = this.level.door;
    return R(d.pos.x - 40, d.pos.y - 40, d.w + 80, d.h + 80);
  }
  doorOpenForWin() { return this.level.door.i === this.level.door.positions.length - 1; }
}

module.exports = { World, LEVELS, W, H, PLAYER_W, PLAYER_H };
