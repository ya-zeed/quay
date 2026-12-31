import test from 'node:test';
import assert from 'node:assert/strict';
import YAML from 'yaml';
import { buildCompose, buildMosquittoConf, buildNginxConf } from '../shared/compose.js';
import { createService, starterStack } from '../shared/templates.js';
import { clearMqttTls, connectService, connectionFor, mqttCertificate, mqttSettings, setMqttPlain, setMqttTls, setMqttUser } from '../shared/manage.js';
import { describeCertificate, selfSignedCertificate } from '../server/tls.js';

const CERT = '-----BEGIN CERTIFICATE-----\nMIIBtest\n-----END CERTIFICATE-----';
const KEY = '-----BEGIN PRIVATE KEY-----\nMIIEtest\n-----END PRIVATE KEY-----';
const find = (stack, id) => stack.services.find((s) => s.id === id);

test('MQTTS adds an encrypted listener, carries the certificate as variables and changes the address handed out', () => {
  const stack = starterStack();
  const mqtt = find(stack, 'mqtt');
  assert.equal(mqttSettings(mqtt).tls, false);
  assert.doesNotMatch(buildMosquittoConf(mqtt), /8883/);
  assert.equal(connectionFor(mqtt).url, 'mqtt://mqtt:1883');

  setMqttUser(mqtt, 'api', 'Api-pass_1');
  setMqttTls(mqtt, CERT, KEY, { selfSigned: true });
  assert.match(buildMosquittoConf(mqtt), /listener 1883\n/);
  assert.match(buildMosquittoConf(mqtt), /listener 8883\ncertfile \/mosquitto\/quay-tls\/server\.crt\nkeyfile \/mosquitto\/quay-tls\/server\.key/);
  assert.ok(mqtt.ports.some((p) => String(p.container) === '8883'), 'the encrypted port is published');
  assert.deepEqual(mqtt.probes.map((p) => `${p.type}:${p.port}`).sort(), ['tcp:1883', 'tls:8883']);
  assert.equal(mqttCertificate(mqtt).trim(), CERT);
  assert.equal(mqtt.env.find((e) => e.key === 'MQTT_TLS_KEY').secret, true);
  assert.equal(mqtt.env.find((e) => e.key === 'MQTT_TLS_CERT').secret, false);

  // With both listeners on, the encrypted address is the one handed out unless the plain one is asked for.
  assert.equal(connectionFor(mqtt, { mqttUser: 'api' }).url, 'mqtts://api:${{mqtt.MQTT_USER_api}}@mqtt:8883');
  assert.equal(connectionFor(mqtt, { mqttUser: 'api' }, { plain: true }).url, 'mqtt://api:${{mqtt.MQTT_USER_api}}@mqtt:1883');
  assert.deepEqual(connectService(stack, 'mqtt', 'web', { mode: 'parts', login: { mqttUser: 'api' } }), ['MQTT_HOST', 'MQTT_PORT', 'MQTT_USERNAME', 'MQTT_PASSWORD']);
  assert.equal(find(stack, 'web').env.find((e) => e.key === 'MQTT_PORT').value, '8883');

  // The key never appears in the production file; it goes to .env with the other secrets.
  const prod = buildCompose(stack);
  const doc = YAML.parse(prod.yaml);
  assert.equal(doc.services.mqtt.environment.MQTT_TLS_KEY, '${MQTT_TLS_KEY}');
  assert.ok(doc.services.mqtt.ports.includes('8883:8883'));
  assert.match(prod.env, /MQTT_TLS_KEY=/);
  assert.ok(prod.issues.some((i) => i.service === 'mqtt' && /self-signed/.test(i.message)));
  const start = prod.extraFiles.find((f) => f.name === 'config/mosquitto-start.sh').text;
  assert.match(start, /printf '%s' "\$MQTT_TLS_KEY" \| base64 -d > "\$T\/server\.key"/);
  assert.match(start, /: > "\$P"\nchmod 600 "\$P"/);

  // Encrypted only: the plain listener, its port, its outside check and the health check all move.
  setMqttPlain(mqtt, false);
  assert.doesNotMatch(buildMosquittoConf(mqtt), /listener 1883/);
  assert.ok(!mqtt.ports.some((p) => String(p.container) === '1883'));
  assert.deepEqual(mqtt.probes.map((p) => `${p.type}:${p.port}`), ['tls:8883']);
  assert.equal(mqtt.healthcheck.test, 'nc -z 127.0.0.1 8883 || exit 1');
  assert.equal(connectionFor(mqtt, { mqttUser: 'api' }, { plain: true }).url, 'mqtts://api:${{mqtt.MQTT_USER_api}}@mqtt:8883', 'there is no plain listener left to hand out');

  // Switching MQTTS off brings the plain listener back, so the broker is never left with none.
  clearMqttTls(mqtt);
  assert.match(buildMosquittoConf(mqtt), /listener 1883\n/);
  assert.doesNotMatch(buildMosquittoConf(mqtt), /8883/);
  assert.ok(mqtt.ports.some((p) => String(p.container) === '1883'));
  assert.equal(mqtt.healthcheck.test, 'nc -z 127.0.0.1 1883 || exit 1');
  assert.equal(mqtt.env.some((e) => e.key.startsWith('MQTT_TLS_')), false);

  // MQTTS without a certificate cannot start; the export says so.
  mqtt.mqtt.tls = true;
  assert.ok(buildCompose(stack).issues.some((i) => i.level === 'error' && /MQTTS is on but the broker has no certificate/.test(i.message)));
});

test('a self-signed certificate covers the names asked for and its key is checked', async (t) => {
  let made;
  try {
    made = await selfSignedCertificate(['mqtt', 'localhost', '127.0.0.1', 'broker.example.com']);
  } catch (err) {
    if (/openssl tool/.test(err.message)) {
      t.skip('openssl is not installed here');
      return;
    }
    throw err;
  }
  assert.deepEqual(made.names, ['mqtt', 'localhost', '127.0.0.1', 'broker.example.com']);
  assert.equal(made.selfSigned, true);
  assert.equal(made.keyMatches, true);
  assert.ok(made.daysLeft > 800);
  const other = await selfSignedCertificate(['other']);
  assert.throws(() => describeCertificate(made.cert, other.key), /does not belong/);
  assert.throws(() => describeCertificate('not a certificate'), /not a certificate/);
  await assert.rejects(selfSignedCertificate(['bad name; rm -rf']), /not a host name/);
  await assert.rejects(selfSignedCertificate([]), /at least one name/);
});

test('nginx can give a service a port of its own, next to routes by path and by domain', () => {
  const nginx = createService('nginx', []);
  nginx.routes = [
    { host: '', path: '', service: 'web', port: '80' },
    { host: '', path: '/api', service: 'api-1', port: '3000' },
    { host: '', path: '', service: 'api-2', port: '3000', listen: '8080' },
    { host: 'admin.example.com', path: '', service: 'pgadmin', port: '80', listen: '8080' },
    { host: 'only.example.com', path: '', service: 'web', port: '80', listen: '9090' },
  ];
  const conf = buildNginxConf(nginx);
  const blocks = conf.split(/\nserver \{\n/).slice(1);
  const summary = blocks.map((b) => `${/listen ([^;]+);/.exec(b)[1]} ${/server_name ([^;]+);/.exec(b)[1]} -> ${[...b.matchAll(/set \$quay_upstream_\d+ http:\/\/([^;]+);/g)].map((m) => m[1]).join(',') || 'files'}`);
  assert.deepEqual(summary, [
    '80 default_server _ -> api-1:3000,web:80',
    '8080 default_server _ -> api-2:3000',
    '8080 admin.example.com -> pgadmin:80',
    // A port used only by a named domain still gets a catch-all, so that domain does not answer for every name.
    '9090 default_server _ -> files',
    '9090 only.example.com -> web:80',
  ]);
  // The health check location exists once, on port 80.
  assert.equal(conf.match(/location = \/nginx-health/g).length, 1);
  assert.match(blocks[0], /location = \/nginx-health/);
});

test('MinIO connects as an endpoint and two keys, never as one address with the login inside', () => {
  const stack = starterStack();
  const minio = createService('minio', stack.services.map((s) => s.id));
  stack.services.push(minio);
  const conn = connectionFor(minio);
  assert.equal(conn.url, 'http://minio:9000');
  assert.equal(conn.partsOnly, true);
  assert.deepEqual(connectService(stack, 'minio', 'api-1'), ['S3_ENDPOINT', 'S3_ACCESS_KEY', 'S3_SECRET_KEY']);
  const env = Object.fromEntries(find(stack, 'api-1').env.map((e) => [e.key, e]));
  assert.equal(env.S3_ENDPOINT.value, 'http://minio:9000');
  assert.equal(env.S3_ACCESS_KEY.value, '${{minio.MINIO_ROOT_USER}}');
  assert.equal(env.S3_SECRET_KEY.value, '${{minio.MINIO_ROOT_PASSWORD}}');
  assert.equal(env.S3_SECRET_KEY.secret, true);
  assert.ok(find(stack, 'api-1').dependsOn.some((d) => d.service === 'minio'));
  const doc = YAML.parse(buildCompose(stack).yaml);
  assert.equal(doc.services.minio.command, 'server /data --console-address :9001');
  assert.equal(doc.services['api-1'].environment.S3_SECRET_KEY, '${MINIO_ROOT_PASSWORD}');
});
