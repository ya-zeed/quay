import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { starterStack } from '../shared/templates.js';
import { hasTraffic, mqttLogins, topicMatches } from '../shared/traffic.js';
import { clientEvent, readable, request, signedHeaders } from '../server/traffic.js';
import { mqtt } from '../simulators/mqtt.mjs';

test('topic filters follow MQTT, and plain text searches', () => {
  for (const [filter, topic, fits] of [['mdm/+/+/cmd', 'mdm/a/b/cmd', true], ['mdm/+/+/cmd', 'mdm/a/cmd', false], ['mdm/#', 'mdm/a/b', true], ['mdm/#', 'mdm', true], ['#', 'x', true], ['+', 'a/b', false], ['STATUS', 'mdm/a/status', true], ['', 'x', true]]) {
    assert.equal(topicMatches(filter, topic), fits, `${filter} on ${topic}`);
  }
  assert.ok(hasTraffic('mqtt') && hasTraffic('minio') && !hasTraffic('redis'));
});

test('broker logins come from the broker and from the services that use it', () => {
  const stack = starterStack();
  const broker = stack.services.find((s) => s.id === 'mqtt');
  const api = stack.services.find((s) => s.id === 'api-1');
  for (const svc of stack.services) svc.env = svc.env.filter((e) => !/MQTT/.test(e.key));
  broker.env.push({ key: 'MQTT_USER_phone', value: 'p1', secret: true });
  api.env.push({ key: 'MQTT_URL', value: 'mqtt://mqtt:1883', secret: false }, { key: 'MQTT_USERNAME', value: 'server', secret: false }, { key: 'MQTT_PASSWORD', value: 's1', secret: true }, { key: 'OTHER_URL', value: 'mqtt://me:p%40ss@mqtt:1883', secret: true }, { key: 'FAR_URL', value: 'mqtt://no:no@elsewhere:1883', secret: true });
  assert.deepEqual(mqttLogins(stack, broker), [{ username: 'phone', password: 'p1', from: 'mqtt' }, { username: 'server', password: 's1', from: 'api-1' }, { username: 'me', password: 'p@ss', from: 'api-1' }]);
});

test('payloads show as text or as hexadecimal, and long ones are cut', () => {
  assert.deepEqual(readable(Buffer.from('{"a":"سلام"}')), { text: '{"a":"سلام"}', size: 16 });
  assert.deepEqual(readable(Buffer.from([0, 1, 255])), { hex: '0001ff', size: 3 });
  const long = readable(Buffer.from('س'.repeat(50000)));
  assert.ok(long.cut && long.text.length > 30000 && long.size === 100000);
});

test('the broker log tells who came and went', () => {
  assert.deepEqual(clientEvent("1798708994: New client connected from 172.18.0.6:39210 as agent-1 (p2, c1, k30, u'dev')."), { event: 'connected', client: 'agent-1', ip: '172.18.0.6', user: 'dev' });
  assert.equal(clientEvent('1798708994: New client connected from 1.2.3.4:5 as a (p2, c1, k60).').user, '');
  assert.equal(clientEvent('1: Client agent-1 closed its connection.').event, 'disconnected');
  assert.equal(clientEvent('1: Client agent-1 disconnected, not authorised.').event, 'refused');
  assert.equal(clientEvent('1: Client <unknown> closed its connection.'), null);
  assert.equal(clientEvent('1: Saving in-memory database to /mosquitto/data/mosquitto.db.'), null);
});

test('a MinIO request is told in short, without its secrets', () => {
  const trace = { time: '2026-12-31T09:25:13.9Z', funcname: 's3.GetObject', dur: 1966579, http: { request: { method: 'GET', path: '/mdm/a/b.txt', rawquery: 'X-Amz-Signature=abc&versionId=1', headers: { Authorization: ['AWS4 x'], 'User-Agent': ['curl/8 x'] }, client: '10.0.0.2' }, response: { statuscode: 403, headers: { Server: ['MinIO'] }, body: Buffer.from('<Error><Code>AccessDenied</Code><Message>No.</Message></Error>').toString('base64') }, stats: { inputbytes: 1, outputbytes: 20 } } };
  const r = request(trace, () => 'api');
  assert.deepEqual([r.action, r.bucket, r.object, r.status, r.ms, r.client, r.agent, r.error, r.message], ['GetObject', 'mdm', 'a/b.txt', 403, 1.97, 'api', 'curl/8', 'AccessDenied', 'No.']);
  assert.ok(!/abc|AWS4 x/.test(JSON.stringify(r)));
  assert.equal(r.query.versionId, '1');
  assert.equal(request({ ...trace, http: { ...trace.http, request: { ...trace.http.request, path: '/minio/health/live' } } }), null);
  assert.match(signedHeaders({ host: 'h', path: '/p', query: 'a=1', user: 'u', password: 'p', now: new Date(0) }).authorization, /^AWS4-HMAC-SHA256 Credential=u\/19700101\/us-east-1\/s3\/aws4_request, .*Signature=[0-9a-f]{64}$/);
});

test('the MQTT client connects, subscribes, and reads messages split over packets', async () => {
  const seen = [];
  const server = net.createServer((socket) => socket.on('data', (d) => {
    const type = d[0] >> 4;
    if (type === 1) socket.write(Buffer.from([0x20, 2, 0, 0]));
    if (type === 8) {
      socket.write(Buffer.from([0x90, 3, d[2], d[3], 0]));
      const message = Buffer.concat([Buffer.from([0x31, 0x88, 0x02, 0, 3]), Buffer.from('a/b'), Buffer.alloc(259, 'x')]);
      socket.write(message.subarray(0, 2));
      setTimeout(() => socket.write(message.subarray(2)), 20);
    }
  }));
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  await new Promise((resolve, reject) => {
    const client = mqtt(`mqtt://127.0.0.1:${server.address().port}`, { on: { up: () => client.subscribe('#').catch(reject), message: (msg) => { seen.push(msg); client.end(); resolve(); }, down: (why) => reject(new Error(why)) } });
  });
  assert.deepEqual([seen[0].topic, seen[0].payload.length, seen[0].retain], ['a/b', 259, true]);
  server.close();
});
