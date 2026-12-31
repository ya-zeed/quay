// Service templates and the starter stack. Shared by the server and the browser.
import { SIM_IMAGE, simCommand } from './simulators.js';

// The order the Add window lists the groups in.
export const GROUPS = ['Your apps', 'Databases', 'Messaging', 'Web and proxy', 'Tools', 'Monitoring', 'Identity and devices', 'Simulators', 'Other'];

// `web` is the container port that serves a page a browser can open: a number, null for
// services that do not speak HTTP, or left out to mean "the first published port".
export const KINDS = {
  nestjs: { label: 'NestJS', group: 'Your apps', hint: 'API from your Dockerfile', color: '#EA2845', match: /nest/i },
  angular: { label: 'Angular', group: 'Your apps', hint: 'Built site served on port 80', color: '#DD0031', match: /angular|nginx/i },
  node: { label: 'Node.js', group: 'Your apps', hint: 'Node app from your Dockerfile', color: '#6CC24A', match: null },
  php: { label: 'PHP / Laravel', group: 'Your apps', hint: 'PHP app from your Dockerfile', color: '#A0A8E0', match: null },
  postgres: { label: 'PostgreSQL', group: 'Databases', hint: 'Relational database', color: '#6C9BD9', web: null, match: /postgres|postgis|timescale|pgvector/i },
  mysql: { label: 'MySQL', group: 'Databases', hint: 'Relational database', color: '#5BA3D0', web: null, match: /(^|[\/\s])(mysql|mysql-server|percona)(:|\s|$)/i },
  mariadb: { label: 'MariaDB', group: 'Databases', hint: 'MySQL-compatible database', color: '#D9A066', web: null, match: /mariadb/i },
  mongo: { label: 'MongoDB', group: 'Databases', hint: 'Document database', color: '#4DB33D', web: null, match: /(^|[\/\s])(mongo|mongodb|mongodb-community-server)(:|\s|$)/i },
  minio: { label: 'MinIO', group: 'Databases', hint: 'S3-compatible file storage', color: '#E2526E', web: 9001, match: /(^|[\/\s])minio(:|\s|$)/i },
  redis: { label: 'Redis', group: 'Databases', hint: 'Cache and key-value store', color: '#FF5A4F', web: null, match: /redis|valkey|dragonfly/i },
  mqtt: { label: 'MQTT broker', group: 'Messaging', hint: 'Mosquitto, for devices', color: '#B46BD6', web: null, match: /mosquitto|emqx|mqtt|vernemq|hivemq/i },
  rabbitmq: { label: 'RabbitMQ', group: 'Messaging', hint: 'Message queue', color: '#FF7A1A', web: 15672, match: /rabbitmq/i },
  nats: { label: 'NATS', group: 'Messaging', hint: 'Messaging with JetStream', color: '#27AAE1', web: 8222, match: /(^|[\/\s])nats(-server)?(:|\s|$)/i },
  proxy: { label: 'HTTPS proxy', group: 'Web and proxy', hint: 'Caddy, automatic certificates', color: '#2FC1A6', match: /(^|[\/\s])(caddy|traefik|haproxy|nginx-proxy-manager|nginx-proxy)(:|\s|$)/i },
  nginx: { label: 'nginx', group: 'Web and proxy', hint: 'Serves a site, forwards paths', color: '#3BC46A', match: /(^|[\/\s])nginx(-unprivileged)?(:|\s|$)/i },
  adminer: { label: 'Adminer', group: 'Tools', hint: 'Web page for SQL databases', color: '#7DB1D9', web: 8080, match: /(^|[\/\s])adminer(:|\s|$)/i },
  pgadmin: { label: 'pgAdmin', group: 'Tools', hint: 'Web page for PostgreSQL', color: '#6C9BD9', web: 80, match: /pgadmin/i },
  redisinsight: { label: 'Redis Insight', group: 'Tools', hint: 'Web page for Redis', color: '#FF5A4F', web: 5540, match: /redis-?insight/i },
  mailpit: { label: 'Mailpit', group: 'Tools', hint: 'Catches test mail', color: '#5CC8E8', web: 8025, match: /mailpit/i },
  gotenberg: { label: 'Gotenberg', group: 'Tools', hint: 'HTML and documents to PDF', color: '#F2C230', web: null, match: /gotenberg/i },
  meilisearch: { label: 'Meilisearch', group: 'Tools', hint: 'Search engine', color: '#FF5CAA', web: 7700, match: /meilisearch/i },
  signoz: { label: 'SigNoz', group: 'Monitoring', hint: 'Traces, metrics and logs', color: '#F26A4B', web: 8080, guide: 'signoz', match: /(^|[\/\s])signoz\/signoz(:|\s|$)/i },
  otelcol: { label: 'OTLP collector', group: 'Monitoring', hint: 'Receives OpenTelemetry data', color: '#8FA3FF', web: null, hidden: true, match: /otel-collector|opentelemetry-collector/i },
  clickhouse: { label: 'ClickHouse', group: 'Databases', hint: 'Analytics database', color: '#FFCC33', web: null, hidden: true, match: /clickhouse/i },
  grafana: { label: 'Grafana', group: 'Monitoring', hint: 'Dashboards', color: '#F58B3C', web: 3000, match: /(^|[\/\s])grafana(-oss|-enterprise)?(:|\s|$)/i },
  prometheus: { label: 'Prometheus', group: 'Monitoring', hint: 'Collects metrics', color: '#E6522C', web: 9090, match: /(^|[\/\s])prometheus(:|\s|$)/i },
  keycloak: { label: 'Keycloak', group: 'Identity and devices', hint: 'Sign-in and single sign-on', color: '#7FB5E6', web: 8080, match: /keycloak/i },
  'step-ca': { label: 'step-ca', group: 'Identity and devices', hint: 'Private certificate authority', color: '#F2C230', web: null, match: /step-ca|smallstep/i },
  nanomdm: { label: 'NanoMDM', group: 'Identity and devices', hint: 'Apple device management', color: '#9FB3CC', match: /nanomdm|micromdm/i },
  'apple-server': { label: 'Apple server', group: 'Simulators', hint: 'Stands in for APNs, DEP and VPP', color: '#D5DDE8', web: null, match: null },
  'google-server': { label: 'Google server', group: 'Simulators', hint: 'Stands in for Android management and FCM', color: '#6FA8F5', web: null, match: null },
  iphone: { label: 'iPhone', group: 'Simulators', hint: 'Enrols, receives settings and answers', color: '#D5DDE8', web: null, match: null },
  samsung: { label: 'Samsung', group: 'Simulators', hint: 'Enrols, receives settings and answers', color: '#8FA3FF', web: null, match: null },
  windows: { label: 'Windows PC', group: 'Simulators', hint: 'Enrols from a link, receives and answers', color: '#4CC2FF', web: null, match: null },
  custom: { label: 'Service', group: 'Other', hint: 'Set the image yourself', color: '#5CC8E8', match: null },
};

// Checked in this order, so "redis-insight" is not taken for Redis and "pgadmin" not for PostgreSQL.
const DETECT_ORDER = [
  'otelcol', 'signoz', 'clickhouse', 'minio', 'redisinsight', 'pgadmin', 'adminer', 'mailpit', 'gotenberg', 'meilisearch', 'grafana', 'prometheus', 'keycloak', 'rabbitmq', 'nats',
  'mariadb', 'mysql', 'mongo', 'postgres', 'redis', 'mqtt', 'step-ca', 'nanomdm', 'proxy', 'nginx',
];

export function detectKind(image = '', name = '') {
  const hay = `${image} ${name}`;
  for (const kind of DETECT_ORDER) {
    if (KINDS[kind].match?.test(hay)) return kind;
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

// The programs come with Quay and are added when the stack is deployed: see simulators.js.
// The servers are published on this machine only, for a backend that runs outside Docker.
const simulator = (kind, id, hostPort) => ({
  source: { type: 'image', image: SIM_IMAGE, context: '', dockerfile: '', target: '' },
  command: simCommand(kind),
  ports: hostPort ? [{ ...port(hostPort, 8080, 'dev'), hostIp: '127.0.0.1' }] : [],
  volumes: [vol(`${id}-data`, '/data')],
  healthcheck: hc('wget -qO- http://127.0.0.1:8080/health >/dev/null || exit 1', '5s', '5s', 5),
});

const TEMPLATES = {
  nestjs: (id) => ({
    source: { type: 'build', image: `registry.example.com/${id}:1.0.0`, context: `./${id}`, dockerfile: 'Dockerfile', target: '' },
    env: [env('NODE_ENV', 'production'), env('PORT', '3000')],
    ports: [port(3000, 3000)],
    // Checks that the port answers, on HTTP or HTTPS and whatever the routes are. It follows
    // the PORT variable, so changing the port does not leave the check behind.
    healthcheck: hc(`node -e "require('net').connect(process.env.PORT||3000,'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"`, '15s', '5s', 5, '20s'),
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
    // Quay writes the broker's configuration and its start script, so it runs without a
    // hand-made mosquitto.conf. Users and the login rule are set from the Manage tab.
    volumes: [
      { ...vol('./mosquitto.conf', '/mosquitto/config/mosquitto.conf', 'bind', true), generated: 'mosquitto.conf' },
      { ...vol('./mosquitto-start.sh', '/mosquitto/quay-start.sh', 'bind', true), generated: 'mosquitto-start.sh' },
      vol('mosquitto-data', '/mosquitto/data'),
    ],
    command: 'sh /mosquitto/quay-start.sh',
    healthcheck: hc('nc -z 127.0.0.1 1883 || exit 1', '15s', '5s', 5),
    probes: [probe('tcp', 1883)],
    mqtt: { anonymous: true, websockets: true },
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
    source: { type: 'image', image: 'ghcr.io/micromdm/nanomdm:0.9.0', context: '', dockerfile: '', target: '' },
    // NanoMDM 0.9 and newer also read NANOMDM_STORAGE, NANOMDM_STORAGE_DSN and
    // NANOMDM_STORAGE_OPTIONS from the environment and add them to the flags, so a
    // variable with one of those names next to its flag gives the value twice.
    command: '-ca /app/certs/ca.pem -api ${{NANOMDM_API_KEY}} -storage pgsql -storage-dsn ${{MDM_STORAGE_DSN}} -listen :9000',
    env: [
      env('NANOMDM_API_KEY', 'change-me', true),
      env('MDM_STORAGE_DSN', 'postgres://nanomdm:change-me@postgres:5432/nanomdm?sslmode=disable', true),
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
  node: (id) => ({
    source: { type: 'build', image: `registry.example.com/${id}:1.0.0`, context: `./${id}`, dockerfile: 'Dockerfile', target: '' },
    env: [env('NODE_ENV', 'production'), env('PORT', '3000')],
    ports: [port(3000, 3000)],
    healthcheck: hc(`node -e "require('net').connect(process.env.PORT||3000,'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"`, '15s', '5s', 5, '20s'),
    probes: [probe('tcp', 3000)],
  }),
  php: (id) => ({
    source: { type: 'build', image: `registry.example.com/${id}:1.0.0`, context: `./${id}`, dockerfile: 'Dockerfile', target: '' },
    env: [env('APP_ENV', 'production')],
    ports: [port(8000, 80)],
    probes: [probe('http', 80, '/')],
  }),
  mysql: () => ({
    source: { type: 'image', image: 'mysql:8.4', context: '', dockerfile: '', target: '' },
    env: [env('MYSQL_DATABASE', 'app'), env('MYSQL_USER', 'app'), env('MYSQL_PASSWORD', 'change-me', true), env('MYSQL_ROOT_PASSWORD', 'change-me', true)],
    ports: [port(3306, 3306, 'dev')],
    volumes: [vol('mysql-data', '/var/lib/mysql')],
    healthcheck: hc('mysqladmin ping -h 127.0.0.1 -uroot -p"$${MYSQL_ROOT_PASSWORD}" --silent', '10s', '5s', 10, '30s'),
  }),
  mariadb: () => ({
    source: { type: 'image', image: 'mariadb:11.4', context: '', dockerfile: '', target: '' },
    env: [env('MARIADB_DATABASE', 'app'), env('MARIADB_USER', 'app'), env('MARIADB_PASSWORD', 'change-me', true), env('MARIADB_ROOT_PASSWORD', 'change-me', true)],
    ports: [port(3306, 3306, 'dev')],
    volumes: [vol('mariadb-data', '/var/lib/mysql')],
    healthcheck: hc('healthcheck.sh --connect --innodb_initialized', '10s', '5s', 10, '30s'),
  }),
  mongo: () => ({
    source: { type: 'image', image: 'mongo:7.0', context: '', dockerfile: '', target: '' },
    env: [env('MONGO_INITDB_ROOT_USERNAME', 'root'), env('MONGO_INITDB_ROOT_PASSWORD', 'change-me', true)],
    ports: [port(27017, 27017, 'dev')],
    volumes: [vol('mongo-data', '/data/db')],
    healthcheck: hc(`mongosh --quiet --eval "db.adminCommand('ping').ok" | grep -q 1`, '10s', '5s', 10, '20s'),
  }),
  minio: () => ({
    // MinIO no longer publishes its own image; this is the open-source server built by Chainguard,
    // who offer only the "latest" tag for free.
    source: { type: 'image', image: 'cgr.dev/chainguard/minio:latest', context: '', dockerfile: '', target: '' },
    // The S3 API is on 9000 and the web console on 9001.
    command: 'server /data --console-address :9001',
    // MinIO refuses a root password shorter than 8 characters.
    env: [env('MINIO_ROOT_USER', 'minio'), env('MINIO_ROOT_PASSWORD', 'change-me-please', true)],
    ports: [port(9000, 9000, 'dev'), port(9001, 9001, 'dev')],
    volumes: [vol('minio-data', '/data')],
    probes: [probe('http', 9000, '/minio/health/live')],
  }),
  rabbitmq: () => ({
    source: { type: 'image', image: 'rabbitmq:3.13-management-alpine', context: '', dockerfile: '', target: '' },
    env: [env('RABBITMQ_DEFAULT_USER', 'app'), env('RABBITMQ_DEFAULT_PASS', 'change-me', true)],
    ports: [port(5672, 5672, 'dev'), port(15672, 15672, 'dev')],
    volumes: [vol('rabbitmq-data', '/var/lib/rabbitmq')],
    healthcheck: hc('rabbitmq-diagnostics -q ping', '15s', '10s', 5, '30s'),
    probes: [probe('tcp', 5672)],
  }),
  nats: () => ({
    source: { type: 'image', image: 'nats:2.10-alpine', context: '', dockerfile: '', target: '' },
    // JetStream with its data kept in a volume, and the monitoring page on 8222.
    command: '-js -sd /data -m 8222',
    ports: [port(4222, 4222, 'dev'), port(8222, 8222, 'dev')],
    volumes: [vol('nats-data', '/data')],
    healthcheck: hc('wget -qO- http://127.0.0.1:8222/healthz >/dev/null || exit 1', '15s', '5s', 5),
    probes: [probe('http', 8222, '/healthz')],
  }),
  adminer: () => ({
    source: { type: 'image', image: 'adminer:4', context: '', dockerfile: '', target: '' },
    ports: [port(8080, 8080, 'dev')],
    probes: [probe('http', 8080, '/')],
  }),
  pgadmin: () => ({
    source: { type: 'image', image: 'dpage/pgadmin4:8', context: '', dockerfile: '', target: '' },
    env: [env('PGADMIN_DEFAULT_EMAIL', 'admin@example.com'), env('PGADMIN_DEFAULT_PASSWORD', 'change-me', true)],
    ports: [port(5050, 80, 'dev')],
    volumes: [vol('pgadmin-data', '/var/lib/pgadmin')],
    probes: [probe('http', 80, '/misc/ping')],
  }),
  redisinsight: () => ({
    source: { type: 'image', image: 'redis/redisinsight:2.60', context: '', dockerfile: '', target: '' },
    ports: [port(5540, 5540, 'dev')],
    volumes: [vol('redisinsight-data', '/data')],
    probes: [probe('http', 5540, '/api/health/')],
  }),
  mailpit: () => ({
    source: { type: 'image', image: 'axllent/mailpit:v1.21', context: '', dockerfile: '', target: '' },
    // Apps send mail to port 1025; the inbox page is on 8025.
    ports: [port(1025, 1025, 'dev'), port(8025, 8025, 'dev')],
    probes: [probe('http', 8025, '/readyz')],
  }),
  gotenberg: () => ({
    source: { type: 'image', image: 'gotenberg/gotenberg:8', context: '', dockerfile: '', target: '' },
    ports: [port(3000, 3000, 'dev')],
    healthcheck: hc('curl -fsS http://127.0.0.1:3000/health >/dev/null || exit 1', '15s', '5s', 5, '10s'),
    probes: [probe('http', 3000, '/health')],
  }),
  meilisearch: () => ({
    source: { type: 'image', image: 'getmeili/meilisearch:v1.11', context: '', dockerfile: '', target: '' },
    // In production mode Meilisearch refuses to start with a key shorter than 16 characters.
    env: [env('MEILI_ENV', 'production'), env('MEILI_MASTER_KEY', 'change-me-to-a-long-random-key', true)],
    ports: [port(7700, 7700, 'dev')],
    volumes: [vol('meili-data', '/meili_data')],
    probes: [probe('http', 7700, '/health')],
  }),
  grafana: () => ({
    source: { type: 'image', image: 'grafana/grafana:11.4.0', context: '', dockerfile: '', target: '' },
    env: [env('GF_SECURITY_ADMIN_USER', 'admin'), env('GF_SECURITY_ADMIN_PASSWORD', 'change-me', true)],
    ports: [port(3030, 3000, 'dev')],
    volumes: [vol('grafana-data', '/var/lib/grafana')],
    probes: [probe('http', 3000, '/api/health')],
  }),
  prometheus: () => ({
    source: { type: 'image', image: 'prom/prometheus:v2.55.1', context: '', dockerfile: '', target: '' },
    ports: [port(9090, 9090, 'dev')],
    volumes: [vol('prometheus-data', '/prometheus')],
    healthcheck: hc('wget -qO- http://127.0.0.1:9090/-/healthy >/dev/null || exit 1', '15s', '5s', 5),
    probes: [probe('http', 9090, '/-/healthy')],
  }),
  keycloak: () => ({
    source: { type: 'image', image: 'quay.io/keycloak/keycloak:26.0', context: '', dockerfile: '', target: '' },
    // Development mode: plain HTTP and a built-in database. Change the command for production.
    command: 'start-dev',
    env: [env('KC_BOOTSTRAP_ADMIN_USERNAME', 'admin'), env('KC_BOOTSTRAP_ADMIN_PASSWORD', 'change-me', true)],
    ports: [port(8080, 8080, 'dev')],
    volumes: [vol('keycloak-data', '/opt/keycloak/data')],
    probes: [probe('http', 8080, '/')],
  }),
  'apple-server': (id) => simulator('apple-server', id, 8180),
  'google-server': (id) => simulator('google-server', id, 8181),
  iphone: (id) => simulator('iphone', id),
  samsung: (id) => simulator('samsung', id),
  windows: (id) => simulator('windows', id),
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
  const defaults = { nestjs: 'api', angular: 'web', node: 'app', php: 'app', custom: 'service' };
  // Every other kind is named after itself: postgres, rabbitmq, grafana.
  const id = uniqueId(preferredId || defaults[kind] || (TEMPLATES[kind] ? kind : 'service'), takenIds);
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

/** Moves a new service's host ports off the ones other services on the canvas already publish. */
export function avoidPortClashes(svc, services) {
  const taken = hostPortsOf(services);
  for (const p of svc.ports) if (p.host !== '' && p.host != null) p.host = freeHostPort(p.host, taken);
  return svc;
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

/**
 * A new service from one of the user's saved templates. It keeps the template's name when
 * that is free, and never shares a host port or a named volume with a service already here.
 */
export function serviceFromTemplate(service, services = []) {
  const copy = structuredClone(service);
  copy.id = uniqueId(service.id, services.map((s) => s.id));
  copy.containerName = '';
  delete copy.boundContainer;
  copy.dependsOn = (copy.dependsOn || []).filter((d) => services.some((s) => s.id === (d.service || d)));
  const takenPorts = hostPortsOf(services);
  for (const p of copy.ports) if (p.host !== '' && p.host != null) p.host = freeHostPort(p.host, takenPorts);
  const named = (v) => !v.raw && v.type === 'volume' && v.source;
  const takenVolumes = services.flatMap((s) => s.volumes.filter(named).map((v) => v.source));
  for (const v of copy.volumes) {
    if (!named(v) || !takenVolumes.includes(v.source)) continue;
    let n = 2;
    while (takenVolumes.includes(`${v.source}-${n}`)) n += 1;
    v.source = `${v.source}-${n}`;
    takenVolumes.push(v.source);
  }
  copy.position = { x: 0, y: 0 };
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

  nanomdm.env.find((e) => e.key === 'MDM_STORAGE_DSN').value =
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
