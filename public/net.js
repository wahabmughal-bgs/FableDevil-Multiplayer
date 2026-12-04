/* ============================================================
   FABLEDEVIL — online multiplayer client (rooms, lobby, sync).
   Talks to server/index.js over WebSocket (wss:// on https sites).
   Movement + own deaths are reported by each client; the server owns
   rooms, traps, doors, level progress, respawns and shared events.
   ============================================================ */
"use strict";

const PLAYER_COLORS = [
  { name: "purple", hex: "#9b5cff" },
  { name: "red", hex: "#e8333a" },
  { name: "gray", hex: "#8d939e" },
  { name: "magenta", hex: "#ff2bd0" },
  { name: "orange", hex: "#ff8a1f" },
  { name: "neon green", hex: "#39ff14" },
];
const ENV_TEXT = {
  dark: ["LIGHTS OUT", "everything goes dark"],
  wind: ["STRONG WIND", "you get pushed"],
  invert: ["CONTROLS INVERTED", "left is right"],
  moon: ["LOW GRAVITY", "floaty jumps"],
};

const Net = (() => {
  const $ = (id) => document.getElementById(id);
  const el = {
    mp: $("mp"), home: $("mp-home"), join: $("mp-join"), lobby: $("mp-lobby"),
    roster: $("roster"), banner: $("env-banner"), toasts: $("toasts"), conn: $("conn-banner"), btnRoom: $("btn-room"),
  };
  const SESSION_KEY = "fd_session";

  const N = {
    active: false,          // true while in a room (Game.net === N)
    ws: null,
    code: null, myId: null, token: null, myName: "Player", myColor: PLAYER_COLORS[0].hex, myColorIdx: 0,
    info: null,             // last "room" message
    env: null,              // {kind, dir, phase, onAt, endAt, warnEnd}
    offset: 0,              // serverNow - clientNow (ms)
    rtt: 0,
    loading: false, buf: [], pendingLevel: null,
    levelSeq: -1,
    leaving: false, retry: 0, retryTimer: null,
    pendingOpen: null,      // message to send as soon as the socket opens
    sendAcc: 0, pingAcc: 0, deadFor: 0,
    view: "home",
  };

  // ------------------------------------------------------------ socket
  function wsUrl() { return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`; }

  function open(firstMsg) {
    N.pendingOpen = firstMsg || null;
    if (N.ws && (N.ws.readyState === 0 || N.ws.readyState === 1)) {
      if (N.ws.readyState === 1 && firstMsg) { N.ws.send(JSON.stringify(firstMsg)); N.pendingOpen = null; }
      return;
    }
    let ws;
    try { ws = new WebSocket(wsUrl()); } catch { return onClosed(); }
    N.ws = ws;
    ws.onopen = () => {
      if (N.ws !== ws) return;
      N.retry = 0;
      el.conn.classList.add("hidden");
      const sess = loadSession();
      if (N.code && N.myId && N.token) send({ t: "resume", room: N.code, id: N.myId, token: N.token });
      else if (N.pendingOpen) send(N.pendingOpen);
      N.pendingOpen = null;
      N.pingAcc = 99;
    };
    ws.onmessage = (ev) => { if (N.ws === ws) { let m; try { m = JSON.parse(ev.data); } catch { return; } onMessage(m); } };
    ws.onclose = () => { if (N.ws === ws) onClosed(); };
    ws.onerror = () => {};
  }
  function send(o) { if (N.ws && N.ws.readyState === 1) N.ws.send(JSON.stringify(o)); }

  function onClosed() {
    N.ws = null;
    if (N.leaving) return;
    if (N.code && N.myId && N.token) {
      // brief outage: keep our slot (server holds it ~60s) and retry
      el.conn.classList.remove("hidden");
      const delay = Math.min(4000, 400 * 2 ** N.retry++);
      clearTimeout(N.retryTimer);
      if (N.retry > 40) return exitToMenu("Connection lost. The room may have expired.");
      N.retryTimer = setTimeout(() => open(), delay);
    } else if (N.pendingOpen || N.view !== "home") {
      setErr("Could not reach the server. Check your connection and try again.");
    }
  }

  // ------------------------------------------------------------ session
  function saveSession() { try { sessionStorage.setItem(SESSION_KEY, JSON.stringify({ code: N.code, id: N.myId, token: N.token })); } catch {} }
  function loadSession() { try { return JSON.parse(sessionStorage.getItem(SESSION_KEY)); } catch { return null; } }
  function clearSession() { try { sessionStorage.removeItem(SESSION_KEY); } catch {} }

  // ------------------------------------------------------------ messages
  const GAME_MSGS = new Set(["snap", "died", "respawn", "fin", "clear", "end", "env", "youare"]);

  function onMessage(m) {
    if (N.loading && GAME_MSGS.has(m.t)) { N.buf.push(m); return; }
    switch (m.t) {
      case "pong": {
        const now = Date.now(), rtt = now - m.c;
        if (rtt >= 0 && rtt < 5000) {
          const off = m.s + rtt / 2 - now;
          if (N.rtt === 0 || rtt <= N.rtt * 1.5) { N.offset = N.rtt === 0 ? off : N.offset * 0.7 + off * 0.3; }
          N.rtt = N.rtt === 0 ? rtt : N.rtt * 0.8 + rtt * 0.2;
        }
        return;
      }
      case "peeked": return onPeeked(m);
      case "error": return onError(m);
      case "joined": return onJoined(m);
      case "room": return onRoom(m);
      case "level": return onLevel(m);
      case "snap": return applySnap(m);
      case "died": return onDied(m);
      case "respawn": return onRespawn(m);
      case "fin": return onFin(m);
      case "clear": return onClear(m);
      case "end": return onEnd(m);
      case "env": return onEnv(m);
      case "youare": return onYouAre(m);
      case "lobby": return enterLobbyView();
      case "kicked": return exitToMenu(m.reason === "removed_by_host" ? "You were removed from the room by the host." : m.reason === "timeout" ? "You were disconnected for too long." : "You left the room.");
    }
  }

  function onJoined(m) {
    N.code = m.room; N.myId = m.id; N.token = m.token; N.myName = m.name;
    N.myColorIdx = m.color; N.myColor = PLAYER_COLORS[m.color]?.hex || PLAYER_COLORS[0].hex;
    N.active = true; N.leaving = false;
    Game.net = N;
    saveSession();
    if (!N.info) { Game.state = "menu"; $("menu").classList.add("hidden"); showView("lobby"); }
    try { history.replaceState(null, "", `/?room=${N.code}`); } catch {}
    el.btnRoom.classList.remove("hidden");
  }

  function onError(m) {
    const code = m.code;
    if (code === "bad_session" || (code === "no_room" && N.code && N.myId)) {
      if (N.code && N.myId) return exitToMenu("That room no longer exists (rooms are in memory and end when everyone leaves or the server restarts).");
    }
    const texts = {
      no_room: "Room not found. Check the code or ask for a fresh invite link.",
      locked: "This room is locked by the host.",
      full: "This room is full (6/6).",
      pin_required: "This room needs a PIN.",
      bad_pin: m.msg || "Invalid PIN.",
      bad_pin_try: `Wrong PIN. ${m.left > 0 ? m.left + " tries left." : "No tries left — wait a minute."}`,
      pin_locked: `Too many wrong PINs. Try again in ${Math.ceil((m.retryMs || 60000) / 1000)}s.`,
      rate_limited: m.msg || "Slow down a little and try again.",
      server_full: "The server is busy. Try again in a moment.",
      not_host: "Only the host can do that.",
    };
    const txt = texts[code] || "Something went wrong.";
    if (code === "pin_required") { $("mpj-pin-wrap").classList.remove("hidden"); $("mpj-pin").focus(); }
    setErr(txt);
    if (code === "no_room" || code === "locked" || code === "full") $("mpj-go").disabled = true;
    else { $("mpj-go").disabled = false; $("mp-create").disabled = false; }
  }
  function setErr(t) {
    for (const id of ["mp-home-err", "mpj-err", "lb-err"]) { const e = $(id); if (e) e.textContent = ""; }
    const id = N.view === "lobby" ? "lb-err" : N.view === "join" ? "mpj-err" : "mp-home-err";
    $(id).textContent = t;
  }

  // ------------------------------------------------------------ room / roster
  function remoteFor(p) {
    let r = Game.remotes.get(p.id);
    if (!r) {
      r = { id: p.id, shown: false, view: { x: 0, y: 0, w: 26, h: 32, vx: 0, vy: 0, face: 1, grounded: false, squash: 0 }, t: null, age: 0 };
      Game.remotes.set(p.id, r);
    }
    r.name = p.name; r.colorIdx = p.color; r.color = PLAYER_COLORS[p.color]?.hex || "#999";
    r.connected = !!p.connected; r.state = p.state;
    if (p.state !== "play") r.shown = false;
    return r;
  }

  function onRoom(m) {
    const prev = N.info;
    N.info = m;
    const seen = new Set();
    for (const p of m.players) {
      if (p.id === N.myId) { N.myColorIdx = p.color; N.myColor = PLAYER_COLORS[p.color]?.hex || N.myColor; N.myName = p.name; continue; }
      remoteFor(p); seen.add(p.id);
    }
    for (const id of [...Game.remotes.keys()]) if (!seen.has(id)) { const r = Game.remotes.get(id); toast(`${r.name} left`); Game.remotes.delete(id); }
    if (prev) for (const p of m.players) {
      const old = prev.players.find((q) => q.id === p.id);
      if (old && p.id !== N.myId && old.connected !== p.connected) toast(`${p.name} ${p.connected ? "reconnected" : "lost connection"}`);
      if (!old && p.id !== N.myId) toast(`${p.name} joined`);
    }
    if (m.phase === "lobby" && N.view !== "lobby" && Game.state !== "menu") enterLobbyView();
    renderLobby();
    renderRoster();
  }

  function isHost() { return N.info && N.info.hostId === N.myId; }

  function renderLobby() {
    const m = N.info; if (!m) return;
    $("lb-code").textContent = m.code;
    $("lb-title").textContent = m.phase === "playing" ? "Room" : "Lobby";
    $("lb-pin").classList.toggle("hidden", !m.hasPin);
    $("lb-lock").classList.toggle("hidden", !m.locked);
    $("lb-link").value = `${location.origin}/?room=${m.code}`;
    $("lb-pin-hint").textContent = m.hasPin ? "This room has a PIN. Share it with friends separately — it is never part of the link." : "No PIN set: anyone with the link can join.";
    const ul = $("lb-players");
    ul.innerHTML = "";
    const host = isHost();
    for (let i = 0; i < m.max; i++) {
      const p = m.players.slice().sort((a, b) => a.color - b.color)[i];
      const li = document.createElement("li");
      if (!p) { li.className = "empty"; li.textContent = "open slot"; ul.appendChild(li); continue; }
      if (!p.connected) li.className = "offline";
      const sw = document.createElement("span"); sw.className = "swatch"; sw.style.background = PLAYER_COLORS[p.color].hex; li.appendChild(sw);
      const nm = document.createElement("span"); nm.className = "pname"; nm.textContent = p.name; li.appendChild(nm);
      if (p.id === N.myId) { const t = document.createElement("span"); t.className = "tag you"; t.textContent = "YOU"; li.appendChild(t); }
      if (p.id === m.hostId) { const t = document.createElement("span"); t.className = "tag"; t.textContent = "HOST"; li.appendChild(t); }
      const c = document.createElement("span"); c.className = "pcolor"; c.textContent = PLAYER_COLORS[p.color].name; li.appendChild(c);
      const s = document.createElement("span"); s.className = "status " + (p.connected ? "on" : "off");
      s.textContent = p.connected ? "● online" : "○ reconnecting…"; li.appendChild(s);
      if (host && p.id !== N.myId) {
        const b = document.createElement("button"); b.className = "kick"; b.textContent = "Remove";
        b.onclick = () => { if (confirm(`Remove ${p.name} from the room?`)) send({ t: "kick", id: p.id }); };
        li.appendChild(b);
      }
      ul.appendChild(li);
    }
    const n = m.players.length;
    $("lb-count").textContent = `${n}/${m.max} players` + (m.phase === "lobby" && n < m.max ? " — the host can start with fewer (test room)." : "");
    $("lb-host").classList.toggle("hidden", !host);
    $("lb-wait").classList.toggle("hidden", host || m.phase !== "lobby");
    $("lb-start").textContent = n < m.max ? `START TEST MATCH (${n}/${m.max})` : "START MATCH";
    $("lb-start").classList.toggle("hidden", m.phase !== "lobby");
    $("lb-ingame-host").classList.toggle("hidden", m.phase === "lobby");
    $("lb-lockbtn").textContent = m.locked ? "Unlock room" : "Lock room";
    $("lb-chaos").checked = m.chaos;
    const sel = $("lb-level");
    if (!sel.options.length) for (let i = 0; i < m.levelCount; i++) sel.add(new Option(`${i + 1}`, i));
    if (document.activeElement !== sel) sel.value = m.startLevel;
    $("lb-close").classList.toggle("hidden", m.phase === "lobby");
  }

  function renderRoster() {
    const m = N.info;
    if (!m || m.phase === "lobby") return el.roster.classList.add("hidden");
    el.roster.classList.remove("hidden");
    el.roster.innerHTML = "";
    for (const p of m.players) {
      const d = document.createElement("div");
      d.className = "rp" + (p.id === N.myId ? " me" : "") + (p.connected ? "" : " off");
      const dot = document.createElement("span"); dot.className = "dot"; dot.style.background = PLAYER_COLORS[p.color].hex;
      const n = document.createElement("span"); n.className = "n";
      const st = p.state === "finished" ? " ✔" : p.state === "dead" ? " ☠" : "";
      n.textContent = p.name + st + (p.connected ? "" : " …");
      d.append(dot, n);
      el.roster.appendChild(d);
    }
  }

  function toast(text) {
    const t = document.createElement("div"); t.className = "toast"; t.textContent = text;
    el.toasts.appendChild(t);
    while (el.toasts.children.length > 4) el.toasts.firstChild.remove();
    setTimeout(() => t.remove(), 2600);
  }

  // ------------------------------------------------------------ level flow
  function showGameUi() {
    $("menu").classList.add("hidden"); $("end-screen").classList.add("hidden");
    $("hud").classList.remove("hidden");
    setTouchControlsVisible(true);
    showView(null);
  }

  function onLevel(m) {
    if (m.sync) { // (re)connect: jump straight into the current state, no wipe
      showGameUi();
      beginLevel(m, true);
      return;
    }
    if (m.seq === N.levelSeq) return;
    N.loading = true; N.buf = [];
    N.pendingLevel = m;
    showGameUi();
    Game.state = "transition";
    Game.startWipe(() => beginLevel(N.pendingLevel, false));
  }

  function beginLevel(m, immediate) {
    N.levelSeq = m.seq;
    Game.loadLevel(m.idx);
    Game.deaths = m.deaths || 0;
    updateDeathHud();
    Game.state = "play";
    if (immediate) { Game.wipe = 0; Game.wipeDir = 0; }
    N.env = null; el.banner.classList.add("hidden");
    N.loading = false;
    const buf = N.buf; N.buf = [];
    for (const b of buf) onMessage(b);
    if (N.info) { const me = N.info.players.find((p) => p.id === N.myId); if (me) applyMyState(me.state); }
    renderRoster();
  }

  function applyMyState(state) {
    if (state === "finished") Game.state = "finished";
    else if (state === "dead" && Game.state === "play") { Game.state = "dead"; Game.deathT = 0.2; Game.deathLine = "…"; }
  }

  // ------------------------------------------------------------ snapshots
  function fastForward(item, dt) {
    const sp = Game.player; Game.player = null;
    fxOff = true;
    try {
      const steps = Math.min(40, Math.ceil(dt / (1 / 60)));
      const s = dt / steps;
      for (let i = 0; i < steps; i++) item.update(s, Game);
    } finally { fxOff = false; Game.player = sp; }
  }

  function applySnap(m) {
    if (!Game.level) return;
    const ff = clamp((Date.now() + N.offset - m.st) / 1000, 0, 0.5);
    if (m.fl) { for (const k of Object.keys(Game.flags)) if (!(k in m.fl)) delete Game.flags[k]; Object.assign(Game.flags, m.fl); }
    if (m.tr) {
      const items = [...Game.level.traps, Game.level.door];
      for (const idx of Object.keys(m.tr)) {
        const it = items[idx]; if (!it) continue;
        const d = m.tr[idx];
        const prevI = it.positions ? it.i : null;
        Object.assign(it, d);
        if (it.positions && it.i !== prevI) { // fleeing door: show the poof like offline
          spawnPoof(it.positions[prevI].x + 19, it.positions[prevI].y + 32);
          spawnPoof(it.pos.x + 19, it.pos.y + 32);
          it.poofT = 0.25; AudioFX.poof();
          if (it.i === it.positions.length - 1) AudioFX.laugh();
        }
        if (ff > 0.004) fastForward(it, ff);
      }
    }
    if (m.p) {
      const seen = new Set();
      for (const a of m.p) {
        const [id, x, y, vx, vy, face, g] = a;
        if (id === N.myId) continue;
        const r = Game.remotes.get(id); if (!r) continue;
        seen.add(id);
        r.t = { x, y, vx, vy, face, grounded: !!g }; r.age = 0;
        if (!r.shown) { r.shown = true; Object.assign(r.view, { x, y, vx, vy, face, grounded: !!g }); }
      }
      for (const r of Game.remotes.values()) if (!seen.has(r.id) && r.state === "play" && m.p) r.stale = true; else r.stale = false;
    }
  }

  function updateRemotes(dt) {
    const k = 1 - Math.exp(-dt * 18);
    for (const r of Game.remotes.values()) {
      if (!r.shown || !r.t) continue;
      r.age += dt;
      const lead = Math.min(r.age, 0.1);
      const tx = r.t.x + r.t.vx * lead, ty = r.t.y + r.t.vy * lead;
      const v = r.view;
      if (Math.abs(tx - v.x) > 220 || Math.abs(ty - v.y) > 220) { v.x = tx; v.y = ty; }
      else { v.x += (tx - v.x) * k; v.y += (ty - v.y) * k; }
      const wasG = v.grounded;
      v.vx = r.t.vx; v.vy = r.t.vy; v.face = r.t.face; v.grounded = r.t.grounded;
      if (!wasG && v.grounded && Math.abs(v.vy) < 1 && r.landVy > 350) v.squash = 0.12;
      r.landVy = r.t.vy;
      v.squash = Math.max(0, v.squash - dt);
    }
  }

  // ------------------------------------------------------------ player events
  function onDied(m) {
    Game.deaths = m.deaths; updateDeathHud();
    if (m.id === N.myId) return;
    const r = Game.remotes.get(m.id); if (!r) return;
    r.state = "dead"; r.shown = false;
    Game.deathFx(m.x, m.y, false);
    toast(`${r.name} ${m.cause === "restart" ? "gave up" : "died"}`);
    renderRoster();
  }
  function onRespawn(m) {
    if (m.id === N.myId) {
      if (Game.state === "dead" || Game.state === "play") {
        Game.spawnPlayer(); Game.state = "play";
        spawnPoof(m.x + 13, m.y + 16); AudioFX.poof();
      }
      return;
    }
    const r = Game.remotes.get(m.id); if (!r) return;
    r.state = "play"; r.shown = false;
    spawnPoof(m.x + 13, m.y + 16);
    renderRoster();
  }
  function onFin(m) {
    if (m.id === N.myId) return;
    const r = Game.remotes.get(m.id); if (!r) return;
    r.state = "finished"; r.shown = false;
    toast(`${r.name} reached the door`);
    renderRoster();
  }
  function onClear(m) {
    Game.state = "win"; Game.winT = 0; AudioFX.win();
  }
  function onEnd(m) {
    Game.deaths = m.deaths; updateDeathHud();
    $("hud").classList.add("hidden"); setTouchControlsVisible(false); el.roster.classList.add("hidden");
    $("end-screen").classList.remove("hidden");
    $("end-deaths").textContent = m.deaths;
    $("end-roast").textContent = "(team total)";
    $("end-menu-btn").classList.add("hidden");
    $("end-mp").classList.remove("hidden");
    $("end-mp-restart").classList.toggle("hidden", !isHost());
    Game.state = "end";
  }
  function onYouAre(m) {
    if (m.state === "finished") Game.state = "finished";
    else if (m.state === "play" && (Game.state === "dead" || Game.state === "finished")) { Game.spawnPlayer(); Game.state = "play"; }
  }

  // called by Game
  N.localDeath = (x, y, fell, cause) => {
    if (Game.state !== "play") return;
    if (fell) { AudioFX.death(); Game.shake(6, 0.25); } else Game.deathFx(x, y, true);
    Game.state = "dead"; Game.deathT = 0; N.deadFor = 0;
    Game.deathLine = DEATH_LINES[Math.floor(Math.random() * DEATH_LINES.length)];
    send({ t: "die", x, y, cause: cause || "trap" });
  };
  N.selfRestart = () => { const p = Game.player; if (Game.state === "play" && p) N.localDeath(p.x + p.w / 2, p.y + p.h / 2, false, "restart"); };
  N.localFinish = (p) => {
    if (Game.state !== "play") return;
    Game.state = "finished"; AudioFX.win();
    send({ t: "pos", x: p.x, y: p.y, vx: 0, vy: 0, f: p.face, g: 1 });
    send({ t: "finish" });
  };

  // ------------------------------------------------------------ shared environment events
  function onEnv(m) {
    const now = performance.now();
    if (m.phase === "off") { if (!N.env || N.env.id === m.id) { N.env = null; el.banner.classList.add("hidden"); } return; }
    if (m.phase === "warn" && (!N.env || N.env.id !== m.id)) { AudioFX.beep(); setTimeout(() => AudioFX.beep(), 250); setTimeout(() => AudioFX.beep(), 500); }
    N.env = { id: m.id, kind: m.kind, dir: m.dir, phase: m.phase, warnEnd: now + (m.warnMs || 0), endAt: now + (m.leftMs || 0),
      onAt: m.phase === "on" ? now : now + (m.warnMs || 0) };
  }
  N.envIs = (k) => !!(N.env && N.env.phase === "on" && N.env.kind === k);
  N.envKind = () => (N.env && N.env.phase === "on" ? N.env.kind : null);
  N.wind = () => (N.envIs("wind") ? N.env.dir * 95 : 0);
  N.gravityMul = () => (N.envIs("moon") ? 0.55 : 1);
  N.envAlpha = () => {
    if (!N.env || N.env.phase !== "on") return 0;
    const now = performance.now();
    return clamp(Math.min((now - N.env.onAt) / 400, (N.env.endAt - now) / 400), 0, 1);
  };
  function updateBanner() {
    const e = N.env;
    if (!e) return;
    const now = performance.now();
    if (e.phase === "warn" && now >= e.warnEnd) e.phase = "on";
    const [title, sub] = ENV_TEXT[e.kind] || ["EVENT", ""];
    if (e.phase === "warn") {
      const s = Math.max(1, Math.ceil((e.warnEnd - now) / 1000));
      el.banner.textContent = `⚠ ${title}${e.kind === "wind" ? (e.dir > 0 ? " →" : " ←") : ""} in ${s}`;
      el.banner.className = "warn";
    } else {
      const s = Math.max(0, Math.ceil((e.endAt - now) / 1000));
      el.banner.textContent = `${title}${e.kind === "wind" ? (e.dir > 0 ? " →" : " ←") : ""} · ${s}s`;
      el.banner.className = "";
      if (e.kind === "wind" && Math.random() < 0.5) {
        particles.push({ x: e.dir > 0 ? -10 : W + 10, y: rand(40, H - 20), vx: e.dir * rand(500, 800), vy: rand(-10, 10), r: 1.6, life: 1.3, t: 0, color: theme.ink, grav: false });
      }
    }
    if (now >= e.endAt) { N.env = null; el.banner.classList.add("hidden"); }
  }

  // ------------------------------------------------------------ per-frame
  N.tick = (dt) => {
    updateRemotes(dt);
    updateBanner();
    if (Game.level && Game.state === "play" && Game.player) {
      N.sendAcc += dt;
      if (N.sendAcc >= 1 / 30) {
        N.sendAcc = 0;
        const p = Game.player;
        send({ t: "pos", x: +p.x.toFixed(1), y: +p.y.toFixed(1), vx: Math.round(p.vx), vy: Math.round(p.vy), f: p.face, g: p.grounded ? 1 : 0 });
      }
    }
    // safety net: if we have been "dead" much longer than the respawn delay, ask the server where we stand
    if (Game.state === "dead") { N.deadFor += dt; if (N.deadFor > 3) { N.deadFor = 0; send({ t: "whoami" }); } }
    N.pingAcc += dt;
    if (N.pingAcc >= 2) { N.pingAcc = 0; send({ t: "ping", c: Date.now() }); }
  };

  // ------------------------------------------------------------ views
  function showView(v) {
    N.view = v || "game";
    el.mp.classList.toggle("hidden", !v);
    el.home.classList.toggle("hidden", v !== "home");
    el.join.classList.toggle("hidden", v !== "join");
    el.lobby.classList.toggle("hidden", v !== "lobby");
    el.mp.classList.toggle("ingame", v === "lobby" && !!N.info && N.info.phase !== "lobby" && Game.state !== "menu");
    for (const id of ["mp-home-err", "mpj-err", "lb-err"]) $(id).textContent = "";
  }
  function enterLobbyView() {
    Game.state = "menu";
    $("menu").classList.add("hidden"); $("hud").classList.add("hidden"); $("end-screen").classList.add("hidden");
    setTouchControlsVisible(false); el.roster.classList.add("hidden");
    N.levelSeq = -1;
    showView("lobby"); renderLobby();
  }
  function openRoomMenu() { if (!N.active) return; showView("lobby"); renderLobby(); }

  function exitToMenu(msg) {
    N.leaving = true;
    clearTimeout(N.retryTimer);
    try { N.ws && N.ws.close(); } catch {}
    N.ws = null; N.active = false; N.code = null; N.myId = null; N.token = null; N.info = null; N.env = null;
    N.loading = false; N.buf = []; N.levelSeq = -1; N.retry = 0;
    clearSession();
    Game.net = null; Game.remotes.clear();
    el.conn.classList.add("hidden"); el.banner.classList.add("hidden"); el.roster.classList.add("hidden"); el.btnRoom.classList.add("hidden");
    $("end-mp").classList.add("hidden"); $("end-menu-btn").classList.remove("hidden");
    try { history.replaceState(null, "", "/"); } catch {}
    loadProgress(); showMenu();
    showView(null);
    if (msg) toast(msg);
    N.leaving = false;
  }

  // ------------------------------------------------------------ wiring
  const name = () => (($("mp-name").value || $("mpj-name").value || "").trim());
  const rememberName = (n) => { try { localStorage.setItem("fd_name", n); } catch {} };
  const touchFs = () => { if (IS_TOUCH && !document.fullscreenElement) toggleFullscreen(); };
  const cleanCode = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10);

  function goJoin(code) {
    $("mpj-code").textContent = code;
    $("mpj-name").value = $("mp-name").value || $("mpj-name").value;
    $("mpj-pin").value = ""; $("mpj-pin-wrap").classList.add("hidden");
    $("mpj-go").disabled = true; $("mpj-status").textContent = "Checking room…";
    N.joinCode = code;
    showView("join");
    open({ t: "peek", room: code });
  }
  function onPeeked(m) {
    if (N.view !== "join") return;
    $("mpj-go").disabled = false;
    if (!m.exists) { $("mpj-status").textContent = "This room does not exist (anymore)."; $("mpj-go").disabled = true; return; }
    if (m.locked) { $("mpj-status").textContent = "The host has locked this room."; $("mpj-go").disabled = true; return; }
    if (m.full) { $("mpj-status").textContent = "This room is full (6/6)."; $("mpj-go").disabled = true; return; }
    $("mpj-status").textContent = m.hasPin ? "This room is private. Enter the PIN you got from the host." : "Pick a name and jump in.";
    $("mpj-pin-wrap").classList.toggle("hidden", !m.hasPin);
  }

  $("mp-btn").addEventListener("click", () => {
    AudioFX.init();
    $("mp-name").value = localStorage.getItem("fd_name") || "";
    $("menu").classList.add("hidden");
    showView("home");
  });
  $("mp-home-back").addEventListener("click", () => { showView(null); $("menu").classList.remove("hidden"); });
  $("tab-create").addEventListener("click", () => { $("tab-create").classList.add("active"); $("tab-join").classList.remove("active"); $("pane-create").classList.remove("hidden"); $("pane-join").classList.add("hidden"); });
  $("tab-join").addEventListener("click", () => { $("tab-join").classList.add("active"); $("tab-create").classList.remove("active"); $("pane-join").classList.remove("hidden"); $("pane-create").classList.add("hidden"); });
  $("mp-create").addEventListener("click", () => {
    const n = name() || "Player"; rememberName(n); touchFs();
    $("mp-create").disabled = true;
    N.leaving = false;
    open({ t: "create", name: n, pin: $("mp-pin-create").value.trim(), chaos: $("mp-chaos").checked });
    setTimeout(() => { $("mp-create").disabled = false; }, 4000);
  });
  $("mp-goto-join").addEventListener("click", () => {
    const c = cleanCode($("mp-code").value);
    if (c.length < 4) return setErr("Enter the room code from your invite.");
    goJoin(c);
  });
  $("mpj-go").addEventListener("click", () => {
    const n = ($("mpj-name").value || "Player").trim(); rememberName(n); touchFs();
    $("mpj-go").disabled = true;
    N.leaving = false;
    const msg = { t: "join", room: N.joinCode, name: n };
    const pin = $("mpj-pin").value.trim();
    if (pin) msg.pin = pin;
    $("mpj-err").textContent = "";
    open(msg);
    setTimeout(() => { if (N.view === "join") $("mpj-go").disabled = false; }, 2500);
  });
  $("mpj-back").addEventListener("click", () => { try { history.replaceState(null, "", "/"); } catch {} showView("home"); });
  for (const id of ["mpj-pin", "mpj-name"]) $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") $("mpj-go").click(); });
  $("mp-code").addEventListener("keydown", (e) => { if (e.key === "Enter") $("mp-goto-join").click(); });

  $("lb-copy").addEventListener("click", async () => {
    const v = $("lb-link").value;
    try { await navigator.clipboard.writeText(v); } catch { $("lb-link").select(); document.execCommand?.("copy"); }
    $("lb-copy").textContent = "Copied!"; setTimeout(() => ($("lb-copy").textContent = "Copy link"), 1500);
  });
  if (navigator.share) {
    $("lb-share").classList.remove("hidden");
    $("lb-share").addEventListener("click", () => navigator.share({ title: "FableDevil", text: "Join my FableDevil room!", url: $("lb-link").value }).catch(() => {}));
  }
  $("lb-start").addEventListener("click", () => { touchFs(); send({ t: "start", level: parseInt($("lb-level").value) || 0 }); });
  $("lb-lockbtn").addEventListener("click", () => send({ t: "lock", locked: !N.info.locked }));
  $("lb-reset").addEventListener("click", () => send({ t: "resetlevel" }));
  $("lb-restart").addEventListener("click", () => { if (confirm("Restart the match for everyone?")) send({ t: "restart", level: parseInt($("lb-level").value) || 0 }); });
  $("lb-tolobby").addEventListener("click", () => send({ t: "tolobby" }));
  $("lb-chaos").addEventListener("change", (e) => send({ t: "settings", chaos: e.target.checked }));
  $("lb-level").addEventListener("change", (e) => send({ t: "settings", startLevel: parseInt(e.target.value) || 0 }));
  $("lb-close").addEventListener("click", () => showView(null));
  $("lb-leave").addEventListener("click", () => { send({ t: "leave" }); exitToMenu(); });
  el.btnRoom.addEventListener("click", () => (N.view === "lobby" ? showView(null) : openRoomMenu()));
  $("end-mp-restart").addEventListener("click", () => send({ t: "restart", level: N.info ? N.info.startLevel : 0 }));
  $("end-mp-lobby").addEventListener("click", () => (isHost() ? send({ t: "tolobby" }) : enterLobbyView()));
  addEventListener("keydown", (e) => { if (e.code === "Escape" && N.view === "lobby" && N.info && N.info.phase !== "lobby") showView(null); });

  // when the tab becomes visible again (phone unlocked etc.) reconnect quickly
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && N.active && !N.ws && !N.leaving) { clearTimeout(N.retryTimer); open(); }
  });
  addEventListener("online", () => { if (N.active && !N.ws && !N.leaving) { clearTimeout(N.retryTimer); open(); } });

  // ------------------------------------------------------------ boot: invite link or page refresh
  (function boot() {
    const m = location.search.match(/[?&]room=([A-Za-z0-9]{4,10})/) || location.pathname.match(/^\/r\/([A-Za-z0-9]{4,10})/);
    const code = m ? m[1].toUpperCase() : null;
    const sess = loadSession();
    $("mp-name").value = $("mpj-name").value = (localStorage.getItem("fd_name") || "");
    if (sess && sess.token && (!code || code === sess.code)) {
      // refreshed the page: take our slot back
      N.code = sess.code; N.myId = sess.id; N.token = sess.token;
      $("menu").classList.add("hidden");
      open();
    } else if (code) {
      $("menu").classList.add("hidden");
      goJoin(code);
    }
  })();

  return N;
})();
