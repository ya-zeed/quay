// What goes through a broker or a file store, live: every message of an MQTT broker, and every
// request a MinIO server answers. Nothing is stored; it is passed on to the page as it happens.
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { Duplex, PassThrough } from 'node:stream';
import { followLogs, getDocker, probeTarget } from './docker.js';
import { mqtt } from '../simulators/mqtt.mjs';

const IN_DOCKER = Boolean(process.env.QUAY_IN_DOCKER);
const MAX_PAYLOAD = 64 * 1024; // of one message, for the page
const refuse = (message) => Object.assign(new Error(message), { statusCode: 400 });

// ---- reaching a port of a container -------------------------------------------------------

const direct = (host, port) => new Promise((resolve, reject) => {
  const socket = net.connect({ host, port });
  const fail = (err) => { socket.destroy(); reject(err); };
  socket.setTimeout(1500, () => fail(new Error('no answer')));
  socket.once('error', fail);
  socket.once('connect', () => { socket.setTimeout(0); socket.off('error', fail); resolve(socket); });
});

// Carries the connection through the container itself, for a port that is not published and
// on machines where container addresses lead nowhere (Docker Desktop).
const TUNNEL = 'if command -v nc >/dev/null 2>&1; then exec nc 127.0.0.1 "$PORT"; elif command -v bash >/dev/null 2>&1; then exec bash -c \'exec 3<>"/dev/tcp/127.0.0.1/$PORT" || exit 1; cat <&3 & cat >&3; kill $!\'; else exit 127; fi';
async function tunnel(container, port) {
  const docker = await getDocker();
  const exec = await container.exec({ Cmd: ['sh', '-c', TUNNEL], Env: [`PORT=${port}`], AttachStdin: true, AttachStdout: true, AttachStderr: true });
  const raw = await exec.start({ hijack: true, stdin: true });
  const out = new PassThrough();
  const err = new PassThrough().resume();
  docker.modem.demuxStream(raw, out, err);
  const pipe = new Duplex({
    read() { out.resume(); },
    write: (chunk, enc, cb) => raw.write(chunk, enc, cb),
    final: (cb) => raw.end(cb),
    destroy: (e, cb) => { raw.destroy(); cb(e); },
  });
  out.on('data', (d) => { if (!pipe.push(d)) out.pause(); });
  raw.on('end', () => pipe.push(null));
  raw.on('error', (e) => pipe.destroy(e));
  // http.request treats this as a socket.
  Object.assign(pipe, { setTimeout: () => pipe, setNoDelay: () => pipe, setKeepAlive: () => pipe, ref: () => pipe, unref: () => pipe });
  return pipe;
}

/** A connection to a port of a container, straight or through the container. */
async function dial(container, inspect, port) {
  const target = probeTarget(inspect, port, IN_DOCKER);
  if (target) {
    try { return await direct(target.host, target.port); } catch { /* through the container, then */ }
  }
  return tunnel(container, port);
}

async function open(id) {
  const docker = await getDocker();
  if (!docker) throw refuse('Docker is not running.');
  const container = docker.getContainer(id);
  const inspect = await container.inspect();
  if (!inspect.State?.Running) throw refuse('It is not running. Start it to see its traffic.');
  // Addresses on its networks, so a client shows as its service instead of a number.
  const names = new Map();
  let readAt = 0;
  const readNames = async () => {
    readAt = Date.now();
    const labels = new Map();
    for (const c of await docker.listContainers()) labels.set((c.Names[0] || '').slice(1), c.Labels?.['com.docker.compose.service'] || '');
    await Promise.all(Object.keys(inspect.NetworkSettings?.Networks || {}).map(async (n) => {
      const found = await docker.getNetwork(n).inspect().catch(() => null);
      for (const c of Object.values(found?.Containers || {})) names.set((c.IPv4Address || '').split('/')[0], labels.get(c.Name) || c.Name);
      for (const c of found?.IPAM?.Config || []) if (c.Gateway) names.set(c.Gateway, 'this machine');
    }));
  };
  await readNames();
  const who = (ip) => {
    // A deploy gives containers new addresses, so an unknown one is a reason to look again.
    if (ip && !names.has(ip) && Date.now() - readAt > 3000) readNames().catch(() => {});
    return names.get(ip) || ip;
  };
  return { container, inspect, who };
}

// ---- MQTT ---------------------------------------------------------------------------------

/** A payload as text where it is text, otherwise its first bytes in hexadecimal. */
export function readable(payload) {
  const part = payload.subarray(0, MAX_PAYLOAD);
  const cut = payload.length > part.length ? { cut: true } : {};
  const text = part.toString('utf8');
  // A cut can split the last character, which is not a sign of binary data.
  // eslint-disable-next-line no-control-regex
  if (!/[\u0000-\u0008\u000e-\u001f\ufffd]/.test(cut.cut ? text.slice(0, -4) : text)) return { text, size: payload.length, ...cut };
  return { hex: part.subarray(0, 512).toString('hex'), size: payload.length, ...(payload.length > 512 ? { cut: true } : {}) };
}

/** Turns a line of Mosquitto's log into a client coming or going, or null. */
export function clientEvent(line) {
  const came = /New client connected from (\S+?):\d+ as (.+?) \(.*?(?:u'(.*?)')?\)/.exec(line);
  if (came) return { event: 'connected', client: came[2], ip: came[1], user: came[3] || '' };
  const denied = /Client (.+?)(?: \[(\S+?):\d+\])? disconnected, not authori[sz]ed/.exec(line);
  if (denied) return { event: 'refused', client: denied[1], ip: denied[2] || '', user: '' };
  const left = /Client (.+?)(?: \[(\S+?):\d+\])? (?:closed its connection|disconnected|been disconnected|has exceeded timeout)/.exec(line);
  // Checks that only open the port never say who they are.
  return left && left[1] !== '<unknown>' ? { event: 'disconnected', client: left[1], ip: left[2] || '', user: '' } : null;
}

async function watchMqtt({ container, inspect, who }, id, { username = '', password = '', tls = false }, send, done) {
  const socket = await dial(container, inspect, tls ? 8883 : 1883);
  const clientId = `quay-monitor-${crypto.randomBytes(3).toString('hex')}`;
  const client = mqtt(`${tls ? 'mqtts' : 'mqtt'}://broker`, {
    // The broker's certificate is not checked: this talks to a container, not over a network.
    socket, username, password, clientId, tlsOptions: { rejectUnauthorized: false },
    on: {
      up: () => client.subscribe('#', 2).then(() => send({ kind: 'state', state: 'live' }), (err) => { client.end(); done(err.message); }),
      message: ({ topic, payload, qos, retain }) => send({ kind: 'message', at: Date.now(), topic, qos, retain, ...readable(payload) }),
      down: (why) => done(why),
    },
  });
  const stopLogs = await followLogs(id, 0, ({ text }) => {
    const e = clientEvent(text);
    if (e && !e.client.startsWith('quay-monitor-')) send({ kind: 'client', at: Date.now(), ...e, from: e.ip ? who(e.ip.replace(/^::ffff:/, '')) : '' });
  }, () => {}).catch(() => () => {});
  return () => { client.end(); stopLogs(); };
}

// ---- MinIO --------------------------------------------------------------------------------

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
/** Signs a GET the way S3 asks (AWS Signature Version 4). `query` is sorted and encoded. */
export function signedHeaders({ host, path, query, user, password, now = new Date() }) {
  const time = now.toISOString().replace(/[-:]|\.\d+/g, '');
  const scope = `${time.slice(0, 8)}/us-east-1/s3/aws4_request`;
  const names = 'host;x-amz-content-sha256;x-amz-date';
  const canonical = ['GET', path, query, `host:${host}\nx-amz-content-sha256:${sha('')}\nx-amz-date:${time}\n`, names, sha('')].join('\n');
  const key = ['us-east-1', 's3', 'aws4_request'].reduce(hmac, hmac(`AWS4${password}`, time.slice(0, 8)));
  const signature = hmac(key, ['AWS4-HMAC-SHA256', time, scope, sha(canonical)].join('\n')).toString('hex');
  return { host, 'x-amz-content-sha256': sha(''), 'x-amz-date': time, authorization: `AWS4-HMAC-SHA256 Credential=${user}/${scope}, SignedHeaders=${names}, Signature=${signature}` };
}

const SECRET_HEADER = /^(authorization|cookie|set-cookie|x-amz-security-token|x-amz-server-side-encryption-customer-key)$/i;
const SECRET_QUERY = /^(x-amz-(signature|credential|security-token)|signature|awsaccesskeyid)$/i;
const plainHeaders = (h) => Object.fromEntries(Object.entries(h || {}).map(([k, v]) => [k, SECRET_HEADER.test(k) ? '••••••' : [].concat(v).join(', ')]));

/** One request as MinIO reports it, in the few words the page shows. Null for its own trace. */
export function request(t, who = (ip) => ip) {
  const [req, res] = [t.http?.request || t.http?.reqInfo || t.reqInfo, t.http?.response || t.http?.respInfo || t.respInfo];
  if (!req?.method) return null;
  const path = req.path || t.path || '/';
  if (path.startsWith('/minio/')) return null; // its health checks and administration
  const [, bucket = '', ...rest] = path.split('/');
  const query = [...new URLSearchParams(req.rawquery || '')].map(([k, v]) => [k, SECRET_QUERY.test(k) ? '••••••' : v]);
  const stats = t.http?.stats || t.http?.callStats || t.callStats || {};
  const failed = (res?.statuscode || 0) >= 400;
  const body = failed && res.body ? Buffer.from(res.body, 'base64').toString('utf8') : '';
  return {
    kind: 'request', at: Date.parse(t.time) || Date.now(), action: (t.funcname || '').replace(/^s3\./, ''), method: req.method, bucket, object: rest.join('/'), status: res?.statuscode || 0,
    ms: Math.round((t.dur || stats.latency || 0) / 1e4) / 100, in: stats.inputbytes || 0, out: stats.outputbytes || 0, client: who((req.client || '').replace(/^\[|\]$/g, '')), agent: [].concat(req.headers?.['User-Agent'] || '')[0].split(' ')[0],
    error: /<Code>([^<]+)<\/Code>/.exec(body)?.[1] || '', message: /<Message>([^<]+)<\/Message>/.exec(body)?.[1] || '',
    query: Object.fromEntries(query), requestHeaders: plainHeaders(req.headers), responseHeaders: plainHeaders(res?.headers),
  };
}

async function watchMinio({ container, inspect, who }, id, _login, send, done) {
  const env = Object.fromEntries((inspect.Config?.Env || []).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const [user, password] = [env.MINIO_ROOT_USER || env.MINIO_ACCESS_KEY, env.MINIO_ROOT_PASSWORD || env.MINIO_SECRET_KEY];
  if (!user || !password) throw refuse('Quay needs MINIO_ROOT_USER and MINIO_ROOT_PASSWORD among its variables to read the traffic.');
  const port = Number(/(?:^|\s)--address[= ]"?\S*?:(\d+)/.exec([...(inspect.Config.Entrypoint || []), ...(inspect.Config.Cmd || [])].join(' '))?.[1]) || 9000;
  const socket = await dial(container, inspect, port);
  const where = { host: `127.0.0.1:${port}`, path: '/minio/admin/v3/trace', query: 'err=false&s3=true' };
  let over = false;
  const end = (why) => { if (!over) { over = true; done(why); } };
  const req = http.request({ createConnection: () => socket, method: 'GET', path: `${where.path}?${where.query}`, headers: signedHeaders({ ...where, user, password }) }, (res) => {
    let rest = '';
    res.setEncoding('utf8');
    if (res.statusCode === 200) send({ kind: 'state', state: 'live' });
    res.on('data', (d) => {
      rest += d;
      if (res.statusCode !== 200) return;
      const lines = rest.split('\n');
      rest = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue; // MinIO sends blanks to keep the line open
        try { const r = request(JSON.parse(line), who); if (r) send(r); } catch { /* not a report */ }
      }
    });
    res.on('end', () => end(res.statusCode === 200 ? 'MinIO ended the trace.' : `MinIO refused with ${res.statusCode}: ${/"?Message"?[>:]\s*"?([^<"]+)/i.exec(rest)?.[1] || 'its administrator login was not accepted'}`));
    res.on('error', () => end('The connection to MinIO broke off.'));
  });
  req.on('error', (err) => end(`MinIO cannot be reached: ${err.message}`));
  req.end();
  return () => { over = true; req.destroy(); socket.destroy(); };
}

/**
 * Watches one container. `send` gets each event; `done(why)` is called when it ends by itself.
 * Returns a function that stops it.
 */
export async function watchTraffic(id, kind, login, send, done) {
  const watch = { mqtt: watchMqtt, minio: watchMinio }[kind];
  if (!watch) throw refuse('There is no traffic to watch for this kind of service.');
  return watch(await open(id), id, login, send, done);
}
