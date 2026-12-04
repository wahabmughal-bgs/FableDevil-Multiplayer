# FableDevil — online multiplayer edition

The original 30-level rage platformer (levels, controls, traps and look unchanged) plus **online rooms for up to 6 players**,
played in the browser on desktop and mobile. Single-player (`PLAY`) still works exactly as before.

```
public/   index.html, style.css, world.js (traps + levels, shared with the server), game.js (engine), net.js (multiplayer client)
server/   index.js (HTTP + WebSocket), room.js (rooms/lobby/match flow), sim.js (runs world.js headless), security.js
test/     server.test.js (protocol tests), browser_6players.py (6 real browsers), screenshots/
```

## Run locally
```bash
npm install
npm start            # http://localhost:3000
```
Open it in several tabs/browsers → **PLAY ONLINE** → create a room, copy the invite link into the other tabs.
(Localhost only proves it works; for friends on other networks you must deploy — see below.)

## How multiplayer works
* One Node process serves the static game **and** the WebSocket endpoint (`/ws`) on the same port, so there is no CORS and `https://` pages automatically use `wss://`.
* **Server-authoritative:** rooms, PINs, host powers, level progress, respawns, door/finish validation, trap triggers and trap state, shared random events.
  The server runs the *same* `public/world.js` trap/level code as the browser, so there is one source of truth.
* **Client-reported:** each player's own movement and own death (standard for casual platformers). The server clamps/validates (bounds, rate limits, "are you really at the door?") but a determined cheater could still lie about their own position.
* Trap changes are sent as 30 Hz deltas; clients fast-forward by the measured latency and keep animating locally between updates.
* Players don't collide with each other (no griefing / blocking).
* **Death rules:** a death respawns only that player (~0.9 s) into the *current* shared world. If **everyone** is dead at the same moment the traps are rebuilt, so nobody can be stuck in a broken level. The host also has **Reset level**.
* **Level clear:** when every *connected* player has reached the door, everybody advances. A player who is disconnected doesn't block the room. (There are no mid-level checkpoint objects in the original game; the respawn point is the level start, and level progress/state is restored on reconnect.)
* **Random shared events** (host can switch off): every 25–45 s the server picks one of *lights out, wind (left/right), inverted controls, low gravity*, warns everyone with a banner + beeps for 3 s, then applies it for 6 s. Kind, direction and duration come from the server, so everybody gets the same one.
* **Reconnect:** a dropped player keeps their slot/color for 60 s and rejoins automatically (also after a page refresh, via a per-tab session token).

### Rooms, PIN, host controls
* Creator gets a 6-character code and an invite link `https://your-host/?room=ABC234`. **The PIN is never in the link.**
* Optional PIN (4–10 letters/digits) is asked on the join page. It is stored only as a salted scrypt hash, compared in constant time, with per-IP and per-room throttling of wrong guesses.
* Host: start (also with fewer than 6 players = test room; can pick the start level), lock/unlock, remove player, reset level, restart match, back to lobby. All validated on the server. If the host leaves, the oldest player becomes host.
* Colors in join order: purple, red, gray, magenta, orange, neon green (same sprite/animation as the original black player, recoloured). **No character image was attached to the project**, so the existing player was recoloured; silhouette and face are untouched.
* Max players per room is **6** — the number that was actually tested.

### Security notes
Origin check on WebSocket upgrade, 2 KB message cap, per-connection rate limit, per-IP connection / room-creation / lookup limits, names sanitised and rendered with `textContent`, strict CSP, HSTS + HTTP→HTTPS redirect in production, path-traversal-safe static server. IPs are used only for rate limiting (`CLIENT_IP_SOURCE`, see below).

## Deploy publicly (needs a host with a persistent Node/WebSocket process)
Vercel/Netlify-style serverless hosting **cannot** run this server. Rooms live in memory, so run **exactly one instance**; a restart/redeploy ends running rooms.

### Option A — Render (config included: `render.yaml`)
1. Push this folder to a GitHub repo.
2. Render dashboard → **New → Blueprint** → select the repo → Apply. (Or **New → Web Service**: runtime Node, build `npm ci --omit=dev`, start `npm start`, health check path `/healthz`, env `NODE_ENV=production`, `CLIENT_IP_SOURCE=xff-first`.)
3. Select the **Free** plan (or keep `plan: free` in `render.yaml`). It supports WebSockets and costs $0, but sleeps after 15 minutes without inbound traffic; waking can take about one minute. Render may also restart a free service at any time, which ends rooms because room data is kept in memory. Active WebSocket messages count as inbound activity.
4. Open the `https://<name>.onrender.com` URL Render gives you. TLS is automatic; the game uses `wss://`. Create a room and send the invite link.

### Option B — Fly.io (`fly.toml` + `Dockerfile` included)
```bash
fly auth login
# edit app name in fly.toml, then:
fly launch --no-deploy --copy-config
fly deploy
fly scale count 1
```
### Any VPS
`docker build -t fabledevil . && docker run -d -p 8080:8080 -e CLIENT_IP_SOURCE=xff-first fabledevil` behind a TLS reverse proxy (Caddy/nginx) that forwards WebSocket upgrades and sets `X-Forwarded-Proto` / `X-Forwarded-For`.

### Environment variables
`PORT` (host sets it), `NODE_ENV=production`, `CLIENT_IP_SOURCE` = `socket` | `xff-first` | `xff-last` | a header name (e.g. `fly-client-ip`), `ALLOWED_ORIGINS` (extra comma-separated origins if you serve the page from another domain), `MAX_ROOMS` (default 200).

## Tests
```bash
npm test                              # 23 protocol checks, real WebSockets, spawns its own server
pip install playwright && python3 test/browser_6players.py   # 6 real browsers (5 desktop + 1 emulated phone), 30 checks
```
