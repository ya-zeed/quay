// Converts the canvas model to docker-compose.yml and back. Shared by the server and the browser.
//
// Values in the model use compose-file syntax (a literal dollar is written `$$`), plus one
// extension: `${{service.KEY}}` points at another service's variable, `${{KEY}}` at the
// service's own. References are resolved when the file is generated.
import YAML from 'yaml';
import { blankService, detectKind, uniqueId } from './templates.js';

export const SECRET_KEY_RE = /(PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_KEY|CREDENTIAL|DSN)/i;
const URL_WITH_PASSWORD_RE = /:\/\/[^/\s:@]+:[^/\s@]+@/;
const REF_RE = /\$\{\{\s*(?:([A-Za-z0-9_.-]+)\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const WEAK_VALUES = new Set(['', 'change-me', 'changeme', 'password', 'postgres', 'secret', 'admin', 'root', 'example', 'test', '123456']);

export const looksSecret = (key, value = '') => SECRET_KEY_RE.test(key) || URL_WITH_PASSWORD_RE.test(String(value));

export function shellJoin(parts) {
  return parts
    .map((p) => {
      const s = String(p);
      if (s !== '' && /^[A-Za-z0-9_@%+=:,./${}-]+$/.test(s)) return s;
      return `'${s.replace(/'/g, `'\\''`)}'`;
    })
    .join(' ');
}

const isLiteralSecret = (e) => Boolean(e.secret && e.key && !/\$\{/.test(e.value || ''));
const envName = (s) => s.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');

export const DEFAULT_EXPORT_OPTIONS = {
  mode: 'production', // 'production' | 'local'
  externalizeSecrets: true,
  registryImages: true,
  logRotation: true,
};

function planSecrets(stack, enabled) {
  const names = new Map(); // "svcId\0KEY" -> env file variable name
  const values = new Map(); // env file variable name -> { value, usedBy: [] }
  if (!enabled) return { names, values };
  const distinct = new Map();
  for (const svc of stack.services) {
    for (const e of svc.env) {
      if (!isLiteralSecret(e)) continue;
      if (!distinct.has(e.key)) distinct.set(e.key, new Set());
      distinct.get(e.key).add(e.value || '');
    }
  }
  for (const svc of stack.services) {
    for (const e of svc.env) {
      if (!isLiteralSecret(e)) continue;
      const name = distinct.get(e.key).size > 1 ? `${envName(svc.id)}_${e.key}` : e.key;
      names.set(`${svc.id}\0${e.key}`, name);
      if (!values.has(name)) values.set(name, { value: e.value || '', usedBy: [] });
      values.get(name).usedBy.push(svc.id);
    }
  }
  return { names, values };
}

function makeResolver(stack, secrets, issues) {
  const byId = new Map(stack.services.map((s) => [s.id, s]));
  const resolve = (value, svc, depth = 0) => {
    if (typeof value !== 'string' || !value.includes('${{')) return value;
    return value.replace(REF_RE, (whole, refSvc, key) => {
      const target = refSvc ? byId.get(refSvc) : svc;
      if (!target) {
        issues.push({ level: 'error', service: svc.id, message: `${whole} points at a service that does not exist.` });
        return whole;
      }
      const entry = target.env.find((e) => e.key === key);
      if (!entry) {
        if (key === 'HOST') return target.id;
        if (key === 'PORT' && target.ports[0]) return String(target.ports[0].container);
        issues.push({ level: 'error', service: svc.id, message: `${whole} points at a variable that ${target.id} does not have.` });
        return whole;
      }
      const external = secrets.names.get(`${target.id}\0${key}`);
      if (external) {
        secrets.values.get(external)?.usedBy.push(svc.id);
        return `\${${external}}`;
      }
      if (depth > 8) {
        issues.push({ level: 'error', service: svc.id, message: `${whole} refers back to itself.` });
        return whole;
      }
      return resolve(entry.value || '', target, depth + 1);
    });
  };
  return resolve;
}

function portToString(p) {
  const proto = p.protocol && p.protocol !== 'tcp' ? `/${p.protocol}` : '';
  if (p.host === '' || p.host == null) return `${p.container}${proto}`;
  const ip = p.hostIp ? `${p.hostIp}:` : '';
  return `${ip}${p.host}:${p.container}${proto}`;
}

const isPublished = (p, production) => p.access === 'public' || (p.access === 'dev' && !production);

function serviceToCompose(svc, stack, o, resolve, secrets) {
  const production = o.mode === 'production';
  const byId = new Map(stack.services.map((s) => [s.id, s]));
  const extra = structuredClone(svc.extra || {});
  const out = {};

  const src = svc.source || {};
  if (src.type === 'build') {
    const imageOnly = production && o.registryImages && src.image;
    if (src.image) out.image = src.image;
    if (!imageOnly) {
      const build = { ...(src.buildExtra || {}), context: src.context || '.' };
      if (src.dockerfile && src.dockerfile !== 'Dockerfile') build.dockerfile = src.dockerfile;
      if (src.target) build.target = src.target;
      out.build = Object.keys(build).length === 1 ? build.context : build;
    }
  } else if (src.image) {
    out.image = src.image;
  }

  if (svc.containerName) out.container_name = svc.containerName;
  if (extra.entrypoint !== undefined) {
    out.entrypoint = extra.entrypoint;
    delete extra.entrypoint;
  }
  if (svc.command) out.command = resolve(svc.command, svc);
  if (svc.restart) out.restart = svc.restart;

  const environment = {};
  for (const e of svc.env) {
    if (!e.key) continue;
    const external = secrets.names.get(`${svc.id}\0${e.key}`);
    environment[e.key] = external ? `\${${external}}` : String(resolve(e.value ?? '', svc));
  }
  if (Object.keys(environment).length) out.environment = environment;

  const published = [];
  const exposed = [];
  for (const p of svc.ports) {
    if (p.container === '' || p.container == null) continue;
    if (isPublished(p, production)) published.push(portToString(p));
    else exposed.push(String(p.container));
  }
  if (published.length) out.ports = published;
  if (exposed.length) out.expose = [...new Set(exposed)];

  const volumes = [];
  for (const v of svc.volumes) {
    if (v.raw) volumes.push(v.raw);
    else if (!v.target) continue;
    else if (!v.source) volumes.push(v.target);
    else volumes.push(`${v.source}:${v.target}${v.readOnly ? ':ro' : ''}`);
  }
  if (volumes.length) out.volumes = volumes;

  const deps = {};
  for (const d of svc.dependsOn) {
    const target = byId.get(d.service);
    if (!target) continue;
    const auto = target.healthcheck && !target.healthcheck.disable ? 'service_healthy' : 'service_started';
    deps[d.service] = { condition: !d.condition || d.condition === 'auto' ? auto : d.condition };
  }
  if (Object.keys(deps).length) out.depends_on = deps;

  const h = svc.healthcheck;
  if (h?.disable) out.healthcheck = { disable: true };
  else if (h && h.test && h.test.length) {
    const check = { test: Array.isArray(h.test) ? h.test : ['CMD-SHELL', resolve(h.test, svc)] };
    if (h.interval) check.interval = h.interval;
    if (h.timeout) check.timeout = h.timeout;
    if (h.retries !== '' && h.retries != null) check.retries = Number(h.retries);
    if (h.startPeriod) check.start_period = h.startPeriod;
    out.healthcheck = check;
  }

  const limits = {};
  if (svc.resources?.cpus) limits.cpus = String(svc.resources.cpus);
  if (svc.resources?.memory) limits.memory = String(svc.resources.memory);
  if (Object.keys(limits).length || extra.deploy) {
    const deploy = extra.deploy || {};
    if (Object.keys(limits).length) deploy.resources = { ...(deploy.resources || {}), limits: { ...(deploy.resources?.limits || {}), ...limits } };
    out.deploy = deploy;
    delete extra.deploy;
  }

  if (production && o.logRotation && !extra.logging) {
    out.logging = { driver: 'json-file', options: { 'max-size': '10m', 'max-file': '3' } };
  }

  return { ...out, ...extra };
}

function quoteEnvValue(raw) {
  const value = String(raw).replace(/\$\$/g, '$');
  if (/^[A-Za-z0-9_./:@%+=,-]*$/.test(value)) return value;
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** Returns { yaml, env, envExample, issues }. */
export function buildCompose(stack, options = {}) {
  const o = { ...DEFAULT_EXPORT_OPTIONS, ...options };
  const production = o.mode === 'production';
  const issues = [];
  const secrets = planSecrets(stack, o.externalizeSecrets);
  const resolve = makeResolver(stack, secrets, issues);

  const services = {};
  const namedVolumes = { ...(stack.extraTop?.volumes || {}) };
  for (const svc of stack.services) {
    services[svc.id] = serviceToCompose(svc, stack, o, resolve, secrets);
    for (const v of svc.volumes) {
      if (!v.raw && v.type === 'volume' && v.source && !(v.source in namedVolumes)) namedVolumes[v.source] = {};
    }
  }

  const top = {};
  if (stack.name) top.name = stack.name;
  top.services = services;
  if (Object.keys(namedVolumes).length) top.volumes = namedVolumes;
  for (const [k, v] of Object.entries(stack.extraTop || {})) {
    if (k !== 'volumes') top[k] = v;
  }

  const doc = new YAML.Document(top);
  const header = [
    ` ${stack.name || 'stack'}: ${stack.services.length} service${stack.services.length === 1 ? '' : 's'}, ${production ? 'production' : 'local'} file generated by Quay.`,
  ];
  if (secrets.values.size) header.push(' Secrets are read from a .env file kept next to this file. Start with: docker compose up -d');
  else header.push(' Start with: docker compose up -d');
  doc.commentBefore = header.join('\n');
  doc.contents.items.forEach((pair, i) => {
    if (i > 0) pair.key.spaceBefore = true;
  });
  const svcNode = doc.get('services');
  svcNode?.items?.forEach((pair, i) => {
    if (i > 0) pair.key.spaceBefore = true;
  });
  const yaml = doc.toString({ lineWidth: 0 });

  let env = '';
  let envExample = '';
  if (secrets.values.size) {
    const lines = [];
    const example = [];
    for (const [name, info] of secrets.values) {
      const who = `# Used by ${[...new Set(info.usedBy)].join(', ')}`;
      lines.push(who, `${name}=${quoteEnvValue(info.value)}`, '');
      example.push(who, `${name}=`, '');
    }
    env = `# Secrets for ${stack.name || 'the stack'}. Do not commit this file.\n\n${lines.join('\n')}`;
    envExample = `# Copy to .env and fill in every value before starting the stack.\n\n${example.join('\n')}`;
  }

  issues.push(...lintStack(stack, o));
  const seen = new Set();
  const unique = issues.filter((i) => {
    const k = `${i.level}|${i.service}|${i.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const order = { error: 0, warn: 1, info: 2 };
  unique.sort((a, b) => order[a.level] - order[b.level]);
  const secretList = [...secrets.values].map(([name, info]) => ({ name, usedBy: [...new Set(info.usedBy)] }));
  return { yaml, env, envExample, issues: unique, secrets: secretList, composed: top };
}

/** Checks worth fixing before the file goes to a production team. */
export function lintStack(stack, options = {}) {
  const o = { ...DEFAULT_EXPORT_OPTIONS, ...options };
  const production = o.mode === 'production';
  const issues = [];
  const add = (level, service, message) => issues.push({ level, service, message });
  const ids = new Set(stack.services.map((s) => s.id));
  const hostPorts = new Map();

  for (const svc of stack.services) {
    const src = svc.source || {};
    if (src.type === 'image' || !src.type) {
      if (!src.image) add('error', svc.id, 'No image is set.');
      else if (!/@sha256:/.test(src.image)) {
        const tag = src.image.split('/').pop().split(':')[1];
        if (!tag || tag === 'latest') add('warn', svc.id, `Image ${src.image} is not pinned to a version, so production can pull a different build than you tested.`);
      }
    } else if (production) {
      if (!src.image) add('warn', svc.id, 'Built from source with no registry image set. Production needs either a pushed image or the source folder next to the file.');
      else if (!o.registryImages) add('info', svc.id, `Production must have the build folder ${src.context || '.'} next to the file.`);
      else if (/registry\.example\.com/.test(src.image)) add('warn', svc.id, `Registry image ${src.image} is still the placeholder. Set the real image you push.`);
    }

    if (!svc.healthcheck && svc.kind !== 'nanomdm') add('warn', svc.id, 'No health check, so Docker cannot tell a hung container from a working one.');
    if (production && (!svc.restart || svc.restart === 'no')) add('warn', svc.id, 'No restart policy. The container stays down after a crash or a host reboot.');

    for (const e of svc.env) {
      if (!e.key) continue;
      const literal = !/\$\{/.test(e.value || '');
      if (production && literal && e.secret && WEAK_VALUES.has(String(e.value || '').toLowerCase())) {
        add('warn', svc.id, `${e.key} is empty or a placeholder. Set a real value before production.`);
      }
      if (production && !o.externalizeSecrets && literal && (e.secret || looksSecret(e.key, e.value))) {
        add('warn', svc.id, `${e.key} is written into the file in plain text.`);
      }
      if (literal && !e.secret && looksSecret(e.key, e.value)) {
        add('info', svc.id, `${e.key} looks like a secret but is not marked as one.`);
      }
    }

    for (const p of svc.ports) {
      if (!isPublished(p, production) || p.host === '' || p.host == null) continue;
      const key = `${p.hostIp || '*'}:${p.host}/${p.protocol || 'tcp'}`;
      if (hostPorts.has(key)) add('error', svc.id, `Host port ${p.host} is also published by ${hostPorts.get(key)}. Only one container can bind it.`);
      else hostPorts.set(key, svc.id);
      if (production && ['postgres', 'redis'].includes(svc.kind)) {
        add('warn', svc.id, `Port ${p.host} is published on the production host. Databases are usually reachable only from other services.`);
      }
    }

    for (const v of svc.volumes) {
      if (v.raw || v.type !== 'bind' || !production) continue;
      add('info', svc.id, `${v.source} is read from the production host. It has to exist there before the stack starts.`);
    }

    for (const d of svc.dependsOn) {
      if (!ids.has(d.service)) add('error', svc.id, `Depends on ${d.service}, which is not in the stack.`);
    }
  }

  const cycle = findCycle(stack);
  if (cycle) add('error', cycle[0], `Services depend on each other in a loop: ${cycle.join(' → ')}. Compose refuses to start a loop.`);
  return issues;
}

function findCycle(stack) {
  const byId = new Map(stack.services.map((s) => [s.id, s]));
  const state = new Map();
  const path = [];
  const visit = (id) => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...path.slice(path.indexOf(id)), id];
    state.set(id, 1);
    path.push(id);
    for (const d of byId.get(id)?.dependsOn || []) {
      if (!byId.has(d.service)) continue;
      const found = visit(d.service);
      if (found) return found;
    }
    path.pop();
    state.set(id, 2);
    return null;
  };
  for (const s of stack.services) {
    const found = visit(s.id);
    if (found) return found;
  }
  return null;
}

// ---------------------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------------------

function parsePort(entry) {
  if (entry && typeof entry === 'object') {
    return {
      host: entry.published != null ? String(entry.published) : '',
      container: String(entry.target ?? ''),
      protocol: entry.protocol || 'tcp',
      hostIp: entry.host_ip || '',
      access: entry.published != null ? 'public' : 'internal',
    };
  }
  let s = String(entry);
  let protocol = 'tcp';
  const slash = s.lastIndexOf('/');
  if (slash > -1 && !s.slice(slash).includes('}')) {
    protocol = s.slice(slash + 1);
    s = s.slice(0, slash);
  }
  // Split on colons that are not inside ${...}
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '{') depth += 1;
    if (ch === '}') depth -= 1;
    if (ch === ':' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  const container = parts.pop();
  const host = parts.length ? parts.pop() : '';
  const hostIp = parts.join(':');
  return { host, container, protocol, hostIp, access: host === '' ? 'internal' : 'public' };
}

function parseVolume(entry) {
  if (entry && typeof entry === 'object') {
    const simple = ['type', 'source', 'target', 'read_only'];
    const onlySimple = Object.keys(entry).every((k) => simple.includes(k));
    if (!onlySimple || !['volume', 'bind'].includes(entry.type)) {
      return { raw: entry, type: entry.type || 'volume', source: entry.source || '', target: entry.target || '', readOnly: Boolean(entry.read_only) };
    }
    return { type: entry.type, source: entry.source || '', target: entry.target || '', readOnly: Boolean(entry.read_only) };
  }
  const s = String(entry);
  const parts = s.split(':');
  if (parts.length === 1) return { type: 'volume', source: '', target: parts[0], readOnly: false };
  const mode = parts.length > 2 ? parts[parts.length - 1] : '';
  const hasMode = /^(ro|rw|z|Z|cached|delegated|consistent|[a-zA-Z,]+)$/.test(mode) && parts.length > 2 && !mode.startsWith('/');
  const target = hasMode ? parts[parts.length - 2] : parts[parts.length - 1];
  const source = parts.slice(0, hasMode ? -2 : -1).join(':');
  if (hasMode && !/^(ro|rw)$/.test(mode)) return { raw: s, type: 'bind', source, target, readOnly: false };
  const type = /^(\.|\/|~|\$)/.test(source) ? 'bind' : 'volume';
  return { type, source, target, readOnly: mode === 'ro' };
}

function parseEnvironment(environment) {
  const out = [];
  if (Array.isArray(environment)) {
    for (const item of environment) {
      const s = String(item);
      const i = s.indexOf('=');
      const key = i === -1 ? s : s.slice(0, i);
      const value = i === -1 ? `\${${s}}` : s.slice(i + 1);
      out.push({ key, value, secret: looksSecret(key, value) });
    }
  } else if (environment && typeof environment === 'object') {
    for (const [key, raw] of Object.entries(environment)) {
      const value = raw == null ? `\${${key}}` : String(raw);
      out.push({ key, value, secret: looksSecret(key, value) });
    }
  }
  return out;
}

export function composeServiceToModel(id, def = {}) {
  const d = structuredClone(def);
  const svc = blankService(id);
  const take = (key) => {
    const v = d[key];
    delete d[key];
    return v;
  };

  const image = take('image');
  const build = take('build');
  if (build) {
    const b = typeof build === 'string' ? { context: build } : { ...build };
    const { context = '.', dockerfile = '', target = '', ...buildExtra } = b;
    svc.source = { type: 'build', image: image || '', context, dockerfile, target };
    if (Object.keys(buildExtra).length) svc.source.buildExtra = buildExtra;
  } else {
    svc.source = { type: 'image', image: image || '', context: '', dockerfile: '', target: '' };
  }
  svc.kind = detectKind(image || (build && (build.context || build)) || '', id);

  svc.containerName = take('container_name') || '';
  const command = take('command');
  svc.command = Array.isArray(command) ? shellJoin(command) : command != null ? String(command) : '';
  svc.restart = take('restart') || '';
  svc.env = parseEnvironment(take('environment'));

  svc.ports = (take('ports') || []).map(parsePort);
  for (const e of take('expose') || []) {
    svc.ports.push({ host: '', container: String(e).split('/')[0], protocol: String(e).split('/')[1] || 'tcp', hostIp: '', access: 'internal' });
  }
  svc.volumes = (take('volumes') || []).map(parseVolume);

  const dependsOn = take('depends_on');
  if (Array.isArray(dependsOn)) svc.dependsOn = dependsOn.map((s) => ({ service: String(s), condition: 'auto' }));
  else if (dependsOn && typeof dependsOn === 'object') {
    svc.dependsOn = Object.entries(dependsOn).map(([service, cfg]) => ({ service, condition: cfg?.condition || 'auto' }));
  }

  const h = take('healthcheck');
  if (h) {
    if (h.disable) svc.healthcheck = { disable: true, test: '', interval: '', timeout: '', retries: '', startPeriod: '' };
    else {
      let test = h.test ?? '';
      if (Array.isArray(test)) {
        if (test[0] === 'CMD-SHELL') test = test.slice(1).join(' ');
        else if (test[0] === 'NONE') test = '';
      }
      svc.healthcheck = {
        test,
        interval: h.interval || '',
        timeout: h.timeout || '',
        retries: h.retries ?? '',
        startPeriod: h.start_period || '',
      };
      if (test === '' && h.test?.[0] === 'NONE') svc.healthcheck = { disable: true, test: '', interval: '', timeout: '', retries: '', startPeriod: '' };
    }
  }

  const limits = d.deploy?.resources?.limits;
  if (limits) {
    svc.resources = { cpus: limits.cpus != null ? String(limits.cpus) : '', memory: limits.memory != null ? String(limits.memory) : '' };
    delete d.deploy.resources.limits;
    if (!Object.keys(d.deploy.resources).length) delete d.deploy.resources;
    if (!Object.keys(d.deploy).length) delete d.deploy;
  }
  if (d.mem_limit != null && !svc.resources.memory) svc.resources.memory = String(take('mem_limit'));
  if (d.cpus != null && !svc.resources.cpus) svc.resources.cpus = String(take('cpus'));

  svc.extra = d;
  return svc;
}

/** Parses docker-compose YAML into a stack model. Throws with a readable message on bad input. */
export function parseCompose(text) {
  let doc;
  try {
    doc = YAML.parse(text, { merge: true });
  } catch (err) {
    throw new Error(`This is not valid YAML: ${err.message.split('\n')[0]}`);
  }
  if (!doc || typeof doc !== 'object' || !doc.services || typeof doc.services !== 'object') {
    throw new Error('No "services" section found. Paste a docker-compose file.');
  }
  const { name, services, version, ...extraTop } = doc;
  const taken = [];
  const list = [];
  for (const [rawId, def] of Object.entries(services)) {
    const id = uniqueId(rawId, taken);
    taken.push(id);
    list.push(composeServiceToModel(id, def || {}));
  }
  // Keep only volume definitions that carry settings; plain ones are regenerated.
  if (extraTop.volumes) {
    const kept = {};
    for (const [k, v] of Object.entries(extraTop.volumes)) if (v && Object.keys(v).length) kept[k] = v;
    if (Object.keys(kept).length) extraTop.volumes = kept;
    else delete extraTop.volumes;
  }
  autoLayout(list);
  return { version: 1, name: name || '', projectDir: '', services: list, extraTop };
}

/** Places services in columns: what nothing depends on goes left, shared dependencies go right. */
export function autoLayout(services, origin = { x: 0, y: 0 }) {
  const byId = new Map(services.map((s) => [s.id, s]));
  const level = new Map();
  const depth = (id, trail = new Set()) => {
    if (level.has(id)) return level.get(id);
    if (trail.has(id)) return 0;
    trail.add(id);
    let max = 0;
    for (const d of byId.get(id)?.dependsOn || []) {
      if (byId.has(d.service)) max = Math.max(max, 1 + depth(d.service, trail));
    }
    trail.delete(id);
    level.set(id, max);
    return max;
  };
  services.forEach((s) => depth(s.id));
  const maxLevel = Math.max(0, ...level.values());
  const columns = new Map();
  for (const s of services) {
    const col = maxLevel - level.get(s.id);
    if (!columns.has(col)) columns.set(col, []);
    columns.get(col).push(s);
  }
  const tallest = Math.max(1, ...[...columns.values()].map((c) => c.length));
  for (const [col, items] of columns) {
    const offset = ((tallest - items.length) * 190) / 2;
    items.forEach((s, i) => {
      s.position = { x: origin.x + col * 360, y: origin.y + offset + i * 190 };
    });
  }
  return services;
}
