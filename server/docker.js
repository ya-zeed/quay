// Talks to the Docker Engine over its local socket (or named pipe on Windows).
import Docker from 'dockerode';
import fs from 'node:fs';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import { composeServiceToModel, looksSecret, shellJoin } from '../shared/compose.js';
import { isSimulator } from '../shared/simulators.js';
import { detectKind, uniqueId } from '../shared/templates.js';

let client = null;
let info = { connected: false, socket: null, dockerHost: null, version: null, error: 'Not checked yet' };
let lastAttempt = 0;

// Where the Docker Engine may be listening: a unix socket on macOS and Linux, a named pipe
// on Windows, or whatever DOCKER_HOST points at.
function endpoints() {
  const home = os.homedir();
  const list = [];
  const host = process.env.DOCKER_HOST;
  if (host?.startsWith('unix://')) list.push({ socketPath: host.slice('unix://'.length), dockerHost: host, file: true });
  else if (host?.startsWith('npipe://')) list.push({ socketPath: host.slice('npipe://'.length), dockerHost: host });
  else if (host?.startsWith('tcp://')) {
    try {
      const url = new URL(host.replace('tcp://', 'http://'));
      list.push({ host: url.hostname, port: Number(url.port) || 2375, dockerHost: host });
    } catch {
      /* ignore a malformed DOCKER_HOST */
    }
  }
  if (process.platform === 'win32') {
    for (const pipe of ['//./pipe/docker_engine', '//./pipe/dockerDesktopLinuxEngine']) {
      list.push({ socketPath: pipe, dockerHost: `npipe://${pipe}` });
    }
  } else {
    for (const socketPath of [
      '/var/run/docker.sock',
      `${home}/.docker/run/docker.sock`,
      `${home}/.colima/default/docker.sock`,
      `${home}/.orbstack/run/docker.sock`,
      `${home}/.rd/docker.sock`,
      `${home}/.docker/desktop/docker.sock`,
    ]) {
      list.push({ socketPath, dockerHost: `unix://${socketPath}`, file: true });
    }
  }
  const seen = new Set();
  return list.filter((e) => !seen.has(e.dockerHost) && seen.add(e.dockerHost));
}

async function tryConnect() {
  lastAttempt = Date.now();
  let found = false;
  for (const { dockerHost, file, ...target } of endpoints()) {
    if (file && !fs.existsSync(target.socketPath)) continue;
    if (file) found = true;
    try {
      const probe = new Docker({ ...target, timeout: 2500 });
      const version = await probe.version();
      // Docker Desktop's API proxy takes about three seconds to list containers for clients
      // that do not identify themselves like the Docker CLI, so send the same User-Agent.
      client = new Docker({ ...target, headers: { 'User-Agent': `Docker-Client/${version.Version} (quay)` } });
      info = { connected: true, socket: target.socketPath || `${target.host}:${target.port}`, dockerHost, version: version.Version, error: null };
      watchEvents(client);
      return;
    } catch {
      /* try the next endpoint */
    }
  }
  client = null;
  info = {
    connected: false,
    socket: null,
    dockerHost: null,
    version: null,
    error: found || process.platform === 'win32'
      ? 'Docker is not answering. Start Docker Desktop (or the Docker service) and this page connects on its own.'
      : 'No Docker socket found on this machine. Install and start Docker, or set DOCKER_HOST.',
  };
}

export async function getDocker() {
  if (!client && Date.now() - lastAttempt > 3000) await tryConnect();
  return client;
}

export const dockerInfo = () => info;

function markDisconnected(err) {
  if (['ECONNREFUSED', 'ENOENT', 'ECONNRESET', 'EPIPE'].includes(err?.code)) {
    client = null;
    eventStream?.destroy();
    eventStream = null;
    info = { connected: false, socket: null, dockerHost: null, version: null, error: 'Lost the connection to Docker. Reconnecting when the engine is back.' };
  }
}

// ---- events -------------------------------------------------------------------------------
// Docker reports every container start, exit and health change. Quay keeps the recent ones
// as an activity log and uses each one as a cue to refresh the canvas straight away.

const KEPT_ACTIONS = new Set(['create', 'start', 'die', 'oom', 'restart', 'destroy', 'pause', 'unpause', 'health_status']);
const activity = [];
const changeListeners = new Set();
let eventStream = null;

function recordEvent(e) {
  const raw = String(e.Action || e.status || '');
  const [action, detail = ''] = raw.split(':').map((part) => part.trim());
  if (!KEPT_ACTIONS.has(action)) return;
  const attrs = e.Actor?.Attributes || {};
  activity.push({
    at: e.timeNano ? Math.round(e.timeNano / 1e6) : (e.time || 0) * 1000,
    action,
    detail,
    containerId: e.Actor?.ID || e.id || '',
    name: attrs.name || '',
    project: attrs['com.docker.compose.project'] || '',
    service: attrs['com.docker.compose.service'] || '',
    exitCode: attrs.exitCode != null ? Number(attrs.exitCode) : null,
  });
  if (activity.length > 400) activity.splice(0, activity.length - 400);
  cache = { at: 0, value: null };
  for (const fn of changeListeners) fn();
}

let startingWatch = false;

async function watchEvents(docker) {
  // One stream at a time: two would record every event twice.
  if (eventStream || startingWatch) return;
  startingWatch = true;
  activity.length = 0;
  try {
    const since = Math.floor(Date.now() / 1000) - 3600;
    const stream = await docker.getEvents({ since, filters: JSON.stringify({ type: ['container'] }) });
    eventStream = stream;
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          recordEvent(JSON.parse(line));
        } catch {
          /* skip a malformed event */
        }
      }
    });
    const done = () => {
      if (eventStream === stream) eventStream = null;
    };
    stream.on('end', done);
    stream.on('close', done);
    stream.on('error', done);
  } catch {
    eventStream = null;
  } finally {
    startingWatch = false;
  }
}

/** Calls `fn` whenever a container changes state. Returns a function that unsubscribes. */
export function onDockerChange(fn) {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

// ---- live state ---------------------------------------------------------------------------

const prevCpu = new Map();
let cache = { at: 0, value: null };

function cpuPercent(id, stats) {
  const total = stats.cpu_stats?.cpu_usage?.total_usage;
  const system = stats.cpu_stats?.system_cpu_usage;
  const cpus = stats.cpu_stats?.online_cpus || stats.cpu_stats?.cpu_usage?.percpu_usage?.length || 1;
  if (total == null || system == null) return null;
  const prev = prevCpu.get(id);
  prevCpu.set(id, { total, system });
  if (!prev || system <= prev.system) return null;
  return Math.max(0, ((total - prev.total) / (system - prev.system)) * cpus * 100);
}

function memoryUsed(stats) {
  const m = stats.memory_stats;
  if (!m?.usage) return null;
  const inactive = m.stats?.inactive_file ?? m.stats?.total_inactive_file ?? m.stats?.cache ?? 0;
  return Math.max(0, m.usage - inactive);
}

function portsFromInspect(inspect) {
  const out = [];
  const bindings = inspect.HostConfig?.PortBindings || {};
  const exposed = { ...(inspect.Config?.ExposedPorts || {}), ...bindings };
  for (const key of Object.keys(exposed)) {
    const [container, protocol = 'tcp'] = key.split('/');
    const binds = bindings[key];
    if (binds?.length) {
      for (const b of binds) out.push({ host: b.HostPort || '', container, protocol, hostIp: b.HostIp && b.HostIp !== '0.0.0.0' ? b.HostIp : '' });
    } else out.push({ host: '', container, protocol, hostIp: '' });
  }
  return out;
}

async function describe(docker, summary) {
  const container = docker.getContainer(summary.Id);
  const inspect = await container.inspect();
  const labels = inspect.Config?.Labels || {};
  const state = inspect.State || {};
  const healthLog = state.Health?.Log || [];
  const lastHealth = healthLog[healthLog.length - 1];
  const out = {
    id: inspect.Id,
    name: inspect.Name.replace(/^\//, ''),
    image: inspect.Config?.Image || summary.Image,
    state: state.Status,
    health: state.Health?.Status || null,
    healthOutput: lastHealth && lastHealth.ExitCode !== 0 ? String(lastHealth.Output || '').trim().split('\n').pop().slice(0, 200) : '',
    healthFailing: state.Health?.FailingStreak || 0,
    exitCode: state.ExitCode ?? null,
    oomKilled: Boolean(state.OOMKilled),
    error: state.Error || '',
    restartCount: inspect.RestartCount || 0,
    startedAt: state.StartedAt,
    finishedAt: state.FinishedAt,
    ports: portsFromInspect(inspect),
    project: labels['com.docker.compose.project'] || '',
    service: labels['com.docker.compose.service'] || '',
    workingDir: labels['com.docker.compose.project.working_dir'] || '',
    cpu: null,
    mem: null,
    memLimit: null,
  };
  if (state.Running) {
    try {
      const stats = await container.stats({ stream: false, 'one-shot': true });
      out.cpu = cpuPercent(inspect.Id, stats);
      out.mem = memoryUsed(stats);
      const limit = stats.memory_stats?.limit;
      out.memLimit = inspect.HostConfig?.Memory ? limit : null;
      out.memTotal = limit || null;
      const nets = Object.values(stats.networks || {});
      out.rx = nets.length ? nets.reduce((sum, n) => sum + (n.rx_bytes || 0), 0) : null;
      out.tx = nets.length ? nets.reduce((sum, n) => sum + (n.tx_bytes || 0), 0) : null;
    } catch {
      /* stats are optional */
    }
  }
  return out;
}

export async function getRuntime() {
  if (cache.value && Date.now() - cache.at < 1500) return cache.value;
  const docker = await getDocker();
  if (!docker) return { docker: info, containers: [], events: [] };
  try {
    if (!eventStream) watchEvents(docker);
    const list = await docker.listContainers({ all: true });
    const containers = (await Promise.all(list.map((s) => describe(docker, s).catch(() => null)))).filter(Boolean);
    const alive = new Set(containers.map((c) => c.id));
    for (const id of prevCpu.keys()) if (!alive.has(id)) prevCpu.delete(id);
    cache = { at: Date.now(), value: { docker: info, containers, events: activity.slice(-250) } };
    return cache.value;
  } catch (err) {
    markDisconnected(err);
    return { docker: { ...info, error: info.error || err.message }, containers: [], events: [] };
  }
}

export async function inspectContainer(id) {
  const docker = await getDocker();
  if (!docker) throw new Error(info.error);
  return docker.getContainer(id).inspect();
}

/** The settings a container was actually created with, in the shape shared/drift.js compares. */
export function actualConfig(inspect) {
  const cfg = inspect.Config || {};
  const env = {};
  for (const line of cfg.Env || []) {
    const i = line.indexOf('=');
    env[i === -1 ? line : line.slice(0, i)] = i === -1 ? '' : line.slice(i + 1);
  }
  return {
    image: cfg.Image || '',
    env,
    cmd: cfg.Cmd || [],
    restart: inspect.HostConfig?.RestartPolicy?.Name || 'no',
    ports: portsFromInspect(inspect),
    mounts: (inspect.Mounts || []).map((m) => m.Destination),
    healthTest: cfg.Healthcheck?.Test || null,
    configMark: cfg.Labels?.['quay.config'] || '',
    simulated: cfg.Labels?.['quay.simulator'] || '',
  };
}

/** Where Quay can reach a container port: its published host port, or the container's own address. */
export function probeTarget(inspect, containerPort, inDocker) {
  const bindings = inspect.NetworkSettings?.Ports?.[`${containerPort}/tcp`];
  if (bindings?.length) {
    const b = bindings.find((x) => !String(x.HostIp).includes(':')) || bindings[0];
    const ip = b.HostIp;
    const host = inDocker ? 'host.docker.internal' : !ip || ip === '0.0.0.0' || ip === '::' ? '127.0.0.1' : ip;
    return { host, port: Number(b.HostPort), via: 'published' };
  }
  const address = Object.values(inspect.NetworkSettings?.Networks || {}).map((n) => n.IPAddress).find(Boolean);
  return address ? { host: address, port: Number(containerPort), via: 'direct' } : null;
}

export async function removeContainer(id) {
  const docker = await getDocker();
  if (!docker) throw new Error(info.error);
  await docker.getContainer(id).remove({ force: true });
  cache = { at: 0, value: null };
}

export async function containerAction(id, action) {
  const docker = await getDocker();
  if (!docker) throw new Error(info.error);
  const container = docker.getContainer(id);
  if (action === 'start') await container.start();
  else if (action === 'stop') await container.stop({ t: 10 });
  else if (action === 'restart') await container.restart({ t: 10 });
  else throw new Error(`Unknown action: ${action}`);
  cache = { at: 0, value: null };
}

// ---- logs ---------------------------------------------------------------------------------

/** Streams log lines to `onLine({ stream, text })`. Returns a function that stops the stream. */
export async function followLogs(id, tail, onLine, onEnd) {
  const docker = await getDocker();
  if (!docker) throw new Error(info.error);
  const container = docker.getContainer(id);
  const inspect = await container.inspect();
  const raw = await container.logs({ follow: true, stdout: true, stderr: true, tail, timestamps: true });

  const lineSplitter = (stream) => {
    let buffer = '';
    return (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const text of lines) onLine({ stream, text: text.replace(/\r$/, '') });
    };
  };

  if (inspect.Config?.Tty) {
    raw.on('data', lineSplitter('stdout'));
  } else {
    const out = new PassThrough();
    const err = new PassThrough();
    out.on('data', lineSplitter('stdout'));
    err.on('data', lineSplitter('stderr'));
    docker.modem.demuxStream(raw, out, err);
  }
  raw.on('end', () => onEnd?.());
  raw.on('error', () => onEnd?.());
  return () => raw.destroy();
}

// ---- import from running containers -------------------------------------------------------

const escapeDollar = (s) => String(s).replace(/\$/g, '$$$$');

async function containerToService(docker, summary, taken) {
  const inspect = await docker.getContainer(summary.Id).inspect();
  let imageConfig = {};
  try {
    imageConfig = (await docker.getImage(inspect.Image).inspect()).Config || {};
  } catch {
    /* image may have been removed */
  }
  const cfg = inspect.Config || {};
  const host = inspect.HostConfig || {};
  const labels = cfg.Labels || {};
  const name = inspect.Name.replace(/^\//, '');
  const id = uniqueId(labels['com.docker.compose.service'] || name, taken);
  taken.push(id);

  const def = { image: cfg.Image };
  const imageEnv = new Set(imageConfig.Env || []);
  const environment = {};
  for (const line of cfg.Env || []) {
    if (imageEnv.has(line)) continue;
    const i = line.indexOf('=');
    environment[i === -1 ? line : line.slice(0, i)] = i === -1 ? '' : escapeDollar(line.slice(i + 1));
  }
  if (Object.keys(environment).length) def.environment = environment;

  const sameList = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);
  if (cfg.Cmd && !sameList(cfg.Cmd, imageConfig.Cmd)) def.command = shellJoin(cfg.Cmd.map(escapeDollar));
  if (cfg.Entrypoint && !sameList(cfg.Entrypoint, imageConfig.Entrypoint)) def.entrypoint = cfg.Entrypoint;
  if (host.RestartPolicy?.Name && host.RestartPolicy.Name !== 'no') def.restart = host.RestartPolicy.Name;

  def.ports = portsFromInspect(inspect)
    .filter((p) => p.host)
    .map((p) => `${p.hostIp ? `${p.hostIp}:` : ''}${p.host}:${p.container}${p.protocol !== 'tcp' ? `/${p.protocol}` : ''}`);
  if (!def.ports.length) delete def.ports;

  const volumes = [];
  for (const m of inspect.Mounts || []) {
    if (m.Type === 'volume') {
      if (/^[0-9a-f]{64}$/.test(m.Name || '')) continue; // anonymous volume declared by the image
      const volName = labels['com.docker.compose.project'] ? m.Name.replace(`${labels['com.docker.compose.project']}_`, '') : m.Name;
      volumes.push(`${volName}:${m.Destination}${m.RW === false ? ':ro' : ''}`);
    } else if (m.Type === 'bind') {
      volumes.push(`${m.Source}:${m.Destination}${m.RW === false ? ':ro' : ''}`);
    }
  }
  if (volumes.length) def.volumes = volumes;

  const h = cfg.Healthcheck;
  if (h?.Test?.length && !sameList(h.Test, imageConfig.Healthcheck?.Test)) {
    const ns = (n) => (n ? `${Math.round(n / 1e9)}s` : undefined);
    def.healthcheck = { test: h.Test.map((t, i) => (i === 0 ? t : escapeDollar(t))), interval: ns(h.Interval), timeout: ns(h.Timeout), retries: h.Retries || undefined, start_period: ns(h.StartPeriod) };
  }

  const dependsLabel = labels['com.docker.compose.depends_on'];
  if (dependsLabel) {
    def.depends_on = {};
    for (const part of dependsLabel.split(',')) {
      const [svc, condition] = part.split(':');
      if (svc) def.depends_on[svc] = { condition: condition || 'service_started' };
    }
  }
  if (host.Memory) def.deploy = { resources: { limits: { memory: `${Math.round(host.Memory / 1048576)}M` } } };
  if (host.NanoCpus) {
    def.deploy = def.deploy || { resources: { limits: {} } };
    def.deploy.resources.limits.cpus = String(host.NanoCpus / 1e9);
  }

  const service = composeServiceToModel(id, def);
  if (!isSimulator(service)) service.kind = detectKind(cfg.Image, name);
  service.env.forEach((e) => {
    e.secret = looksSecret(e.key, e.value);
  });
  // Keep the name when it was chosen by hand (not compose's own project-service-1 pattern).
  const composeName = new RegExp(`^${labels['com.docker.compose.project'] || ''}[-_]${labels['com.docker.compose.service'] || ''}[-_]\\d+$`);
  if (!labels['com.docker.compose.service'] || !composeName.test(name)) service.containerName = name;
  // Remember which container this card was read from, so the card follows that container.
  service.boundContainer = name;
  return {
    containerId: inspect.Id,
    containerName: name,
    state: inspect.State?.Status,
    project: labels['com.docker.compose.project'] || '',
    workingDir: labels['com.docker.compose.project.working_dir'] || '',
    service,
  };
}

export async function importFromDocker() {
  const docker = await getDocker();
  if (!docker) throw new Error(info.error);
  const list = await docker.listContainers({ all: true });
  const takenByProject = new Map();
  const results = await Promise.all(
    list.map((summary) => {
      const project = summary.Labels?.['com.docker.compose.project'] || '';
      if (!takenByProject.has(project)) takenByProject.set(project, []);
      // Containers that vanish mid-import are skipped.
      return containerToService(docker, summary, takenByProject.get(project)).catch(() => null);
    }),
  );
  const out = results.filter(Boolean);
  return out;
}

/** Every tagged image on this machine, with what each one declares and which containers use it. */
export async function listImages() {
  const docker = await getDocker();
  if (!docker) throw new Error(info.error);
  const [images, containers] = await Promise.all([docker.listImages(), docker.listContainers({ all: true })]);
  const usedBy = new Map();
  for (const c of containers) {
    if (!usedBy.has(c.ImageID)) usedBy.set(c.ImageID, []);
    usedBy.get(c.ImageID).push((c.Names?.[0] || '').replace(/^\//, ''));
  }
  const tagged = images.filter((img) => (img.RepoTags || []).some((t) => t && t !== '<none>:<none>'));
  const out = await Promise.all(
    tagged.map(async (img) => {
      let cfg = {};
      try {
        cfg = (await docker.getImage(img.Id).inspect()).Config || {};
      } catch {
        /* an image removed mid-listing still shows, without its details */
      }
      const exposedPorts = Object.keys(cfg.ExposedPorts || {})
        .map((key) => {
          const [port, protocol] = key.split('/');
          return { port: Number(port), protocol: protocol || 'tcp' };
        })
        .filter((e) => Number.isInteger(e.port))
        .sort((a, b) => a.port - b.port);
      return {
        id: img.Id,
        tags: img.RepoTags.filter((t) => t && t !== '<none>:<none>').sort(),
        size: img.Size,
        created: img.Created * 1000,
        usedBy: usedBy.get(img.Id) || [],
        exposedPorts,
        volumes: Object.keys(cfg.Volumes || {}).sort(),
      };
    }),
  );
  out.sort((a, b) => a.tags[0].localeCompare(b.tags[0]));
  return { images: out, untagged: images.length - tagged.length };
}
