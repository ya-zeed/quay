# Quay

A canvas for a Docker stack: see every service and what it depends on, watch live
health, read logs, start and stop containers, and export a `docker-compose.yml`
for the production team.

## Run it

### With Docker (nothing else to install)

```bash
docker compose up -d --build
```

Then open http://localhost:4477 on the same machine. The canvas is kept in the
`quay-data` volume.

In this mode Quay only sees folders mounted into its container. To use **Deploy**
for services that build from source or mount relative folders, mount your project
folder at the same path it has on the host (see the comment in `docker-compose.yml`).
Importing, monitoring, logs and export need no extra mounts.

### With Node.js

Needs Node.js 20 or newer, and Docker running for live status (the canvas and the
export work without it).

- **macOS:** double-click `Quay.command`.
- **Windows:** double-click `Quay.bat`.
- **Linux, or by hand anywhere:**

```bash
npm install
npm run build
npm start
```

Then open http://localhost:4477 on the same machine.

### From another computer

Quay only answers on the machine it runs on, because whoever can reach it controls
Docker. To open it from elsewhere, forward the port over SSH and browse to
http://localhost:4477 locally:

```bash
ssh -L 4477:localhost:4477 user@that-machine
```

Quay finds Docker on its own (the unix socket on macOS and Linux, the named pipe on
Windows). Set `DOCKER_HOST` to point it somewhere else.

## What it does

- **Canvas**: each service is a card showing state, published ports, CPU and memory.
  Drag from a card's right edge to the service it depends on. Select a line and press
  Delete to remove it. Undo and redo with Ctrl/Cmd+Z and Shift+Ctrl/Cmd+Z.
- **Import**: read the containers already running on this machine, or paste an
  existing compose file. Settings Quay has no field for (networks, labels, ...) are
  kept and written back on export.
- **Live state**: Docker's own events update the canvas within a second. Crashes,
  restart loops, failing health checks, broken dependencies and host ports held by
  another container are listed as problems. A toast (and, if you switch on the bell,
  a desktop notification) tells you when a service goes down or recovers.
- **Activity**: what started, stopped or changed health in the last hour, per service
  and for the whole stack.
- **Logs**: live, filterable, downloadable.
- **Deploy**: runs `docker compose up -d` for the canvas on this machine.
- **Export compose**: a production file (secrets moved to `.env`, local-only ports
  left out, registry images instead of builds, log rotation) or a local file. Docker
  Compose itself checks the result, and a list of checks shows what to fix first.
  **Download handoff bundle** gives one zip with `docker-compose.yml`, `.env.example`
  and `DEPLOY.md`, step-by-step notes for whoever deploys it.

Write `${{postgres.POSTGRES_PASSWORD}}` in a variable to reuse another service's
value; it is resolved when the file is generated.

## Develop

`npm run dev` runs the server and Vite together (open http://localhost:5173).
`npm test` runs the converter tests. `node scripts/compose-cli-check.mjs` feeds the
generated files to `docker compose config`.

- `server/` Express server and the Docker Engine client.
- `shared/` compose converter, deploy notes, templates and status rules, used by
  server and browser.
- `src/` the React interface (React Flow canvas).
- `data/stack.json` the saved canvas. Secret values are stored here in plain text.
