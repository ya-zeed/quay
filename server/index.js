// Quay server: serves the canvas and exposes the local Docker Engine to it.
// By default it answers this machine only, because whoever can reach it controls Docker.
// Setting QUAY_PASSWORD turns on a login and allows access from other computers.
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildCompose, configFingerprint } from '../shared/compose.js';
import { findDrift } from '../shared/drift.js';
import { matchContainers } from '../shared/runtime.js';
import { starterStack } from '../shared/templates.js';
import { createAuth } from './auth.js';
import {
  actualConfig,
  containerAction,
  dockerInfo,
  followLogs,
  getDocker,
  getRuntime,
  importFromDocker,
  inspectContainer,
  onDockerChange,
  probeTarget,
  removeContainer,
  listImages,
} from './docker.js';
import { NANO_SCHEMA, manageAct, manageInfo } from './manage.js';
import { describeCertificate, selfSignedCertificate } from './tls.js';
import { metricsFor, startMetrics } from './metrics.js';
import { runProbe } from './probes.js';
import { clearOldReleases, prepareRelease, sendRelease } from './release.js';
import { onceServiceName, onceTasks } from '../shared/once.js';
import { attachTerminal } from './terminal.js';
import { watchTraffic } from './traffic.js';
import { createStackStore, newStackId, StackError } from './stacks.js';
import { createLibrary } from './library.js';
import { loadSimulators } from './simulators.js';
import { isSimulator } from '../shared/simulators.js';
import { cleanup, cleanupPreview, engineOverview, guardSelf, imageUpdates, listNetworks, selfId, listVolumes, removeImage, removeNetwork, removeVolume } from './engine.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.QUAY_DATA_DIR || path.join(root, 'data');
const deployDir = path.join(dataDir, 'deploy');
const PORT = Number(process.env.PORT || 4477);
// Inside a container the port must be bound on every interface; the compose file that runs
// Quay publishes it on the host's 127.0.0.1 only.
const HOST = process.env.QUAY_HOST || '127.0.0.1';
const IN_DOCKER = Boolean(process.env.QUAY_IN_DOCKER);
const PASSWORD = process.env.QUAY_PASSWORD || '';
const LOOPBACK = /^(127\.0\.0\.1|::1|localhost)$/;

if (PASSWORD && PASSWORD.length < 8) {
  console.error('QUAY_PASSWORD must be at least 8 characters. Quay gives full control of Docker, so pick a strong one.');
  process.exit(1);
}
if (!PASSWORD && !IN_DOCKER && !LOOPBACK.test(HOST)) {
  console.error(`Refusing to listen on ${HOST} without a password: anyone on the network could control Docker.\nSet QUAY_PASSWORD to allow access from other computers, or leave QUAY_HOST unset.`);
  process.exit(1);
}

const auth = createAuth(PASSWORD);
fs.mkdirSync(dataDir, { recursive: true });

// Every canvas is its own file under <data>/stacks.
const stacks = createStackStore(dataDir);
// The user's own service templates, and the backup of everything above.
const library = createLibrary(dataDir, stacks);
// The simulated Apple and Google servers and phones.
const simulators = loadSimulators(dataDir);

// ---- who may talk to the API ----------------------------------------------------------------

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/** Returns why a request is refused, or null. Blocks other websites and DNS rebinding. */
function refuseOrigin(req) {
  const host = req.headers.host || '';
  let originHost = null;
  if (req.headers.origin) {
    try {
      originHost = new URL(req.headers.origin).host;
    } catch {
      originHost = 'invalid';
    }
  }
  if (auth.enabled) {
    // Remote access is on: any host name may be used, but only pages served by Quay itself.
    return originHost && originHost !== host ? 'Requests from other websites are not accepted.' : null;
  }
  return !LOCAL.test(host) || (originHost && !LOCAL.test(originHost)) ? 'This API only answers requests from this machine.' : null;
}

const OPEN_PATHS = new Set(['/health', '/auth/status', '/auth/login']);

const app = express();
app.disable('x-powered-by');
app.use('/api', (req, res, next) => {
  const refusal = refuseOrigin(req);
  if (refusal) {
    res.status(403).json({ error: refusal });
    return;
  }
  if (!OPEN_PATHS.has(req.path) && !auth.isAuthenticated(req)) {
    res.status(401).json({ error: 'Sign in first.' });
    return;
  }
  next();
});
app.use(express.json({ limit: '16mb' }));

const wrap = (fn) => (req, res) => {
  Promise.resolve(fn(req, res)).catch((err) => {
    const status = err instanceof StackError ? err.status : err.statusCode && err.statusCode < 600 ? err.statusCode : 500;
    if (!res.headersSent) res.status(status).json({ error: err.json?.message || err.message || String(err) });
  });
};

app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.get('/api/auth/status', (req, res) => res.json({ required: auth.enabled, authenticated: auth.isAuthenticated(req) }));
app.post('/api/auth/login', (req, res) => {
  if (!auth.enabled) {
    res.json({ ok: true });
    return;
  }
  auth.login(req, res);
});
app.post('/api/auth/logout', (req, res) => auth.logout(req, res));

// ---- the saved canvas -----------------------------------------------------------------------

// The stack to open: the one asked for, else the first one, else the starter example. The
// starter gets an id right away, so its first save creates it.
app.get('/api/stack', wrap(async (req, res) => {
  const asked = typeof req.query.id === 'string' ? req.query.id : '';
  let id = asked && stacks.read(asked) ? asked : '';
  if (!id) id = stacks.list()[0]?.id || '';
  if (id) res.json({ id, stack: stacks.read(id), isStarter: false });
  else res.json({ id: newStackId(), stack: starterStack(), isStarter: true });
}));

app.put('/api/stack', wrap(async (req, res) => {
  stacks.write(String(req.query.id || ''), req.body);
  dropChecks();
  res.json({ ok: true });
}));

app.get('/api/stacks', wrap(async (_req, res) => {
  res.json({ stacks: stacks.list() });
}));

app.post('/api/stacks', wrap(async (req, res) => {
  res.json({ id: stacks.create(req.body || {}) });
}));

app.delete('/api/stacks/:id', wrap(async (req, res) => {
  stacks.remove(req.params.id);
  dropChecks();
  res.json({ ok: true });
}));

// ---- live state -----------------------------------------------------------------------------

app.get('/api/runtime', wrap(async (_req, res) => {
  res.json({ ...(await getRuntime()), host: { inDocker: IN_DOCKER, login: auth.enabled, selfId: selfId() } });
}));

// Tells the page the moment a container changes state, so it does not wait for the next poll.
app.get('/api/stream', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(': connected\n\n');
  let timer = null;
  const off = onDockerChange(() => {
    clearTimeout(timer);
    timer = setTimeout(() => res.write('data: changed\n\n'), 150);
  });
  const beat = setInterval(() => res.write(': beat\n\n'), 20000);
  req.on('close', () => {
    off();
    clearTimeout(timer);
    clearInterval(beat);
  });
});

// Probes from outside each container, and the differences between the canvas and what runs.
const checksCache = new Map(); // stack id -> { at, value }
const checksInFlight = new Map();
function dropChecks() {
  checksCache.clear();
}
onDockerChange(dropChecks);

async function computeChecks(id) {
  const stack = stacks.read(id);
  const runtime = await getRuntime();
  const result = { probes: {}, drift: {}, sims: {} };
  if (!stack || !runtime.docker.connected) return result;
  const matched = matchContainers(stack, runtime.containers);
  const built = buildCompose(stack, { mode: 'local', externalizeSecrets: false, registryImages: false, logRotation: false });
  const composed = built.composed.services;
  await Promise.all(
    stack.services.map(async (svc) => {
      const container = matched[svc.id];
      if (!container) return;
      let inspect;
      try {
        inspect = await inspectContainer(container.id);
      } catch {
        return;
      }
      const actual = actualConfig(inspect);
      const full = built.stack.services.find((s) => s.id === svc.id);
      const drift = findDrift(composed[svc.id], actual, full);
      // Routes and broker settings live in a generated file; the container carries the mark of
      // the file it was created with.
      const mark = configFingerprint(full);
      if ((full.simulated || '') !== actual.simulated) {
        drift.push({ field: 'simulator', detail: full.simulated ? 'Its link to the simulators changed. Deploy it again to apply that.' : 'It is no longer linked to a simulator, but its container still talks to one. Deploy it again to send it back to the real servers.' });
      } else if (mark && actual.configMark && mark !== actual.configMark) {
        drift.push({ field: 'configuration', detail: 'The generated configuration (routes or broker settings) changed since this container was created.' });
      }
      if (drift.length) result.drift[svc.id] = drift;
      if (isSimulator(svc) && inspect.State?.Running) {
        try {
          const { checks } = await manageInfo(container.id, 'simulator');
          result.sims[svc.id] = checks.map(({ id: check, title, state, detail }) => ({ id: check, title, state, detail }));
        } catch { /* it is still starting */ }
      }
      const probes = (svc.probes || []).filter((p) => p.type && p.port);
      if (probes.length && inspect.State?.Running) {
        result.probes[svc.id] = await Promise.all(probes.map((p) => runProbe(probeTarget(inspect, p.port, IN_DOCKER), p)));
      }
    }),
  );
  return result;
}

app.get('/api/checks', wrap(async (req, res) => {
  const id = typeof req.query.id === 'string' && stacks.read(req.query.id) ? req.query.id : stacks.list()[0]?.id || '';
  const cached = checksCache.get(id);
  if (cached && Date.now() - cached.at < 8000) {
    res.json(cached.value);
    return;
  }
  if (!checksInFlight.has(id)) {
    checksInFlight.set(
      id,
      computeChecks(id)
        .then((value) => {
          checksCache.set(id, { at: Date.now(), value });
          return value;
        })
        .finally(() => checksInFlight.delete(id)),
    );
  }
  res.json(await checksInFlight.get(id));
}));

app.get('/api/containers/:id/metrics', (req, res) => {
  res.json({ points: metricsFor(req.params.id) });
});

// For a NanoMDM database Quay cannot reach itself.
app.get('/api/nanomdm-schema', (_req, res) => {
  res.json({ sql: NANO_SCHEMA });
});

// What the page needs to write the same local file the server deploys.
app.get('/api/simulators', (_req, res) => {
  res.json(simulators);
});

// Certificates for services Quay configures for TLS.
app.post('/api/tls/self-signed', wrap(async (req, res) => {
  res.json(await selfSignedCertificate(req.body?.names, req.body?.days));
}));
app.post('/api/tls/inspect', wrap(async (req, res) => {
  res.json(describeCertificate(req.body?.cert, req.body?.key));
}));

// Databases, users and passwords inside a running PostgreSQL, MySQL, MariaDB or Redis.
app.get('/api/containers/:id/manage/:kind', wrap(async (req, res) => {
  res.json(await manageInfo(req.params.id, req.params.kind));
}));
app.post('/api/containers/:id/manage/:kind', wrap(async (req, res) => {
  const result = await manageAct(req.params.id, req.params.kind, req.body);
  dropChecks();
  res.json(result);
}));

app.get('/api/containers/:id/inspect', wrap(async (req, res) => {
  res.json(await inspectContainer(req.params.id));
}));

// Live traffic, one JSON object a line. A POST, so a broker password never sits in an address.
app.post('/api/containers/:id/traffic', wrap(async (req, res) => {
  const { kind, username = '', password = '', tls = false } = req.body || {};
  if (![username, password].every((v) => typeof v === 'string' && v.length <= 1024)) throw Object.assign(new Error('That login is not usable.'), { statusCode: 400 });
  let stop = () => {};
  let closed = false;
  res.on('close', () => { closed = true; stop(); });
  const send = (event) => {
    // A page that cannot keep up misses events instead of filling this server's memory.
    if (closed || res.writableLength > 8e6) return;
    if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    res.write(`${JSON.stringify(event)}\n`);
  };
  stop = await watchTraffic(req.params.id, kind, { username, password, tls: tls === true }, send, (why) => { send({ kind: 'state', state: 'ended', why }); res.end(); });
  if (closed) stop();
  const beat = setInterval(() => send({ kind: 'beat' }), 20000);
  res.on('close', () => clearInterval(beat));
}));

app.post('/api/containers/:id/:action', wrap(async (req, res) => {
  guardSelf(req.params.id, req.params.action);
  await containerAction(req.params.id, req.params.action);
  res.json({ ok: true });
}));

app.delete('/api/containers/:id', wrap(async (req, res) => {
  guardSelf(req.params.id, 'remove');
  await removeContainer(req.params.id);
  res.json({ ok: true });
}));

app.get('/api/containers/:id/logs', wrap(async (req, res) => {
  const tail = Math.min(Number(req.query.tail) || 300, 5000);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(': connected\n\n');
  let stop = () => {};
  try {
    stop = await followLogs(
      req.params.id,
      tail,
      (line) => res.write(`data: ${JSON.stringify(line)}\n\n`),
      () => {
        res.write('event: end\ndata: {}\n\n');
        res.end();
      },
    );
  } catch (err) {
    res.write(`event: fail\ndata: ${JSON.stringify({ error: err.json?.message || err.message })}\n\n`);
    res.end();
    return;
  }
  const beat = setInterval(() => res.write(': beat\n\n'), 20000);
  req.on('close', () => {
    clearInterval(beat);
    stop();
  });
}));

app.get('/api/import/docker', wrap(async (_req, res) => {
  res.json({ containers: await importFromDocker() });
}));

// ---- the whole Docker Engine ----------------------------------------------------------------
// Everything on this machine, whichever stack made it.

app.get('/api/engine', wrap(async (_req, res) => {
  res.json(await engineOverview());
}));

app.get('/api/engine/volumes', wrap(async (_req, res) => {
  res.json(await listVolumes());
}));
app.delete('/api/engine/volumes/:name', wrap(async (req, res) => {
  await removeVolume(req.params.name);
  res.json({ ok: true });
}));

app.get('/api/engine/networks', wrap(async (_req, res) => {
  res.json(await listNetworks());
}));
app.delete('/api/engine/networks/:id', wrap(async (req, res) => {
  await removeNetwork(req.params.id);
  res.json({ ok: true });
}));

app.post('/api/engine/images/remove', wrap(async (req, res) => {
  const ref = String(req.body?.ref || '');
  if (!ref) {
    res.status(400).json({ error: 'Name the image to remove.' });
    return;
  }
  await removeImage(ref);
  res.json({ ok: true });
}));

// Asks the registries whether the tags moved. Only on request: see server/engine.js.
app.post('/api/engine/images/updates', wrap(async (req, res) => {
  res.json(await imageUpdates(Array.isArray(req.body?.refs) ? req.body.refs : []));
}));

app.get('/api/engine/cleanup', wrap(async (_req, res) => {
  res.json(await cleanupPreview());
}));
app.post('/api/engine/cleanup', wrap(async (req, res) => {
  const b = req.body || {};
  const done = await cleanup({ containers: b.containers === true, dangling: b.dangling === true, unusedImages: b.unusedImages === true, networks: b.networks === true, buildCache: b.buildCache === true });
  dropChecks();
  res.json(done);
}));

// ---- the user's own templates and the backup --------------------------------------------------

app.get('/api/templates', wrap(async (_req, res) => {
  res.json({ templates: library.templates() });
}));
app.post('/api/templates', wrap(async (req, res) => {
  res.json({ template: library.saveTemplate(req.body || {}) });
}));
app.delete('/api/templates/:id', wrap(async (req, res) => {
  library.removeTemplate(req.params.id);
  res.json({ ok: true });
}));

app.get('/api/backup', wrap(async (_req, res) => {
  const day = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Disposition', `attachment; filename="quay-backup-${day}.json"`);
  res.type('application/json').send(JSON.stringify(library.backup(), null, 2));
}));
app.post('/api/restore', wrap(async (req, res) => {
  const { backup, only, templates } = req.body || {};
  const done = library.restore(backup, { only, templates: templates !== false });
  dropChecks();
  res.json(done);
}));

// ---- running docker compose -----------------------------------------------------------------

app.get('/api/images', wrap(async (_req, res) => {
  res.json(await listImages());
}));

function runCommand(command, args, options = {}) {
  return new Promise((resolve) => {
    let output = '';
    let child;
    try {
      child = spawn(command, args, options);
    } catch (err) {
      resolve({ available: false, code: 127, output: err.message });
      return;
    }
    const timer = setTimeout(() => child.kill(), options.timeout || 20000);
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ available: false, code: 127, output: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ available: true, code, output });
    });
  });
}

// Lets Docker Compose itself read the generated file, the same way production will.
app.post('/api/validate', wrap(async (req, res) => {
  const { yaml, env, files } = req.body || {};
  if (typeof yaml !== 'string' || !yaml.trim()) {
    res.status(400).json({ error: 'Nothing to check.' });
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quay-check-'));
  try {
    const file = path.join(dir, 'docker-compose.yml');
    fs.writeFileSync(file, yaml);
    fs.writeFileSync(path.join(dir, '.env'), typeof env === 'string' ? env : '');
    // Compose refuses a file that names an env file it cannot find, so they are written too.
    for (const f of Array.isArray(files) ? files.slice(0, 200) : []) {
      if (!f || typeof f.text !== 'string' || !/^env\/[A-Za-z0-9._-]+\.env$/.test(f.name || '')) continue;
      fs.mkdirSync(path.join(dir, 'env'), { recursive: true });
      fs.writeFileSync(path.join(dir, f.name), f.text);
    }
    const result = await runCommand('docker', ['compose', '-f', file, '--project-directory', dir, 'config', '-q'], { cwd: dir, timeout: 20000 });
    const output = result.output.split(dir).join('.').replace(/time="[^"]*" level=warning msg="((?:[^"\\]|\\.)*)"/g, (_m, msg) => msg.replace(/\\"/g, '"')).trim();
    res.json({ available: result.available, ok: result.available && result.code === 0, output });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

const NAME_OK = /^[a-z0-9][a-z0-9_-]*$/;

let inlineConfigsOk = null;
/**
 * True when the docker compose on this machine can carry a file's text inside the compose
 * file (configs with `content`, Compose 2.23.1 and newer). Asked once.
 */
function composeInlinesConfigs() {
  if (inlineConfigsOk !== null) return Promise.resolve(inlineConfigsOk);
  return new Promise((resolve) => {
    execFile('docker', ['compose', 'version', '--short'], { timeout: 10000 }, (err, stdout) => {
      const m = err ? null : /(\d+)\.(\d+)\.(\d+)/.exec(String(stdout));
      inlineConfigsOk = Boolean(m) && (Number(m[1]) > 2 || (Number(m[1]) === 2 && (Number(m[2]) > 23 || (Number(m[2]) === 23 && Number(m[3]) >= 1))));
      resolve(inlineConfigsOk);
    });
  });
}

/** Streams a docker compose command's output to the response, ending with "[exit N]". */
function streamCompose(res, args, cwd) {
  const info = dockerInfo();
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  res.write(`$ docker ${args.join(' ')}\n\n`);
  const child = spawn('docker', args, { cwd, env: { ...process.env, DOCKER_HOST: info.dockerHost } });
  child.stdout.on('data', (d) => res.write(d));
  child.stderr.on('data', (d) => res.write(d));
  child.on('error', (err) => {
    res.write(`\nCould not run the docker command: ${err.message}\n[exit 127]\n`);
    res.end();
  });
  child.on('close', (code) => {
    dropChecks();
    res.write(`\n[exit ${code}]\n`);
    res.end();
  });
}

async function requireDocker(res) {
  await getDocker();
  const info = dockerInfo();
  if (!info.connected) {
    res.status(503).json({ error: info.error });
    return false;
  }
  return true;
}

// Writes the local compose file and runs `docker compose up -d`, streaming the output.
app.post('/api/deploy', wrap(async (req, res) => {
  const { stack, services, pull, build, recreate } = req.body || {};
  if (!stack || !Array.isArray(stack.services) || !stack.name) {
    res.status(400).json({ error: 'Give the stack a name before deploying.' });
    return;
  }
  if (!NAME_OK.test(stack.name)) {
    res.status(400).json({ error: 'The stack name may only use lowercase letters, digits, dashes and underscores.' });
    return;
  }
  if (!(await requireDocker(res))) return;
  const dir = path.join(deployDir, stack.name);
  fs.mkdirSync(dir, { recursive: true });
  // Generated files (nginx.conf, mosquitto.conf, the Caddyfile) go inside the compose file
  // when this Compose can do that. Mounting them from Quay's folder only works when Quay
  // and the Docker Engine see the same disk, which is not the case when Quay runs in a
  // container: Docker then makes an empty folder on the host and the container fails to start.
  const inline = await composeInlinesConfigs();
  const generated = inline ? { inlineGenerated: true } : { generatedDir: dir };
  const built = buildCompose(stack, { mode: 'local', externalizeSecrets: false, registryImages: false, logRotation: false, ...generated });
  if (!inline && IN_DOCKER && built.extraFiles.length) {
    res.status(400).json({ error: 'The docker compose in this Quay container is older than 2.23.1 and cannot deliver generated configuration files. Rebuild the Quay image: docker compose up -d --build' });
    return;
  }
  const errors = built.issues.filter((i) => i.level === 'error');
  if (errors.length) {
    res.status(400).json({ error: errors.map((e) => `${e.service}: ${e.message}`).join('\n') });
    return;
  }
  const file = path.join(dir, 'docker-compose.yml');
  fs.writeFileSync(file, built.yaml);
  for (const extra of built.extraFiles) fs.writeFileSync(path.join(dir, extra.name), extra.text);
  const projectDir = stack.projectDir && fs.existsSync(stack.projectDir) ? stack.projectDir : dir;

  const only = Array.isArray(services) ? services.filter((s) => stack.services.some((x) => x.id === s)) : [];
  // Compose brings along what a chosen service waits for, but not the tasks that run after it.
  for (const id of [...only]) {
    const svc = stack.services.find((x) => x.id === id);
    for (const task of onceTasks(svc)) if (task.when === 'after') only.push(onceServiceName(stack, svc, task));
  }
  const args = ['compose', '-p', stack.name, '-f', file, '--project-directory', projectDir, 'up', '-d'];
  if (pull) args.push('--pull', 'always');
  if (build) args.push('--build');
  if (recreate) args.push('--force-recreate');
  args.push(...only);
  streamCompose(res, args, projectDir);
}));

// Stops and removes the stack's containers and network. Volumes go only when asked.
app.post('/api/down', wrap(async (req, res) => {
  const { name, volumes } = req.body || {};
  if (!name || !NAME_OK.test(name)) {
    res.status(400).json({ error: 'The stack needs a valid name.' });
    return;
  }
  if (!(await requireDocker(res))) return;
  const args = ['compose', '-p', name, 'down'];
  if (volumes) args.push('--volumes');
  streamCompose(res, args, dataDir);
}));

// A release for a server without internet: every image under one tag, the files and an installer.
app.post('/api/release', wrap(async (req, res) => {
  await prepareRelease(res, req.body, dataDir);
}));
app.get('/api/release/:id', sendRelease);

app.use('/api', (_req, res) => res.status(404).json({ error: 'Unknown API route.' }));

const dist = path.join(root, 'dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/.*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
} else {
  app.get('/', (_req, res) => res.type('text').send('The interface is not built yet. Run: npm run build'));
}

clearOldReleases(dataDir);
const server = http.createServer(app);
attachTerminal(server, (req) => refuseOrigin(req) || (auth.isAuthenticated(req) ? null : 'Sign in first.'));
startMetrics();

server.listen(PORT, HOST, () => {
  console.log(`Quay is running at http://localhost:${PORT}${auth.enabled ? ' (password login is on)' : ''}`);
});
