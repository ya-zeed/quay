// Service templates and the starter stack. Shared by the server and the browser.

export const KINDS = {
  nestjs: { label: 'NestJS', color: '#EA2845', match: /nest/i },
  angular: { label: 'Angular', color: '#DD0031', match: /angular|nginx/i },
  postgres: { label: 'PostgreSQL', color: '#6C9BD9', match: /postgres|postgis|timescale|pgvector/i },
  redis: { label: 'Redis', color: '#FF5A4F', match: /redis|valkey|dragonfly/i },
  mqtt: { label: 'MQTT broker', color: '#B46BD6', match: /mosquitto|emqx|mqtt|vernemq|hivemq/i },
  'step-ca': { label: 'step-ca', color: '#F2C230', match: /step-ca|smallstep/i },
  nanomdm: { label: 'NanoMDM', color: '#9FB3CC', match: /nanomdm|micromdm/i },
  proxy: { label: 'HTTPS proxy', color: '#2FC1A6', match: /(^|[\/\s])(caddy|traefik|haproxy|nginx-proxy-manager|nginx-proxy)(:|\s|$)/i },
  nginx: { label: 'nginx', color: '#3BC46A', match: /(^|[\/\s])nginx(-unprivileged)?(:|\s|$)/i },
  custom: { label: 'Service', color: '#5CC8E8', match: null },
};

export function detectKind(image = '', name = '') {
  const hay = `${image} ${name}`;
  for (const [kind, def] of Object.entries(KINDS)) {
    if (kind === 'custom' || kind === 'nestjs' || kind === 'angular') continue;
    if (def.match?.test(hay)) return kind;
  }
  if (/(^|[^a-z])(front|frontend|web|webapp|ui|angular|nginx)([^a-z]|$)/i.test(hay)) return 'angular';
  if (/(^|[^a-z])(api|backend|server|nest|nestjs)([^a-z]|$)/i.test(hay)) return 'nestjs';
  return 'custom';
}

const env = (key, value, secret = false) => ({ key, value, secret });
const port = (host, container, access = 'public', protocol = 'tcp') => ({ host, container, access, protocol, hostIp: '' });
const vol = (source, target, type = 'volume', readOnly = false) => ({ type, source, target, readOnly });
const hc = (test, interval = '10s', timeout = '5s', retries = 5, startPeriod = '') => ({ test, interval, timeout, retries, startPeriod });
// A check Quay makes from outside the container: http, https, tcp, or tls (certificate only).
const probe = (type, portNumber, path = '') => ({ type, port: String(portNumber), path });

export function blankService(id, kind = 'custom') {
  return {
    id,
    kind,
    source: { type: 'image', image: '', context: '', dockerfile: '', target: '' },
    containerName: '',
    command: '',
    restart: 'unless-stopped',
    env: [],
    ports: [],
    volumes: [],
    healthcheck: null,
    dependsOn: [],
    resources: { cpus: '', memory: '' },
    probes: [],
    routes: [],
    extra: {},
    position: { x: 0, y: 0 },
  };
}

const TEMPLATES = {
  nestjs: (id) => ({
    source: { type: 'build', image: `registry.example.com/${id}:1.0.0`, context: `./${id}`, dockerfile: 'Dockerfile', target: '' },
    env: [env('NODE_ENV', 'production'), env('PORT', '3000')],
    ports: [port(3000, 3000)],
    healthcheck: hc('wget -qO- http://127.0.0.1:3000/health || exit 1', '15s', '5s', 5, '20s'),
  }),
  angular: (id) => ({
    source: { type: 'build', image: `registry.example.com/${id}:1.0.0`, context: `./${id}`, dockerfile: 'Dockerfile', target: '' },
    ports: [port(8080, 80)],
    healthcheck: hc('wget -qO- http://127.0.0.1:80/ >/dev/null || exit 1', '30s', '5s', 3),
  }),
  postgres: () => ({
    source: { type: 'image', image: 'postgres:16-alpine', context: '', dockerfile: '', target: '' },
    env: [env('POSTGRES_USER', 'app'), env('POSTGRES_PASSWORD', 'change-me', true), env('POSTGRES_DB', 'app')],
    ports: [port(5432, 5432, 'dev')],
    volumes: [vol('postgres-data', '/var/lib/postgresql/data')],
    healthcheck: hc('pg_isready -U $${POSTGRES_USER} -d $${POSTGRES_DB}'),
  }),
  redis: () => ({
    source: { type: 'image', image: 'redis:7-alpine', context: '', dockerfile: '', target: '' },
    command: 'redis-server --appendonly yes',
    ports: [port(6379, 6379, 'dev')],
    volumes: [vol('redis-data', '/data')],
    healthcheck: hc('redis-cli ping | grep -q PONG'),
  }),
  mqtt: () => ({
    source: { type: 'image', image: 'eclipse-mosquitto:2.0', context: '', dockerfile: '', target: '' },
    ports: [port(1883, 1883), port(9001, 9001, 'dev')],
    volumes: [
      vol('./mosquitto/mosquitto.conf', '/mosquitto/config/mosquitto.conf', 'bind', true),
      vol('mosquitto-data', '/mosquitto/data'),
    ],
    healthcheck: hc("mosquitto_sub -h 127.0.0.1 -t '$$SYS/broker/uptime' -C 1 -W 3 >/dev/null || exit 1", '15s', '5s', 5),
    probes: [probe('tcp', 1883)],
  }),
  'step-ca': () => ({
    source: { type: 'image', image: 'smallstep/step-ca:0.28.1', context: '', dockerfile: '', target: '' },
    env: [
      env('DOCKER_STEPCA_INIT_NAME', 'Internal CA'),
      env('DOCKER_STEPCA_INIT_DNS_NAMES', 'step-ca,localhost'),
      env('DOCKER_STEPCA_INIT_REMOTE_MANAGEMENT', 'true'),
      env('DOCKER_STEPCA_INIT_PASSWORD', 'change-me', true),
    ],
    ports: [port(9000, 9000, 'dev')],
    volumes: [vol('step-ca-data', '/home/step')],
    healthcheck: hc('step ca health 2>/dev/null | grep -q "^ok"', '15s', '5s', 5, '20s'),
    // Also watches the CA's certificate chain for expiry.
    probes: [probe('https', 9000, '/health')],
  }),
  nanomdm: () => ({
    source: { type: 'image', image: 'ghcr.io/micromdm/nanomdm:v0.8.0', context: '', dockerfile: '', target: '' },
    command: '-ca /app/certs/ca.pem -api ${{NANOMDM_API_KEY}} -storage pgsql -storage-dsn ${{NANOMDM_STORAGE_DSN}} -listen :9000',
    env: [
      env('NANOMDM_API_KEY', 'change-me', true),
      env('NANOMDM_STORAGE_DSN', 'postgres://nanomdm:change-me@postgres:5432/nanomdm?sslmode=disable', true),
    ],
    ports: [port(9002, 9000)],
    volumes: [vol('./nanomdm/certs', '/app/certs', 'bind', true)],
    // The NanoMDM image has no shell, so Docker cannot run a health command inside it.
    // Quay checks it from outside instead.
    healthcheck: null,
    probes: [probe('http', 9000, '/version')],
  }),
  proxy: () => ({
    source: { type: 'image', image: 'caddy:2.8-alpine', context: '', dockerfile: '', target: '' },
    ports: [port(80, 80), port(443, 443)],
    volumes: [
      // Quay writes this file from the routes below.
      { ...vol('./Caddyfile', '/etc/caddy/Caddyfile', 'bind', true), generated: 'Caddyfile' },
      vol('caddy-data', '/data'),
      vol('caddy-config', '/config'),
    ],
    healthcheck: hc('wget -qO- http://127.0.0.1:2019/config/ >/dev/null || exit 1', '30s', '5s', 3),
    routes: [],
  }),
  nginx: () => ({
    source: { type: 'image', image: 'nginx:1.27-alpine', context: '', dockerfile: '', target: '' },
    ports: [port(8081, 80)],
    volumes: [
      // Quay writes this file from the routes below. With no routes nginx serves the files
      // in /usr/share/nginx/html.
      { ...vol('./nginx.conf', '/etc/nginx/conf.d/default.conf', 'bind', true), generated: 'nginx.conf' },
    ],
    healthcheck: hc('wget -qO- http://127.0.0.1/nginx-health >/dev/null || exit 1', '30s', '5s', 3),
    probes: [probe('http', 80, '/nginx-health')],
    routes: [],
  }),
  custom: () => ({}),
};

export function uniqueId(base, taken) {
  const clean = String(base || 'service').toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '') || 'service';
  if (!taken.includes(clean)) return clean;
  let n = 2;
  while (taken.includes(`${clean}-${n}`)) n += 1;
  return `${clean}-${n}`;
}

export function createService(kind, takenIds = [], preferredId) {
  const defaults = { nestjs: 'api', angular: 'web', postgres: 'postgres', redis: 'redis', mqtt: 'mqtt', 'step-ca': 'step-ca', nanomdm: 'nanomdm', proxy: 'proxy', nginx: 'nginx', custom: 'service' };
  const id = uniqueId(preferredId || defaults[kind] || 'service', takenIds);
  return { ...blankService(id, kind), ...(TEMPLATES[kind] || TEMPLATES.custom)(id) };
}

const hostPortsOf = (services) => services.flatMap((s) => s.ports.filter((p) => p.host !== '' && p.host != null).map((p) => String(p.host)));

function freeHostPort(wanted, taken) {
  let n = Number(wanted);
  if (!Number.isInteger(n) || n < 1) return '';
  while (taken.includes(String(n)) && n < 65535) n += 1;
  taken.push(String(n));
  return String(n);
}

/**
 * A service for an image that is already on the machine. `image` is
 * { ref, exposedPorts: [{ port, protocol }], volumes: [path] } as the server lists it.
 * Known images (PostgreSQL, Redis, nginx and so on) start from their template; anything
 * else starts from what the image itself declares.
 */
export function serviceFromImage(image, services = []) {
  const ref = image.ref;
  const takenIds = services.map((s) => s.id);
  const takenPorts = hostPortsOf(services);
  const repo = ref.split('@')[0].split('/').pop().split(':')[0];
  const kind = detectKind(ref, '');
  const templated = !['custom', 'nestjs', 'angular'].includes(kind);

  if (templated) {
    const svc = createService(kind, takenIds);
    svc.source = { type: 'image', image: ref, context: '', dockerfile: '', target: '' };
    for (const p of svc.ports) if (p.host !== '' && p.host != null) p.host = freeHostPort(p.host, takenPorts);
    return svc;
  }

  const svc = blankService(uniqueId(repo, takenIds), kind);
  svc.source.image = ref;
  // Ports below 1024 are often taken on a workstation (and need extra rights), so 80 becomes 8080.
  svc.ports = (image.exposedPorts || []).map((e) => port(freeHostPort(e.port < 1024 ? e.port + 8000 : e.port, takenPorts), String(e.port), 'dev', e.protocol || 'tcp'));
  svc.volumes = (image.volumes || []).map((target) => vol(`${svc.id}-${target.split('/').filter(Boolean).pop() || 'data'}`, target));
  return svc;
}

/** A copy of a service that can sit next to the original: new name, free host ports. */
export function duplicateService(original, services) {
  const copy = structuredClone(original);
  copy.id = uniqueId(`${original.id}-copy`, services.map((s) => s.id));
  copy.containerName = '';
  delete copy.boundContainer;
  const takenPorts = hostPortsOf(services);
  for (const p of copy.ports) if (p.host !== '' && p.host != null) p.host = freeHostPort(p.host, takenPorts);
  // Named volumes hold data; the copy gets its own instead of sharing the original's.
  for (const v of copy.volumes) if (!v.raw && v.type === 'volume' && v.source) v.source = `${v.source}-copy`;
  copy.position = { x: original.position.x + 40, y: original.position.y + 40 };
  return copy;
}

const dep = (service) => ({ service, condition: 'auto' });

// The stack described in the brief: two NestJS backends, PostgreSQL, Redis, MQTT,
// an Angular frontend, step-ca and NanoMDM. Names and wiring are a starting point.
export function starterStack() {
  const web = createService('angular', [], 'web');
  const api1 = createService('nestjs', [], 'api-1');
  const api2 = createService('nestjs', [], 'api-2');
  const postgres = createService('postgres');
  const redis = createService('redis');
  const mqtt = createService('mqtt');
  const stepca = createService('step-ca');
  const nanomdm = createService('nanomdm');

  const shared = [
    env('DATABASE_URL', 'postgres://${{postgres.POSTGRES_USER}}:${{postgres.POSTGRES_PASSWORD}}@postgres:5432/${{postgres.POSTGRES_DB}}', true),
    env('REDIS_URL', 'redis://redis:6379'),
    env('MQTT_URL', 'mqtt://mqtt:1883'),
  ];
  api1.env.push(...shared.map((e) => ({ ...e })), env('JWT_SECRET', 'change-me', true));
  api1.dependsOn = [dep('postgres'), dep('redis'), dep('mqtt')];

  api2.ports = [port(3001, 3000)];
  api2.env.push(
    ...shared.map((e) => ({ ...e })),
    env('STEP_CA_URL', 'https://step-ca:9000'),
    env('NANOMDM_URL', 'http://nanomdm:9000'),
    env('NANOMDM_API_KEY', '${{nanomdm.NANOMDM_API_KEY}}', true),
  );
  api2.dependsOn = [dep('postgres'), dep('redis'), dep('mqtt'), dep('step-ca'), dep('nanomdm')];

  nanomdm.env.find((e) => e.key === 'NANOMDM_STORAGE_DSN').value =
    'postgres://${{postgres.POSTGRES_USER}}:${{postgres.POSTGRES_PASSWORD}}@postgres:5432/${{postgres.POSTGRES_DB}}?sslmode=disable';
  nanomdm.dependsOn = [dep('postgres')];

  web.dependsOn = [dep('api-1'), dep('api-2')];

  web.position = { x: 0, y: 190 };
  api1.position = { x: 360, y: 40 };
  api2.position = { x: 360, y: 360 };
  nanomdm.position = { x: 720, y: 500 };
  stepca.position = { x: 720, y: 690 };
  postgres.position = { x: 1080, y: 0 };
  redis.position = { x: 1080, y: 190 };
  mqtt.position = { x: 1080, y: 380 };

  return {
    version: 1,
    name: 'my-stack',
    projectDir: '',
    services: [web, api1, api2, nanomdm, stepca, postgres, redis, mqtt],
    extraTop: {},
  };
}
