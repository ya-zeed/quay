// What every simulator shares: its state file, the page Quay reads, and an HTTP client.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import path from 'node:path';

export const HTTP_PORT = 8080;
const DATA = process.env.SIM_DATA || '/data';
const HERE = path.dirname(new URL(import.meta.url).pathname);
const LOG_MAX = 80;

/** The simulators' own certificate authority, delivered by Quay next to these files. */
export const ca = () => ({ cert: fs.readFileSync(path.join(HERE, 'ca.pem'), 'utf8'), key: fs.readFileSync(path.join(HERE, 'ca-key.pem'), 'utf8') });

export const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
export const now = () => new Date().toISOString();

const SENSITIVE = /pass(word|code|phrase)|secret|token|private|(^|_|\b)key$|psk|pin$|challenge|credential/i;
/** Settings as they may be shown on screen: passwords, keys and binary data are left out. */
export function forDisplay(value, key = '', depth = 0) {
  if (Buffer.isBuffer(value)) return `(${value.length} bytes)`;
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object') {
    if (depth > 6) return '…';
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => forDisplay(v, key, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, forDisplay(v, k, depth + 1)]));
  }
  if (typeof value === 'string') return SENSITIVE.test(key) && value ? '••••••' : value.length > 400 ? `${value.slice(0, 400)}…` : value;
  return value;
}

/**
 * The state of one simulator. `checks` are the questions the card answers, in order; each is
 * 'wait' until something happens, then 'ok' or 'bad'. `memory` is what survives a restart.
 */
export function createSim(kind, checks) {
  const file = path.join(DATA, 'state.json');
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* the first start */ }
  const sim = {
    kind,
    memory: saved.memory || {},
    received: saved.received || [], // the settings that arrived, newest first
    log: [], // what was said, newest first
    facts: {}, // short labelled values Quay shows, some with a copy button
    checks: checks.map((c) => ({ state: 'wait', at: null, ...c })),
    actions: {},
  };
  sim.save = () => {
    try {
      fs.mkdirSync(DATA, { recursive: true });
      fs.writeFileSync(`${file}.new`, JSON.stringify({ memory: sim.memory, received: sim.received }), { mode: 0o600 });
      fs.renameSync(`${file}.new`, file);
    } catch (err) {
      console.error(`Could not save the state: ${err.message}`);
    }
  };
  sim.check = (id, state, detail) => {
    const c = sim.checks.find((x) => x.id === id);
    Object.assign(c, { state, detail, at: now() });
  };
  /** One line of the conversation. `ok` is null for something that is neither good nor bad. */
  sim.say = (what, { ok = null, detail = '' } = {}) => {
    const last = sim.log[0];
    // The same thing again (a phone that keeps retrying) counts up instead of filling the list.
    if (last && last.what === what && last.detail === detail && last.ok === ok) {
      last.times = (last.times || 1) + 1;
      last.at = now();
    } else {
      sim.log.unshift({ at: now(), what, ok, detail });
      sim.log.length = Math.min(sim.log.length, LOG_MAX);
      console.log(`${ok === false ? 'PROBLEM ' : ''}${what}${detail ? `: ${detail}` : ''}`);
    }
  };
  /** Settings that arrived. The same item sent again replaces the old one. */
  sim.receive = (item) => {
    const had = sim.received.find((r) => r.id === item.id);
    sim.received = [{ at: now(), times: (had?.times || 0) + 1, ...item }, ...sim.received.filter((r) => r.id !== item.id)].slice(0, 40);
    sim.save();
  };
  sim.forget = (id) => {
    sim.received = id ? sim.received.filter((r) => r.id !== id) : [];
    sim.save();
  };
  sim.state = () => ({ kind, facts: sim.facts, checks: sim.checks, received: sim.received, log: sim.log, asks: sim.asks || '' });
  return sim;
}

export async function readBody(req, limit = 8 * 1024 * 1024) {
  const parts = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > limit) throw new Error('The request is too large.');
    parts.push(c);
  }
  return Buffer.concat(parts);
}

export function sendJson(res, status, body, headers = {}) {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=UTF-8', ...headers });
  res.end(text);
}

/** The plain HTTP side: health, the state Quay reads, its buttons, and `handler` for the rest. */
export function listen(sim, handler) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://sim');
      if (url.pathname === '/health') { sendJson(res, 200, { ok: true, simulator: sim.kind }); return; }
      if (url.pathname === '/_sim/state') { sendJson(res, 200, sim.state()); return; }
      const action = /^\/_sim\/do\/([a-z]+)$/i.exec(url.pathname);
      if (action && req.method === 'POST') {
        // Quay calls this from inside the container, so nothing else may.
        if (!/^(::ffff:)?127\.|^::1$/.test(req.socket.remoteAddress || '')) { sendJson(res, 403, { error: 'Only Quay can press this button.' }); return; }
        const run = Object.hasOwn(sim.actions, action[1]) ? sim.actions[action[1]] : null;
        if (!run) { sendJson(res, 404, { error: 'This simulator has no such button.' }); return; }
        sendJson(res, 200, { message: await run((await readBody(req)).toString('utf8')) });
        return;
      }
      if (handler && (await handler(req, res, url)) !== false) return;
      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sim.say('The simulator could not answer a request', { ok: false, detail: err.message });
      if (!res.headersSent) sendJson(res, 500, { error: err.message });
      else res.end();
    }
  });
  server.listen(HTTP_PORT, () => console.log(`${sim.kind} simulator is ready on port ${HTTP_PORT}`));
}

// The ports the canvas publishes on this machine, as "3000=api:3000,…". Settings often name this
// machine's own address, which may lead nowhere from inside a container.
const LOCAL_PORTS = new Map((process.env.LOCAL_PORTS || '').split(',').filter(Boolean).map((p) => p.split('=')));
const THIS_MACHINE = /^(localhost$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\]$|host\.docker\.internal$)/;
const moved = new Map(); // address that did not answer -> the service that does

/** An address as it may be shown: no query, and no long random part, which is usually a token. */
export function withoutTokens(url) {
  const u = new URL(url);
  return `${u.origin}${u.pathname.split('/').map((part) => (part.length > 40 ? '…' : part)).join('/')}`;
}

/** The same address for a browser on this machine, which does not know the services by name. */
export function forBrowser(url) {
  const u = new URL(url);
  const inside = `${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
  for (const [port, service] of LOCAL_PORTS) if (service === inside) u.host = `localhost:${port}`;
  return u.href;
}

const CERT_ERROR = /CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS|ALTNAME/;

/**
 * One HTTP request. A certificate a real phone would refuse does not stop the test: the
 * request goes through and `untrusted` says what was wrong with it.
 */
export async function call(url, { method = 'GET', headers = {}, body, identity, trust = [], timeout = 15000, hops = 0, insecure = false, follow = true, sink } = {}) {
  let target;
  try {
    target = new URL(url);
  } catch {
    throw new Error(`"${url}" is not a web address.`);
  }
  if (!/^https?:$/.test(target.protocol)) throw new Error(`"${url}" does not start with http:// or https://.`);
  const asked = target.href;
  if (moved.has(target.host)) target.host = moved.get(target.host);
  const secure = target.protocol === 'https:';
  const options = { method, headers: { ...headers, ...(body ? { 'content-length': Buffer.byteLength(body) } : {}) }, timeout, agent: false };
  if (secure) {
    options.ca = [...tls.rootCertificates, ca().cert, ...trust];
    options.rejectUnauthorized = !insecure;
    if (identity) Object.assign(options, { cert: identity.cert, key: identity.key });
  }
  try {
    const answer = await new Promise((resolve, reject) => {
      const req = (secure ? https : http).request(target, options, (res) => {
        // `sink` takes a large answer piece by piece instead of keeping it.
        if (sink && res.statusCode === 200) { res.on('data', sink); res.on('end', () => resolve({ status: 200, headers: res.headers, body: Buffer.alloc(0) })); res.on('error', reject); return; }
        readBody(res).then((data) => resolve({ status: res.statusCode, headers: res.headers, body: data }), reject);
      });
      req.on('timeout', () => req.destroy(new Error(`${target.host} did not answer within ${timeout / 1000} seconds.`)));
      req.on('error', reject);
      req.end(body);
    });
    if (follow && [301, 302, 303, 307, 308].includes(answer.status) && answer.headers.location && hops < 5) {
      const next = new URL(answer.headers.location, target);
      const to = withoutTokens(next);
      try {
        return { redirected: to, ...(await call(next.href, { method: answer.status === 303 ? 'GET' : method, headers, body: answer.status === 303 ? undefined : body, identity, trust, timeout, hops: hops + 1, insecure, sink })) };
      } catch (err) {
        throw Object.assign(new Error(`${target.host} answered, and sent the phone on to ${to}. ${err.message}`), { redirected: to });
      }
    }
    return { ...answer, url: asked };
  } catch (err) {
    if (secure && !insecure && CERT_ERROR.test(err.code || '')) {
      return { ...(await call(url, { method, headers, body, identity, trust, timeout, hops, insecure: true, follow, sink })), untrusted: err.message };
    }
    const port = target.port || (secure ? '443' : '80');
    const local = THIS_MACHINE.test(target.hostname);
    if (local && LOCAL_PORTS.has(port) && (['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ENOTFOUND'].includes(err.code) || /did not answer within/.test(err.message))) {
      moved.set(target.host, LOCAL_PORTS.get(port));
      console.log(`${target.host} does not answer from here. Port ${port} of this machine is ${LOCAL_PORTS.get(port)}, so that is used.`);
      return call(target.href, { method, headers, body, identity, trust, timeout, hops, insecure, follow, sink });
    }
    if (err.code === 'ECONNREFUSED') throw new Error(`Nothing is listening at ${target.host}.${local && process.env.LOCAL_PORTS !== undefined ? ` No service on the canvas publishes port ${port}.` : ''}`);
    if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') throw new Error(`There is no server called ${target.hostname} on this network.`);
    throw err;
  }
}

/** Keeps a stream of JSON lines open, and opens it again when it drops. */
export function subscribe(url, { onLine, onUp, onDown }) {
  let stopped = false;
  let current = null;
  const open = () => {
    if (stopped) return;
    let ended = false;
    const again = (why) => {
      if (ended || stopped) return;
      ended = true;
      onDown?.(why);
      setTimeout(open, 3000);
    };
    // Lines or heartbeats arrive every few seconds, so a longer silence means a lost server.
    current = http.get(url, { timeout: 30000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); again(`it answered ${res.statusCode}`); return; }
      onUp?.();
      let rest = '';
      res.setEncoding('utf8');
      res.on('data', (d) => {
        const lines = (rest + d).split('\n');
        rest = lines.pop();
        for (const line of lines) if (line.trim()) onLine(JSON.parse(line));
      });
      res.on('end', () => again('it closed the connection'));
      res.on('error', (err) => again(err.message));
    });
    current.on('timeout', () => current.destroy(new Error('it went silent')));
    current.on('error', (err) => again(err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' ? 'it is not running' : err.message));
  };
  open();
  return () => { stopped = true; current?.destroy(); };
}

/** The other end of subscribe(). Returns a function that sends one line. */
export function stream(req, res, onClose) {
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' });
  res.write('\n');
  const beat = setInterval(() => res.write('\n'), 10000);
  req.on('close', () => { clearInterval(beat); onClose?.(); });
  return (line) => res.write(`${JSON.stringify(line)}\n`);
}
