import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { makeRequest, readRequest, decryptWith, encryptFor, makeCa, makeCertificate, newKey, openMessage, signMessage } from '../simulators/der.mjs';
import { parsePlist, toPlist } from '../simulators/plist.mjs';
import { buildCompose, parseCompose } from '../shared/compose.js';
import { buildHandoff } from '../shared/handoff.js';
import { buildRelease } from '../shared/release.js';
import { SIM_CA_PATH, linkNewSimulator, provideSimulators, withSimulators, withoutSimulators } from '../shared/simulators.js';
import { createService, starterStack } from '../shared/templates.js';

const ca = makeCa();
beforeEach(() => provideSimulators({ files: { 'main.mjs': 'console.log(`$HOME`)\n', 'apple.mjs': '// apple\n' }, ca }));
afterEach(() => provideSimulators(null));

const LOCAL = { mode: 'local', externalizeSecrets: false, inlineGenerated: true };
const byId = (stack, id) => stack.services.find((s) => s.id === id);
const link = (stack, from, to) => byId(stack, from).dependsOn.push({ service: to, condition: 'auto' });

/** The starter stack with all four simulators, NanoMDM and api-2 sent to them. */
function simulated() {
  const stack = starterStack();
  for (const kind of ['iphone', 'samsung', 'apple-server', 'google-server']) {
    const svc = createService(kind, stack.services.map((s) => s.id));
    stack.services.push(svc);
    linkNewSimulator(stack, svc.id);
  }
  link(stack, 'nanomdm', 'apple-server');
  link(stack, 'api-2', 'google-server');
  return stack;
}

test('new simulators are linked to each other and to NanoMDM, whatever the order', () => {
  const stack = simulated();
  assert.deepEqual(byId(stack, 'iphone').dependsOn.map((d) => d.service), ['nanomdm', 'apple-server']);
  assert.deepEqual(byId(stack, 'samsung').dependsOn.map((d) => d.service), ['google-server']);
});

test('adding a simulated server moves none of your own services to it', () => {
  const stack = starterStack();
  const apple = createService('apple-server', []);
  stack.services.push(apple);
  linkNewSimulator(stack, apple.id);
  const { services } = buildCompose(stack, LOCAL).composed;
  for (const [id, def] of Object.entries(services)) assert.equal(def.links, undefined, id);
});

test('a linked service reaches the simulator under the real names and trusts it', () => {
  const { services, configs } = buildCompose(simulated(), LOCAL).composed;
  assert.ok(services.nanomdm.links.includes('apple-server:api.push.apple.com'));
  assert.ok(!services.nanomdm.links.some((l) => l.includes('googleapis')));
  assert.ok(services['api-2'].links.includes('google-server:fcm.googleapis.com'));
  assert.equal(services['api-2'].environment.NODE_EXTRA_CA_CERTS, SIM_CA_PATH);
  assert.equal(services['api-1'].links, undefined);
  assert.equal(services['api-1'].environment.NODE_EXTRA_CA_CERTS, undefined);
  const mounted = services['api-2'].configs.find((c) => c.target === SIM_CA_PATH);
  assert.equal(configs[mounted.source].content, ca.cert);
  assert.equal(services['api-2'].labels['quay.simulator'], 'google-server');
});

test('the simulators find NanoMDM, its key and each other', () => {
  const stack = simulated();
  byId(stack, 'nanomdm').command += ' -cert-header X-Cert';
  byId(stack, 'nanomdm').env.find((e) => e.key === 'NANOMDM_API_KEY').value = 'k3y';
  const { services } = buildCompose(stack, LOCAL).composed;
  const ports = { LOCAL_PORTS: services.iphone.environment.LOCAL_PORTS };
  assert.match(ports.LOCAL_PORTS, /(^|,)3001=api-2:3000(,|$)/);
  assert.deepEqual(services['apple-server'].environment, { ...ports, NANOMDM_URL: 'http://nanomdm:9000', NANOMDM_API_KEY: 'k3y' });
  assert.deepEqual(services.iphone.environment, { ...ports, APNS_URL: 'http://apple-server:8080', MDM_URL: 'http://nanomdm:9000/mdm', MDM_CERT_HEADER: 'X-Cert' });
  assert.deepEqual(services.samsung.environment, { ...ports, GOOGLE_URL: 'http://google-server:8080' });
});

test('an address the user set is kept', () => {
  const stack = simulated();
  byId(stack, 'iphone').env.push({ key: 'MDM_URL', value: 'http://other/mdm', secret: false });
  assert.equal(buildCompose(stack, LOCAL).composed.services.iphone.environment.MDM_URL, 'http://other/mdm');
});

test('the program files travel once, however many simulators use them', () => {
  const built = buildCompose(simulated(), LOCAL);
  const names = built.extraFiles.map((f) => f.name);
  assert.equal(new Set(names).size, names.length);
  const main = Object.entries(built.composed.configs).filter(([name]) => name.includes('main'));
  assert.equal(main.length, 1);
  for (const [id, def] of Object.entries(built.composed.services)) for (const c of def.configs || []) assert.ok(built.composed.configs[c.source], `${id} uses ${c.source}`);
  assert.equal(main[0][1].content, 'console.log(`$$HOME`)\n');
});

test('NanoMDM trusts the phones next to its own CA, or alone when asked to', () => {
  const pasted = simulated();
  const own = makeCa().cert;
  byId(pasted, 'nanomdm').volumes = [{ type: 'bind', source: './nanomdm-ca.pem', target: '/app/certs/ca.pem', readOnly: true, generated: 'nanomdm-ca.pem', content: own }];
  const text = byId(withSimulators(pasted).stack, 'nanomdm').volumes.find((v) => v.target === '/app/certs/ca.pem').content;
  assert.ok(text.includes(own.trim()) && text.includes(ca.cert.trim()));

  const folder = simulated();
  const before = withSimulators(folder);
  assert.ok(before.issues.some((i) => i.service === 'nanomdm' && /refuses the simulated iPhone/.test(i.message)));
  assert.ok(byId(before.stack, 'nanomdm').volumes.some((v) => v.source === './nanomdm/certs'));
  byId(folder, 'nanomdm').simulatorCa = true;
  const after = byId(withSimulators(folder).stack, 'nanomdm').volumes;
  assert.ok(!after.some((v) => v.source === './nanomdm/certs'));
  assert.equal(after.find((v) => v.target === '/app/certs/ca.pem').content.trim(), ca.cert.trim());
});

test('nothing of a simulator is saved in the canvas', () => {
  const stack = simulated();
  const before = JSON.stringify(stack);
  buildCompose(stack, LOCAL);
  assert.equal(JSON.stringify(stack), before);
  assert.ok(!before.includes('PRIVATE KEY'));
});

test('production files hold no trace of the simulators', () => {
  const stack = simulated();
  byId(stack, 'nanomdm').simulatorCa = true;
  const options = { mode: 'production', envFiles: true };
  const built = buildCompose(stack, options);
  const release = buildRelease(stack, { tag: '1.0.0' });
  const everything = [built.yaml, built.env, ...built.envFiles.map((f) => f.text), ...built.extraFiles.map((f) => f.text), buildHandoff(stack, options, built), ...release.files.map((f) => f.text)].join('\n');
  for (const word of ['quay-sim', 'simulator', 'samsung', 'iphone', 'apple-server', 'google-server', 'api.push.apple.com', ca.cert.split('\n')[3]]) assert.ok(!everything.includes(word), word);
  // The file is the one a canvas without simulators gives.
  assert.equal(built.yaml, buildCompose(withoutSimulators(stack), options).yaml);
  assert.equal(built.issues.filter((i) => /left out of the production/.test(i.message)).length, 4);
  assert.ok(!built.issues.some((i) => i.level === 'error'));
});

test('a simulator shares the networks of the services linked to it', () => {
  const stack = simulated();
  byId(stack, 'nanomdm').extra = { networks: ['backend'] };
  const { services } = buildCompose(stack, LOCAL).composed;
  assert.deepEqual([...services['apple-server'].networks].sort(), ['backend', 'default']);
  assert.equal(services['google-server'].networks, undefined);
});

test('a deployed file reads back as the canvas it came from', () => {
  const stack = simulated();
  const parsed = parseCompose(buildCompose(stack, LOCAL).yaml);
  const read = (parsed.stack || parsed).services;
  for (const id of ['apple-server', 'google-server', 'iphone', 'samsung']) {
    const svc = read.find((s) => s.id === id);
    assert.equal(svc.kind, id);
    assert.ok(!svc.volumes.some((v) => v.target.startsWith('/quay-sim')), id);
    assert.equal(svc.extra.configs, undefined);
  }
  const api = read.find((s) => s.id === 'api-2');
  assert.equal(api.extra.links, undefined);
  assert.ok(!api.env.some((e) => e.key === 'NODE_EXTRA_CA_CERTS'));
});

test('without the simulators’ files the local file is refused, not half made', () => {
  provideSimulators(null);
  assert.ok(buildCompose(simulated(), LOCAL).issues.some((i) => i.level === 'error' && /not loaded/.test(i.message)));
  assert.ok(!buildCompose(starterStack(), LOCAL).issues.some((i) => i.level === 'error'));
});

// ---- what the simulators say ----------------------------------------------------------------

test('certificates hold their subject, names and chain', () => {
  const key = newKey();
  const cert = new crypto.X509Certificate(makeCertificate({ subject: { uid: 'com.apple.mgmt.External.x', cn: 'push' }, key, issuer: ca, names: ['api.push.apple.com'], use: 'client' }));
  const root = new crypto.X509Certificate(ca.cert);
  assert.ok(root.ca && cert.verify(root.publicKey) && cert.checkIssued(root) && cert.checkPrivateKey(key));
  assert.equal(cert.checkHost('api.push.apple.com'), 'api.push.apple.com');
  assert.match(cert.subject, /UID=com\.apple\.mgmt\.External\.x/);
});

test('signed and encrypted messages open again', () => {
  const key = newKey();
  const cert = makeCertificate({ subject: { cn: 'phone' }, key, issuer: ca, use: 'client' });
  const der = new crypto.X509Certificate(cert).raw;
  const opened = openMessage(signMessage({ content: Buffer.from('hello'), cert, key: key.export({ type: 'pkcs8', format: 'pem' }) }));
  assert.equal(opened.content.toString(), 'hello');
  assert.ok(opened.certs[0].equals(der));
  assert.equal(openMessage(signMessage({ content: Buffer.from('hello'), cert, key, detached: true })).content.length, 0);
  for (const method of ['aes256', 'aes128', 'des3', undefined]) assert.equal(decryptWith(key, encryptFor(der, Buffer.from('secret'), method)).toString(), 'secret');
});

test('property lists keep their types', () => {
  const value = { Text: 'a < b & "c"', Number: 42, Real: 1.5, Yes: true, No: false, Data: Buffer.from([0, 255, 7]), When: new Date('2026-01-02T03:04:05Z'), List: ['x', { y: 1 }], Empty: {} };
  assert.deepEqual(parsePlist(toPlist(value)), value);
  assert.throws(() => parsePlist('<html></html>'));
});

test('a generated file that Compose copied in is not reported as missing storage', async () => {
  const { findDrift } = await import('../shared/drift.js');
  const stack = simulated();
  const built = buildCompose(stack, { mode: 'local', externalizeSecrets: false });
  const svc = byId(built.stack, 'iphone');
  const want = built.composed.services.iphone;
  const actual = { image: want.image, env: want.environment, cmd: want.command.split(' '), restart: 'unless-stopped', ports: [], mounts: ['/data'], healthTest: want.healthcheck.test };
  assert.deepEqual(findDrift(want, { ...actual, configMark: 'abc' }, svc), []);
  assert.deepEqual(findDrift(want, { ...actual, configMark: '' }, svc).map((d) => d.field), ['storage']);
  assert.deepEqual(findDrift(want, { ...actual, configMark: 'abc', mounts: [] }, svc).map((d) => d.field), ['storage']);
});

test('in the tier view the simulators have a row of their own under the tiers', async () => {
  const { keepSimulatorsApart, tierLayout, tierOf } = await import('../shared/tiers.js');
  const stack = simulated();
  tierLayout(stack.services);
  const sims = stack.services.filter((s) => tierOf(s) === 'simulators');
  const rest = stack.services.filter((s) => tierOf(s) !== 'simulators');
  assert.deepEqual([...sims].sort((a, b) => a.position.x - b.position.x).map((s) => s.id), ['iphone', 'apple-server', 'samsung', 'google-server']);
  assert.equal(new Set(sims.map((s) => s.position.y)).size, 1);
  assert.ok(sims[0].position.y > Math.max(...rest.map((s) => s.position.y)) + 190);
  assert.equal(keepSimulatorsApart(stack.services), false, 'a tidy canvas is left alone');

  // Dragged clear of the tiers: stays. Among them, as in older canvases: goes back under.
  for (const s of sims) s.position.y += 900;
  assert.equal(keepSimulatorsApart(stack.services), false);
  byId(stack, 'iphone').position = { ...byId(stack, 'nanomdm').position };
  assert.equal(keepSimulatorsApart(stack.services), true);
  assert.ok(byId(stack, 'iphone').position.y > byId(stack, 'nanomdm').position.y + 190);
  byId(stack, 'iphone').tier = 'application';
  assert.equal(tierOf(byId(stack, 'iphone')), 'application', 'a tier chosen by hand wins');
});

test('the addresses in a backend say where they lead during the test', async () => {
  const { addressesFor } = await import('../shared/simulators.js');
  const stack = simulated();
  const api = byId(stack, 'api-1');
  api.env = Object.entries({
    IOS_VPP_URL: 'https://vpp.itunes.apple.com/mdm/v2', IOS_ITUNES_URL: 'itunes.apple.com/lookup', IOS_DEP_URL: 'https://mdmenrollment.apple.com', IOS_NANO_URL: 'https://mdm.example.com/v1', IOS_ACME_URL: 'https://step-ca:9000/acme',
    IOS_ROOT_CERT: './ssl-cert/root.pem', IOS_CERT: 'cert.pem', IOS_ALLOW_EXPIRED: 'true', IOS_INTERMEDIATE: 'dsc', IOS_APPS_TOKEN: 'eyJhbGciOi', FEEDBACK: 'https://feedbackws.icloud.apple.com', DATABASE_URL: 'postgres://a:b@postgres:5432/x', IOS_SELF: 'http://localhost:3000',
  }).map(([key, value]) => ({ key, value, secret: false }));
  assert.deepEqual(Object.fromEntries(addressesFor(stack, byId(stack, 'apple-server'), api).map((a) => [a.key, a.where])), {
    IOS_VPP_URL: 'sim', IOS_ITUNES_URL: 'sim', IOS_DEP_URL: 'sim', IOS_NANO_URL: 'outside', IOS_ACME_URL: 'stack', FEEDBACK: 'real', IOS_SELF: 'self',
  });
});

test('a phone linked to step-ca attests there, and NanoMDM keeps its own CA', () => {
  const stack = simulated();
  link(stack, 'iphone', 'step-ca');
  byId(stack, 'nanomdm').simulatorCa = true;
  const full = withSimulators(stack);
  assert.equal(byId(full.stack, 'iphone').env.find((e) => e.key === 'ACME_URL').value, 'https://step-ca:9000/acme/quay-simulator/directory');
  assert.ok(byId(full.stack, 'nanomdm').volumes.some((v) => v.source === './nanomdm/certs'), 'its certificate folder stays');
  assert.ok(!full.issues.some((i) => /refuses the simulated iPhone/.test(i.message)));
  assert.ok(!buildCompose(stack, { mode: 'production' }).yaml.includes('quay-simulator'));
});

test('an attestation carries the serial number, the ID and the challenge', async () => {
  const { cbor } = await import('../simulators/acme.mjs');
  assert.equal(cbor({ fmt: 'apple', a: [Buffer.from([1, 2])] }).toString('hex'), 'a263666d74656170706c65616181420102');
  assert.equal(cbor(Buffer.alloc(300)).subarray(0, 3).toString('hex'), '59012c');
  const cert = makeCertificate({ subject: { cn: 'x' }, key: newKey(), issuer: ca, extra: [['1.2.840.113635.100.8.9.1', Buffer.from('SERIAL1')]] });
  assert.ok(new crypto.X509Certificate(cert).raw.includes(Buffer.from('SERIAL1')));
});

test('a signed message carries the whole chain, the signer first', () => {
  const key = newKey();
  const cert = makeCertificate({ subject: { cn: 'phone' }, key, issuer: ca, use: 'client' });
  const { certs, content } = openMessage(signMessage({ content: Buffer.from('info'), cert: cert + ca.cert, key }));
  assert.deepEqual(certs.map((c) => new crypto.X509Certificate(c).subject.split('\n')[0]), ['CN=phone', 'CN=Quay simulator CA (testing only)']);
  assert.equal(content.toString(), 'info');
});

test('Quay finds the database NanoMDM uses, and can give it one of its own', async () => {
  const { nanoDatabase, setNanoDatabase } = await import('../shared/manage.js');
  const stack = starterStack();
  const nano = byId(stack, 'nanomdm');
  assert.deepEqual(nanoDatabase(stack, nano), { service: 'postgres', database: 'app', user: 'app', key: 'MDM_STORAGE_DSN' });
  assert.ok(setNanoDatabase(stack, 'nanomdm', 'nanomdm'));
  assert.equal(nanoDatabase(stack, nano).database, 'nanomdm');
  assert.match(nano.env.find((e) => e.key === 'MDM_STORAGE_DSN').value, /\/nanomdm\?sslmode=disable$/);
  nano.command = nano.command.replace('${{MDM_STORAGE_DSN}}', 'postgres://u:p@postgres:5432/x');
  assert.deepEqual(nanoDatabase(stack, nano), { service: 'postgres', database: 'x', user: 'u', key: '' });
  assert.equal(setNanoDatabase(stack, 'nanomdm', 'y'), false);
  // Addresses people really write: this machine's own, odd passwords, the key=value form.
  const at = (dsn) => { nano.command = '-storage pgsql -storage-dsn ${{D}}'; nano.env = [{ key: 'D', value: dsn, secret: true }]; return nanoDatabase(stack, nano); };
  assert.equal(at('postgres://app:p@ss/w#rd?x@postgres:5432/mdm?sslmode=disable').database, 'mdm');
  assert.equal(at('postgresql://app:x@172.30.47.133:5432/mdm').service, 'postgres');
  assert.deepEqual(at("host=postgres port=5432 user=nm password='a b' dbname=mdm sslmode=disable"), { service: 'postgres', database: 'mdm', user: 'nm', key: 'D' });
  assert.match(at('postgres://app:x@db.example.com/mdm').problem, /D leads to db\.example\.com:5432, which is not a service/);
  assert.match(at('postgres://app:x@redis:6379/mdm').problem, /leads to redis/);
  assert.match(at('postgres://${{postgres.NOPE}}:x@postgres/mdm').problem, /NOPE/);
  assert.ok(!at('postgres://app:hunter2@elsewhere/mdm').problem.includes('hunter2'));
  nano.command = '-storage filekv -dsn /db';
  assert.equal(nanoDatabase(stack, nano), null);
});

test('a redirect says where it led, without the query', async () => {
  const http = await import('node:http');
  const { call } = await import('../simulators/common.mjs');
  const server = http.createServer((req, res) => {
    if (req.url === '/ok') { res.end('fine'); return; }
    res.writeHead(302, { location: req.url === '/a' ? '/ok' : 'http://127.0.0.1:1/login?token=s3cret' });
    res.end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => { server.once('listening', r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const answer = await call(`${base}/a`);
  assert.equal(answer.body.toString(), 'fine');
  assert.equal(answer.redirected, `${base}/ok`);
  await assert.rejects(call(`${base}/b`), (err) => /sent the phone on to http:\/\/127\.0\.0\.1:1\/login\. Nothing is listening at 127\.0\.0\.1:1/.test(err.message) && !/s3cret/.test(err.message));
  server.close();
});

test('addresses are shown without tokens, and opened where a browser finds them', async () => {
  process.env.LOCAL_PORTS = '3399=api:3399,8443=web:443';
  const { forBrowser, withoutTokens } = await import(`../simulators/common.mjs?${Date.now()}`);
  delete process.env.LOCAL_PORTS;
  assert.equal(withoutTokens(`https://api:3399/login/${'eyJ'.repeat(30)}/step?x=1`), 'https://api:3399/login/…/step');
  assert.equal(forBrowser('https://api:3399/login/abc?x=1'), 'https://localhost:3399/login/abc?x=1');
  assert.equal(forBrowser('https://web/a'), 'https://localhost:8443/a');
  assert.equal(forBrowser('https://172.30.47.133:3333/a'), 'https://172.30.47.133:3333/a');
});

test('a certificate request gives its key back, and a changed one is noticed', () => {
  const key = newKey();
  const der = makeRequest({ subject: { cn: 'push' }, key });
  const read = readRequest(der);
  assert.ok(read.signed);
  const cert = new crypto.X509Certificate(makeCertificate({ subject: { uid: 'com.apple.mgmt.External.y', cn: 'APSP:y', c: 'US' }, key: read.key, issuer: ca, use: 'client' }));
  assert.ok(cert.checkPrivateKey(key));
  assert.match(cert.subject, /UID=com\.apple\.mgmt\.External\.y\nCN=APSP:y\nC=US/);
  const changed = Buffer.from(der);
  changed[der.indexOf('push')] = 0x50;
  assert.equal(readRequest(changed).signed, false);
});

test('the small XML reader takes SyncML and refuses broken text', async () => {
  const { parseXml } = await import('../simulators/xml.mjs');
  const doc = parseXml('<?xml version="1.0"?><s:A xmlns:s="x"><s:B n="1 &amp; 2">a&lt;b</s:B><!-- c --><B><![CDATA[<raw>]]></B><Final/></s:A>');
  assert.deepEqual(doc.get('A').all('B').map((b) => b.own), ['a<b', '<raw>']);
  assert.equal(doc.get('A', 'B').attrs.n, '1 & 2');
  assert.ok(doc.get('A', 'Final'));
  for (const bad of ['', 'hello', '<a><b></a></b>', '<a>', '<a b=c/>', '{"a":1}']) assert.throws(() => parseXml(bad), bad);
});

test('a Windows PC is linked to the Windows server, and finds it and its broker inside Docker', () => {
  const stack = starterStack();
  const api = byId(stack, 'api-1');
  api.env.push({ key: 'MTLS_CLIENT_CERT_HEADER', value: 'x-ssl-client-cert', secret: false });
  link(stack, 'api-1', 'mqtt');
  const pc = createService('windows');
  stack.services.push(pc);
  linkNewSimulator(stack, pc.id);
  assert.deepEqual(pc.dependsOn.map((d) => d.service), ['api-1']);
  const { environment } = buildCompose(stack, { mode: 'local', externalizeSecrets: false }).composed.services[pc.id];
  assert.deepEqual([environment.SERVER_URL, environment.CERT_HEADER, environment.BROKER_URL], ['http://api-1:3000', 'x-ssl-client-cert', 'mqtt://mqtt:1883']);
  assert.ok(!Object.hasOwn(buildCompose(stack, { mode: 'production' }).composed.services, pc.id));
});
