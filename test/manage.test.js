import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import YAML from 'yaml';
import { buildCompose, buildMosquittoConf, configFingerprint, parseCompose } from '../shared/compose.js';
import { createService, starterStack } from '../shared/templates.js';
import {
  addObserveKeys, clearRedisPassword, collectorsOn, connectService, connectionFor, expand, mqttManaged, mqttUsers, redisHasPassword, removeMqttUser,
  sendTelemetryTo, setMqttUser, setRedisPassword, valueOf,
} from '../shared/manage.js';

const find = (stack, id) => stack.services.find((s) => s.id === id);
const envOf = (svc, key) => svc.env.find((e) => e.key === key);

test('a Redis password reaches the start command, the health check and every service that uses Redis', () => {
  const stack = starterStack();
  const redis = find(stack, 'redis');
  assert.equal(redisHasPassword(redis), false);

  const changed = setRedisPassword(stack, 'redis', 'S3cret-pass_1');
  assert.deepEqual(changed, ['api-1.REDIS_URL', 'api-2.REDIS_URL']);
  assert.equal(redisHasPassword(redis), true);
  assert.equal(redis.command, 'redis-server --appendonly yes --requirepass ${{REDIS_PASSWORD}}');
  assert.equal(envOf(redis, 'REDIS_PASSWORD').secret, true);
  assert.equal(envOf(find(stack, 'api-1'), 'REDIS_URL').value, 'redis://:${{redis.REDIS_PASSWORD}}@redis:6379');
  assert.equal(valueOf(stack, find(stack, 'api-1'), 'REDIS_URL'), 'redis://:S3cret-pass_1@redis:6379');

  // In the production file the password is not written anywhere: every place reads it from .env.
  const prod = buildCompose(stack);
  const doc = YAML.parse(prod.yaml);
  assert.equal(doc.services.redis.command, 'redis-server --appendonly yes --requirepass ${REDIS_PASSWORD}');
  assert.equal(doc.services.redis.healthcheck.test, 'REDISCLI_AUTH="$${REDIS_PASSWORD}" redis-cli ping | grep -q PONG');
  assert.equal(doc.services['api-1'].environment.REDIS_URL, 'redis://:${REDIS_PASSWORD}@redis:6379');
  assert.doesNotMatch(prod.yaml, /S3cret-pass_1/);
  assert.match(prod.env, /REDIS_PASSWORD=S3cret-pass_1/);

  // Changing it again does not stack a second flag; removing it puts everything back.
  setRedisPassword(stack, 'redis', 'Another-one_2');
  assert.equal(redis.command.match(/--requirepass/g).length, 1);
  assert.deepEqual(clearRedisPassword(stack, 'redis'), ['api-1.REDIS_URL', 'api-2.REDIS_URL']);
  assert.equal(redis.command, 'redis-server --appendonly yes');
  assert.equal(envOf(find(stack, 'api-1'), 'REDIS_URL').value, 'redis://redis:6379');
  assert.equal(redis.healthcheck.test, 'redis-cli ping | grep -q PONG');

  // A password that would break a URL or the start command is refused.
  assert.throws(() => setRedisPassword(stack, 'redis', 'has space'), /letters, digits/);
  assert.throws(() => setRedisPassword(stack, 'redis', 'p@ss/word'), /letters, digits/);
});

test('MQTT users are secret variables, written into a configuration Quay generates', () => {
  const stack = starterStack();
  const mqtt = find(stack, 'mqtt');
  assert.equal(mqttManaged(mqtt), true);
  assert.match(buildMosquittoConf(mqtt), /listener 1883\n/);
  assert.match(buildMosquittoConf(mqtt), /listener 9001\nprotocol websockets/);
  assert.match(buildMosquittoConf(mqtt), /allow_anonymous true/);
  assert.doesNotMatch(buildMosquittoConf(mqtt), /password_file/);
  const before = configFingerprint(mqtt);

  setMqttUser(mqtt, 'sensor_1', 'Dev1ce-pass');
  mqtt.mqtt.anonymous = false;
  assert.deepEqual(mqttUsers(mqtt), [{ name: 'sensor_1', password: 'Dev1ce-pass' }]);
  assert.match(buildMosquittoConf(mqtt), /allow_anonymous false\npassword_file \/mosquitto\/quay-passwd/);
  assert.notEqual(configFingerprint(mqtt), before, 'a changed configuration changes the mark that triggers a recreate');
  assert.throws(() => setMqttUser(mqtt, 'bad name', 'Dev1ce-pass'), /letters, digits and underscores/);
  assert.throws(() => setMqttUser(mqtt, 'ok', 'x y'), /letters, digits/);

  const prod = buildCompose(stack);
  const doc = YAML.parse(prod.yaml);
  assert.equal(doc.services.mqtt.command, 'sh /mosquitto/quay-start.sh');
  assert.ok(doc.services.mqtt.volumes.includes('./config/mosquitto.conf:/mosquitto/config/mosquitto.conf:ro'));
  assert.ok(doc.services.mqtt.volumes.includes('./config/mosquitto-start.sh:/mosquitto/quay-start.sh:ro'));
  assert.equal(doc.services.mqtt.environment.MQTT_USER_sensor_1, '${MQTT_USER_sensor_1}');
  assert.match(prod.env, /MQTT_USER_sensor_1=Dev1ce-pass/);
  const files = Object.fromEntries(prod.extraFiles.map((f) => [f.name.replace('config/', ''), f.text]));
  assert.match(files['mosquitto-start.sh'], /mosquitto_passwd -U "\$P"/);
  assert.match(files['mosquitto-start.sh'], /exec mosquitto -c \/mosquitto\/config\/mosquitto\.conf/);

  // A broker that asks for a login but has no users is flagged before it reaches production.
  removeMqttUser(mqtt, 'sensor_1');
  assert.ok(buildCompose(stack).issues.some((i) => i.level === 'error' && /asks for a login but has no users/.test(i.message)));

  // An older canvas that mounts its own mosquitto.conf is left alone until a user is added.
  const own = createService('mqtt', []);
  own.volumes = [{ type: 'bind', source: './mosquitto/mosquitto.conf', target: '/mosquitto/config/mosquitto.conf', readOnly: true }, { type: 'volume', source: 'mosquitto-data', target: '/mosquitto/data', readOnly: false }];
  own.command = '';
  assert.equal(mqttManaged(own), false);
  setMqttUser(own, 'app', 'App-pass_9');
  assert.equal(mqttManaged(own), true);
  assert.equal(own.volumes.filter((v) => v.target === '/mosquitto/config/mosquitto.conf').length, 1);
  assert.ok(own.volumes.some((v) => v.target === '/mosquitto/data'), 'the data volume is kept');
});

test('connecting a service writes the address as references, as one variable or several', () => {
  const stack = starterStack();
  const web = find(stack, 'web');

  // One address, kept as references so a later password change follows.
  assert.deepEqual(connectService(stack, 'postgres', 'web'), ['DATABASE_URL']);
  assert.equal(envOf(web, 'DATABASE_URL').value, 'postgres://${{postgres.POSTGRES_USER}}:${{postgres.POSTGRES_PASSWORD}}@postgres:5432/${{postgres.POSTGRES_DB}}');
  assert.equal(envOf(web, 'DATABASE_URL').secret, true);
  assert.ok(web.dependsOn.some((d) => d.service === 'postgres'), 'the dependency line is drawn');
  assert.equal(valueOf(stack, web, 'DATABASE_URL'), 'postgres://app:change-me@postgres:5432/app');
  envOf(find(stack, 'postgres'), 'POSTGRES_PASSWORD').value = 'rotated';
  assert.equal(valueOf(stack, web, 'DATABASE_URL'), 'postgres://app:rotated@postgres:5432/app');

  // Separate variables, with a prefix of the user's choosing.
  assert.deepEqual(connectService(stack, 'postgres', 'web', { mode: 'parts', name: 'pg_' }), ['PG_HOST', 'PG_PORT', 'PG_USER', 'PG_PASSWORD', 'PG_NAME']);
  assert.equal(envOf(web, 'PG_HOST').value, 'postgres');
  assert.equal(envOf(web, 'PG_PASSWORD').secret, true);
  assert.equal(envOf(web, 'PG_HOST').secret, false);

  // A user created by hand is written out literally, escaped for the URL.
  const conn = connectionFor(find(stack, 'postgres'), { user: 'reporter', password: 'p@ss/w:rd', database: 'reports' });
  assert.equal(conn.url, 'postgres://reporter:p%40ss%2Fw%3Ard@postgres:5432/reports');

  // MQTT with one of the broker's users; Redis with and without a password.
  const mqtt = find(stack, 'mqtt');
  setMqttUser(mqtt, 'api', 'Api-pass_1');
  assert.equal(connectionFor(mqtt, { mqttUser: 'api' }).url, 'mqtt://api:${{mqtt.MQTT_USER_api}}@mqtt:1883');
  assert.equal(connectionFor(mqtt).url, 'mqtt://mqtt:1883');
  assert.equal(connectionFor(find(stack, 'redis')).url, 'redis://redis:6379');
  setRedisPassword(stack, 'redis', 'Redis-pass_1');
  assert.equal(connectionFor(find(stack, 'redis')).url, 'redis://:${{redis.REDIS_PASSWORD}}@redis:6379');
  assert.equal(expand(stack, find(stack, 'redis'), connectionFor(find(stack, 'redis')).url), 'redis://:Redis-pass_1@redis:6379');

  // The other well-known kinds.
  assert.equal(connectionFor(createService('mysql', [])).url, 'mysql://${{mysql.MYSQL_USER}}:${{mysql.MYSQL_PASSWORD}}@mysql:3306/${{mysql.MYSQL_DATABASE}}');
  assert.equal(connectionFor(createService('mongo', [])).url, 'mongodb://${{mongo.MONGO_INITDB_ROOT_USERNAME}}:${{mongo.MONGO_INITDB_ROOT_PASSWORD}}@mongo:27017/?authSource=admin');
  assert.equal(connectionFor(createService('rabbitmq', [])).url, 'amqp://${{rabbitmq.RABBITMQ_DEFAULT_USER}}:${{rabbitmq.RABBITMQ_DEFAULT_PASS}}@rabbitmq:5672');
  assert.equal(connectionFor(createService('nats', [])).url, 'nats://nats:4222');
  assert.equal(connectionFor(createService('nginx', [])), null);

  // Everything written above still exports without errors.
  assert.deepEqual(buildCompose(stack).issues.filter((i) => i.level === 'error'), []);
});

test("SigNoz's generated compose file imports with its parts recognised, and an app can be pointed at its collector", () => {
  const parsed = parseCompose(fs.readFileSync(new URL('./fixtures/signoz-compose.yaml', import.meta.url), 'utf8'));
  const kinds = Object.fromEntries(parsed.services.map((s) => [s.id, s.kind]));
  assert.deepEqual(kinds, {
    ingester: 'otelcol',
    'signoz-metastore-postgres-0': 'postgres',
    'signoz-signoz-0': 'signoz',
    'signoz-telemetrystore-clickhouse-0-0': 'clickhouse',
    'signoz-telemetrystore-clickhouse-user-scripts': 'clickhouse',
  });

  // Added next to the user's own services, as the import does.
  const stack = starterStack();
  stack.services.push(...parsed.services);
  stack.extraTop = parsed.extraTop;
  assert.deepEqual(collectorsOn(stack).map((s) => s.id), ['ingester']);

  sendTelemetryTo(stack, 'api-1', 'ingester');
  const api = find(stack, 'api-1');
  assert.equal(envOf(api, 'OTEL_EXPORTER_OTLP_ENDPOINT').value, 'http://ingester:4318');
  assert.equal(envOf(api, 'OTEL_SERVICE_NAME').value, 'api-1');
  // SigNoz lives on its own network; the app joins it and keeps the default one.
  assert.deepEqual(api.extra.networks, ['default', 'signoz-network']);

  const doc = YAML.parse(buildCompose(stack, { mode: 'local', externalizeSecrets: false }).yaml);
  assert.deepEqual(doc.services['api-1'].networks, ['default', 'signoz-network']);
  assert.equal(doc.services['api-1'].depends_on.ingester.condition, 'service_started');
  assert.deepEqual(doc.networks, { 'signoz-network': { name: 'signoz-network' } });
  assert.deepEqual(doc.services.ingester.entrypoint, ['/bin/sh']);

  addObserveKeys(api);
  addObserveKeys(api);
  assert.equal(api.env.filter((e) => e.key.startsWith('OBSERVE_APP_')).length, 2);
  assert.ok(api.env.filter((e) => e.key.startsWith('OBSERVE_APP_')).every((e) => e.secret));
});

test('NanoMDM gets its CA certificate as a file from the canvas', async () => {
  const { createService } = await import('../shared/templates.js');
  const { nanoCa, nanoCaPath, setNanoCa } = await import('../shared/manage.js');
  const { buildCompose } = await import('../shared/compose.js');
  const YAML = (await import('yaml')).default;
  const pem = '-----BEGIN CERTIFICATE-----\nMIIBroot\n-----END CERTIFICATE-----';
  const nano = createService('nanomdm', []);
  const stack = { version: 1, name: 'mdm', services: [nano], extraTop: {} };
  assert.equal(nanoCaPath(nano), '/app/certs/ca.pem');
  assert.ok(buildCompose(stack).issues.some((i) => i.service === nano.id && /CA certificate/.test(i.message)));

  assert.throws(() => setNanoCa(nano, 'not a certificate'), /BEGIN CERTIFICATE/);
  const removed = setNanoCa(nano, `junk before\n${pem}\n${pem}\n`);
  assert.deepEqual(removed, ['./nanomdm/certs']);
  assert.equal(nanoCa(nano), `${pem}\n${pem}\n`);
  assert.ok(!nano.volumes.some((v) => v.target === '/app/certs'));
  assert.ok(!buildCompose(stack).issues.some((i) => /CA certificate/.test(i.message)));

  // Deploy: inside the compose file. Handoff: a file next to docker-compose.yml.
  const local = YAML.parse(buildCompose(stack, { mode: 'local', externalizeSecrets: false, inlineGenerated: true }).yaml);
  const ref = local.services[nano.id].configs.find((c) => c.target === '/app/certs/ca.pem');
  assert.equal(local.configs[ref.source].content, `${pem}\n${pem}\n`);
  const prod = buildCompose(stack);
  assert.ok(YAML.parse(prod.yaml).services[nano.id].volumes.includes('./config/nanomdm-ca.pem:/app/certs/ca.pem:ro'));
  assert.equal(prod.extraFiles.find((f) => f.name === 'config/nanomdm-ca.pem').text, `${pem}\n${pem}\n`);

  // Saving again replaces the file; a folder the command still reads from is kept.
  setNanoCa(nano, pem);
  assert.equal(nano.volumes.filter((v) => v.target === '/app/certs/ca.pem').length, 1);
  const other = createService('nanomdm', []);
  other.command += ' -intermediate /app/certs/int.pem';
  assert.throws(() => setNanoCa(other, pem), /also reads \/app\/certs\/int\.pem/);
});

test('a NanoMDM variable that doubles a storage flag is found and renamed', async () => {
  const { createService } = await import('../shared/templates.js');
  const { nanoStorageClash, fixNanoStorage } = await import('../shared/manage.js');
  const { buildCompose } = await import('../shared/compose.js');
  const YAML = (await import('yaml')).default;

  // A new card does not clash.
  const fresh = createService('nanomdm', []);
  assert.deepEqual(nanoStorageClash(fresh), []);
  assert.match(fresh.command, /-storage-dsn \$\{\{MDM_STORAGE_DSN\}\}/);

  // A card made before the rename does.
  const old = createService('nanomdm', []);
  old.env.find((e) => e.key === 'MDM_STORAGE_DSN').key = 'NANOMDM_STORAGE_DSN';
  old.command = old.command.replace('MDM_STORAGE_DSN', 'NANOMDM_STORAGE_DSN');
  const api = createService('nestjs', [old.id]);
  api.env.push({ key: 'MDM_DB', value: `\${{${old.id}.NANOMDM_STORAGE_DSN}}`, secret: true });
  const stack = { version: 1, name: 'mdm', services: [old, api], extraTop: {} };
  assert.deepEqual(nanoStorageClash(old), ['NANOMDM_STORAGE_DSN']);
  assert.ok(buildCompose(stack).issues.some((i) => i.service === old.id && /same number of storage and DSN flags/.test(i.message)));

  assert.deepEqual(fixNanoStorage(stack, old.id), ['NANOMDM_STORAGE_DSN to MDM_STORAGE_DSN']);
  assert.deepEqual(nanoStorageClash(old), []);
  assert.ok(old.env.some((e) => e.key === 'MDM_STORAGE_DSN') && !old.env.some((e) => e.key === 'NANOMDM_STORAGE_DSN'));
  assert.equal(api.env.find((e) => e.key === 'MDM_DB').value, `\${{${old.id}.MDM_STORAGE_DSN}}`);
  const built = buildCompose(stack, { mode: 'local', externalizeSecrets: false });
  assert.ok(!built.issues.some((i) => i.level === 'error'), JSON.stringify(built.issues));
  const doc = YAML.parse(built.yaml);
  assert.match(doc.services[old.id].command, /-storage-dsn postgres:\/\//);
  assert.equal(doc.services[old.id].environment.NANOMDM_STORAGE_DSN, undefined);
  assert.deepEqual(fixNanoStorage(stack, old.id), []);
});

test('connecting PostgreSQL to NanoMDM fills the address its start command reads', async () => {
  const { createService } = await import('../shared/templates.js');
  const { connectService, nanoDsnFor, nanoStorageClash } = await import('../shared/manage.js');
  const { buildCompose } = await import('../shared/compose.js');
  const YAML = (await import('yaml')).default;
  const pg = createService('postgres', []);
  const nano = createService('nanomdm', [pg.id]);
  const api = createService('nestjs', [pg.id, nano.id]);
  const stack = { version: 1, name: 'mdm', services: [pg, nano, api], extraTop: {} };
  assert.equal(nanoDsnFor(pg, nano), 'MDM_STORAGE_DSN');
  assert.equal(nanoDsnFor(pg, api), null);

  // A user made under Manage, with a password that needs escaping in a URL.
  const set = connectService(stack, pg.id, nano.id, { login: { user: 'nanomdm', password: 'p@ss/1', database: 'nanomdm' } });
  assert.deepEqual(set, ['MDM_STORAGE_DSN']);
  const dsn = nano.env.find((e) => e.key === 'MDM_STORAGE_DSN');
  assert.equal(dsn.value, `postgres://nanomdm:p%40ss%2F1@${pg.id}:5432/nanomdm?sslmode=disable`);
  assert.equal(dsn.secret, true);
  assert.equal(nano.env.some((e) => e.key === 'DATABASE_URL'), false);
  assert.ok(nano.dependsOn.some((d) => d.service === pg.id));
  assert.equal((nano.command.match(/-storage-dsn/g) || []).length, 1);

  // An older card: the reserved name goes, the flag is repointed, nothing arrives twice.
  const old = createService('nanomdm', [pg.id, nano.id, api.id]);
  old.env.find((e) => e.key === 'MDM_STORAGE_DSN').key = 'NANOMDM_STORAGE_DSN';
  old.command = old.command.replace('MDM_STORAGE_DSN', 'NANOMDM_STORAGE_DSN');
  stack.services.push(old);
  connectService(stack, pg.id, old.id, {});
  assert.deepEqual(nanoStorageClash(old), []);
  assert.equal(old.env.some((e) => e.key === 'NANOMDM_STORAGE_DSN'), false);
  assert.match(old.command, /-storage pgsql -storage-dsn \$\{\{MDM_STORAGE_DSN\}\} -listen :9000$/);
  const doc = YAML.parse(buildCompose(stack, { mode: 'local', externalizeSecrets: false }).yaml);
  assert.match(doc.services[old.id].command, /-storage-dsn postgres:\/\/\S+@\S+:5432\/\S+\?sslmode=disable /);

  // A command without the flag gets it, once.
  const bare = createService('nanomdm', stack.services.map((s) => s.id));
  bare.command = '-ca /app/certs/ca.pem -api k';
  stack.services.push(bare);
  connectService(stack, pg.id, bare.id, {});
  assert.equal(bare.command, '-ca /app/certs/ca.pem -api k -storage pgsql -storage-dsn ${{MDM_STORAGE_DSN}}');

  // Other services keep the usual variable.
  assert.deepEqual(connectService(stack, pg.id, api.id, {}), ['DATABASE_URL']);
});

test('MinIO connects as an S3 endpoint, or as the separate settings the MinIO client wants', async () => {
  const { createService } = await import('../shared/templates.js');
  const { connectService, connectionFor } = await import('../shared/manage.js');
  const stack = { name: 's', services: [] };
  const minio = createService('minio', stack.services); stack.services.push(minio);
  const api = createService('nestjs', stack.services); stack.services.push(api);
  const get = (key) => api.env.find((e) => e.key === key)?.value;

  assert.deepEqual(connectService(stack, minio.id, api.id), ['S3_ENDPOINT', 'S3_ACCESS_KEY', 'S3_SECRET_KEY']);
  assert.equal(get('S3_ENDPOINT'), `http://${minio.id}:9000`);

  const set = connectService(stack, minio.id, api.id, { style: 'minio' });
  assert.deepEqual(set, ['MINIO_ENDPOINT', 'MINIO_PORT', 'MINIO_USE_SSL', 'MINIO_ACCESS_KEY', 'MINIO_SECRET_KEY']);
  // The host name alone: the MinIO client throws "Invalid endPoint" on http://minio.
  assert.equal(get('MINIO_ENDPOINT'), minio.id);
  assert.ok(!/[:/]/.test(get('MINIO_ENDPOINT')));
  assert.equal(get('MINIO_PORT'), '9000');
  assert.equal(get('MINIO_USE_SSL'), 'false');
  assert.equal(get('MINIO_ACCESS_KEY'), `\${{${minio.id}.MINIO_ROOT_USER}}`);
  assert.equal(get('MINIO_SECRET_KEY'), `\${{${minio.id}.MINIO_ROOT_PASSWORD}}`);
  assert.ok(api.env.find((e) => e.key === 'MINIO_SECRET_KEY').secret);
  // A custom prefix still works, and other kinds ignore the style.
  assert.deepEqual(connectService(stack, minio.id, api.id, { style: 'minio', name: 'STORAGE_' }).slice(0, 2), ['STORAGE_ENDPOINT', 'STORAGE_PORT']);
  const redis = createService('redis', stack.services); stack.services.push(redis);
  assert.equal(connectionFor(redis, undefined, { style: 'minio' }).url, connectionFor(redis).url);
});
