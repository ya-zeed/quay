// Pairs canvas services with real containers and turns container state into plain findings.

export function matchContainers(stack, containers = []) {
  const map = {};
  const used = new Set();
  const pick = (svc, test) => {
    if (map[svc.id]) return;
    const hit = containers.find((c) => !used.has(c.id) && test(c));
    if (hit) {
      map[svc.id] = hit;
      used.add(hit.id);
    }
  };
  const services = stack?.services || [];
  // Strict on purpose: a card must never take control of some other project's container
  // just because both happen to be called "postgres".
  for (const svc of services) if (svc.boundContainer) pick(svc, (c) => c.name === svc.boundContainer);
  for (const svc of services) if (svc.containerName) pick(svc, (c) => c.name === svc.containerName);
  for (const svc of services) pick(svc, (c) => c.service === svc.id && c.project === stack.name);
  for (const svc of services) pick(svc, (c) => !c.project && c.name === svc.id);
  return map;
}

// One of: running, healthy, starting, unhealthy, unresponsive, restarting, exited, failed,
// paused, created, missing. `probes` are Quay's own checks from outside the container.
export function statusOf(container, probes) {
  if (!container) return 'missing';
  const { state, health, exitCode } = container;
  if (state === 'running') {
    if (health === 'unhealthy') return 'unhealthy';
    if (health === 'starting') return 'starting';
    if (probes?.some((p) => p.ok === false)) {
      // Give a fresh container half a minute before calling a silent port a failure.
      const age = Date.now() - new Date(container.startedAt).getTime();
      return age < 30000 ? 'starting' : 'unresponsive';
    }
    if (health === 'healthy' || probes?.some((p) => p.ok)) return 'healthy';
    return 'running';
  }
  if (state === 'restarting') return 'restarting';
  if (state === 'exited' || state === 'dead') return exitCode === 0 ? 'exited' : 'failed';
  if (state === 'paused') return 'paused';
  return 'created';
}

export const STATUS_TEXT = {
  healthy: 'Healthy',
  running: 'Running',
  starting: 'Starting',
  unhealthy: 'Unhealthy',
  unresponsive: 'Not responding',
  restarting: 'Restart loop',
  exited: 'Stopped',
  failed: 'Crashed',
  paused: 'Paused',
  created: 'Created',
  missing: 'Not deployed',
};

export const STATUS_TONE = {
  healthy: 'ok',
  running: 'ok',
  starting: 'wait',
  unhealthy: 'bad',
  unresponsive: 'bad',
  restarting: 'bad',
  failed: 'bad',
  exited: 'off',
  paused: 'off',
  created: 'off',
  missing: 'off',
};

export const isUp = (status) => ['healthy', 'running', 'starting', 'unhealthy', 'unresponsive'].includes(status);

export const PROBE_LABEL = { http: 'HTTP', https: 'HTTPS', tcp: 'TCP', tls: 'TLS' };
export const probeName = (p) => `${PROBE_LABEL[p.type] || p.type} ${p.host || ''}:${p.port}${p.path && (p.type === 'http' || p.type === 'https') ? p.path : ''}`;

/** "in 9 hours", "in 12 days", or "3 days ago" for a certificate's expiry. */
export function certTimeLeft(cert) {
  const hours = cert.hoursLeft ?? cert.daysLeft * 24;
  if (hours < 0) return Math.abs(hours) < 48 ? `${Math.abs(hours)} hour${Math.abs(hours) === 1 ? '' : 's'} ago` : `${Math.abs(cert.daysLeft)} days ago`;
  return hours < 48 ? `in ${hours} hour${hours === 1 ? '' : 's'}` : `in ${cert.daysLeft} days`;
}

/** 'error', 'warn' or null for one certificate. */
export function certLevel(cert) {
  const hours = cert.hoursLeft ?? cert.daysLeft * 24;
  if (hours < 0) return 'error';
  const lifetime = cert.lifetimeDays ?? 365;
  if (lifetime <= 60) {
    // Short-lived certificates (step-ca, Caddy) renew on their own well before the end.
    // Only speak up when one is nearly out of time, which means renewal has stopped working.
    return hours / 24 < lifetime * 0.1 ? 'warn' : null;
  }
  if (cert.daysLeft <= 7) return 'error';
  if (cert.daysLeft <= 30) return 'warn';
  return null;
}

/** Certificate findings for one probe result: [{ level, message }]. */
export function certFindings(result) {
  const out = [];
  for (const cert of result?.certs || []) {
    const level = certLevel(cert);
    if (!level) continue;
    const who = cert.role === 'leaf' ? `The certificate on port ${result.port}` : `The ${cert.role} certificate "${cert.name}" behind port ${result.port}`;
    const hours = cert.hoursLeft ?? cert.daysLeft * 24;
    if (hours < 0) out.push({ level, message: `${who} expired ${certTimeLeft(cert)}.` });
    else if ((cert.lifetimeDays ?? 365) <= 60) out.push({ level, message: `${who} expires ${certTimeLeft(cert)} and has not been renewed. Short-lived certificates normally renew on their own.` });
    else out.push({ level, message: `${who} expires ${certTimeLeft(cert)}.` });
  }
  return out;
}

/** Findings about the live stack, worst first. `checks` is { probes: {id: [...]}, drift: {id: [...]} }. */
const NODE_KINDS = new Set(['nestjs', 'node']);

/** The ports a service is known to listen on: its container ports and its PORT variable. */
function listeningPorts(svc) {
  const ports = new Set((svc.ports || []).map((p) => String(p.container)).filter(Boolean));
  const fromEnv = (svc.env || []).find((e) => e.key === 'PORT' && /^\d+$/.test(String(e.value || '').trim()));
  if (fromEnv) ports.add(String(fromEnv.value).trim());
  return ports;
}

/**
 * Says when a health check calls a port the service does not listen on, the commonest
 * reason a service that started fine stays on "Starting". Returns a sentence, or ''.
 */
export function healthCheckMismatch(svc) {
  const h = svc.healthcheck;
  if (!h || h.disable || !h.test) return '';
  const text = Array.isArray(h.test) ? h.test.join(' ') : String(h.test);
  const called = [...text.matchAll(/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):(\d{2,5})/g)].map((m) => m[1]);
  const known = listeningPorts(svc);
  if (!called.length || !known.size) return '';
  const wrong = called.find((p) => !known.has(p));
  if (!wrong) return '';
  return `The health check calls port ${wrong}, but this service's port${known.size === 1 ? ' is' : 's are'} ${[...known].join(', ')}. Change the port in the health check command, under Settings.`;
}

/** A health check command for a service, written for what its image is likely to contain. */
export function healthCommand(svc, type) {
  const fromEnv = (svc.env || []).find((e) => e.key === 'PORT' && /^\d+$/.test(String(e.value || '').trim()));
  const port = String((svc.ports || []).find((p) => p.container)?.container || fromEnv?.value || 3000).trim();
  if (NODE_KINDS.has(svc.kind)) {
    // Node images always have node, and may have neither wget nor curl.
    if (type === 'port') return `node -e "require('net').connect(${port},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"`;
    const lib = type === 'https' ? 'https' : 'http';
    const tls = type === 'https' ? ',rejectUnauthorized:false' : '';
    // Any answer below 500 counts: a 404 at the root still proves the server is up.
    return `node -e "require('${lib}').get({host:'127.0.0.1',port:${port},path:'/'${tls}},r=>process.exit(r.statusCode<500?0:1)).on('error',()=>process.exit(1))"`;
  }
  if (type === 'port') return `nc -z 127.0.0.1 ${port} || exit 1`;
  if (type === 'https') return `wget --no-check-certificate -qO- https://127.0.0.1:${port}/ >/dev/null || exit 1`;
  return `wget -qO- http://127.0.0.1:${port}/ >/dev/null || exit 1`;
}

export function findProblems(stack, matched, checks = {}) {
  const out = [];
  const add = (level, service, message) => out.push({ level, service, message });
  const statusFor = (id) => statusOf(matched[id], checks.probes?.[id]);
  for (const svc of stack?.services || []) {
    const c = matched[svc.id];
    const probes = checks.probes?.[svc.id] || [];
    const status = statusFor(svc.id);
    if (status === 'failed') add('error', svc.id, c.oomKilled ? 'Killed for running out of memory.' : `Crashed with exit code ${c.exitCode}${c.error ? `: ${c.error}` : ''}.`);
    if (status === 'restarting') add('error', svc.id, `Keeps restarting (${c.restartCount} restarts). Check the logs for the startup error.`);
    if (status === 'unhealthy') add('error', svc.id, `Health check is failing${c.healthOutput ? `: ${c.healthOutput}` : '.'}`);
    // A service whose check has already failed is not simply slow: say what the check answered.
    if (status === 'starting' && c.health === 'starting' && c.healthOutput) {
      add('warn', svc.id, `Still marked as starting because its health check has not passed yet${c.healthFailing > 1 ? ` (${c.healthFailing} tries)` : ''}: ${c.healthOutput}`);
    }
    if (c && (status === 'starting' || status === 'unhealthy')) {
      const mismatch = healthCheckMismatch(svc);
      if (mismatch) add('warn', svc.id, mismatch);
    }
    if (status === 'unresponsive') {
      for (const p of probes.filter((x) => x.ok === false)) add('error', svc.id, `The container is running but ${probeName(p)} does not answer: ${p.detail}.`);
    }
    if (c && isUp(status)) {
      for (const p of probes) for (const f of certFindings(p)) add(f.level, svc.id, f.message);
    }
    if (c && isUp(status) && c.restartCount >= 3) add('warn', svc.id, `Has restarted ${c.restartCount} times since it was created.`);
    if (c && c.memLimit && c.mem && c.mem / c.memLimit > 0.9) add('warn', svc.id, `Using ${Math.round((c.mem / c.memLimit) * 100)}% of its memory limit.`);
    if (c && isUp(status)) {
      for (const d of svc.dependsOn) {
        const depStatus = statusFor(d.service);
        if (!isUp(depStatus)) add('warn', svc.id, `Depends on ${d.service}, which is ${STATUS_TEXT[depStatus].toLowerCase()}.`);
      }
    }
    const drift = checks.drift?.[svc.id] || [];
    if (c && drift.length) add('warn', svc.id, `Settings changed since this container was created (${drift.map((d) => d.field).join(', ')}). Redeploy to apply them.`);
  }
  const order = { error: 0, warn: 1 };
  return out.sort((a, b) => order[a.level] - order[b.level]);
}

/** Host ports a service wants that another running container already holds. */
export function findPortConflicts(stack, containers = [], matched = {}) {
  const out = [];
  for (const svc of stack?.services || []) {
    for (const p of svc.ports) {
      if (p.access === 'internal' || p.host === '' || p.host == null) continue;
      const protocol = p.protocol || 'tcp';
      const holder = containers.find(
        (c) =>
          c.state === 'running' &&
          c.id !== matched[svc.id]?.id &&
          (c.ports || []).some((cp) => String(cp.host) === String(p.host) && (cp.protocol || 'tcp') === protocol),
      );
      if (holder) out.push({ service: svc.id, port: String(p.host), container: holder.name });
    }
  }
  return out;
}

const EVENT_TEXT = {
  create: () => 'Container created',
  start: () => 'Started',
  restart: () => 'Restarted',
  destroy: () => 'Container removed',
  pause: () => 'Paused',
  unpause: () => 'Resumed',
  oom: () => 'Ran out of memory',
  die: (e) => (e.exitCode === 0 ? 'Stopped' : `Exited with code ${e.exitCode ?? '?'}`),
  health_status: (e) => (e.detail === 'healthy' ? 'Health check passed' : e.detail === 'unhealthy' ? 'Health check started failing' : `Health: ${e.detail}`),
};

const EVENT_TONE = {
  start: 'ok',
  restart: 'wait',
  oom: 'bad',
  die: (e) => (e.exitCode === 0 ? 'off' : 'bad'),
  health_status: (e) => (e.detail === 'healthy' ? 'ok' : e.detail === 'unhealthy' ? 'bad' : 'wait'),
};

/** Docker events for the stack's services, newest first, in plain words. */
export function activityFor(stack, matched, events = [], serviceId = null) {
  const byContainer = new Map(Object.entries(matched).map(([id, c]) => [c.id, id]));
  const ids = new Set((stack?.services || []).map((s) => s.id));
  const out = [];
  for (const e of events) {
    let service = byContainer.get(e.containerId);
    if (!service && e.project === stack?.name && ids.has(e.service)) service = e.service;
    if (!service || (serviceId && service !== serviceId)) continue;
    const tone = EVENT_TONE[e.action];
    out.push({
      at: e.at,
      service,
      text: (EVENT_TEXT[e.action] || (() => e.action))(e),
      tone: typeof tone === 'function' ? tone(e) : tone || 'off',
    });
  }
  return out.reverse();
}
