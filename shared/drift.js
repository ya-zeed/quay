// Compares what the canvas says a service should be with the container that is running.

/** Splits a command line the way a shell (and Docker Compose) would. */
export function shellSplit(input) {
  const out = [];
  let cur = '';
  let quote = null;
  let started = false;
  const s = String(input);
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) cur += s[(i += 1)];
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === '\\' && i + 1 < s.length) {
      cur += s[(i += 1)];
      started = true;
    } else if (/\s/.test(ch)) {
      if (cur !== '' || started) out.push(cur);
      cur = '';
      started = false;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (cur !== '' || started) out.push(cur);
  return out;
}

// Compose turns `$$` into a literal dollar; values that still hold `${VAR}` depend on the
// machine's environment and cannot be compared.
const literal = (v) => String(v).replace(/\$\$/g, '$');
const unresolved = (v) => /\$\{[^}]+\}/.test(String(v).replace(/\$\$/g, ''));

function portKey(hostIp, host, container, protocol) {
  const ip = !hostIp || hostIp === '0.0.0.0' || hostIp === '::' ? '' : hostIp;
  return `${ip}|${host}|${container}|${protocol || 'tcp'}`;
}

function expectedPorts(list = []) {
  const keys = new Set();
  for (const entry of list) {
    if (typeof entry !== 'string') {
      if (entry?.published != null) keys.add(portKey(entry.host_ip, String(entry.published), String(entry.target), entry.protocol));
      continue;
    }
    if (entry.includes('$')) return null;
    const [rest, protocol = 'tcp'] = entry.split('/');
    const parts = rest.split(':');
    if (parts.length < 2) continue; // container port only: Docker picks the host port
    const container = parts.pop();
    const host = parts.pop();
    keys.add(portKey(parts.join(':'), host, container, protocol));
  }
  return keys;
}

function volumeTarget(entry) {
  if (typeof entry !== 'string') return entry?.target || '';
  const parts = entry.split(':');
  if (parts.length === 1) return parts[0];
  return /^(ro|rw|z|Z|cached|delegated|consistent)$/.test(parts[parts.length - 1]) && parts.length > 2 ? parts[parts.length - 2] : parts[parts.length - 1];
}

/**
 * `expected` is the service as Quay would write it to a local compose file.
 * `actual` is { image, env: {KEY: value}, cmd: [], restart, ports: [{hostIp, host, container, protocol}], mounts: [target] }.
 * Returns a list of { field, detail } in plain words; an empty list means no drift.
 */
export function findDrift(expected, actual, svc) {
  const out = [];
  if (!expected || !actual) return out;

  if (svc?.source?.type !== 'build' && expected.image && !unresolved(expected.image) && literal(expected.image) !== actual.image) {
    out.push({ field: 'image', detail: `Image is ${actual.image} in the container, ${literal(expected.image)} on the canvas.` });
  }

  const changed = [];
  for (const [key, value] of Object.entries(expected.environment || {})) {
    if (unresolved(value)) continue;
    if (!(key in actual.env) || actual.env[key] !== literal(value)) changed.push(key);
  }
  if (changed.length) {
    const shown = changed.slice(0, 4).join(', ');
    out.push({ field: 'variables', detail: `${changed.length === 1 ? 'Variable' : 'Variables'} ${shown}${changed.length > 4 ? ` and ${changed.length - 4} more` : ''} ${changed.length === 1 ? 'differs' : 'differ'} from the container.` });
  }

  const want = expectedPorts(expected.ports);
  if (want) {
    const have = new Set((actual.ports || []).filter((p) => p.host).map((p) => portKey(p.hostIp, String(p.host), String(p.container), p.protocol)));
    const missing = [...want].filter((k) => !have.has(k));
    const extra = [...have].filter((k) => !want.has(k));
    if (missing.length || extra.length) out.push({ field: 'ports', detail: 'Published ports differ from the container.' });
  }

  if (expected.command != null && !unresolved(expected.command)) {
    const cmd = Array.isArray(expected.command) ? expected.command.map(literal) : shellSplit(literal(expected.command));
    if (JSON.stringify(cmd) !== JSON.stringify(actual.cmd || [])) out.push({ field: 'command', detail: 'The start command differs from the container.' });
  }

  if ((expected.restart || 'no') !== (actual.restart || 'no')) {
    out.push({ field: 'restart', detail: `Restart policy is "${actual.restart || 'no'}" in the container, "${expected.restart || 'no'}" on the canvas.` });
  }

  // Only when the canvas sets a check: without one, the image's own check applies.
  const check = expected.healthcheck;
  if ('healthTest' in actual && check && !check.disable && Array.isArray(check.test) && !check.test.some(unresolved)) {
    if (JSON.stringify(check.test.map(literal)) !== JSON.stringify(actual.healthTest || [])) {
      out.push({ field: 'health check', detail: 'The health check command differs from the container.' });
    }
  }

  const mounts = new Set(actual.mounts || []);
  // Compose copies a generated file into the container instead of mounting it. The container's
  // configuration mark says it was delivered, and tells when its text changed.
  const delivered = new Set(actual.configMark ? (svc?.volumes || []).filter((v) => v.generated).map((v) => v.target) : []);
  const missingMounts = (expected.volumes || []).map(volumeTarget).filter((t) => t && !mounts.has(t) && !delivered.has(t));
  if (missingMounts.length) out.push({ field: 'storage', detail: `Storage at ${missingMounts.slice(0, 3).join(', ')} is not mounted in the container.` });

  return out;
}
