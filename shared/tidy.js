// Writes a compose file for people: the services in one order of fields, what repeats said
// once, and a line above each service that tells what it is and who uses it.
import YAML from 'yaml';
import { KINDS } from './templates.js';

const ORDER = ['image', 'build', 'pull_policy', 'platform', 'container_name', 'user', 'working_dir', 'entrypoint', 'command', 'init', 'restart', 'env_file', 'environment', 'ports', 'expose', 'volumes', 'configs', 'secrets', 'networks', 'network_mode', 'extra_hosts', 'depends_on', 'healthcheck', 'deploy'];
const LAST = ['labels', 'logging'];
const join = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] || '');

function inOrder(def) {
  const rest = Object.keys(def).filter((k) => !ORDER.includes(k) && !LAST.includes(k));
  return Object.fromEntries([...ORDER, ...rest, ...LAST].filter((k) => def[k] !== undefined).map((k) => [k, def[k]]));
}

/** What a service is, for the line above it. */
function about(svc, stack) {
  const label = KINDS[svc.kind] && svc.kind !== 'custom' ? KINDS[svc.kind].label : '';
  const users = stack.services.filter((s) => s.dependsOn.some((d) => d.service === svc.id)).map((s) => s.id);
  return [label, users.length ? `${label ? 'used' : 'Used'} by ${join(users)}` : ''].filter(Boolean).join(', ');
}

/** `top` is the compose file as data; `head` the lines at its start. */
export function tidyYaml(top, stack, head) {
  const { name, services, volumes, ...others } = top;
  const logs = Object.values(services).map((s) => s.logging).filter(Boolean).map((l) => JSON.stringify(l));
  const common = logs.find((l, i) => logs.indexOf(l) !== i);
  const byId = new Map(stack.services.map((s) => [s.id, s]));

  const doc = new YAML.Document({
    ...(name ? { name } : {}),
    ...(common ? { 'x-logging': JSON.parse(common) } : {}),
    services: Object.fromEntries(Object.entries(services).map(([id, raw]) => {
      const def = inOrder(raw);
      // Every container of the stack reaches every port of the others; this list adds nothing.
      if (!byId.get(id)?.extra?.expose) delete def.expose;
      if (Array.isArray(def.env_file) && def.env_file.length === 1) [def.env_file] = def.env_file;
      const test = def.healthcheck?.test;
      if (Array.isArray(test) && test.length === 2 && test[0] === 'CMD-SHELL') def.healthcheck = { ...def.healthcheck, test: test[1] };
      if (def.depends_on && !Array.isArray(def.depends_on) && Object.values(def.depends_on).every((d) => Object.keys(d).length === 1 && d.condition === 'service_started')) def.depends_on = Object.keys(def.depends_on);
      return [id, def];
    })),
    ...others,
    ...(volumes ? { volumes: Object.fromEntries(Object.entries(volumes).map(([k, v]) => [k, v && Object.keys(v).length ? v : null])) } : {}),
  });

  const shared = common && doc.get('x-logging', true);
  if (shared) shared.anchor = 'logging';
  for (const pair of doc.get('services').items) {
    const node = pair.value;
    if (shared && JSON.stringify(node.toJSON().logging) === common) node.set('logging', doc.createAlias(shared, 'logging'));
    const deps = node.get('depends_on', true);
    if (YAML.isMap(deps)) for (const d of deps.items) d.value.flow = true;
    const ports = node.get('ports', true);
    if (YAML.isSeq(ports)) for (const p of ports.items) if (YAML.isScalar(p) && typeof p.value === 'string') p.type = 'QUOTE_DOUBLE';
    const svc = byId.get(pair.key.value);
    const line = svc && about(svc, stack);
    if (line) pair.key.commentBefore = ` ${line}`;
  }
  doc.commentBefore = head.map((l) => ` ${l}`).join('\n');
  doc.contents.items.forEach((pair, i) => { if (i) pair.key.spaceBefore = true; });
  doc.get('services').items.forEach((pair, i) => { if (i) pair.key.spaceBefore = true; });
  if (shared) doc.contents.items.find((p) => p.key.value === 'x-logging').key.commentBefore = ' Keeps the logs of every service small.';
  return doc.toString({ lineWidth: 0, nullStr: '' });
}
