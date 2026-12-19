// Checks a service from outside its container: does the port answer, and for TLS,
// how long until its certificates expire.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

const TIMEOUT = 4000;

function describeError(err) {
  const code = err?.code || '';
  if (code === 'ECONNREFUSED') return 'connection refused';
  if (code === 'ETIMEDOUT' || code === 'TIMEOUT') return 'no answer within 4 seconds';
  if (code === 'ECONNRESET') return 'connection closed by the service';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 'address not reachable';
  if (code === 'ENOTFOUND') return 'host name not found';
  return err?.message || 'failed';
}

const DAY = 86400000;

/** The certificates a TLS peer presented, soonest expiry first. */
export function certChain(socket, now = Date.now()) {
  const out = [];
  let cert = socket.getPeerCertificate(true);
  const seen = new Set();
  let depth = 0;
  while (cert && cert.valid_to && !seen.has(cert.fingerprint256)) {
    seen.add(cert.fingerprint256);
    // A root signs itself. The last certificate a server sends is often an intermediate
    // whose root is not included, so "last in the chain" does not mean "root".
    const selfSigned = JSON.stringify(cert.issuer || {}) === JSON.stringify(cert.subject || {});
    const last = !cert.issuerCertificate || cert.issuerCertificate.fingerprint256 === cert.fingerprint256;
    const altName = String(cert.subjectaltname || '').split(',')[0].replace(/^\s*(DNS|IP Address):/, '').trim();
    const expires = new Date(cert.valid_to).getTime();
    const issued = new Date(cert.valid_from).getTime();
    out.push({
      role: depth === 0 ? 'leaf' : selfSigned ? 'root' : 'intermediate',
      name: cert.subject?.CN || altName || cert.subject?.O || 'unnamed',
      expires: new Date(expires).toISOString(),
      daysLeft: Math.floor((expires - now) / DAY),
      hoursLeft: Math.floor((expires - now) / 3600000),
      // step-ca and Caddy issue certificates that live for hours and renew on their own.
      lifetimeDays: Math.round(((expires - issued) / DAY) * 10) / 10,
    });
    if (selfSigned || last) break;
    cert = cert.issuerCertificate;
    depth += 1;
  }
  return out.sort((a, b) => a.daysLeft - b.daysLeft);
}

function probeTcp(target) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: target.host, port: target.port, timeout: TIMEOUT });
    socket.once('connect', () => {
      socket.destroy();
      resolve({ ok: true, detail: 'port open' });
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve({ ok: false, detail: describeError({ code: 'TIMEOUT' }) });
    });
    socket.once('error', (err) => resolve({ ok: false, detail: describeError(err) }));
  });
}

// The name to ask for in the TLS handshake: the one set on the check, else the target's own.
const serverName = (target, probe) => probe.host || (net.isIP(target.host) ? undefined : target.host);

function probeTls(target, probe) {
  return new Promise((resolve) => {
    // Private CAs (step-ca) are expected, so the chain is read but not required to be trusted.
    const socket = tls.connect({ host: target.host, port: target.port, rejectUnauthorized: false, timeout: TIMEOUT, servername: serverName(target, probe) });
    socket.once('secureConnect', () => {
      const certs = certChain(socket);
      socket.destroy();
      resolve({ ok: true, detail: 'TLS handshake completed', certs });
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve({ ok: false, detail: describeError({ code: 'TIMEOUT' }) });
    });
    socket.once('error', (err) => resolve({ ok: false, detail: describeError(err) }));
  });
}

function probeHttp(target, probe) {
  return new Promise((resolve) => {
    const secure = probe.type === 'https';
    const path = probe.path?.startsWith('/') ? probe.path : `/${probe.path || ''}`;
    const req = (secure ? https : http).request(
      {
        host: target.host,
        port: target.port,
        path,
        method: 'GET',
        timeout: TIMEOUT,
        rejectUnauthorized: false,
        servername: secure ? serverName(target, probe) : undefined,
        // A resumed TLS session carries no certificate, so every check starts a fresh one.
        agent: secure ? new https.Agent({ maxCachedSessions: 0 }) : undefined,
        headers: { 'User-Agent': 'quay-probe', Accept: '*/*', ...(probe.host ? { Host: probe.host } : {}) },
      },
      (res) => {
        const certs = secure ? certChain(res.socket) : undefined;
        res.resume();
        const ok = res.statusCode >= 200 && res.statusCode < 400;
        resolve({ ok, detail: ok ? `answered ${res.statusCode}` : `answered with status ${res.statusCode}`, certs });
      },
    );
    req.once('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.once('error', (err) => resolve({ ok: false, detail: describeError(err) }));
    req.end();
  });
}

/** Runs one probe against { host, port, via }. */
export async function runProbe(target, probe) {
  const started = Date.now();
  let result;
  if (!target) result = { ok: false, detail: 'the container has no address Quay can reach' };
  else if (probe.type === 'tcp') result = await probeTcp(target);
  else if (probe.type === 'tls') result = await probeTls(target, probe);
  else result = await probeHttp(target, probe);
  // Docker Desktop does not route container addresses to the host. A silent unpublished port
  // there says nothing about the service, so report "unknown" rather than a failure.
  if (!result.ok && target?.via === 'direct' && /no answer|not reachable/.test(result.detail)) {
    result.ok = null;
    result.detail = 'cannot be reached from where Quay runs because the port is not published. Set the port to "Local only" to check it';
  }
  return { type: probe.type, port: String(probe.port), path: probe.path || '', host: probe.host || '', ms: Date.now() - started, target: target ? `${target.host}:${target.port}` : '', ...result };
}
