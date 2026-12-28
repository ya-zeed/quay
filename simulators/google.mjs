// Stands in for Google's servers: sign-in for service accounts, the Android Management API
// (policies, enrolment tokens, devices, commands) and Firebase Cloud Messaging. It answers in
// Google's own format, and hands policies, commands and messages to the simulated Samsung.
import crypto from 'node:crypto';
import http2 from 'node:http2';
import { keyPem, makeCertificate, newKey } from './der.mjs';
import { COMMAND_TYPES, FIELDS, INSTALL_TYPES } from './googlefields.mjs';
import { ca, call, createSim, forDisplay, listen, now, readBody, sendJson, stream } from './common.mjs';

const HOSTS = ['androidmanagement.googleapis.com', 'oauth2.googleapis.com', 'fcm.googleapis.com'];
const NOTIFY_URL = (process.env.PUBSUB_PUSH_URL || '').trim();

const sim = createSim('google', [
  { id: 'settings', title: 'Settings received', detail: 'No policy or message has arrived yet.' },
  { id: 'answers', title: 'Answers your server with data', detail: 'Nothing has been asked yet.' },
  { id: 'delivered', title: 'Reached a phone', detail: 'No phone has received anything yet.' },
]);
const m = sim.memory;
m.enterprises ||= {}; // resource name -> resource
m.policies ||= {};
m.tokens ||= {};
m.devices ||= {};
m.operations ||= {};
m.webApps ||= {};
m.access ||= {}; // access token -> when it expires
if (!m.account) {
  const project = 'quay-simulator';
  const email = `simulator@${project}.iam.gserviceaccount.com`;
  m.account = { type: 'service_account', project_id: project, private_key_id: crypto.randomBytes(20).toString('hex'), private_key: keyPem(newKey()), client_email: email, client_id: String(crypto.randomInt(1e14, 2.8e14)), auth_uri: 'https://accounts.google.com/o/oauth2/auth', token_uri: 'https://oauth2.googleapis.com/token', universe_domain: 'googleapis.com' };
}
sim.save();

class Refused extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}
const invalid = (message) => new Refused(400, 'INVALID_ARGUMENT', message);
const missing = (what) => new Refused(404, 'NOT_FOUND', `Requested entity was not found: ${what}`);
const shortId = () => crypto.randomBytes(5).toString('hex');

let answers = 0;

// ---- phones -------------------------------------------------------------------------------

const phones = new Map(); // device ID or FCM token -> function that sends it a line

function tell(device, line) {
  const send = phones.get(device);
  if (!send) return false;
  send(line);
  return true;
}
const idOf = (name) => name.split('/').pop();

/** Status reports to the server, in the form Pub/Sub delivers them to a push address. */
async function notify(type, data) {
  if (!NOTIFY_URL) return;
  const message = { attributes: { notificationType: type }, data: Buffer.from(JSON.stringify(data)).toString('base64'), messageId: String(Date.now()), publishTime: now() };
  try {
    const answer = await call(NOTIFY_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message, subscription: 'projects/quay-simulator/subscriptions/quay' }) });
    const ok = answer.status >= 200 && answer.status < 300;
    sim.say(`Sent your server a ${type} notification`, { ok, detail: ok ? '' : `it answered ${answer.status}` });
  } catch (err) {
    sim.say(`Could not send your server a ${type} notification`, { ok: false, detail: err.message });
  }
}

/** Gives a device its policy, when it has one it has not applied yet. */
function sendPolicy(device) {
  const policy = m.policies[device.policyName];
  if (policy) tell(idOf(device.name), { type: 'policy', policy });
}

// ---- signing in ---------------------------------------------------------------------------

function signIn(body, type) {
  const form = /json/.test(type) ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body));
  const oauth = (code, message) => Object.assign(new Refused(400, code, message), { oauth: true });
  if (form.grant_type !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') throw oauth('unsupported_grant_type', 'The simulator signs in service accounts only.');
  let claims;
  const [head, payload, signature] = String(form.assertion || '').split('.');
  try { claims = JSON.parse(Buffer.from(payload, 'base64url')); } catch { throw oauth('invalid_grant', 'The assertion is not a signed token (JWT).'); }
  if (!claims.iss || !claims.scope || !claims.exp) throw oauth('invalid_grant', 'The assertion has no iss, scope or exp.');
  if (claims.exp * 1000 < Date.now()) throw oauth('invalid_grant', 'The assertion has expired. Check the server’s clock.');
  let note = 'a service account of your own. The simulator cannot check its signature';
  if (claims.iss === m.account.client_email) {
    if (!crypto.verify('sha256', Buffer.from(`${head}.${payload}`), crypto.createPublicKey(m.account.private_key), Buffer.from(signature || '', 'base64url'))) throw oauth('invalid_grant', 'Invalid JWT Signature.');
    note = 'the simulator’s service account';
  }
  const token = `ya29.sim.${crypto.randomBytes(40).toString('base64url')}`;
  for (const [k, until] of Object.entries(m.access)) if (until < Date.now()) delete m.access[k];
  m.access[token] = Date.now() + 3600e3;
  sim.save();
  sim.say('Your server signed in', { ok: true, detail: `${claims.iss}, ${note}` });
  return { access_token: token, expires_in: 3599, token_type: 'Bearer' };
}

function authorize(req) {
  const token = /^bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1];
  if (!token || !(m.access[token] > Date.now())) throw new Refused(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.');
}

// ---- Android Management API ---------------------------------------------------------------

function known(body, fields, where) {
  for (const key of Object.keys(body)) if (!FIELDS[fields].has(key)) throw invalid(`Invalid JSON payload received. Unknown name "${key}" at '${where}': Cannot find field.`);
}

/** Applies a PATCH the way Google does: only the named fields, or everything without a mask. */
function patch(old, body, mask) {
  if (!mask) return { ...body };
  const next = structuredClone(old || {});
  for (const field of mask.split(',').map((f) => f.trim()).filter(Boolean)) {
    const path = field.split('.').map((k) => k.replace(/_([a-z])/g, (_m, c) => c.toUpperCase()));
    let from = body;
    let to = next;
    for (const key of path.slice(0, -1)) {
      from = from?.[key];
      if (!Object.hasOwn(to, key) || typeof to[key] !== 'object') to[key] = {};
      to = to[key];
    }
    const last = path.at(-1);
    if (['__proto__', 'constructor', 'prototype'].some((k) => path.includes(k))) throw invalid(`Invalid field mask: ${field}`);
    if (from?.[last] === undefined) delete to[last];
    else to[last] = from[last];
  }
  return next;
}

function checkPolicy(policy) {
  known(policy, 'policy', 'policy');
  (policy.applications || []).forEach((app, i) => {
    known(app, 'app', `policy.applications[${i}]`);
    if (!/^[A-Za-z]\w*(\.\w+)+$/.test(app.packageName || '')) throw invalid(`policy.applications[${i}].packageName is not a valid package name.`);
    if (app.installType && !INSTALL_TYPES.includes(app.installType)) throw invalid(`Invalid value at 'policy.applications[${i}].install_type', "${app.installType}"`);
  });
}

const seconds = (duration, otherwise) => {
  if (duration === undefined) return otherwise;
  const n = /^(\d+(?:\.\d+)?)s$/.exec(duration)?.[1];
  if (n === undefined) throw invalid(`Invalid duration "${duration}". Write it in seconds, such as "3600s".`);
  return Number(n);
};

const page = (key, all, prefix, query) => {
  const list = Object.values(all).filter((x) => x.name.startsWith(prefix));
  const from = Number(query.get('pageToken')) || 0;
  const size = Math.min(Number(query.get('pageSize')) || 100, 1000);
  return { ...(list.length ? { [key]: list.slice(from, from + size) } : {}), ...(from + size < list.length ? { nextPageToken: String(from + size) } : {}) };
};

function management(method, path, query, body) {
  const parts = path.split('/'); // enterprises, <id>, <collection>, <id>[:verb], ...
  if (method === 'POST' && path === 'signupUrls') return [{ name: `signupUrls/${shortId()}`, url: 'https://play.google.com/work/adminsignup?simulated' }, 'sign-up address returned'];
  if (parts[0] !== 'enterprises') throw missing(path);
  if (parts.length === 1) {
    if (method === 'GET') return [page('enterprises', m.enterprises, 'enterprises/', query), 'enterprises listed'];
    if (method !== 'POST') throw missing(path);
    const name = `enterprises/LC${shortId()}`;
    m.enterprises[name] = { ...body, name };
    return [m.enterprises[name], 'enterprise created'];
  }
  const enterprise = `enterprises/${parts[1]}`;
  // An enterprise that already exists at Google is not known here, so it is made on first use.
  // Your server keeps the name it has in its settings.
  if (!m.enterprises[enterprise] && !parts[1].includes(':')) {
    m.enterprises[enterprise] = { name: enterprise, enterpriseDisplayName: 'Made by the simulator' };
    sim.say('Opened an enterprise', { detail: `${enterprise} was not known here, so the simulator made it` });
  }
  if (parts.length === 2) {
    if (method === 'GET') return [m.enterprises[enterprise], 'enterprise returned'];
    if (method === 'PATCH') {
      known(body, 'enterprise', 'enterprise');
      m.enterprises[enterprise] = { ...patch(m.enterprises[enterprise], body, query.get('updateMask')), name: enterprise };
      return [m.enterprises[enterprise], 'enterprise changed'];
    }
    if (method === 'DELETE') { delete m.enterprises[enterprise]; return [{}, 'enterprise deleted']; }
    throw missing(path);
  }
  const collection = parts[2];
  const [id, verb] = (parts[3] || '').split(':');
  const name = `${enterprise}/${collection}/${id}`;
  const parent = `${enterprise}/${collection}/`;

  if (collection === 'policies') {
    if (!id) return [page('policies', m.policies, parent, query), 'policies listed'];
    const old = m.policies[name];
    if (method === 'PATCH') {
      checkPolicy(body);
      const next = patch(old, body, query.get('updateMask'));
      const same = old && JSON.stringify({ ...next, name, version: 0 }) === JSON.stringify({ ...old, name, version: 0 });
      m.policies[name] = { ...next, name, version: String(same ? old.version : Number(old?.version || 0) + 1) };
      const { name: _n, version, ...settings } = m.policies[name];
      sim.receive({ id: `policy:${name}`, name: `${id}, version ${version}`, type: 'Policy', settings: forDisplay(settings) });
      sim.check('settings', 'ok', `Policy “${id}” is at version ${version}, with ${Object.keys(settings).length} settings.`);
      for (const d of Object.values(m.devices)) if (d.policyName === name) sendPolicy(d);
      return [m.policies[name], `policy “${id}” saved as version ${version}`];
    }
    if (!old) throw missing(name);
    if (method === 'GET') return [old, `policy “${id}” returned`];
    if (method === 'DELETE') {
      delete m.policies[name];
      sim.forget(`policy:${name}`);
      return [{}, `policy “${id}” deleted`];
    }
    if (method === 'POST' && ['modifyPolicyApplications', 'removePolicyApplications'].includes(verb)) {
      const gone = verb === 'removePolicyApplications' ? body.packageNames || [] : (body.changes || []).map((c) => c.application?.packageName);
      const added = verb === 'modifyPolicyApplications' ? body.changes.map((c) => c.application) : [];
      const applications = [...(old.applications || []).filter((a) => !gone.includes(a.packageName)), ...added];
      const [policy] = management('PATCH', `${parts.slice(0, 3).join('/')}/${id}`, new URLSearchParams({ updateMask: 'applications' }), { applications });
      return [{ policy }, `apps of policy “${id}” changed`];
    }
  }

  if (collection === 'enrollmentTokens') {
    if (!id && method === 'GET') return [page('enrollmentTokens', m.tokens, parent, query), 'enrolment tokens listed'];
    if (!id && method === 'POST') {
      known(body, 'token', 'enrollment_token');
      const life = seconds(body.duration, 3600);
      const value = crypto.randomBytes(10).toString('hex').toUpperCase();
      const full = `${parent}${crypto.randomBytes(16).toString('base64url')}`;
      const policyName = body.policyName ? (body.policyName.includes('/') ? body.policyName : `${enterprise}/policies/${body.policyName}`) : undefined;
      m.tokens[full] = {
        ...body, name: full, value, ...(policyName ? { policyName } : {}), expirationTimestamp: new Date(Date.now() + life * 1000).toISOString(),
        qrCode: JSON.stringify({ 'android.app.extra.PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME': 'com.google.android.apps.work.clouddpc/.receivers.CloudDeviceAdminReceiver', 'android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE': { 'com.google.android.apps.work.clouddpc.EXTRA_ENROLLMENT_TOKEN': value } }),
      };
      sim.save();
      for (const [who, send] of phones) if (who.startsWith('new:')) send({ type: 'token' });
      return [m.tokens[full], 'enrolment token created'];
    }
    if (!m.tokens[name]) throw missing(name);
    if (method === 'GET') return [m.tokens[name], 'enrolment token returned'];
    if (method === 'DELETE') { delete m.tokens[name]; return [{}, 'enrolment token deleted']; }
  }

  if (collection === 'devices') {
    if (!id) return [page('devices', m.devices, parent, query), 'devices listed'];
    const device = m.devices[name];
    if (!device) throw missing(name);
    if (parts[4] === 'operations') {
      const [opId, opVerb] = (parts[5] || '').split(':');
      if (!opId) return [page('operations', m.operations, `${name}/operations/`, query), 'operations listed'];
      const op = m.operations[`${name}/operations/${opId}`];
      if (!op) throw missing(path);
      if (opVerb === 'cancel') { Object.assign(op, { done: true, error: { code: 1, message: 'CANCELLED' } }); return [{}, 'operation cancelled']; }
      return [op, 'operation returned'];
    }
    if (method === 'POST' && verb === 'issueCommand') {
      known(body, 'command', 'command');
      if (!COMMAND_TYPES.includes(body.type)) throw invalid(`Invalid value at 'command.type', "${body.type || ''}"`);
      const { newPassword, ...visible } = body;
      const op = { name: `${name}/operations/${Date.now()}`, metadata: { '@type': 'type.googleapis.com/google.android.devicemanagement.v1.Command', ...visible, createTime: now() }, done: false };
      m.operations[op.name] = op;
      const reached = tell(id, { type: 'command', operation: op.name, command: visible });
      return [op, `command ${body.type} ${reached ? 'sent to the phone' : 'kept until the phone connects'}`];
    }
    if (method === 'GET') return [device, 'device returned'];
    if (method === 'PATCH') {
      const next = patch(device, body, query.get('updateMask') || Object.keys(body).filter((k) => k !== 'name').join(','));
      for (const k of ['policyName', 'state', 'disabledReason']) if (next[k] !== undefined) device[k] = next[k];
      if (device.policyName && !device.policyName.includes('/')) device.policyName = `${enterprise}/policies/${device.policyName}`;
      sendPolicy(device);
      return [device, 'device changed'];
    }
    if (method === 'DELETE') {
      delete m.devices[name];
      tell(id, { type: 'wipe' });
      return [{}, 'device deleted, and the phone told to wipe itself'];
    }
  }

  if (collection === 'webApps') {
    if (!id && method === 'GET') return [page('webApps', m.webApps, parent, query), 'web apps listed'];
    const full = id ? name : `${parent}com.google.enterprise.webapp.x${shortId()}`;
    if (id && !m.webApps[full]) throw missing(full);
    if (method === 'DELETE') { delete m.webApps[full]; return [{}, 'web app deleted']; }
    if (method !== 'GET') m.webApps[full] = { ...patch(m.webApps[full], body, query.get('updateMask')), name: full, versionCode: String(Number(m.webApps[full]?.versionCode || 0) + 1) };
    return [m.webApps[full], 'web app returned'];
  }
  if (collection === 'webTokens' && method === 'POST') return [{ ...body, name: `${parent}${shortId()}`, value: crypto.randomBytes(24).toString('base64url') }, 'web token created'];
  if (collection === 'applications' && id) return [{ name, title: id, permissions: [], managedProperties: [] }, 'app details returned, without what only Google Play knows'];
  throw missing(path);
}

// ---- Firebase Cloud Messaging -------------------------------------------------------------

function messaging(project, body) {
  const message = body.message;
  if (!message) throw invalid('Invalid JSON payload received: the message is missing.');
  const targets = ['token', 'topic', 'condition'].filter((k) => message[k]);
  if (targets.length !== 1) throw invalid('The message needs exactly one of token, topic or condition.');
  for (const [k, v] of Object.entries(message.data || {})) if (typeof v !== 'string') throw invalid(`Invalid value at 'message.data[${k}]' (TYPE_STRING): values in data must be text.`);
  if (Buffer.byteLength(JSON.stringify({ d: message.data, n: message.notification })) > 4096) throw invalid('Android message is too big');
  if (message.token && !phones.has(message.token)) throw invalid('The registration token is not a valid FCM registration token. No simulated phone has this one.');
  const id = `projects/${project}/messages/0:${Date.now()}%${shortId()}`;
  if (body.validateOnly || body.validate_only) return [{ name: id }, 'message checked, not sent'];
  sim.receive({ id: 'fcm', name: message.notification?.title || Object.keys(message.data || {}).join(', ') || 'Empty message', type: 'Message (FCM)', settings: forDisplay({ ...(message.notification ? { notification: message.notification } : {}), ...(message.data ? { data: message.data } : {}) }) });
  if (sim.checks[0].state !== 'ok') sim.check('settings', 'ok', 'A message arrived through Firebase.');
  const to = message.token ? [message.token] : [...phones.keys()].filter((k) => k.startsWith('fcm:'));
  for (const t of to) tell(t, { type: 'message', message: { notification: message.notification, data: message.data } });
  if (to.length) sim.check('delivered', 'ok', 'The last message was handed to the phone.');
  return [{ name: id }, 'message accepted'];
}

// ---- the simulated phones' side -----------------------------------------------------------

const live = (t) => Date.parse(t.expirationTimestamp) > Date.now();

function enrolPhone({ value, info, id, fcm }) {
  const all = Object.values(m.tokens);
  const token = value ? all.find((t) => t.value === value) : all.filter(live).sort((a, b) => Date.parse(b.expirationTimestamp) - Date.parse(a.expirationTimestamp))[0];
  if (!token) return { error: value ? 'Google does not know this enrolment token.' : 'waiting' };
  if (!live(token)) return { error: 'The enrolment token has expired. Create a new one.' };
  const enterprise = token.name.split('/').slice(0, 2).join('/');
  const name = `${enterprise}/devices/${id}`;
  const policyName = token.policyName || `${enterprise}/policies/default`;
  m.devices[name] = { name, managementMode: 'DEVICE_OWNER', state: 'ACTIVE', appliedState: 'ACTIVE', ownership: 'COMPANY_OWNED', enrollmentTime: now(), lastStatusReportTime: now(), policyName, enrollmentTokenName: token.name, ...(token.additionalData ? { enrollmentTokenData: token.additionalData } : {}), policyCompliant: false, ...info };
  if (token.oneTimeOnly) delete m.tokens[token.name];
  sim.save();
  sim.say('A phone enrolled', { ok: true, detail: name });
  notify('ENROLLMENT', m.devices[name]);
  return { name, policyName, hasPolicy: Boolean(m.policies[policyName]) };
}

function report(body) {
  const device = m.devices[body.name];
  if (!device) return { gone: true };
  const at = now();
  if (body.applied) {
    Object.assign(device, { appliedPolicyName: body.applied.name, appliedPolicyVersion: body.applied.version, policyCompliant: true, lastPolicySyncTime: at, lastPolicyComplianceReportTime: at, lastStatusReportTime: at });
    sim.check('delivered', 'ok', `The phone applied policy “${idOf(body.applied.name)}”, version ${body.applied.version}.`);
    sim.say('The phone reported that it applied the policy', { ok: true, detail: `version ${body.applied.version}` });
    notify('STATUS_REPORT', device);
  }
  if (body.operation) {
    const op = m.operations[body.operation];
    if (op && !op.done) {
      Object.assign(op, { done: true, response: { '@type': 'type.googleapis.com/google.protobuf.Empty' } });
      if (body.state) device.state = body.state;
      sim.check('delivered', 'ok', `The phone carried out ${op.metadata.type}.`);
      sim.say(`The phone carried out ${op.metadata.type}`, { ok: true });
      notify('COMMAND', op);
    }
  }
  sim.save();
  return { ok: true };
}

async function phoneSide(req, res, url) {
  if (url.pathname === '/_sim/enrol') return sendJson(res, 200, enrolPhone(JSON.parse(await readBody(req))));
  if (url.pathname === '/_sim/report') return sendJson(res, 200, report(JSON.parse(await readBody(req))));
  if (url.pathname === '/_sim/courier') {
    const [id, fcm, name] = ['id', 'fcm', 'name'].map((k) => url.searchParams.get(k) || '');
    const keys = [name ? id : `new:${id}`, fcm];
    const send = stream(req, res, () => { for (const k of keys) if (phones.get(k) === send) phones.delete(k); });
    for (const k of keys) phones.set(k, send);
    const device = m.devices[name];
    if (name && !device) send({ type: 'wipe' });
    if (device) {
      // What was sent while the phone was away.
      if (m.policies[device.policyName]?.version !== device.appliedPolicyVersion || device.appliedPolicyName !== device.policyName) sendPolicy(device);
      for (const op of Object.values(m.operations)) if (!op.done && op.name.startsWith(`${name}/`)) send({ type: 'command', operation: op.name, command: op.metadata });
    }
    return undefined;
  }
  return false;
}

// ---- the addresses ------------------------------------------------------------------------

async function google(req, res, url) {
  const what = `${req.method} ${url.pathname}`;
  try {
    const raw = (await readBody(req)).toString('utf8');
    if (/^\/(o\/oauth2\/|oauth2\/v4\/)?token$/.test(url.pathname)) {
      sendJson(res, 200, signIn(raw, req.headers['content-type'] || ''));
      return;
    }
    authorize(req);
    let body = {};
    if (raw) {
      try { body = JSON.parse(raw); } catch { throw invalid('Invalid JSON payload received.'); }
    }
    const path = decodeURIComponent(url.pathname).replace(/^\/v1\//, '');
    const fcm = /^projects\/([^/]+)\/messages:send$/.exec(path);
    const [data, said] = fcm ? messaging(fcm[1], body) : management(req.method, path, url.searchParams, body);
    sim.save();
    answers += 1;
    sim.check('answers', 'ok', `${answers} request${answers === 1 ? '' : 's'} answered with data since the simulator started. The last: ${said}.`);
    sim.say(said[0].toUpperCase() + said.slice(1), { ok: true });
    sendJson(res, 200, data);
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    sim.check('answers', 'bad', `Refused ${what} with ${err.status}: ${err.message}`);
    sim.say(`${what} refused with ${err.status}`, { ok: false, detail: err.message });
    sendJson(res, err.status, err.oauth ? { error: err.code, error_description: err.message } : { error: { code: err.status, message: err.message, status: err.code } });
  }
}

const authority = ca();
const key = newKey();
const cert = makeCertificate({ subject: { cn: HOSTS[0], o: 'Quay simulator' }, key, issuer: authority, names: HOSTS, use: 'server' });
const server = http2.createSecureServer({ key: keyPem(key), cert: cert + authority.cert, allowHTTP1: true }, (req, res) => {
  google(req, res, new URL(req.url, 'https://googleapis')).catch((err) => {
    sim.say('The simulator could not answer a request', { ok: false, detail: err.message });
    if (!res.headersSent) sendJson(res, 500, { error: { code: 500, message: err.message, status: 'INTERNAL' } });
  });
});
server.on('sessionError', () => {});
server.on('tlsClientError', (err) => sim.say('A server broke off before saying anything', { ok: false, detail: /unknown ca|bad certificate|certificate unknown/i.test(err.message) ? 'it does not trust the simulator’s certificate. Deploy that service again after linking it' : err.message }));
server.listen(443);

listen(sim, async (req, res, url) => {
  if (url.pathname.startsWith('/_sim/')) return phoneSide(req, res, url);
  return google(req, res, url);
});

if (Object.keys(m.policies).length) sim.check('settings', 'ok', `${Object.keys(m.policies).length} kept from before the restart.`);
sim.facts = {
  account: { label: 'Service account (JSON)', value: JSON.stringify(m.account), secret: true, hint: 'Give this to your server when you have no service account of your own. One from Google works too.' },
};
sim.actions.clear = () => {
  sim.log.length = 0;
  return 'Cleared the list.';
};
