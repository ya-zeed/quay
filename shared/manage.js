// What Quay knows about signing in to the well-known services: which variables hold the
// login, how another service connects, and the canvas changes behind "set a password",
// "add a user" and "connect this service". Everything here edits the canvas only; the
// commands that run inside a live database are in server/manage.js.

const REF = /\$\{\{\s*(?:([A-Za-z0-9_.-]+)\.)?([A-Za-z0-9_]+)\s*\}\}/g;

/** Follows ${{service.KEY}} references and returns the text as the container will see it. */
export function expand(stack, svc, text, depth = 0) {
  if (typeof text !== 'string') return '';
  const out = text.replace(REF, (whole, refSvc, key) => {
    const target = refSvc ? stack.services.find((s) => s.id === refSvc) : svc;
    const entry = target?.env.find((e) => e.key === key);
    if (!entry || depth > 8) return whole;
    return expand(stack, target, entry.value || '', depth + 1);
  });
  return out.replace(/\$\$/g, '$');
}

export const valueOf = (stack, svc, key) => expand(stack, svc, svc.env.find((e) => e.key === key)?.value || '');

function upsert(svc, key, value, secret = false) {
  const entry = svc.env.find((e) => e.key === key);
  if (entry) Object.assign(entry, { value, secret: secret || entry.secret });
  else svc.env.push({ key, value, secret });
}

/**
 * The variables that hold each kind's main login, and how another service reaches it.
 * `scheme` and `port` build a URL; `urlVar` and `prefix` are the names other services
 * usually read.
 */
export const LOGINS = {
  postgres: { user: 'POSTGRES_USER', password: 'POSTGRES_PASSWORD', database: 'POSTGRES_DB', scheme: 'postgres', port: 5432, urlVar: 'DATABASE_URL', prefix: 'DB_' },
  mysql: { user: 'MYSQL_USER', password: 'MYSQL_PASSWORD', database: 'MYSQL_DATABASE', root: 'MYSQL_ROOT_PASSWORD', scheme: 'mysql', port: 3306, urlVar: 'DATABASE_URL', prefix: 'DB_' },
  mariadb: { user: 'MARIADB_USER', password: 'MARIADB_PASSWORD', database: 'MARIADB_DATABASE', root: 'MARIADB_ROOT_PASSWORD', scheme: 'mysql', port: 3306, urlVar: 'DATABASE_URL', prefix: 'DB_' },
  mongo: { user: 'MONGO_INITDB_ROOT_USERNAME', password: 'MONGO_INITDB_ROOT_PASSWORD', scheme: 'mongodb', port: 27017, urlVar: 'MONGO_URL', prefix: 'MONGO_', suffix: '/?authSource=admin' },
  // S3 clients take an endpoint and two keys, never one URL with the login inside.
  minio: { user: 'MINIO_ROOT_USER', password: 'MINIO_ROOT_PASSWORD', scheme: 'http', port: 9000, urlVar: 'S3_ENDPOINT', prefix: 'S3_', s3: true },
  redis: { password: 'REDIS_PASSWORD', scheme: 'redis', port: 6379, urlVar: 'REDIS_URL', prefix: 'REDIS_' },
  mqtt: { scheme: 'mqtt', port: 1883, urlVar: 'MQTT_URL', prefix: 'MQTT_' },
  rabbitmq: { user: 'RABBITMQ_DEFAULT_USER', password: 'RABBITMQ_DEFAULT_PASS', scheme: 'amqp', port: 5672, urlVar: 'AMQP_URL', prefix: 'RABBITMQ_' },
  nats: { scheme: 'nats', port: 4222, urlVar: 'NATS_URL', prefix: 'NATS_' },
};

/** Kinds whose first-run login lives in variables a person may want to set from one place. */
export const ADMIN_LOGINS = {
  ...LOGINS,
  pgadmin: { user: 'PGADMIN_DEFAULT_EMAIL', password: 'PGADMIN_DEFAULT_PASSWORD' },
  grafana: { user: 'GF_SECURITY_ADMIN_USER', password: 'GF_SECURITY_ADMIN_PASSWORD' },
  keycloak: { user: 'KC_BOOTSTRAP_ADMIN_USERNAME', password: 'KC_BOOTSTRAP_ADMIN_PASSWORD' },
};

export const canManage = (kind) => Boolean(ADMIN_LOGINS[kind]) || kind === 'nestjs' || kind === 'node' || kind === 'nanomdm';

// A password Quay writes into a URL or a start command has to survive both unquoted.
export const SAFE_PASSWORD = /^[A-Za-z0-9._~-]{4,128}$/;
export const SAFE_PASSWORD_HINT = 'Use 4 or more letters, digits, dots, dashes, underscores or tildes, so it also works inside a connection URL.';
const MQTT_USER = /^[A-Za-z0-9_]{1,32}$/;

const servicePort = (svc, fallback) => String(svc.ports.find((p) => p.container)?.container || fallback);

// ---- Redis password -----------------------------------------------------------------------

export const redisHasPassword = (svc) => svc.env.some((e) => e.key === 'REDIS_PASSWORD' && e.value) && /--requirepass\b/.test(svc.command || '');

/**
 * Makes Redis ask for a password: a secret variable, the start command, the health check,
 * and every other service's redis:// URL that points here. Returns the variables it changed
 * in other services, as "service.KEY".
 */
export function setRedisPassword(stack, id, password) {
  const svc = stack.services.find((s) => s.id === id);
  if (!svc) return [];
  if (!SAFE_PASSWORD.test(password || '')) throw new Error(SAFE_PASSWORD_HINT);
  upsert(svc, 'REDIS_PASSWORD', password, true);
  const base = (svc.command || 'redis-server').replace(/\s*--requirepass\s+\S+/g, '').trim() || 'redis-server';
  svc.command = `${base} --requirepass \${{REDIS_PASSWORD}}`;
  if (svc.healthcheck && !svc.healthcheck.disable && /redis-cli/.test(String(svc.healthcheck.test))) {
    svc.healthcheck.test = 'REDISCLI_AUTH="$${REDIS_PASSWORD}" redis-cli ping | grep -q PONG';
  }
  const changed = [];
  const plain = new RegExp(`redis://(?::[^@/\\s]*@)?${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[:/]|$)`, 'g');
  for (const other of stack.services) {
    if (other.id === id) continue;
    for (const e of other.env) {
      if (typeof e.value !== 'string' || !plain.test(e.value)) continue;
      plain.lastIndex = 0;
      e.value = e.value.replace(plain, `redis://:\${{${id}.REDIS_PASSWORD}}@${id}`);
      e.secret = true;
      changed.push(`${other.id}.${e.key}`);
    }
  }
  return changed;
}

/** Removes the password again, and takes it back out of the other services' URLs. */
export function clearRedisPassword(stack, id) {
  const svc = stack.services.find((s) => s.id === id);
  if (!svc) return [];
  svc.env = svc.env.filter((e) => e.key !== 'REDIS_PASSWORD');
  svc.command = (svc.command || '').replace(/\s*--requirepass\s+\S+/g, '').trim();
  if (svc.healthcheck && /REDISCLI_AUTH/.test(String(svc.healthcheck.test))) svc.healthcheck.test = 'redis-cli ping | grep -q PONG';
  const changed = [];
  const withAuth = `redis://:\${{${id}.REDIS_PASSWORD}}@${id}`;
  for (const other of stack.services) {
    for (const e of other.env) {
      if (typeof e.value === 'string' && e.value.includes(withAuth)) {
        e.value = e.value.split(withAuth).join(`redis://${id}`);
        changed.push(`${other.id}.${e.key}`);
      }
    }
  }
  return changed;
}

// ---- MQTT (Mosquitto) ---------------------------------------------------------------------

export const mqttManaged = (svc) => svc.volumes.some((v) => v.generated === 'mosquitto.conf');

/** The broker's users. Each one is a secret variable named MQTT_USER_<name>, holding the password. */
export const mqttUsers = (svc) => svc.env.filter((e) => /^MQTT_USER_[A-Za-z0-9_]+$/.test(e.key)).map((e) => ({ name: e.key.slice('MQTT_USER_'.length), password: e.value }));

export const mqttSettings = (svc) => ({
  anonymous: svc.mqtt?.anonymous !== false,
  websockets: svc.mqtt?.websockets !== false && svc.ports.some((p) => String(p.container) === '9001'),
  tls: Boolean(svc.mqtt?.tls),
  // The unencrypted listener stays unless it was switched off, and it cannot be the only one missing.
  plain: svc.mqtt?.plain !== false || !svc.mqtt?.tls,
  selfSigned: Boolean(svc.mqtt?.selfSigned),
});

const toBase64 = (text) => btoa(String(text).replace(/\r\n/g, '\n').trim() + '\n');
export const fromBase64 = (value) => {
  try {
    return atob(value || '');
  } catch {
    return '';
  }
};

/** Keeps the broker's published ports, outside checks and health check in step with its listeners. */
function syncMqttListeners(svc) {
  const { tls, plain } = mqttSettings(svc);
  const want = (container, on, probe) => {
    const has = svc.ports.some((p) => String(p.container) === container);
    if (on && !has) {
      const taken = svc.ports.map((p) => String(p.host));
      let host = Number(container);
      while (taken.includes(String(host))) host += 1;
      svc.ports.push({ host: String(host), container, access: 'public', protocol: 'tcp', hostIp: '' });
    }
    if (!on) svc.ports = svc.ports.filter((p) => String(p.container) !== container);
    svc.probes = (svc.probes || []).filter((p) => String(p.port) !== container);
    if (on) svc.probes.push(probe);
  };
  want('1883', plain, { type: 'tcp', port: '1883', path: '' });
  // A TLS check also reads the certificate, so Quay warns before it expires.
  want('8883', tls, { type: 'tls', port: '8883', path: '' });
  if (svc.healthcheck && /^nc -z 127\.0\.0\.1 \d+/.test(String(svc.healthcheck.test))) {
    svc.healthcheck.test = `nc -z 127.0.0.1 ${plain ? 1883 : 8883} || exit 1`;
  }
}

/** Turns on the mqtts listener with the given certificate and key (PEM text). */
export function setMqttTls(svc, certPem, keyPem, { selfSigned = false } = {}) {
  manageMqtt(svc);
  upsert(svc, 'MQTT_TLS_CERT', toBase64(certPem), false);
  upsert(svc, 'MQTT_TLS_KEY', toBase64(keyPem), true);
  svc.mqtt = { ...svc.mqtt, tls: true, selfSigned };
  syncMqttListeners(svc);
}

/** Turns the mqtts listener off again and forgets its certificate. */
export function clearMqttTls(svc) {
  svc.env = svc.env.filter((e) => e.key !== 'MQTT_TLS_CERT' && e.key !== 'MQTT_TLS_KEY');
  svc.mqtt = { ...svc.mqtt, tls: false, plain: true, selfSigned: false };
  syncMqttListeners(svc);
}

/** Keeps or removes the unencrypted listener on 1883. It can only go while mqtts is on. */
export function setMqttPlain(svc, on) {
  svc.mqtt = { ...svc.mqtt, plain: Boolean(on) || !svc.mqtt?.tls };
  syncMqttListeners(svc);
}

export const mqttCertificate = (svc) => fromBase64(svc.env.find((e) => e.key === 'MQTT_TLS_CERT')?.value);

/** Hands the broker's configuration to Quay: it writes mosquitto.conf and the start script. */
export function manageMqtt(svc) {
  if (mqttManaged(svc)) return;
  svc.volumes = [
    { type: 'bind', source: './mosquitto.conf', target: '/mosquitto/config/mosquitto.conf', readOnly: true, generated: 'mosquitto.conf' },
    { type: 'bind', source: './mosquitto-start.sh', target: '/mosquitto/quay-start.sh', readOnly: true, generated: 'mosquitto-start.sh' },
    ...svc.volumes.filter((v) => v.raw || !['/mosquitto/config/mosquitto.conf', '/mosquitto/config', '/mosquitto/quay-start.sh'].includes(v.target)),
  ];
  svc.command = 'sh /mosquitto/quay-start.sh';
  // A plain port check works whether or not the broker asks for a login.
  svc.healthcheck = { test: 'nc -z 127.0.0.1 1883 || exit 1', interval: '15s', timeout: '5s', retries: 5, startPeriod: '' };
  svc.mqtt = { anonymous: svc.mqtt?.anonymous !== false, websockets: svc.mqtt?.websockets !== false };
}

export function setMqttUser(svc, name, password) {
  if (!MQTT_USER.test(name || '')) throw new Error('A user name can use letters, digits and underscores, up to 32 characters.');
  if (!SAFE_PASSWORD.test(password || '')) throw new Error(SAFE_PASSWORD_HINT);
  manageMqtt(svc);
  upsert(svc, `MQTT_USER_${name}`, password, true);
}

export function removeMqttUser(svc, name) {
  svc.env = svc.env.filter((e) => e.key !== `MQTT_USER_${name}`);
}

// ---- connecting another service -----------------------------------------------------------

const enc = (v) => encodeURIComponent(v);

/**
 * How another service on the canvas reaches `svc`. `login` picks who signs in:
 *   undefined             the main login from the service's own variables (kept as references,
 *                         so a later password change follows automatically)
 *   { user, password, database }   a user created by hand, written out literally
 *   { mqttUser }          one of the broker's users
 * Returns { url, parts: [{ suffix, value, secret }] }, or null when the kind is not known.
 */
export function connectionFor(svc, login, { plain = false, style = '' } = {}) {
  const base = LOGINS[svc.kind];
  if (!base) return null;
  // A broker with mqtts on hands out the encrypted address unless asked for the plain one.
  const encrypted = svc.kind === 'mqtt' && mqttSettings(svc).tls && !(plain && mqttSettings(svc).plain);
  const def = encrypted ? { ...base, scheme: 'mqtts', port: 8883 } : base;
  const port = encrypted ? '8883' : svc.kind === 'mqtt' ? '1883' : servicePort(svc, def.port);
  const ref = (key) => `\${{${svc.id}.${key}}}`;
  const has = (key) => Boolean(key) && svc.env.some((e) => e.key === key);
  let user = '';
  let password = '';
  let database = '';
  if (login?.mqttUser) {
    user = login.mqttUser;
    password = ref(`MQTT_USER_${login.mqttUser}`);
  } else if (login?.user) {
    user = login.user;
    password = login.password || '';
    database = login.database || '';
  } else {
    if (has(def.user)) user = ref(def.user);
    if (has(def.password) && (svc.kind !== 'redis' || redisHasPassword(svc))) password = ref(def.password);
    if (has(def.database)) database = ref(def.database);
  }
  if (def.s3 && style === 'minio') {
    // The MinIO client refuses an endpoint with http:// in it: it wants the host name alone,
    // and the port and the SSL switch as their own settings.
    return {
      url: `http://${svc.id}:${port}`,
      parts: [
        { suffix: 'ENDPOINT', value: svc.id, secret: false },
        { suffix: 'PORT', value: port, secret: false },
        { suffix: 'USE_SSL', value: 'false', secret: false },
        { suffix: 'ACCESS_KEY', value: user, secret: false },
        { suffix: 'SECRET_KEY', value: password, secret: true },
      ],
      hasSecret: false,
      partsOnly: true,
      prefix: 'MINIO_',
      port,
    };
  }
  if (def.s3) {
    const endpoint = `http://${svc.id}:${port}`;
    return {
      url: endpoint,
      parts: [
        { suffix: 'ENDPOINT', value: endpoint, secret: false },
        { suffix: 'ACCESS_KEY', value: user, secret: false },
        { suffix: 'SECRET_KEY', value: password, secret: true },
      ],
      hasSecret: false,
      partsOnly: true,
      port,
    };
  }
  // References are left as they are; literal values are escaped for the URL.
  const inUrl = (v) => (v.startsWith('${{') ? v : enc(v));
  const auth = user || password ? `${user ? inUrl(user) : ''}${password ? `:${inUrl(password)}` : ''}@` : '';
  const path = database ? `/${inUrl(database)}` : '';
  const url = `${def.scheme}://${auth}${svc.id}:${port}${path}${!database && def.suffix ? def.suffix : ''}`;
  const parts = [
    { suffix: 'HOST', value: svc.id, secret: false },
    { suffix: 'PORT', value: port, secret: false },
  ];
  if (user) parts.push({ suffix: svc.kind === 'mqtt' ? 'USERNAME' : 'USER', value: user, secret: false });
  if (password) parts.push({ suffix: 'PASSWORD', value: password, secret: true });
  if (database) parts.push({ suffix: 'NAME', value: database, secret: false });
  return { url, parts, hasSecret: Boolean(password), port };
}

/**
 * Gives `targetId` what it needs to reach `sourceId`: one URL variable, or separate host,
 * port, user and password variables, plus the dependency line. Returns the variable names.
 */
const NANO_DSN_FLAG = /(^|\s)-(?:storage-)?dsn[= ]+(\S+)/;
const NANO_RESERVED = ['NANOMDM_STORAGE', 'NANOMDM_STORAGE_DSN', 'NANOMDM_STORAGE_OPTIONS'];

/**
 * NanoMDM takes its database address from the -storage-dsn flag of its start command, not
 * from DATABASE_URL. For a PostgreSQL source and a NanoMDM target this is the variable that
 * flag reads, or the one Quay will make; null for any other pair.
 */
export function nanoDsnFor(source, target) {
  if (!source || !target || target.kind !== 'nanomdm' || source.kind !== 'postgres') return null;
  const m = NANO_DSN_FLAG.exec(target.command || '');
  const ref = m ? /^\$\{\{\s*([A-Za-z0-9_]+)\s*\}\}$/.exec(m[2]) : null;
  // A name NanoMDM reads on its own would hand it the address twice.
  return ref && !NANO_RESERVED.includes(ref[1]) ? ref[1] : 'MDM_STORAGE_DSN';
}

/** The address as NanoMDM's PostgreSQL driver wants it: it insists on TLS unless told otherwise. */
export const nanoDsnValue = (url) => `${url}${url.includes('?') ? '&' : '?'}sslmode=disable`;

function connectNano(source, target, conn, key) {
  for (const reserved of NANO_RESERVED.slice(1, 2)) target.env = target.env.filter((e) => e.key !== reserved || reserved === key);
  upsert(target, key, nanoDsnValue(conn.url), true);
  const flag = `-storage-dsn \${{${key}}}`;
  const command = target.command || '';
  if (NANO_DSN_FLAG.test(command)) target.command = command.replace(NANO_DSN_FLAG, (_all, lead) => `${lead}${flag}`);
  else target.command = `${command}${/(^|\s)-storage[= ]/.test(command) ? '' : ' -storage pgsql'} ${flag}`.trim();
}

export function connectService(stack, sourceId, targetId, { mode = 'url', name, login, plain = false, style = '' } = {}) {
  const source = stack.services.find((s) => s.id === sourceId);
  const target = stack.services.find((s) => s.id === targetId);
  if (!source || !target || source === target) return [];
  const conn = connectionFor(source, login, { plain, style });
  if (!conn) return [];
  const def = LOGINS[source.kind];
  const set = [];
  const nanoKey = nanoDsnFor(source, target);
  if (nanoKey) {
    connectNano(source, target, conn, nanoKey);
    set.push(nanoKey);
  } else if (mode === 'parts' || conn.partsOnly) {
    const prefix = (name || conn.prefix || def.prefix).toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    for (const part of conn.parts) {
      upsert(target, `${prefix}${part.suffix}`, part.value, part.secret);
      set.push(`${prefix}${part.suffix}`);
    }
  } else {
    const key = (name || def.urlVar).toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    upsert(target, key, conn.url, conn.hasSecret);
    set.push(key);
  }
  if (!target.dependsOn.some((d) => d.service === sourceId)) target.dependsOn.push({ service: sourceId, condition: 'auto' });
  return set;
}

// ---- observability for an app -------------------------------------------------------------

/** The two keys the NestJS Observe SDK reads. The values come from the Observe dashboard. */
export function addObserveKeys(svc) {
  if (!svc.env.some((e) => e.key === 'OBSERVE_APP_KEY')) svc.env.push({ key: 'OBSERVE_APP_KEY', value: '', secret: true });
  if (!svc.env.some((e) => e.key === 'OBSERVE_APP_SECRET')) svc.env.push({ key: 'OBSERVE_APP_SECRET', value: '', secret: true });
}

export const hasObserveKeys = (svc) => svc.env.some((e) => e.key === 'OBSERVE_APP_KEY');

/** OpenTelemetry collectors on the canvas (SigNoz's ingester, or any collector) that an app can send to. */
export const collectorsOn = (stack) => stack.services.filter((s) => s.kind === 'otelcol');

/**
 * Points an app's OpenTelemetry exporter at a collector on the canvas, and joins the
 * collector's network when it lives on one of its own (as SigNoz's does).
 */
export function sendTelemetryTo(stack, appId, collectorId) {
  const app = stack.services.find((s) => s.id === appId);
  const collector = stack.services.find((s) => s.id === collectorId);
  if (!app || !collector) return;
  upsert(app, 'OTEL_EXPORTER_OTLP_ENDPOINT', `http://${collector.id}:4318`);
  upsert(app, 'OTEL_EXPORTER_OTLP_PROTOCOL', 'http/protobuf');
  upsert(app, 'OTEL_SERVICE_NAME', app.id);
  if (!app.dependsOn.some((d) => d.service === collectorId)) app.dependsOn.push({ service: collectorId, condition: 'service_started' });
  const theirs = collector.extra?.networks;
  const names = Array.isArray(theirs) ? theirs : theirs && typeof theirs === 'object' ? Object.keys(theirs) : [];
  if (names.length) {
    const mine = app.extra?.networks;
    const current = Array.isArray(mine) ? mine : mine && typeof mine === 'object' ? Object.keys(mine) : ['default'];
    app.extra = { ...(app.extra || {}), networks: [...new Set([...current, ...names])] };
  }
}

// ---- NanoMDM's CA certificate -------------------------------------------------------------

const NANO_CA_FLAG = /(?:^|\s)-ca[= ]+(\S+)/;

/** Where NanoMDM's start command reads its CA certificate from. */
export function nanoCaPath(svc) {
  const m = NANO_CA_FLAG.exec(svc.command || '');
  return m ? m[1] : '/app/certs/ca.pem';
}

/** The CA certificate pasted into Quay for this NanoMDM, or ''. */
export function nanoCa(svc) {
  const target = nanoCaPath(svc);
  const v = (svc.volumes || []).find((x) => x.generated && typeof x.content === 'string' && x.target === target);
  return v ? v.content : '';
}

/** The certificate blocks inside a pasted text, one string each. */
export const pemCertificates = (text) => String(text || '').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];

/**
 * Stores the CA certificate on the canvas and delivers it as a file at the path the start
 * command reads. A folder mounted over that place would hide the file, so that mount goes;
 * the names of removed mounts are returned.
 */
export function setNanoCa(svc, pem) {
  const blocks = pemCertificates(pem);
  if (!blocks.length) throw new Error('Paste the certificate as text, from "-----BEGIN CERTIFICATE-----" to "-----END CERTIFICATE-----".');
  const target = nanoCaPath(svc);
  const covers = (v) => !v.raw && v.target && (v.target === target || target.startsWith(`${v.target.replace(/\/+$/, '')}/`));
  const removed = (svc.volumes || []).filter((v) => covers(v) && typeof v.content !== 'string');
  for (const v of removed) {
    if (v.target === target) continue;
    const prefix = `${v.target.replace(/\/+$/, '')}/`;
    const others = (svc.command || '').split(/\s+/).filter((word) => word.startsWith(prefix) && word !== target);
    if (others.length) {
      throw new Error(`The start command also reads ${others.join(', ')} from the folder mounted at ${v.target}. Keep that folder and put the certificate in it, or change the -ca path first.`);
    }
  }
  svc.volumes = (svc.volumes || []).filter((v) => !covers(v));
  svc.volumes.push({ type: 'bind', source: './nanomdm-ca.pem', target, readOnly: true, generated: 'nanomdm-ca.pem', content: `${blocks.join('\n')}\n` });
  if (!NANO_CA_FLAG.test(svc.command || '')) svc.command = `-ca ${target} ${svc.command || ''}`.trim();
  return removed.map((v) => v.source || v.target);
}

// ---- NanoMDM's storage flags --------------------------------------------------------------

// NanoMDM 0.9 and newer read these variables themselves and add them to the matching flag.
// With both the flag and the variable set, the value arrives twice and NanoMDM stops with
// "must have same number of storage and DSN flags".
const NANO_LIST_FLAGS = [
  { key: 'NANOMDM_STORAGE', flag: /(?:^|\s)-storage[= ]/, rename: 'MDM_STORAGE' },
  { key: 'NANOMDM_STORAGE_DSN', flag: /(?:^|\s)-(?:storage-)?dsn[= ]/, rename: 'MDM_STORAGE_DSN' },
  { key: 'NANOMDM_STORAGE_OPTIONS', flag: /(?:^|\s)-storage-options[= ]/, rename: 'MDM_STORAGE_OPTIONS' },
];

/** The variables of a NanoMDM service that double a flag of its start command. */
export function nanoStorageClash(svc) {
  if (svc.kind !== 'nanomdm') return [];
  return NANO_LIST_FLAGS.filter((f) => f.flag.test(svc.command || '') && (svc.env || []).some((e) => e.key === f.key)).map((f) => f.key);
}

/** Renames the doubled variables and every reference to them, in this service and the others. */
export function fixNanoStorage(stack, id) {
  const svc = stack.services.find((s) => s.id === id);
  if (!svc) return [];
  const renamed = [];
  for (const key of nanoStorageClash(svc)) {
    const to = NANO_LIST_FLAGS.find((f) => f.key === key).rename;
    if (svc.env.some((e) => e.key === to)) continue;
    const own = new RegExp(`\\$\\{\\{\\s*${key}\\s*\\}\\}`, 'g');
    const other = new RegExp(`\\$\\{\\{\\s*${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.${key}\\s*\\}\\}`, 'g');
    for (const s of stack.services) {
      const swap = (text) => {
        if (typeof text !== 'string') return text;
        const out = text.replace(other, `\${{${id}.${to}}}`);
        return s.id === id ? out.replace(own, `\${{${to}}}`) : out;
      };
      s.command = swap(s.command);
      for (const e of s.env || []) e.value = swap(e.value);
    }
    svc.env.find((e) => e.key === key).key = to;
    renamed.push(`${key} to ${to}`);
  }
  return renamed;
}

/** Reads a PostgreSQL address, as a URL or as "host=… user=…". Passwords may hold any character. */
function readDsn(text) {
  const plain = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
  const url = /^postgres(?:ql)?:\/\/(?:([^:@/]*)(?::(.*))?@)?(\[[^\]]+\]|[^:/?@]*)(?::(\d+))?(?:\/([^?]*))?(?:\?.*)?$/i.exec(text);
  if (url) return { user: plain(url[1] || ''), host: url[3], port: url[4] || '5432', database: plain(url[5] || url[1] || '') };
  const parts = Object.fromEntries([...text.matchAll(/(\w+)\s*=\s*('(?:[^'\\]|\\.)*'|\S+)/g)].map((m) => [m[1], m[2].replace(/^'|'$/g, '')]));
  return parts.host ? { user: parts.user || '', host: parts.host, port: parts.port || '5432', database: parts.dbname || parts.user || '' } : null;
}

const THIS_MACHINE = /^(localhost$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|host\.docker\.internal$)/;

/** The service on the canvas a host name and port lead to: by its names, or by the port it publishes. */
function serviceAt(stack, host, port) {
  const names = (s) => [s.id, s.containerName, s.extra?.hostname, ...Object.values(s.extra?.networks && !Array.isArray(s.extra.networks) ? s.extra.networks : {}).flatMap((n) => n?.aliases || [])];
  return stack.services.find((s) => names(s).includes(host))
    || (THIS_MACHINE.test(host) ? stack.services.find((s) => (s.ports || []).some((p) => String(p.host) === port && p.access !== 'internal')) : undefined);
}

/**
 * The PostgreSQL database NanoMDM keeps its data in: { service, database, user, key }. `key` is
 * NanoMDM's variable that holds the address, or '' when it is written in the start command.
 * When it is not a PostgreSQL service on this canvas, `service` is '' and `problem` says why.
 * Null when NanoMDM uses other storage.
 */
export function nanoDatabase(stack, svc) {
  if (svc?.kind !== 'nanomdm') return null;
  const command = svc.command || '';
  const pick = (re, key) => re.exec(command)?.[1] || (svc.env.some((e) => e.key === key) ? `\${{${key}}}` : '');
  if (expand(stack, svc, pick(/(?:^|\s)-{1,2}storage[= ]+["']?([^\s"']+)/, 'NANOMDM_STORAGE')) !== 'pgsql') return null;
  const raw = pick(/(?:^|\s)-{1,2}(?:storage-)?dsn[= ]+["']?((?:\$\{\{[^}]*\}\}|[^\s"'])+)/, 'NANOMDM_STORAGE_DSN');
  const key = /^\$\{\{\s*([A-Za-z0-9_]+)\s*\}\}$/.exec(raw)?.[1] || '';
  const where = key || 'the start command';
  const none = (problem) => ({ service: '', database: '', user: '', key, problem });
  const text = expand(stack, svc, raw).trim();
  if (!text) return none(`${where} holds no database address`);
  if (text.includes('${')) return none(`${where} refers to ${/\$\{\{?[^}]*\}?\}/.exec(text)?.[0] || 'a variable'}, which does not exist`);
  const at = readDsn(text);
  if (!at) return none(`the address in ${where} is not one Quay can read`);
  const service = serviceAt(stack, at.host, at.port);
  if (!service) return none(`${where} leads to ${at.host}:${at.port}, which is not a service on this canvas`);
  if (service.kind !== 'postgres') return none(`${where} leads to ${service.id}, which Quay does not know as PostgreSQL`);
  return { service: service.id, database: at.database, user: at.user, key };
}

/** Points NanoMDM's address at another database on the same server. Returns false when it cannot. */
export function setNanoDatabase(stack, id, database) {
  const svc = stack.services.find((s) => s.id === id);
  const entry = svc?.env.find((e) => e.key === nanoDatabase(stack, svc)?.key);
  const m = /^(\w+:\/\/[^?]*\/)([^/?]*)(\?.*)?$/.exec(entry?.value || '');
  if (!m) return false;
  entry.value = `${m[1]}${database}${m[3] || ''}`;
  return true;
}
