// A small MQTT 3.1.1 client: connect with a login and a last will, subscribe, publish with
// QoS 0 or 1, and receive with QoS 0 to 2. Used by the simulated agent and by Quay's monitor.
import net from 'node:net';
import tls from 'node:tls';

const REFUSED = { 1: 'it does not speak MQTT 3.1.1', 2: 'it does not accept this client ID', 3: 'it is not available', 4: 'the user name or password is wrong', 5: 'the user name or password is not accepted' };
const str = (s) => { const b = Buffer.from(s); return Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), b]); };
function packet(type, body) {
  const length = [];
  let n = body.length;
  do { length.push((n & 127) | (n > 127 ? 128 : 0)); n >>= 7; } while (n);
  return Buffer.concat([Buffer.from([type, ...length]), body]);
}

/**
 * Connects and stays connected until it drops: this does not connect again by itself.
 * `on` is { up(), message({ topic, payload, qos, retain }), down(why) }; `will` is
 * { topic, payload, qos, retain }; `socket` is a connection that is open already. Returns { subscribe, publish, end }.
 */
export function mqtt(url, { username = '', password = '', clientId, will, keepalive = 30, tlsOptions = {}, socket: given, on = {} }) {
  const target = new URL(url);
  const secure = /^(mqtts|ssl|tls):$/.test(target.protocol);
  if (!secure && !/^(mqtt|tcp):$/.test(target.protocol)) throw new Error(`"${url}" is not an MQTT address.`);
  const where = { host: target.hostname.replace(/^\[|\]$/g, ''), port: Number(target.port) || (secure ? 8883 : 1883) };
  const socket = secure ? tls.connect({ ...(given ? { socket: given } : where), servername: net.isIP(where.host) ? undefined : where.host, ...tlsOptions }) : given || net.connect(where);
  let rest = Buffer.alloc(0);
  let ended = false;
  let up = false;
  let ids = 0;
  let beat = null;
  const waiting = new Map(); // packet ID -> { resolve, reject }
  const nextId = () => { ids = (ids % 65535) + 1; return ids; };
  const down = (why) => {
    if (ended) return;
    ended = true;
    clearInterval(beat);
    clearTimeout(patience);
    for (const w of waiting.values()) w.reject(new Error(why));
    waiting.clear();
    socket.destroy();
    on.down?.(why);
  };
  const patience = setTimeout(() => down(`${where.host}:${where.port} did not answer within 10 seconds`), 10000);

  const flags = 2 | (username ? 128 : 0) | (username && password ? 64 : 0) | (will ? 4 | ((will.qos || 0) << 3) | (will.retain ? 32 : 0) : 0);
  const hello = () => socket.write(packet(0x10, Buffer.concat([
    str('MQTT'), Buffer.from([4, flags, keepalive >> 8, keepalive & 255]), str(clientId || `quay-${Math.random().toString(16).slice(2, 10)}`),
    ...(will ? [str(will.topic), str(will.payload)] : []), ...(username ? [str(username)] : []), ...(username && password ? [str(password)] : []),
  ])));
  if (given && !secure) hello();
  else socket.once(secure ? 'secureConnect' : 'connect', hello);

  const take = (first, body) => {
    const type = first >> 4;
    if (type === 2) {
      if (body[1]) { down(`the broker refused the login: ${REFUSED[body[1]] || `code ${body[1]}`}`); return; }
      up = true;
      clearTimeout(patience);
      beat = setInterval(() => socket.write(Buffer.from([0xc0, 0])), keepalive * 500);
      on.up?.();
    } else if (type === 3) {
      const qos = (first >> 1) & 3;
      const n = body.readUInt16BE(0);
      const topic = body.toString('utf8', 2, 2 + n);
      let at = 2 + n;
      if (qos) {
        const id = body.subarray(at, at + 2);
        at += 2;
        socket.write(packet(qos === 1 ? 0x40 : 0x50, id));
      }
      on.message?.({ topic, payload: body.subarray(at), qos, retain: Boolean(first & 1) });
    } else if (type === 6) socket.write(packet(0x70, body.subarray(0, 2))); // the end of a QoS 2 message
    else if (type === 4 || type === 9) {
      const w = waiting.get(body.readUInt16BE(0));
      waiting.delete(body.readUInt16BE(0));
      if (type === 9 && body.subarray(2).includes(0x80)) w?.reject(new Error('the broker does not let this login subscribe to that topic'));
      else w?.resolve();
    }
  };
  socket.on('data', (d) => {
    rest = Buffer.concat([rest, d]);
    for (;;) {
      let length = 0;
      let i = 1;
      for (let shift = 0; ; shift += 7, i += 1) {
        if (i >= rest.length) return;
        length += (rest[i] & 127) * 2 ** shift;
        if (!(rest[i] & 128)) break;
        if (shift > 21) { down('the broker sent something that is not MQTT'); return; }
      }
      const end = i + 1 + length;
      if (rest.length < end) return;
      const [first, body] = [rest[0], rest.subarray(i + 1, end)];
      rest = rest.subarray(end);
      try { take(first, body); } catch (err) { down(err.message); return; }
    }
  });
  socket.on('error', (err) => down(err.code === 'ECONNREFUSED' ? `nothing is listening at ${where.host}:${where.port}` : err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN' ? `there is no broker called ${where.host} on this network` : err.message));
  socket.on('close', () => down(up ? 'the broker closed the connection' : 'the broker closed the connection before it answered'));

  const ask = (send) => new Promise((resolve, reject) => {
    if (ended || !up) { reject(new Error('not connected to the broker')); return; }
    const id = nextId();
    waiting.set(id, { resolve, reject });
    send(Buffer.from([id >> 8, id & 255]));
  });
  return {
    subscribe: (topic, qos = 0) => ask((id) => socket.write(packet(0x82, Buffer.concat([id, str(topic), Buffer.from([qos])])))),
    publish(topic, payload, { qos = 0, retain = false } = {}) {
      const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
      if (!qos) { socket.write(packet(0x30 | (retain ? 1 : 0), Buffer.concat([str(topic), body]))); return Promise.resolve(); }
      return ask((id) => socket.write(packet(0x32 | (retain ? 1 : 0), Buffer.concat([str(topic), id, body]))));
    },
    end() {
      if (ended) return;
      ended = true;
      clearInterval(beat);
      clearTimeout(patience);
      socket.end(Buffer.from([0xe0, 0]));
      setTimeout(() => socket.destroy(), 500).unref();
    },
  };
}
