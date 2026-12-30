// Stands in for Apple's servers: the push service (APNs, over HTTP/2 with TLS), device
// assignment (Apple Business Manager's DEP API), and apps (applestore.mjs). It follows Apple's documented answers and
// error reasons, and hands every accepted push to the simulated iPhone it is meant for.
import crypto from 'node:crypto';
import http2 from 'node:http2';
import { encryptFor, keyPem, makeCertificate, newKey, readRequest } from './der.mjs';
import { parsePlist } from './plist.mjs';
import { STORE_HOSTS, STORE_PATHS, VPP_HOST, createStore } from './applestore.mjs';
import { ca, call, createSim, forDisplay, listen, now, readBody, sendJson, sleep, stream } from './common.mjs';

const PUSH_HOSTS = ['api.push.apple.com', 'api.development.push.apple.com'];
const DEP_HOST = 'mdmenrollment.apple.com';
export const TOPIC = 'com.apple.mgmt.External.quay-simulator';

const sim = createSim('apple', [
  { id: 'settings', title: 'Settings received', detail: 'No server has signed in with a push certificate, a DEP token or a VPP token yet.' },
  { id: 'answers', title: 'Answers your server with data', detail: 'Nothing has been asked yet.' },
  { id: 'delivered', title: 'Reached a phone', detail: 'No push has been handed to a phone yet.' },
]);
const m = sim.memory;
m.devices ||= {}; // serial number -> what Apple knows about the device
m.profiles ||= {}; // DEP profiles by UUID
m.dep ||= {
  consumer_key: `CK_${crypto.randomBytes(24).toString('hex')}`, consumer_secret: `CS_${crypto.randomBytes(20).toString('hex')}`,
  access_token: `AT_${crypto.randomBytes(24).toString('hex')}`, access_secret: `AS_${crypto.randomBytes(20).toString('hex')}`,
  access_token_expiry: new Date(Date.now() + 365 * 864e5).toISOString(),
};
// Apple writes the time without fractions of a second.
m.dep.access_token_expiry = m.dep.access_token_expiry.replace(/\.\d+Z$/, 'Z');
m.serverUuid ||= crypto.randomUUID().replace(/-/g, '').toUpperCase();
sim.save();

const authority = ca();
let accepted = 0;
let refused = 0;
let depAnswers = 0;
let storeAnswers = 0;
const tally = () => {
  const parts = [];
  if (accepted) parts.push(`${accepted} push${accepted === 1 ? '' : 'es'} accepted`);
  if (depAnswers) parts.push(`${depAnswers} DEP request${depAnswers === 1 ? '' : 's'} answered`);
  if (storeAnswers) parts.push(`${storeAnswers} app request${storeAnswers === 1 ? '' : 's'} answered`);
  if (refused) parts.push(`${refused} refused`);
  return parts.join(', ');
};

// ---- the phones ---------------------------------------------------------------------------

const phones = new Map(); // push token (hex) -> { topic, serial, send, waiting }

function courier(req, res, url) {
  const token = (url.searchParams.get('token') || '').toLowerCase();
  const phone = phones.get(token) || {};
  Object.assign(phone, { topic: url.searchParams.get('topic') || '', serial: url.searchParams.get('serial') || '' });
  const send = stream(req, res, () => { if (phone.send === send) phone.send = null; });
  phone.send = send;
  phones.set(token, phone);
  sim.say('A phone connected', { ok: true, detail: `${phone.serial}, listening for ${phone.topic}` });
  // Apple keeps the last push for a phone that was away.
  if (phone.waiting) { deliver(phone, phone.waiting); phone.waiting = null; }
}

function deliver(phone, push) {
  phone.send(push);
  sim.check('delivered', 'ok', `Push ${push.id} reached ${phone.serial}.`);
  sim.say('Push handed to the phone', { ok: true, detail: phone.serial });
}

// ---- push service -------------------------------------------------------------------------

const REASONS = {
  BadPath: [404, 'the address is not /3/device/<token>'],
  MethodNotAllowed: [405, 'a push must be a POST'],
  BadDeviceToken: [400, 'no simulated phone has this token. If it belongs to a real phone, that phone gets no pushes while the server is linked to this simulator'],
  DeviceTokenNotForTopic: [400, 'the push certificate is for another topic than the one the phone enrolled with'],
  MissingTopic: [400, 'the request names no topic: with a token (p8) the apns-topic header is required'],
  TopicDisallowed: [400, 'the certificate may not push to this topic'],
  PayloadEmpty: [400, 'the message is empty'],
  PayloadTooLarge: [413, 'the message is larger than 4 KB'],
  MissingProviderToken: [403, 'the server sent neither a push certificate nor a token'],
  InvalidProviderToken: [403, 'the provider token is not a valid ES256 token with a key ID and team ID'],
  ExpiredProviderToken: [403, 'the provider token is older than one hour'],
  ExpiredCertificate: [403, 'the push certificate has expired'],
};

function providerToken(header) {
  try {
    const [h, p, s] = header.split('.');
    const head = JSON.parse(Buffer.from(h, 'base64url'));
    const body = JSON.parse(Buffer.from(p, 'base64url'));
    if (head.alg !== 'ES256' || !head.kid || !body.iss || !body.iat || !s) return { error: 'InvalidProviderToken' };
    if (Date.now() / 1000 - body.iat > 3600) return { error: 'ExpiredProviderToken' };
    return { who: `team ${body.iss}, key ${head.kid}` };
  } catch {
    return { error: 'InvalidProviderToken' };
  }
}

/** Who is pushing, and to which topic: from the client certificate, or from a provider token. */
function provider(req) {
  const der = req.socket.getPeerCertificate?.()?.raw;
  if (der) {
    const cert = new crypto.X509Certificate(der);
    if (new Date(cert.validTo) < new Date()) return { error: 'ExpiredCertificate' };
    const topic = /^UID=(.+)$/m.exec(cert.subject)?.[1] || '';
    const asked = req.headers['apns-topic'];
    if (asked && topic && asked !== topic) return { error: 'TopicDisallowed' };
    return { topic: asked || topic, who: 'its push certificate', expires: new Date(cert.validTo) };
  }
  const auth = /^bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1];
  if (!auth) return { error: 'MissingProviderToken' };
  const token = providerToken(auth);
  return token.error ? token : { ...token, topic: req.headers['apns-topic'] || '' };
}

async function apns(req, res) {
  const id = String(req.headers['apns-id'] || crypto.randomUUID()).toUpperCase();
  const refuse = (reason) => {
    const [status, why] = REASONS[reason];
    refused += 1;
    sim.check('answers', 'bad', `Refused the last push with ${reason}: ${why}.`);
    sim.say(`Push refused with ${reason}`, { ok: false, detail: why });
    sendJson(res, status, { reason }, { 'apns-id': id });
  };
  const body = await readBody(req);
  const token = /^\/3\/device\/([0-9a-f]+)$/i.exec(req.url)?.[1]?.toLowerCase();
  if (!token) return refuse('BadPath');
  if (req.method !== 'POST') return refuse('MethodNotAllowed');
  const from = provider(req);
  if (from.error) return refuse(from.error);
  if (!from.topic) return refuse('MissingTopic');
  sim.check('settings', 'ok', `Your server signed in with ${from.who}, for the topic ${from.topic}${from.expires ? `. It expires on ${from.expires.toISOString().slice(0, 10)}` : ''}.`);
  sim.receive({ id: `push:${from.topic}`, name: 'Push credentials', type: from.expires ? 'Push certificate' : 'Provider token', settings: { topic: from.topic, ...(from.expires ? { expires: from.expires.toISOString() } : { signedBy: from.who }) } });
  if (!body.length) return refuse('PayloadEmpty');
  if (body.length > 4096) return refuse('PayloadTooLarge');
  const phone = phones.get(token);
  if (!phone) return refuse('BadDeviceToken');
  if (phone.topic !== from.topic) return refuse('DeviceTokenNotForTopic');
  let payload;
  try { payload = JSON.parse(body); } catch { payload = {}; }
  accepted += 1;
  sim.check('answers', 'ok', `${tally()}. The last answer was 200 with the ID ${id}.`);
  sim.say('Push accepted', { ok: true, detail: payload.mdm ? 'an MDM wake-up' : payload.aps ? 'an app notification' : 'a message' });
  res.writeHead(200, { 'apns-id': id });
  res.end();
  const push = { id, payload };
  if (phone.send) deliver(phone, push);
  else {
    phone.waiting = push;
    sim.check('delivered', 'wait', 'The phone is not connected. It gets the last push when it comes back.');
  }
  return undefined;
}

// ---- device assignment (DEP) --------------------------------------------------------------

const sessions = new Set();
const percent = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Checks the OAuth 1 signature when the server uses this simulator's own token. */
function depSignIn(req, url) {
  const given = Object.fromEntries([...(req.headers.authorization || '').matchAll(/(\w+)="([^"]*)"/g)].map(([, k, v]) => [k, decodeURIComponent(v)]));
  if (!given.oauth_consumer_key || !given.oauth_signature) return { error: 'the request is not signed with OAuth 1' };
  // A real token from Apple Business Manager: its secret is between you and Apple.
  if (given.oauth_consumer_key !== m.dep.consumer_key) return { note: 'with a token from Apple Business Manager. The simulator cannot check its signature' };
  const { oauth_signature: signature, realm, ...rest } = given;
  const params = Object.entries(rest).map(([k, v]) => `${percent(k)}=${percent(v)}`).sort().join('&');
  const key = `${percent(m.dep.consumer_secret)}&${percent(m.dep.access_secret)}`;
  // The caller may have used either name for this server, so both are tried.
  const good = ['http', 'https'].some((scheme) => crypto.createHmac('sha1', key).update(`GET&${percent(`${scheme}://${req.headers.host || req.headers[':authority']}${url.pathname}`)}&${percent(params)}`).digest('base64') === signature);
  return good ? { note: 'with the simulator’s own token' } : { error: 'the OAuth signature is wrong' };
}

const asDevice = (d) => ({ serial_number: d.serial, model: d.model, description: d.model, color: 'BLACK', device_family: 'iPhone', os: 'iOS', asset_tag: '', wifi_mac_address: d.wifi || '', bluetooth_mac_address: d.bluetooth || '', imei: d.imei ? [d.imei] : [], meid: d.imei ? [d.imei.slice(0, 14)] : [], is_replacement_device: false, released_by_replacement: false, device_assigned_by: 'simulator@quay.invalid', device_assigned_date: d.since, profile_status: d.profile ? (d.pushed ? 'pushed' : 'assigned') : 'empty', ...(d.profile ? { profile_uuid: d.profile, profile_assign_time: d.assigned } : {}), ...(d.pushed ? { profile_push_time: d.pushed } : {}) });

// What the account may call, as Apple lists it.
const DEP_URLS = [['/server/devices', ['POST'], 100, 1000], ['/devices/sync', ['POST'], 100, 1000], ['/devices', ['POST'], 1000, 1000], ['/profile', ['GET', 'POST'], 1000, 1000], ['/profile/devices', ['POST', 'DELETE'], 1000, 1000]]
  .map(([uri, http_method, normal, maximum]) => ({ uri, http_method, limit: { default: normal, maximum } }));
const PROFILE_REQUIRED = ['profile_name', 'url'];

async function dep(req, res, url) {
  const text = (await readBody(req)).toString('utf8');
  const refuse = (status, code, why) => {
    refused += 1;
    sim.check('answers', 'bad', `Refused a DEP request to ${url.pathname}: ${why}.`);
    sim.say(`DEP ${req.method} ${url.pathname} refused with ${status}`, { ok: false, detail: why });
    res.writeHead(status, { 'content-type': 'text/plain' });
    res.end(code);
  };
  if (url.pathname === '/session') {
    const who = depSignIn(req, url);
    if (who.error) return refuse(401, 'oauth_problem=signature_invalid', who.error);
    const session = crypto.randomBytes(40).toString('hex').toUpperCase();
    sessions.add(session);
    sim.check('settings', 'ok', `Your server signed in to device assignment ${who.note}.`);
    sim.say('DEP session opened', { ok: true, detail: who.note });
    return sendJson(res, 200, { auth_session_token: session });
  }
  const session = req.headers['x-adm-auth-session'];
  if (!session || !sessions.has(session)) return refuse(session ? 401 : 403, session ? 'UNAUTHORIZED' : 'FORBIDDEN', 'the session token is missing or no longer valid; the server has to sign in at /session again');
  let body = {};
  if (text) {
    try { body = JSON.parse(text); } catch { return refuse(400, 'MALFORMED_REQUEST_BODY', 'the body is not JSON'); }
  }
  const answer = (data, what) => {
    depAnswers += 1;
    sim.check('answers', 'ok', `${tally()}.`);
    sim.say(`DEP: ${what}`, { ok: true });
    sendJson(res, 200, data, { 'x-adm-auth-session': session });
  };
  const all = Object.values(m.devices);
  const route = `${req.method} ${url.pathname}`;
  if (route === 'GET /account') return answer({ server_name: 'Quay simulator', server_uuid: m.serverUuid, admin_id: 'admin@quay.invalid', facilitator_id: 'admin@quay.invalid', org_name: 'Quay simulator', org_email: 'admin@quay.invalid', org_phone: '000', org_address: 'Nowhere', org_id: '1000000000', org_id_hash: crypto.createHash('sha256').update('quay-simulator').digest('hex'), org_type: 'org', org_version: 'v2', urls: DEP_URLS }, 'account details returned');
  if (route === 'POST /server/devices' || route === 'POST /devices/sync') {
    const sync = url.pathname === '/devices/sync';
    if (sync && !body.cursor) return refuse(400, 'CURSOR_REQUIRED', 'a sync needs the cursor of an earlier answer');
    const at = Number(Buffer.from(String(body.cursor || ''), 'base64').toString()) || 0;
    const list = sync ? all.filter((d) => Date.parse(d.changed) > at) : all;
    return answer({ devices: list.map((d) => ({ ...asDevice(d), ...(sync ? { op_type: Date.parse(d.since) > at ? 'added' : 'modified', op_date: d.changed } : {}) })), cursor: Buffer.from(String(Date.now())).toString('base64'), fetched_until: now(), more_to_follow: false }, `${list.length} device${list.length === 1 ? '' : 's'} returned`);
  }
  if (route === 'POST /devices') return answer({ devices: Object.fromEntries((body.devices || []).map((s) => [s, m.devices[s] ? { ...asDevice(m.devices[s]), response_status: 'SUCCESS' } : { response_status: 'NOT_ACCESSIBLE' }])) }, 'device details returned');
  const assign = (serials, uuid) => Object.fromEntries((serials || []).map((s) => {
    const d = m.devices[s];
    if (!d) return [s, 'NOT_ACCESSIBLE'];
    Object.assign(d, { profile: uuid, assigned: uuid ? now() : null, pushed: null, changed: now() });
    return [s, 'SUCCESS'];
  }));
  if (route === 'POST /profile') {
    const missing = PROFILE_REQUIRED.find((k) => !body[k]);
    if (missing) return refuse(400, missing === 'url' ? 'CONFIG_URL_REQUIRED' : 'CONFIG_NAME_REQUIRED', `the enrolment profile has no ${missing}`);
    const uuid = crypto.randomUUID().replace(/-/g, '').toUpperCase();
    m.profiles[uuid] = body;
    const devices = assign(body.devices, uuid);
    sim.receive({ id: `dep:${uuid}`, name: body.profile_name, type: 'DEP enrolment profile', settings: forDisplay(body) });
    return answer({ profile_uuid: uuid, devices }, `enrolment profile “${body.profile_name}” saved`);
  }
  if (route === 'GET /profile') {
    const profile = m.profiles[url.searchParams.get('profile_uuid')];
    return profile ? answer({ profile_uuid: url.searchParams.get('profile_uuid'), ...profile }, 'enrolment profile returned') : refuse(404, 'NOT_FOUND', 'there is no profile with that ID');
  }
  if (url.pathname === '/profile/devices' && ['PUT', 'POST'].includes(req.method)) {
    if (!m.profiles[body.profile_uuid]) return refuse(404, 'NOT_FOUND', 'there is no profile with that ID');
    const devices = assign(body.devices, body.profile_uuid);
    sim.save();
    return answer({ profile_uuid: body.profile_uuid, devices }, 'enrolment profile assigned');
  }
  if (route === 'DELETE /profile/devices') {
    const devices = assign(body.devices, null);
    sim.save();
    return answer({ devices }, 'enrolment profile removed from devices');
  }
  return refuse(404, 'NOT_FOUND', 'the simulator does not have this DEP address');
}

const DEP_PATHS = /^\/(session|account|server\/devices|devices(\/\w+)?|profile(\/devices)?)$/;

// ---- apps and books -------------------------------------------------------------------------

const store = createStore(sim, {
  tally: (what, line, note = '') => {
    storeAnswers += 1;
    sim.check('answers', 'ok', `${tally()}. The last: ${what}.`);
    sim.say(line, { ok: true, detail: note });
  },
  refuse: (text, what, why = '') => {
    refused += 1;
    sim.check('answers', 'bad', text);
    sim.say(`${what} refused`, { ok: false, detail: why });
  },
});
sim.save();

// ---- the addresses ------------------------------------------------------------------------

const key = newKey();
const cert = makeCertificate({ subject: { cn: PUSH_HOSTS[0], o: 'Quay simulator' }, key, issuer: authority, names: [...PUSH_HOSTS, DEP_HOST, VPP_HOST, ...STORE_HOSTS], use: 'server' });
for (const port of [443, 2197]) {
  const server = http2.createSecureServer({ key: keyPem(key), cert: cert + authority.cert, allowHTTP1: true, requestCert: true, rejectUnauthorized: false }, (req, res) => {
    const host = String(req.headers[':authority'] || req.headers.host || '').split(':')[0];
    const url = new URL(req.url, `https://${DEP_HOST}`);
    const work = host === DEP_HOST ? dep(req, res, url) : host === VPP_HOST || STORE_HOSTS.includes(host) ? store.handle(req, res, url) : apns(req, res);
    Promise.resolve(work).catch((err) => {
      sim.say('The simulator could not answer a request', { ok: false, detail: err.message });
      if (!res.headersSent) sendJson(res, 500, { reason: 'InternalServerError' });
    });
  });
  server.on('sessionError', () => {});
  server.on('tlsClientError', (err) => sim.say('A server broke off before saying anything', { ok: false, detail: /unknown ca|bad certificate|certificate unknown/i.test(err.message) ? 'it does not trust the simulator’s certificate. Deploy that service again after linking it' : err.message }));
  server.listen(port);
}

listen(sim, async (req, res, url) => {
  if (url.pathname === '/_sim/courier') return courier(req, res, url);
  if (url.pathname === '/_sim/topic') return sendJson(res, 200, { topic: TOPIC });
  if (url.pathname === '/_sim/activate') {
    // A phone out of its box asks Apple whether an organisation owns it.
    const { serial, model, imei, wifi, bluetooth } = JSON.parse(await readBody(req));
    const d = (m.devices[serial] ||= { serial, model, since: now(), changed: now() });
    if (d.wifi !== wifi) { Object.assign(d, { imei, wifi, bluetooth }); sim.save(); }
    const profile = d.profile ? m.profiles[d.profile] : null;
    if (profile && !d.pushed) { d.pushed = now(); d.changed = now(); sim.save(); }
    return sendJson(res, 200, { profile: profile || null });
  }
  if (url.pathname === '/_sim/licence') return sendJson(res, 200, store.licence(url.searchParams.get('app'), url.searchParams.get('serial')));
  if (DEP_PATHS.test(url.pathname)) return dep(req, res, url);
  if (STORE_PATHS.test(url.pathname)) return store.handle(req, res, url);
  return false;
});

sim.facts = {
  dep: { label: 'DEP token (JSON)', value: JSON.stringify(m.dep), secret: true, hint: 'For a server that manages device assignment. With NanoDEP: PUT it to /v1/tokens/<name>. The simulated phones are the assigned devices.' },
  vpp: { label: 'VPP content token', value: m.vppToken, secret: true, hint: 'For Apps and Books, when your server has no content token. One from Apple Business Manager works too.' },
};
/**
 * The server token file Apple Business Manager gives for a server certificate: the DEP token,
 * encrypted for that certificate and wrapped the way a mail message is.
 */
function tokenFile(certificate) {
  // Plain line ends inside: servers cut this text at an empty line or after BEGIN MESSAGE, and
  // some look for \n only.
  const inside = `Content-Type: text/plain;charset=UTF-8\nContent-Transfer-Encoding: 7bit\n\n-----BEGIN MESSAGE-----\n${JSON.stringify(m.dep)}\n-----END MESSAGE-----\n`;
  const secret = encryptFor(certificate.raw, Buffer.from(inside), 'aes256').toString('base64').match(/.{1,76}/g).join('\r\n');
  return `Content-Type: application/pkcs7-mime; name="smime.p7m"; smime-type=enveloped-data\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="smime.p7m"\r\nContent-Description: S/MIME Encrypted Message\r\n\r\n${secret}\r\n`;
}
sim.actions.token = (body) => {
  let certificate;
  try {
    certificate = new crypto.X509Certificate(Buffer.from(body, 'base64'));
  } catch {
    return { problem: 'This file is not a certificate. Use the server certificate your server gives for Apple Business Manager (.pem, .crt or .cer).' };
  }
  if (certificate.publicKey.asymmetricKeyType !== 'rsa') return { problem: 'Apple Business Manager takes only certificates with an RSA key.' };
  sim.receive({ id: 'depcert', name: certificate.subject.replace(/\n/g, ', ') || 'Server certificate', type: 'Server certificate for DEP', settings: { validUntil: certificate.validTo } });
  sim.say('Made a server token file', { ok: true, detail: 'only the server that owns the certificate can open it' });
  return { name: `Quay_simulator_Token_${now().slice(0, 10)}_smime.p7m`, content: tokenFile(certificate) };
};
// ---- the push certificate -------------------------------------------------------------------

/** The request inside an uploaded file: a plain CSR, or the signed form Apple's site asks MDM servers for. */
function findRequest(bytes) {
  const text = bytes.toString('utf8').trim();
  const block = /-----BEGIN (?:NEW )?CERTIFICATE REQUEST-----([\s\S]+?)-----END/.exec(text);
  if (block) return { der: Buffer.from(block[1], 'base64') };
  if (bytes[0] === 0x30) return { der: bytes };
  const list = text.includes('<plist') ? text : Buffer.from(text, 'base64').toString('utf8');
  if (list.includes('<plist')) {
    const { PushCertRequestCSR: csr } = parsePlist(list);
    if (!csr) throw new Error('It is a push certificate request without a PushCertRequestCSR in it.');
    return { der: findRequest(Buffer.isBuffer(csr) ? csr : Buffer.from(String(csr))).der, vendor: true };
  }
  const plain = Buffer.from(text, 'base64');
  if (plain[0] === 0x30) return { der: plain };
  throw new Error('It is not a certificate signing request (CSR).');
}
sim.actions.pushcert = (body) => {
  let request;
  let found;
  try {
    found = findRequest(Buffer.from(body, 'base64'));
    request = readRequest(found.der);
  } catch (err) {
    return { problem: `The simulator cannot use this file. ${/CSR/.test(err.message) ? err.message : 'It is not a certificate signing request (CSR).'}` };
  }
  if (request.key.asymmetricKeyType !== 'rsa') return { problem: 'Apple gives push certificates only for RSA keys.' };
  if (!request.signed) return { problem: 'The signature of this request does not fit its key, so Apple refuses it.' };
  // Renewing keeps the topic, as with Apple: enrolled phones listen for it.
  m.pushTopic ||= crypto.randomUUID();
  const topic = `com.apple.mgmt.External.${m.pushTopic}`;
  const certificate = makeCertificate({ subject: { uid: topic, cn: `APSP:${m.pushTopic}`, c: 'US' }, key: request.key, issuer: authority, days: 365, use: 'client' });
  sim.receive({ id: 'pushcsr', name: 'Push certificate request', type: found.vendor ? 'Signed request (CSR)' : 'Request (CSR)', settings: { topic } });
  sim.say('Made a push certificate', { ok: true, detail: topic });
  if (!found.vendor) sim.say('Apple’s own site wants this request signed by an MDM vendor', { detail: 'the simulator takes it without' });
  return { name: 'MDM_Quay_simulator_Certificate.pem', content: certificate };
};
sim.actions.clear = () => {
  sim.log.length = 0;
  return 'Cleared the list.';
};

// ---- a push certificate for NanoMDM -------------------------------------------------------

// NanoMDM keeps one push certificate per topic. This adds one for the simulator's own topic,
// so a real certificate that is already there stays as it is.
async function giveNanoMdm(base, apiKey) {
  const pushKey = newKey();
  const pushCert = makeCertificate({ subject: { uid: TOPIC, cn: 'APSP:quay-simulator' }, key: pushKey, issuer: authority, days: 365, use: 'client' });
  for (;;) {
    try {
      const answer = await call(`${base}/v1/pushcert`, { method: 'PUT', headers: { authorization: `Basic ${Buffer.from(`nanomdm:${apiKey}`).toString('base64')}` }, body: pushCert + keyPem(pushKey) });
      if (answer.status === 200) { sim.say('Gave NanoMDM a push certificate for the simulator', { ok: true, detail: TOPIC }); return; }
      sim.say('NanoMDM did not take the simulator’s push certificate', { ok: false, detail: answer.status === 401 ? 'the API key is wrong' : /relation .* does not exist/.test(answer.body) ? 'its database has no tables yet. Press “Create the tables” in the Simulator tab, or under Manage of NanoMDM' : `it answered ${answer.status} ${answer.body.toString().slice(0, 200)}` });
    } catch (err) {
      sim.say('Waiting for NanoMDM', { detail: err.message });
    }
    await sleep(5000);
  }
}
if (process.env.NANOMDM_URL && process.env.NANOMDM_API_KEY) giveNanoMdm(process.env.NANOMDM_URL.replace(/\/+$/, ''), process.env.NANOMDM_API_KEY);
