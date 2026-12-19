import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { runProbe } from '../server/probes.js';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

test('http and tcp probes tell an answering port from a dead one', async () => {
  const server = http.createServer((req, res) => {
    res.statusCode = req.url === '/health' ? 200 : 500;
    res.end('x');
  });
  const port = await listen(server);
  const target = { host: '127.0.0.1', port, via: 'published' };
  const ok = await runProbe(target, { type: 'http', port: '80', path: '/health' });
  assert.equal(ok.ok, true);
  assert.equal(ok.detail, 'answered 200');
  const bad = await runProbe(target, { type: 'http', port: '80', path: '/broken' });
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /status 500/);
  assert.equal((await runProbe(target, { type: 'tcp', port: '80' })).ok, true);
  await new Promise((resolve) => server.close(resolve));

  const closed = await runProbe(target, { type: 'tcp', port: '80' });
  assert.equal(closed.ok, false);
  assert.equal(closed.detail, 'connection refused');
  assert.equal((await runProbe(null, { type: 'tcp', port: '80' })).ok, false);
});

test('tls and https probes report when the certificate expires', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quay-cert-'));
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '10', '-subj', '/CN=quay-test', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')]);
  if (made.status !== 0) {
    t.skip('openssl is not available');
    return;
  }
  const server = https.createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) }, (_req, res) => res.end('ok'));
  const port = await listen(server);
  const target = { host: '127.0.0.1', port, via: 'published' };

  const tlsResult = await runProbe(target, { type: 'tls', port: '443' });
  assert.equal(tlsResult.ok, true);
  assert.equal(tlsResult.certs.length, 1);
  assert.equal(tlsResult.certs[0].name, 'quay-test');
  assert.ok(tlsResult.certs[0].daysLeft >= 9 && tlsResult.certs[0].daysLeft <= 10);

  // Repeat checks must keep reporting the certificate (a resumed TLS session would hide it).
  for (let i = 0; i < 3; i += 1) {
    const httpsResult = await runProbe(target, { type: 'https', port: '443', path: '/' });
    assert.equal(httpsResult.ok, true);
    assert.equal(httpsResult.certs[0].name, 'quay-test');
    assert.equal(httpsResult.certs[0].lifetimeDays, 10);
  }

  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a silent unpublished port is reported as unknown, not as a failure', async () => {
  // 10.255.255.1 is unroutable here, so the connection attempt gets no answer.
  const result = await runProbe({ host: '10.255.255.1', port: 81, via: 'direct' }, { type: 'tcp', port: '81' });
  assert.equal(result.ok, null);
  assert.match(result.detail, /not published/);
});
