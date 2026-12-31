// The simulated Apple and Google servers and the simulated iPhone and Samsung.
//
// On the canvas a simulator is an ordinary service, and a line to a simulated server means
// "this service talks to the simulator instead of the real one". What that takes (the
// simulator's program, its certificate authority, the names to answer for) is added here
// when the local compose file is written, so none of it is ever saved in the canvas.
// A production file has no simulators in it at all: they are taken out first.
import { expand, nanoCa, setNanoCa } from './manage.js';

export const SIM_IMAGE = 'node:22-alpine';
export const SIM_DIR = '/quay-sim';
const PROGRAM = { 'apple-server': 'apple', 'google-server': 'google', iphone: 'iphone', samsung: 'samsung', windows: 'windows' };
export const SIM_KINDS = Object.keys(PROGRAM);
export const isSimulator = (svc) => Object.hasOwn(PROGRAM, svc?.kind || '');
export const simCommand = (kind) => `node ${SIM_DIR}/main.mjs ${PROGRAM[kind]}`;

/** The kind of simulator a start command runs, or '' when it is not one. */
export function simulatorFromCommand(command = '') {
  const program = /\/quay-sim\/main\.mjs\s+(\w+)/.exec(command)?.[1];
  return SIM_KINDS.find((k) => PROGRAM[k] === program) || '';
}

/** The real names each simulated server answers for, inside the services linked to it. */
export const SIM_HOSTS = {
  'apple-server': ['api.push.apple.com', 'api.development.push.apple.com', 'mdmenrollment.apple.com', 'vpp.itunes.apple.com', 'itunes.apple.com', 'uclient-api.itunes.apple.com', 'api.ent.apple.com'],
  'google-server': ['androidmanagement.googleapis.com', 'oauth2.googleapis.com', 'fcm.googleapis.com'],
};

/** Optional settings, kept as variables of the simulator and shown in its own tab. */
export const SIM_SETTINGS = {
  'apple-server': [{ key: 'VPP_NOTIFY_URL', label: 'Send VPP notifications to', placeholder: 'http://api-1:3000/vpp/notifications', hint: 'Optional. Needed when your server registers its public address: the simulator never sends anything outside this machine’s Docker network by itself.' }],
  'google-server': [{ key: 'PUBSUB_PUSH_URL', label: 'Send status reports to', placeholder: 'http://api-1:3000/google/notifications', hint: 'Optional. The address in your server that Pub/Sub pushes device notifications to.' }],
  iphone: [{ key: 'ENROLL_CERT_HEADER', label: 'Certificate header', placeholder: 'x-client-cert', hint: 'Optional. The phone shows its certificate when it connects (mTLS). When your server reads it from a header that a proxy sets instead, name that header.' }, { key: 'ENROLL_URL', label: 'Enrolment profile address', placeholder: 'http://api-1:3000/enroll', hint: 'Optional. The phone downloads this profile first and follows it, SCEP included. Left empty, it enrols straight in the linked NanoMDM.' }],
  windows: [
    { key: 'SERVER_URL', label: 'Server inside Docker', placeholder: 'http://api-1:3000', hint: 'Filled in by the link above. The public address in the enrolment link then leads to this service, so nothing leaves this machine.' },
    { key: 'CERT_HEADER', label: 'Certificate header', placeholder: 'x-ssl-client-cert', hint: 'The PC shows its certificate over TLS. When your server reads it from a header that a proxy sets, name that header.' },
    { key: 'BROKER_URL', label: 'Broker inside Docker', placeholder: 'mqtt://mqtt:1883', hint: 'Where the agent finds the MQTT broker, in place of the public address your server gives it.' },
    { key: 'SIGN_IN_USER', label: 'Test account', placeholder: 'test@example.com', hint: 'Only when enrolling needs a sign-in, such as Keycloak. The PC fills the sign-in page with this account.' },
    { key: 'SIGN_IN_PASSWORD', label: 'Its password', placeholder: '', hint: 'Use an account made for testing.' },
  ],
  samsung: [{ key: 'ENROLLMENT_TOKEN', label: 'Enrolment token', placeholder: 'the newest one', hint: 'Optional. Left empty, the phone uses the newest token your server creates.' }],
};

/** The ACME provisioner step-ca gets for the simulated phones. */
export const STEP_PROVISIONER = 'quay-simulator';
const CA_FILE = 'quay-simulator-ca.pem';
/** Go and OpenSSL programs read every certificate in this folder; Node is pointed at the file. */
export const SIM_CA_PATH = `/etc/ssl/certs/${CA_FILE}`;
const USES_NODE = new Set(['nestjs', 'node', 'custom']);

let kit = null;
/** Hands over the simulators' program files ({ name: text }) and authority ({ cert, key }). */
export function provideSimulators(given) {
  kit = given?.files && given?.ca ? given : null;
}
export const hasSimulatorKit = () => Boolean(kit);
/** The certificate of the simulators' authority, without its key. */
export const simulatorCa = () => kit?.ca.cert || '';

const file = (name, target, content) => ({ type: 'bind', source: `./${name}`, target, readOnly: true, generated: name, shared: true, content });
const dependsOn = (svc, id) => (svc.dependsOn || []).some((d) => d.service === id);
const flag = (svc, name) => new RegExp(`(?:^|\\s)-{1,2}${name}(?:=|\\s+)["']?([^\\s"']+)`).exec(svc.command || '')?.[1] || '';

/** Gives a variable a value unless the user already gave it one. */
function fill(svc, key, value, secret = false) {
  if (!value) return;
  const entry = svc.env.find((e) => e.key === key);
  if (!entry) svc.env.push({ key, value, secret });
  else if (!entry.value) Object.assign(entry, { value, secret });
}

/** Where a web service answers inside Docker: its first port, encrypted when it looks that way. */
function httpAddress(svc) {
  const port = (svc.ports || []).find((p) => p.container && (p.protocol || 'tcp') === 'tcp')?.container || svc.env.find((e) => e.key === 'PORT')?.value || '80';
  const secure = /443$/.test(String(port)) || svc.env.some((e) => e.key === 'HTTPS_ENABLED' && e.value === 'true');
  return `${secure ? 'https' : 'http'}://${svc.id}:${port}`;
}
const nanoAddress = (nano) => `http://${nano.id}:${flag(nano, 'listen').split(':').pop() || '9000'}`;
const stepPort = (step) => (step.env.find((e) => e.key === 'DOCKER_STEPCA_INIT_ADDRESS')?.value || '').split(':').pop() || '9000';
const networksOf = (svc) => {
  const n = svc.extra?.networks;
  return Array.isArray(n) ? n : n && typeof n === 'object' ? Object.keys(n) : ['default'];
};

/** The canvas without its simulators, for anything that leaves this machine. */
export function withoutSimulators(stack) {
  const gone = new Set(stack.services.filter(isSimulator).map((s) => s.id));
  if (!gone.size) return stack;
  return {
    ...stack,
    services: stack.services.filter((s) => !gone.has(s.id)).map((s) => ({
      ...s,
      dependsOn: (s.dependsOn || []).filter((d) => !gone.has(d.service)),
    })),
  };
}

/** The canvas with everything its simulators need on this machine: { stack, issues }. */
export function withSimulators(canvas) {
  const issues = [];
  if (!canvas.services.some(isSimulator)) return { stack: canvas, issues };
  const stack = structuredClone(canvas);
  const sims = stack.services.filter(isSimulator);
  const others = stack.services.filter((s) => !isSimulator(s));
  const of = (kind) => sims.filter((s) => s.kind === kind);
  const linked = (svc, list) => list.find((x) => dependsOn(svc, x.id));
  const nanos = others.filter((s) => s.kind === 'nanomdm');
  const steps = others.filter((s) => s.kind === 'step-ca');
  const warn = (service, message) => issues.push({ level: 'warn', service, message });
  if (!kit) {
    for (const s of sims) issues.push({ level: 'error', service: s.id, message: 'The simulator’s files are not loaded yet. Reload Quay and try again.' });
    return { stack, issues };
  }

  const published = stack.services.flatMap((s) => (s.ports || []).filter((p) => p.host && p.container && p.access !== 'internal' && (p.protocol || 'tcp') === 'tcp').map((p) => `${p.host}=${s.id}:${p.container}`));
  for (const sim of sims) {
    // Addresses of this machine in your settings lead to the service that publishes the port.
    if (!sim.env.some((e) => e.key === 'LOCAL_PORTS')) sim.env.push({ key: 'LOCAL_PORTS', value: published.join(','), secret: false });
    for (const [name, text] of Object.entries(kit.files)) sim.volumes.push(file(`quay-sim-${name}`, `${SIM_DIR}/${name}`, text));
    sim.volumes.push(file(CA_FILE, `${SIM_DIR}/ca.pem`, kit.ca.cert), file('quay-simulator-ca-key.pem', `${SIM_DIR}/ca-key.pem`, kit.ca.key));
    // A simulator has to share a network with every service on the other end of its lines.
    const near = stack.services.filter((s) => s !== sim && (dependsOn(s, sim.id) || dependsOn(sim, s.id)));
    if (!sim.extra?.networks && near.some((s) => s.extra?.networks)) sim.extra = { ...sim.extra, networks: [...new Set(near.flatMap(networksOf))] };
  }

  for (const apple of of('apple-server')) {
    const nano = nanos.find((n) => dependsOn(n, apple.id));
    if (!nano) continue;
    fill(apple, 'NANOMDM_URL', nanoAddress(nano));
    // The key is usually a reference to a variable of NanoMDM itself, so it needs its owner's name here.
    fill(apple, 'NANOMDM_API_KEY', flag(nano, 'api').replace(/\$\{\{\s*([A-Za-z_]\w*)\s*\}\}/g, `\${{${nano.id}.$1}}`), true);
  }
  for (const phone of of('iphone')) {
    const nano = linked(phone, nanos);
    const apple = linked(phone, of('apple-server'));
    if (apple) fill(phone, 'APNS_URL', `http://${apple.id}:8080`);
    const step = linked(phone, steps);
    if (step) fill(phone, 'ACME_URL', `https://${step.id}:${stepPort(step)}/acme/${STEP_PROVISIONER}/directory`);
    if (!nano) continue;
    fill(phone, 'MDM_URL', `${nanoAddress(nano)}/mdm`);
    if (/(?:^|\s)-{1,2}checkin(?:\s|=true|$)/.test(nano.command || '')) fill(phone, 'MDM_CHECKIN_URL', `${nanoAddress(nano)}/checkin`);
    fill(phone, 'MDM_CERT_HEADER', flag(nano, 'cert-header'));
  }
  for (const phone of of('samsung')) {
    const google = linked(phone, of('google-server'));
    if (google) fill(phone, 'GOOGLE_URL', `http://${google.id}:8080`);
  }

  for (const pc of of('windows')) {
    const server = others.find((s) => dependsOn(pc, s.id) && s.kind !== 'mqtt');
    if (server) {
      const at = httpAddress(server);
      fill(pc, 'SERVER_URL', at);
      if (/^http:/.test(at)) fill(pc, 'CERT_HEADER', server.env.find((e) => e.key === 'MTLS_CLIENT_CERT_HEADER')?.value);
    }
    const broker = others.find((s) => s.kind === 'mqtt' && (dependsOn(pc, s.id) || (server && dependsOn(server, s.id))));
    if (broker) fill(pc, 'BROKER_URL', broker.mqtt?.plain === false ? `mqtts://${broker.id}:8883` : `mqtt://${broker.id}:1883`);
  }

  for (const svc of others) {
    // A phone signs in to NanoMDM with a certificate of the simulators' authority, unless it
    // attests: then its certificate comes from your step-ca, which NanoMDM trusts already.
    if (svc.kind === 'nanomdm' && of('iphone').some((p) => dependsOn(p, svc.id) && !linked(p, steps))) {
      const own = nanoCa(svc);
      if (own || svc.simulatorCa) {
        try {
          setNanoCa(svc, `${own}\n${kit.ca.cert}`);
          svc.simulated = 'phones';
        } catch (err) {
          warn(svc.id, err.message);
        }
      } else warn(svc.id, 'NanoMDM reads its CA certificate from a folder Quay cannot see, so it refuses the simulated iPhone. Open the iPhone’s Simulator tab to let NanoMDM trust it.');
    }
    const servers = [...of('apple-server'), ...of('google-server')].filter((s) => dependsOn(svc, s.id));
    if (!servers.length) continue;
    if (svc.extra?.network_mode) {
      warn(svc.id, `It uses network_mode, so it cannot be sent to ${servers.map((s) => s.id).join(' and ')} and still talks to the real servers.`);
      continue;
    }
    const names = servers.flatMap((s) => SIM_HOSTS[s.kind].map((host) => `${s.id}:${host}`));
    svc.extra = { ...svc.extra, links: [...(Array.isArray(svc.extra?.links) ? svc.extra.links : []), ...names] };
    svc.volumes.push(file(CA_FILE, SIM_CA_PATH, kit.ca.cert));
    svc.simulated = [...(svc.simulated ? [svc.simulated] : []), ...servers.map((s) => s.id)].join(',');
    if (!USES_NODE.has(svc.kind)) continue;
    if (svc.env.some((e) => e.key === 'NODE_EXTRA_CA_CERTS' && e.value)) warn(svc.id, `NODE_EXTRA_CA_CERTS is already set, so it does not trust the simulator. Add the certificate in ${SIM_CA_PATH} to that file, or leave the variable out while testing.`);
    else fill(svc, 'NODE_EXTRA_CA_CERTS', SIM_CA_PATH);
  }
  return { stack, issues };
}

/** Takes what withSimulators() added back out of a service read from a compose file or a container. */
export function cleanImported(svc) {
  const added = (target = '') => target === SIM_CA_PATH || target.startsWith(`${SIM_DIR}/`);
  svc.volumes = svc.volumes.filter((v) => !added(v.target));
  svc.env = svc.env.filter((e) => !(e.key === 'NODE_EXTRA_CA_CERTS' && e.value === SIM_CA_PATH));
  const hosts = new Set(Object.values(SIM_HOSTS).flat());
  for (const [key, keep] of [['configs', (c) => !added(c?.target)], ['links', (l) => !hosts.has(String(l).split(':')[1])]]) {
    if (!Array.isArray(svc.extra[key])) continue;
    svc.extra[key] = svc.extra[key].filter(keep);
    if (!svc.extra[key].length) delete svc.extra[key];
  }
  if (svc.extra.labels && !Array.isArray(svc.extra.labels)) {
    delete svc.extra.labels['quay.simulator'];
    if (!Object.keys(svc.extra.labels).length) delete svc.extra.labels;
  }
  return svc;
}

/**
 * Draws the lines a newly added simulator needs to its own kind: phones to the servers they
 * belong to. Your own services are never moved to a simulator without being asked.
 */
export function linkNewSimulator(stack, id) {
  const added = stack.services.find((s) => s.id === id);
  if (!isSimulator(added)) return;
  const link = (from, to) => {
    if (from && to && !dependsOn(from, to.id)) from.dependsOn.push({ service: to.id, condition: 'auto' });
  };
  const first = (kind) => stack.services.find((s) => s.kind === kind);
  const all = (kind) => stack.services.filter((s) => s.kind === kind);
  if (added.kind === 'iphone') {
    link(added, first('nanomdm'));
    link(added, first('apple-server'));
  } else if (added.kind === 'samsung') link(added, first('google-server'));
  else if (added.kind === 'windows') link(added, stack.services.find(isWindowsServer));
  else if (added.kind === 'apple-server') all('iphone').filter((p) => !all('apple-server').some((a) => dependsOn(p, a.id))).forEach((p) => link(p, added));
  else if (added.kind === 'google-server') all('samsung').filter((p) => !all('google-server').some((g) => dependsOn(p, g.id))).forEach((p) => link(p, added));
}

const APPS = new Set(['nestjs', 'node', 'php', 'custom']);
/** Variables only a server for Windows devices has. */
const WINDOWS_SERVER = /^(MTLS_CLIENT_CERT_HEADER|SYNCML_[A-Z_]+|MDM_MANAGEMENT_URL)$/;
const isWindowsServer = (s) => APPS.has(s.kind) && s.env.some((e) => WINDOWS_SERVER.test(e.key));
/** What a simulated PC can enrol in, the likeliest first. */
export const windowsServers = (stack) => stack.services.filter((s) => ['nestjs', 'node', 'php', 'custom', 'nginx', 'proxy'].includes(s.kind)).sort((a, b) => isWindowsServer(b) - isWindowsServer(a));
/** The services that can be sent to a simulated server, the likeliest first. */
export function simulatorClients(stack, sim) {
  if (sim.kind === 'apple-server') return [...stack.services.filter((s) => s.kind === 'nanomdm'), ...stack.services.filter((s) => APPS.has(s.kind))];
  return sim.kind === 'google-server' ? stack.services.filter((s) => APPS.has(s.kind)) : [];
}

const REAL = { 'apple-server': /(^|\.)(apple|mzstatic)\.com$/i, 'google-server': /(^|\.)(googleapis|google)\.com$/i };
const ABOUT_KEY = { 'apple-server': /(^|_)(IOS|APPLE|APNS?|MDM|NANO\w*|DEP|VPP|ACME|SCEP|ITUNES)(_|$)/i, 'google-server': /(^|_)(ANDROID|GOOGLE|FCM|FIREBASE|AMAPI|PUBSUB)(_|$)/i };

/**
 * Where the addresses in a service's variables lead while it is sent to `sim`:
 *   sim      this simulator answers            stack    another service on the canvas
 *   real     still the real Apple or Google    self     the service's own container
 *   outside  a server that is not on this canvas
 */
export function addressesFor(stack, sim, svc) {
  const out = [];
  for (const e of svc.env || []) {
    const value = expand(stack, svc, e.value || '').trim();
    const m = /^(?:([a-z][a-z0-9+.-]*):\/\/(?:[^@/\s]*@)?)?([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)(?::\d+)?(?:[/?#]|$)/i.exec(value);
    if (!m) continue;
    const host = m[2].toLowerCase();
    const real = REAL[sim.kind].test(host);
    // Without http:// in front, only a name that is surely a server counts: not "true" or "cert.pem".
    if (!real && (!/^https?$/i.test(m[1] || '') || !ABOUT_KEY[sim.kind].test(e.key))) continue;
    const where = SIM_HOSTS[sim.kind].includes(host) ? 'sim' : real ? 'real' : stack.services.some((s) => s.id === host || s.containerName === host) ? 'stack' : /^(localhost|127\.|0\.0\.0\.0)/.test(host) ? 'self' : 'outside';
    out.push({ key: e.key, host, where });
  }
  return out;
}
