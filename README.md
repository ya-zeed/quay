# Quay

A canvas for a Docker stack: see every service and what it depends on, watch live
health, read logs, start and stop containers, and export a `docker-compose.yml`
for the production team.

## Run it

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

Then open http://localhost:4477 on the same machine. Quay only answers on that
machine. To open it from another computer, forward the port over SSH:
`ssh -L 4477:localhost:4477 user@that-machine`.

Quay finds Docker on its own (the unix socket on macOS and Linux, the named pipe on
Windows). Set `DOCKER_HOST` to point it somewhere else.

While changing the code, `npm run dev` runs the server and Vite together
(open http://localhost:5173).

## What it does

- **Canvas**: each service is a card showing state, published ports, CPU and memory.
  Drag from a card's right edge to the service it depends on.
- **Import**: read the containers already running on this machine, or paste an
  existing compose file. Settings Quay has no field for (networks, labels, ...) are
  kept and written back on export.
- **Live state**: health, restarts, crash exit codes and broken dependencies are
  listed as problems in the bottom bar. Logs stream in the service panel.
- **Deploy**: runs `docker compose up -d` for the canvas on this machine.
- **Export compose**: a production file (secrets moved to `.env`, local-only ports
  left out, registry images instead of builds, log rotation) or a local file, plus a
  list of checks to fix before handing it over.

Write `${{postgres.POSTGRES_PASSWORD}}` in a variable to reuse another service's
value; it is resolved when the file is generated.

## Layout

- `server/` Express server and the Docker Engine client. Listens on 127.0.0.1 only,
  because whoever can reach it controls Docker.
- `shared/` compose converter, templates and status rules, used by server and browser.
- `src/` the React interface (React Flow canvas).
- `data/stack.json` the saved canvas. Secret values are stored here in plain text.
- `test/` converter tests: `npm test`.
