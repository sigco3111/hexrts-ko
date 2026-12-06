# VECTOR HEX

A 3D real-time strategy game for desktop browsers. Build a base, manage a continuous flow of mass and energy, and command land, air, and naval forces across procedurally generated hex maps.

**[Play Vector Hex on GitHub Pages](https://levkoldas.github.io/hexrts/)** — solo skirmish against bots.

**About the experiment:** Vector Hex was created as an experiment in using only DeepSeek V4.1 Flash 1017, with reasoning set to Max, to design and implement the entire game.

- **Solo skirmish:** Play against bots entirely in the browser. No backend, account, or database required.
- **Online multiplayer:** Play 1v1, 2v2 co-op, 4v4, or 12v12 through a self-hosted relay. Bots fill empty slots, up to 24 commanders total.
- **Hex tactics:** Units and structures occupy one or more hexes. Bridges shape ground routes, while fog of war, radar, and sonar determine what you can see.
- **Procedural visuals:** Terrain, models, and textures are generated rather than downloaded from an asset service. The three.js renderer uses WebGPU where available and falls back to WebGL2.

## Play locally

Use Node.js 24 LTS and a current desktop browser with hardware acceleration enabled.

```sh
npm ci
npm run dev
```

Open the URL printed by Vite and choose **Skirmish**. Use `WASD` or the arrow keys to pan, the mouse wheel to zoom, left-click or drag to select, and right-click to issue orders. Press `F1` or `?` for the in-game field manual.

## Build and host

```sh
npm run build
```

**Skirmish only:** Serve the contents of `dist/` from a static web host. Node.js is needed to build, not to serve or play the game.

**Multiplayer:** Run `npm start` after building. The relay serves both the game and the `/ws` endpoint at `http://127.0.0.1:8787` by default. Open **Multiplayer** and connect to the current origin. For local development, run `npm run server` alongside `npm run dev`; Vite proxies `/ws` to the local relay.

To deploy the relay, copy `dist/`, `dist-server/`, `package.json`, and `package-lock.json` to the host, then run `npm ci --omit=dev` and `npm start`. For a public deployment, terminate HTTPS at a reverse proxy, forward `/ws` with WebSocket upgrades, preserve the public `Host` header, and set `HEXRTS_ALLOWED_HOSTS` to the public hostname. The relay binds to loopback unless `HOST` is set explicitly.

## Development

```sh
npm run check         # TypeScript and ESLint
npm test              # Vitest suite
npm run test:coverage # Vitest with V8 coverage
```

The relay integration tests expect a POSIX system with file symlink support.

| Path | Purpose |
| --- | --- |
| [`src/sim/`](src/sim/) | Deterministic 30 Hz simulation, maps, pathfinding, and bots |
| [`src/render/`](src/render/) | Procedural assets and 3D rendering |
| [`src/ui/`](src/ui/) | Menus, HUD, minimap, and field manual |
| [`src/net/`](src/net/) and [`server/`](server/) | Lockstep client, protocol, and WebSocket relay |
| [`tests/`](tests/) | Simulation, UI, and relay tests |

The relay forwards commands; each client simulates the match. Checksums diagnose divergence, not cheating. Online matches do not support reconnecting or resuming after a disconnect.
