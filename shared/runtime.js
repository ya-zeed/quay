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

// One of: running, healthy, starting, unhealthy, restarting, exited, failed, paused, created, missing
export function statusOf(container) {
  if (!container) return 'missing';
  const { state, health, exitCode } = container;
  if (state === 'running') {
    if (health === 'healthy') return 'healthy';
    if (health === 'unhealthy') return 'unhealthy';
    if (health === 'starting') return 'starting';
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
  restarting: 'bad',
  failed: 'bad',
  exited: 'off',
  paused: 'off',
  created: 'off',
  missing: 'off',
};

export const isUp = (status) => status === 'healthy' || status === 'running' || status === 'starting' || status === 'unhealthy';

/** Findings about the live stack, worst first. */
export function findProblems(stack, matched) {
  const out = [];
  const add = (level, service, message) => out.push({ level, service, message });
  for (const svc of stack?.services || []) {
    const c = matched[svc.id];
    const status = statusOf(c);
    if (status === 'failed') add('error', svc.id, c.oomKilled ? 'Killed for running out of memory.' : `Crashed with exit code ${c.exitCode}${c.error ? `: ${c.error}` : ''}.`);
    if (status === 'restarting') add('error', svc.id, `Keeps restarting (${c.restartCount} restarts). Check the logs for the startup error.`);
    if (status === 'unhealthy') add('error', svc.id, `Health check is failing${c.healthOutput ? `: ${c.healthOutput}` : '.'}`);
    if (c && isUp(status) && c.restartCount >= 3) add('warn', svc.id, `Has restarted ${c.restartCount} times since it was created.`);
    if (c && c.memLimit && c.mem && c.mem / c.memLimit > 0.9) add('warn', svc.id, `Using ${Math.round((c.mem / c.memLimit) * 100)}% of its memory limit.`);
    if (c && isUp(status)) {
      for (const d of svc.dependsOn) {
        const depStatus = statusOf(matched[d.service]);
        if (!isUp(depStatus)) add('warn', svc.id, `Depends on ${d.service}, which is ${STATUS_TEXT[depStatus].toLowerCase()}.`);
      }
    }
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
