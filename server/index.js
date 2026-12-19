// Quay server: serves the canvas and exposes the local Docker Engine to it.
// It listens on 127.0.0.1 only, because anyone who can reach it can control Docker.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildCompose } from '../shared/compose.js';
import { starterStack } from '../shared/templates.js';
import { containerAction, dockerInfo, followLogs, getDocker, getRuntime, importFromDocker } from './docker.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.QUAY_DATA_DIR || path.join(root, 'data');
const stackFile = path.join(dataDir, 'stack.json');
const deployDir = path.join(dataDir, 'deploy');
const PORT = Number(process.env.PORT || 4477);
const HOST = '127.0.0.1';

fs.mkdirSync(dataDir, { recursive: true });

function readStack() {
  try {
    return JSON.parse(fs.readFileSync(stackFile, 'utf8'));
  } catch {
    return null;
  }
}

function writeStack(stack) {
  const tmp = `${stackFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(stack, null, 2));
  fs.renameSync(tmp, stackFile);
}

const app = express();
app.disable('x-powered-by');

// Only this machine's browser may talk to the API (blocks other sites and DNS rebinding).
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
app.use('/api', (req, res, next) => {
  const host = req.headers.host || '';
  const origin = req.headers.origin;
  let originHost = null;
  if (origin) {
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = 'invalid';
    }
  }
  if (!LOCAL.test(host) || (originHost && !LOCAL.test(originHost))) {
    res.status(403).json({ error: 'This API only answers requests from this machine.' });
    return;
  }
  next();
});
app.use(express.json({ limit: '4mb' }));

const wrap = (fn) => (req, res) => {
  Promise.resolve(fn(req, res)).catch((err) => {
    if (!res.headersSent) res.status(err.statusCode && err.statusCode < 600 ? err.statusCode : 500).json({ error: err.json?.message || err.message || String(err) });
  });
};

app.get('/api/stack', wrap(async (_req, res) => {
  const saved = readStack();
  res.json({ stack: saved || starterStack(), isStarter: !saved });
}));

app.put('/api/stack', wrap(async (req, res) => {
  const stack = req.body;
  if (!stack || !Array.isArray(stack.services)) {
    res.status(400).json({ error: 'A stack needs a list of services.' });
    return;
  }
  writeStack(stack);
  res.json({ ok: true });
}));

app.get('/api/runtime', wrap(async (_req, res) => {
  res.json(await getRuntime());
}));

app.post('/api/containers/:id/:action', wrap(async (req, res) => {
  await containerAction(req.params.id, req.params.action);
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

// Writes the local compose file and runs `docker compose up -d`, streaming the output.
app.post('/api/deploy', wrap(async (req, res) => {
  const { stack, services } = req.body || {};
  if (!stack || !Array.isArray(stack.services) || !stack.name) {
    res.status(400).json({ error: 'Give the stack a name before deploying.' });
    return;
  }
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(stack.name)) {
    res.status(400).json({ error: 'The stack name may only use lowercase letters, digits, dashes and underscores.' });
    return;
  }
  await getDocker();
  const info = dockerInfo();
  if (!info.connected) {
    res.status(503).json({ error: info.error });
    return;
  }
  const built = buildCompose(stack, { mode: 'local', externalizeSecrets: false, registryImages: false, logRotation: false });
  const errors = built.issues.filter((i) => i.level === 'error');
  if (errors.length) {
    res.status(400).json({ error: errors.map((e) => `${e.service}: ${e.message}`).join('\n') });
    return;
  }
  const dir = path.join(deployDir, stack.name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'docker-compose.yml');
  fs.writeFileSync(file, built.yaml);
  const projectDir = stack.projectDir && fs.existsSync(stack.projectDir) ? stack.projectDir : dir;

  const only = Array.isArray(services) ? services.filter((s) => stack.services.some((x) => x.id === s)) : [];
  const args = ['compose', '-p', stack.name, '-f', file, '--project-directory', projectDir, 'up', '-d', ...only];
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  res.write(`$ docker ${args.join(' ')}\n\n`);
  const child = spawn('docker', args, { cwd: projectDir, env: { ...process.env, DOCKER_HOST: info.dockerHost } });
  child.stdout.on('data', (d) => res.write(d));
  child.stderr.on('data', (d) => res.write(d));
  child.on('error', (err) => {
    res.write(`\nCould not run the docker command: ${err.message}\n[exit 127]\n`);
    res.end();
  });
  child.on('close', (code) => {
    res.write(`\n[exit ${code}]\n`);
    res.end();
  });
}));

app.use('/api', (_req, res) => res.status(404).json({ error: 'Unknown API route.' }));

const dist = path.join(root, 'dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/.*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
} else {
  app.get('/', (_req, res) => res.type('text').send('The interface is not built yet. Run: npm run build'));
}

app.listen(PORT, HOST, () => {
  console.log(`Quay is running at http://localhost:${PORT}`);
});
