// A simulated iPhone that enrols in an MDM server and talks to it the way iOS does: it
// signs in with a certificate, waits for a push, fetches commands, answers them, and keeps
// the settings it was given. It shows what arrived; it does not run iOS.
import crypto from 'node:crypto';
import { encryptFor, decryptWith, keyPem, makeCertificate, makeRequest, newKey, octet, openMessage, pem, printable, signMessage } from './der.mjs';
import { parsePlist, toPlist } from './plist.mjs';
import { attest } from './acme.mjs';
import { ca, call, createSim, forBrowser, forDisplay, listen, now, sleep, subscribe, withoutTokens } from './common.mjs';

const env = (key) => (process.env[key] || '').trim();
const APNS = env('APNS_URL').replace(/\/+$/, '');
const ENROLL_URL = env('ENROLL_URL');
const ENROLL_CERT_HEADER = env('ENROLL_CERT_HEADER');
const ACME_URL = env('ACME_URL');
const MDM_URL = env('MDM_URL');
const CHECKIN_URL = env('MDM_CHECKIN_URL');
const CERT_HEADER = env('MDM_CERT_HEADER');
const POLL = 15000;
const AGENT = 'MDM/1.0';

const sim = createSim('iphone', [
  { id: 'enrolled', title: 'Enrolled in the MDM server', detail: 'Not enrolled yet.' },
  { id: 'push', title: 'Push arrived from Apple', detail: 'No push has arrived yet.' },
  { id: 'settings', title: 'Settings received', detail: 'No profile or declaration has arrived yet.' },
  { id: 'answers', title: 'The server answers', detail: 'Nothing has been exchanged yet.' },
]);
const m = sim.memory;
m.device ||= {
  udid: `00008140-${crypto.randomBytes(8).toString('hex').toUpperCase()}`,
  serial: `QS${crypto.randomBytes(5).toString('hex').toUpperCase()}`,
  imei: `35${String(crypto.randomInt(1e12, 1e13 - 1))}`,
};
m.profiles ||= {}; // installed profiles by identifier
m.apps ||= {}; // managed apps by bundle ID
sim.save();
// Addresses of its own, the same after every restart. 02 marks them as made up.
const mac = (part) => `02:${crypto.createHash('sha1').update(m.device.serial + part).digest('hex').match(/../g).slice(0, 5).join(':')}`;
const device = { ...m.device, wifi: mac('wifi'), bluetooth: mac('bluetooth'), model: 'iPhone17,1', name: 'iPhone 16 Pro', os: '26.1', build: '23B85' };

if (sim.received.length) sim.check('settings', 'ok', `${sim.received.length} kept from before the restart. The latest is “${sim.received[0].name}”.`);

let root = null;
const facts = () => {
  sim.facts = {
    serial: { label: 'Serial number', value: device.serial },
    udid: { label: 'Device ID (UDID)', value: device.udid },
    ...(m.enrolment ? { server: { label: 'MDM server', value: m.enrolment.serverUrl }, topic: { label: 'Push topic', value: m.enrolment.topic } } : {}),
    ...(root ? { root } : {}),
  };
};
facts();

/** The root your server has to trust to believe this phone, kept among the details. */
function showRoot(identity) {
  root = { label: 'Root certificate (PEM)', value: (identity?.root || ca().cert).trim(), secret: true, hint: identity ? 'The root of your step-ca. A server that checks the phone’s certificate, or the signature in x-apple-aspen-deviceinfo, has to trust it.' : 'The simulators’ own authority. A server that checks the signature in x-apple-aspen-deviceinfo has to trust it.' };
  facts();
}

// ---- the identity certificate -------------------------------------------------------------

const PKI = '2.16.840.1.113733.1.9.';
const scepUrl = (base, operation, message) => {
  const url = new URL(base);
  url.searchParams.set('operation', operation);
  if (message !== undefined) url.searchParams.set('message', message);
  return url.href;
};

/** Asks a SCEP server for a certificate, as the enrolment profile told the phone to. */
async function scep(payload, trust) {
  const c = payload.PayloadContent || {};
  if (!c.URL) throw new Error('the SCEP part of the profile has no URL');
  const caps = (await call(scepUrl(c.URL, 'GetCACaps'), { trust })).body.toString();
  const got = await call(scepUrl(c.URL, 'GetCACert', c.Name || ''), { trust });
  if (got.status !== 200 || !got.body.length) throw new Error(`the SCEP server answered ${got.status} when asked for its certificate`);
  let certs;
  try { certs = [new crypto.X509Certificate(got.body).raw]; } catch { certs = openMessage(got.body).certs; }
  // With several certificates, the one for encryption is the registration authority's: not a CA.
  const target = certs.find((d) => !new crypto.X509Certificate(d).ca) || certs[0];
  const key = newKey();
  const flat = (c.Subject || []).flat();
  const cn = flat.find(([k]) => k === 'CN')?.[1];
  const o = flat.find(([k]) => k === 'O')?.[1];
  const subject = { cn: String(cn || device.serial).replace(/%SerialNumber%/g, device.serial).replace(/%HardwareUUID%|%UDID%/g, device.udid), ...(o ? { o } : {}) };
  const request = makeRequest({ subject, key, challenge: c.Challenge });
  const own = makeCertificate({ subject, key, days: 1 });
  const transaction = crypto.createHash('sha256').update(request).digest('hex');
  const message = signMessage({
    content: encryptFor(target, request, /AES|SCEPStandard/i.test(caps) ? 'aes128' : 'des3'), cert: own, key,
    attributes: [[`${PKI}2`, printable('19')], [`${PKI}5`, octet(crypto.randomBytes(16))], [`${PKI}7`, printable(transaction)]],
  });
  const answer = /POSTPKIOperation|SCEPStandard/i.test(caps)
    ? await call(scepUrl(c.URL, 'PKIOperation'), { method: 'POST', headers: { 'content-type': 'application/x-pki-message' }, body: message, trust })
    : await call(scepUrl(c.URL, 'PKIOperation', message.toString('base64')), { trust });
  if (answer.status !== 200) throw new Error(`the SCEP server answered ${answer.status} ${answer.body.toString('utf8').slice(0, 150)}`.trim());
  const reply = openMessage(answer.body);
  const status = reply.attribute(`${PKI}3`)?.toString();
  if (status === '3') throw new Error('the SCEP server is holding the request for approval by hand');
  if (status !== '0') throw new Error('the SCEP server refused the request. Check the challenge password in the profile, and whether the server already gave a certificate to this name');
  const issued = openMessage(decryptWith(key, reply.content)).certs.find((d) => new crypto.X509Certificate(d).checkPrivateKey(key));
  if (!issued) throw new Error('the SCEP server’s answer holds no certificate for this phone');
  return { cert: pem('CERTIFICATE', issued), key: keyPem(key) };
}

/** A certificate from the simulators' own authority, for a server that was linked in Quay. */
function ownIdentity() {
  const key = newKey();
  return { cert: makeCertificate({ subject: { cn: device.serial, o: 'Quay simulator' }, key, issuer: ca(), days: 365, use: 'client' }), key: keyPem(key), own: true };
}

/** Attests to the ACME server and gets a certificate, as the profile or the link in Quay says. */
async function attested(payload = {}, trust = []) {
  const fill = (s) => String(s).replace(/%SerialNumber%/g, device.serial).replace(/%HardwareUUID%|%UDID%/g, device.udid);
  const flat = (payload.Subject || []).flat();
  const part = (name) => flat.find(([k]) => k === name)?.[1];
  const asked = payload.ClientIdentifier ? fill(payload.ClientIdentifier) : device.serial;
  // step-ca gives a certificate only for what the attestation proves. A profile that names
  // something else stops a real iPhone; here the rest can still be tried, with a warning.
  const known = [device.serial, device.udid].includes(asked);
  const identifier = known ? asked : device.serial;
  if (!known) sim.say('step-ca refuses this profile for a real iPhone', { ok: false, detail: `its ClientIdentifier is “${asked}”, not the serial number or ID of the phone. The simulator went on with its serial number` });
  const identity = await attest({
    // The provisioner set up for the simulators wins: the one in a profile trusts only Apple's attestation.
    directory: ACME_URL || payload.DirectoryURL, device, trust,
    identifier,
    subject: { cn: known ? fill(part('CN') || identifier) : identifier, ...(part('O') ? { o: fill(part('O')) } : {}) },
  });
  sim.say('Attested, and got a certificate', { ok: true, detail: new crypto.X509Certificate(identity.cert).issuer.replace(/\n/g, ', ') });
  return identity;
}

// ---- talking to the MDM server ------------------------------------------------------------

const snippet = (body) => body.toString('utf8').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);

async function put(url, type, message) {
  const e = m.enrolment;
  const body = toPlist(message);
  const headers = { 'content-type': type, 'user-agent': AGENT };
  if (e.signMessage) headers['mdm-signature'] = signMessage({ content: Buffer.from(body), cert: e.identity.cert, key: e.identity.key, detached: true }).toString('base64');
  if (CERT_HEADER) headers[CERT_HEADER.toLowerCase()] = encodeURIComponent(e.identity.cert);
  const answer = await call(url, { method: 'PUT', headers, body, identity: e.identity, trust: e.trust });
  if (answer.untrusted) sim.say('A real iPhone would refuse this server’s certificate', { ok: false, detail: answer.untrusted });
  return answer;
}
const checkIn = async (message) => {
  try {
    return await send(message);
  } catch (err) {
    throw new Error(`The phone could not reach the MDM server at ${m.enrolment.checkInUrl}, ${MDM_URL ? 'the NanoMDM it is linked to' : 'the address in the enrolment profile (ServerURL or CheckInURL)'}. ${err.message}`);
  }
};
const send = (message) => put(m.enrolment.checkInUrl, 'application/x-apple-aspen-mdm-checkin', { ...message, UDID: device.udid });

let exchanged = 0;
function answered(what, answer) {
  if (answer.status === 200) {
    exchanged += 1;
    sim.check('answers', 'ok', `${exchanged} message${exchanged === 1 ? '' : 's'} answered since the simulator started. The last was ${what}.`);
    return true;
  }
  const e = m.enrolment;
  const why = snippet(answer.body);
  const hint = /relation .* does not exist/.test(why) ? ' NanoMDM’s database has no tables yet: press “Create the tables” in this tab.' : answer.status === 500 ? ' Its log says why. With NanoMDM the usual cause is a database without tables.' : answer.status === 400 || answer.status === 401 || answer.status === 403
    ? e?.identity?.issued ? ' The server does not accept the certificate the phone got by attesting. NanoMDM’s CA file must hold the certificates of that step-ca.' : e?.identity?.own ? ' The server must trust the simulator’s certificate: link the phone to NanoMDM in Quay and deploy NanoMDM again.' : !e?.signMessage && !CERT_HEADER && /^http:/.test(e?.serverUrl || '') ? ' The profile does not turn on SignMessage, so the phone’s certificate never reaches the server.' : ' The server did not accept the phone’s certificate.'
    : '';
  sim.check('answers', 'bad', `The server answered ${answer.status} to ${what}.${why ? ` It said: ${why}.` : ''}${hint}`);
  sim.say(`${what} was refused with ${answer.status}`, { ok: false, detail: why });
  return false;
}

// ---- enrolling ----------------------------------------------------------------------------

/** What an iPhone tells about itself before it enrols: a property list it signs, chain included. */
const machineInfo = (signer) => signMessage({
  content: Buffer.from(toPlist({ UDID: device.udid, SERIAL: device.serial, PRODUCT: device.model, VERSION: device.build, OS_VERSION: device.os, LANGUAGE: 'en', IMEI: device.imei, MDM_CAN_REQUEST_SOFTWARE_UPDATE: true, SOFTWARE_UPDATE_DEVICE_ID: device.model })),
  cert: signer.cert, key: signer.key,
});

/** Unwraps a signed profile and reads it. */
function readProfile(body) {
  let data = body;
  if (body[0] === 0x30) data = openMessage(body).content;
  const profile = parsePlist(data);
  if (!Array.isArray(profile.PayloadContent)) throw new Error('The file is a property list, but not a configuration profile: it has no PayloadContent.');
  return profile;
}

/** What a phone does out of its box: Apple says whether an organisation owns it, and which profile it gets. */
const askApple = async () => JSON.parse((await call(`${APNS}/_sim/activate`, { method: 'POST', body: JSON.stringify({ serial: device.serial, model: device.name, imei: device.imei, wifi: device.wifi, bluetooth: device.bluetooth }) })).body).profile;

/** Says what a server sent in place of a profile, with passwords and tokens left out. */
function describeAnswer({ body, headers = {} }, err) {
  const type = String(headers['content-type'] || '').split(';')[0] || 'no content type';
  const text = body.toString('utf8').trim();
  if (!text) return 'The answer is empty.';
  if (/^[[{"]/.test(text)) {
    try {
      const data = JSON.parse(text);
      const inside = /<plist|PD94bWwg|<\?xml/.test(text) ? ' The profile seems to be inside it: an iPhone needs the profile alone, as application/x-apple-aspen-config.' : '';
      return `It is JSON (${type}): ${JSON.stringify(forDisplay(data)).slice(0, 300)}.${inside}`;
    } catch { /* it only looks like JSON */ }
  }
  if (/^-----BEGIN|^(PD94bWwg|MII)[A-Za-z0-9+/=\s]+$/.test(text)) return `It is the profile written as text (base64 or PEM, ${type}). An iPhone needs the bytes themselves.`;
  if (body[0] === 0x30 || /<plist/.test(text)) return err.message;
  return `It is ${type} and starts with: ${/[\x00-\x08\ufffd]/.test(text.slice(0, 120)) ? '(binary data)' : text.replace(/\s+/g, ' ').slice(0, 120)}`;
}

/** Where the enrolment profile comes from: an address, Apple's device assignment, or the linked server. */
async function findProfile(id) {
  if (given) return given;
  const signer = id || ownIdentity();
  showRoot(id);
  // iOS adds this to the first request for a web enrolment address.
  const webHeaders = () => ({ 'x-apple-aspen-deviceinfo': machineInfo(signer).toString('base64'), ...(id && ENROLL_CERT_HEADER ? { [ENROLL_CERT_HEADER.toLowerCase()]: encodeURIComponent(id.cert) } : {}) });
  const fetchFrom = async (url, options, what) => {
    let answer;
    try {
      answer = await call(url, options);
    } catch (err) {
      throw new Error(`The phone could not open ${what}, ${url}. ${err.message}`);
    }
    if (answer.status !== 200) throw new Error(`${url} answered ${answer.status} instead of an enrolment profile. ${snippet(answer.body)}`.trim());
    if (answer.untrusted) sim.say('A real iPhone would refuse this server’s certificate', { ok: false, detail: answer.untrusted });
    if (/^\s*<(!doctype html|html)/i.test(answer.body.toString('utf8', 0, 300))) throw Object.assign(new Error('Your server wants a person to sign in first.'), { page: answer.url });
    try {
      return { profile: readProfile(answer.body), what };
    } catch (err) {
      throw new Error(`${url} answered, but not with an enrolment profile${answer.redirected ? `, after sending the phone on to ${answer.redirected}` : ''}. ${describeAnswer(answer, err)}`);
    }
  };
  if (ENROLL_URL) {
    // The address set in Quay wins, but Apple still learns about the phone, so your server finds it.
    if (APNS) await askApple().catch(() => {});
    try {
      return await fetchFrom(ENROLL_URL, { identity: id, headers: webHeaders() }, 'the enrolment address');
    } catch (err) {
      if (err.page || !/ answered 40[13] /.test(err.message)) throw err;
      throw new Error(`${err.message} ${id ? `The phone showed the certificate it got by attesting${ENROLL_CERT_HEADER ? ` (also in ${ENROLL_CERT_HEADER})` : ''}, and signed x-apple-aspen-deviceinfo with it. A real iPhone signs that header with a certificate that leads to the Apple Root CA, so for the test your server also has to trust the root under “Details for your server”.` : 'If your server wants a certificate from step-ca first, let the phone attest: see “Attest with step-ca” in its tab.'}`);
    }
  }
  if (APNS) {
    const profile = await askApple();
    const anchors = (profile?.anchor_certs || []).map((c) => pem('CERTIFICATE', Buffer.from(c, 'base64')));
    // With a web page set, the phone opens that instead of asking the profile address.
    if (profile?.configuration_web_url) return fetchFrom(profile.configuration_web_url, { identity: id, headers: webHeaders(), trust: anchors }, 'the web page of Apple’s device assignment');
    if (profile?.url) {
      return fetchFrom(profile.url, { identity: id, method: 'POST', headers: { 'content-type': 'application/pkcs7-signature' }, body: machineInfo(signer), trust: anchors }, 'Apple’s device assignment');
    }
  }
  if (MDM_URL) {
    let topic = 'com.apple.mgmt.External.quay-simulator';
    if (APNS) topic = JSON.parse((await call(`${APNS}/_sim/topic`)).body).topic;
    return { what: 'the link to the server', profile: { PayloadDisplayName: 'Quay simulator', PayloadContent: [{ PayloadType: 'com.apple.mdm', ServerURL: MDM_URL, Topic: topic, SignMessage: true, AccessRights: 8191 }] } };
  }
  return null;
}

// A certificate from SCEP that was not used yet, because enrolling failed after it. The next
// try uses it: many SCEP servers refuse to give the same name a second one.
let unused = null;
let given = null; // the profile a person got by signing in, and handed to the phone
let proof = null; // the same for the certificate the phone attested for

async function enrol() {
  // A server that guards its enrolment address wants to see the certificate before the profile.
  let first = null;
  if (ACME_URL && (ENROLL_URL || MDM_URL || APNS)) {
    try {
      first = proof || (await attested());
      proof = first;
    } catch (err) {
      throw new Error(`The phone could not attest: ${err.message.replace(/\.$/, '')}.`);
    }
  }
  const found = await findProfile(first);
  if (!found) {
    sim.check('enrolled', 'wait', 'The phone has no server to enrol in. Link it to NanoMDM, or give it the address of an enrolment profile.');
    return false;
  }
  const payloads = found.profile.PayloadContent;
  const mdm = payloads.find((p) => p.PayloadType === 'com.apple.mdm');
  if (!mdm) throw new Error('The enrolment profile has no MDM part (com.apple.mdm).');
  for (const key of ['ServerURL', 'Topic']) if (!mdm[key]) throw new Error(`The MDM part of the enrolment profile has no ${key}.`);
  if (!/^com\.apple\.mgmt\./.test(mdm.Topic)) throw new Error(`The topic “${mdm.Topic}” does not start with com.apple.mgmt., so a real iPhone refuses the profile.`);
  if (!/^https:/.test(mdm.ServerURL) && !MDM_URL) sim.say('A real iPhone needs an https:// server address', { ok: false, detail: mdm.ServerURL });

  const trust = payloads.filter((p) => /^com\.apple\.security\.(root|pkcs1|pem)$/.test(p.PayloadType) && Buffer.isBuffer(p.PayloadContent)).map((p) => (p.PayloadContent[0] === 0x30 ? pem('CERTIFICATE', p.PayloadContent) : p.PayloadContent.toString()));
  const wanted = payloads.find((p) => p.PayloadUUID && p.PayloadUUID === mdm.IdentityCertificateUUID);
  let identity;
  if (wanted?.PayloadType === 'com.apple.security.scep') {
    try {
      identity = unused || (await scep(wanted, trust));
      unused = identity;
    } catch (err) {
      throw new Error(`The phone could not get its certificate: ${err.message.replace(/\.$/, '')}.`);
    }
    sim.say('Got a certificate from the SCEP server', { ok: true, detail: new crypto.X509Certificate(identity.cert).issuer.replace(/\n/g, ', ') });
  } else if (wanted?.PayloadType === 'com.apple.security.acme') {
    try {
      identity = await attested(wanted, trust);
    } catch (err) {
      throw new Error(`The phone could not get its certificate: ${err.message.replace(/\.$/, '')}.`);
    }
  } else {
    identity = first || ownIdentity();
    if (wanted) sim.say(first ? 'Used the certificate from attesting' : 'Used the simulator’s own certificate', { detail: `the profile asks for ${wanted.PayloadType}, which only works on a real iPhone` });
  }

  m.enrolment = {
    // An address set in Quay wins: the public name in a profile often leads nowhere inside Docker.
    serverUrl: MDM_URL || mdm.ServerURL, checkInUrl: CHECKIN_URL || (MDM_URL && mdm.CheckInURL ? new URL(new URL(mdm.CheckInURL).pathname, MDM_URL).href : MDM_URL || mdm.CheckInURL || mdm.ServerURL),
    topic: mdm.Topic, signMessage: Boolean(mdm.SignMessage), identity, trust,
    dep: /Apple’s device assignment/.test(found.what), token: crypto.randomBytes(32).toString('hex'), magic: crypto.randomUUID().toUpperCase(), done: false,
  };
  const e = m.enrolment;
  const hello = await checkIn({ MessageType: 'Authenticate', Topic: e.topic, SerialNumber: device.serial, Model: device.model, ModelName: 'iPhone', ProductName: device.model, DeviceName: device.name, OSVersion: device.os, BuildVersion: device.build, IMEI: device.imei, MEID: device.imei.slice(0, 14) });
  if (!answered('Authenticate', hello)) throw new Error(`The server refused the phone with ${hello.status}. ${snippet(hello.body)}`.trim());
  const second = await checkIn({ MessageType: 'TokenUpdate', Topic: e.topic, Token: Buffer.from(e.token, 'hex'), PushMagic: e.magic, UnlockToken: crypto.randomBytes(16), AwaitingConfiguration: false });
  if (!answered('TokenUpdate', second)) throw new Error(`The server refused the phone’s push token with ${second.status}. ${snippet(second.body)}`.trim());
  e.done = true;
  unused = null;
  proof = null;
  given = null;
  e.at = now();
  sim.save();
  facts();
  sim.check('enrolled', 'ok', `Enrolled at ${e.serverUrl} through ${found.what}.`);
  sim.say('Enrolled', { ok: true, detail: e.serverUrl });
  return true;
}

// ---- commands -----------------------------------------------------------------------------

const PAYLOAD_NAMES = {
  'com.apple.wifi.managed': 'Wi-Fi', 'com.apple.applicationaccess': 'Restrictions', 'com.apple.mobiledevice.passwordpolicy': 'Passcode rules', 'com.apple.vpn.managed': 'VPN', 'com.apple.webClip.managed': 'Web clip',
  'com.apple.security.root': 'Root certificate', 'com.apple.security.pkcs1': 'Certificate', 'com.apple.security.pem': 'Certificate', 'com.apple.security.pkcs12': 'Identity certificate', 'com.apple.security.scep': 'SCEP certificate', 'com.apple.security.acme': 'ACME certificate',
  'com.apple.mail.managed': 'Mail', 'com.apple.eas.account': 'Exchange', 'com.apple.app.lock': 'Single app mode', 'com.apple.homescreenlayout': 'Home screen layout', 'com.apple.notificationsettings': 'Notifications', 'com.apple.webcontent-filter': 'Web content filter', 'com.apple.dnsSettings.managed': 'DNS', 'com.apple.airplay': 'AirPlay', 'com.apple.airprint': 'AirPrint', 'com.apple.font': 'Font', 'com.apple.cellular': 'Mobile network', 'com.apple.domains': 'Domains', 'com.apple.extensiblesso': 'Single sign-on', 'com.apple.shareddeviceconfiguration': 'Lock screen message', 'com.apple.mdm': 'MDM enrolment',
};
const FRAME = new Set(['PayloadType', 'PayloadVersion', 'PayloadIdentifier', 'PayloadUUID', 'PayloadDisplayName', 'PayloadDescription', 'PayloadOrganization', 'PayloadEnabled']);
const latest = () => {
  const n = sim.received.length;
  if (n) sim.check('settings', 'ok', `${n} on the phone. The latest is “${sim.received[0].name}”.`);
  else sim.check('settings', 'wait', 'The phone has no settings now.');
};

const failed = (code, domain, text) => ({ Status: 'Error', ErrorChain: [{ ErrorCode: code, ErrorDomain: domain, LocalizedDescription: text, USEnglishDescription: text }] });

const INFO = () => ({
  UDID: device.udid, SerialNumber: device.serial, DeviceName: m.name || device.name, Model: device.model, ModelName: 'iPhone', ModelNumber: 'MYMG3', ProductName: device.model, OSVersion: device.os, BuildVersion: device.build,
  IMEI: device.imei, DeviceCapacity: 256, AvailableDeviceCapacity: 201.5, BatteryLevel: 0.82, CellularTechnology: 1, IsSupervised: true, IsMultiUser: false, IsRoaming: false, IsActivationLockEnabled: false, IsCloudBackupEnabled: false, IsDeviceLocatorServiceEnabled: false, IsMDMLostModeEnabled: Boolean(m.lost), IsNetworkTethered: false,
  // Since iOS 12 an iPhone gives the details of its SIM lines in a list, one entry for each slot.
  ServiceSubscriptions: [{ Slot: 'CTSubscriptionSlotOne', Label: 'Primary', LabelID: '00000000-0000-0000-0000-000000000001', IMEI: device.imei, MEID: device.imei.slice(0, 14), EID: `8904903200000000000000${device.imei.slice(-10)}`, ICCID: '8996600000000000000', PhoneNumber: '+966500000000', CurrentCarrierNetwork: 'Simulated', CurrentMCC: '420', CurrentMNC: '01', IsDataPreferred: true, IsVoicePreferred: true, IsRoaming: false, CarrierSettingsVersion: '1.0' }],
  MEID: device.imei.slice(0, 14), EID: `8904903200000000000000${device.imei.slice(-10)}`, SupplementalBuildVersion: device.build, SoftwareUpdateDeviceID: device.model, ModemFirmwareVersion: '1.0', SIMCarrierNetwork: 'Simulated', CurrentCarrierNetwork: 'Simulated', PhoneNumber: '+966500000000', ICCID: '8996600000000000000', DiagnosticSubmissionEnabled: false, AppAnalyticsEnabled: false, IsDoNotDisturbInEffect: false, EASDeviceIdentifier: device.serial, OrganizationInfo: {}, MDMOptions: {}, Languages: ['en'], Locales: ['en_SA'], DeviceID: device.udid,
  DataRoamingEnabled: false, VoiceRoamingEnabled: false, PersonalHotspotEnabled: false, AwaitingConfiguration: false, iTunesStoreAccountIsActive: false, WiFiMAC: device.wifi, BluetoothMAC: device.bluetooth, TimeZone: 'Asia/Riyadh',
});

const COMMANDS = {
  DeviceInformation(c) {
    const all = INFO();
    const asked = Array.isArray(c.Queries) && c.Queries.length ? c.Queries : Object.keys(all);
    const unknown = asked.filter((q) => !(q in all));
    if (unknown.length) sim.say('Left out details this simulator does not have', { detail: unknown.join(', ') });
    return { QueryResponses: Object.fromEntries(asked.filter((q) => q in all).map((q) => [q, all[q]])) };
  },
  SecurityInfo: () => ({ SecurityInfo: { HardwareEncryptionCaps: 3, PasscodePresent: !m.passcodeCleared, PasscodeCompliant: true, PasscodeCompliantWithProfiles: true, PasscodeLockGracePeriod: 0, PasscodeLockGracePeriodEnforced: 0, ManagementStatus: { EnrolledViaDEP: Boolean(m.enrolment.dep), IsUserEnrollment: false, UserApprovedEnrollment: true } } }),
  ProfileList: () => ({ ProfileList: Object.values(m.profiles) }),
  InstalledApplicationList: (c) => ({ InstalledApplicationList: Object.values(m.apps).filter((a) => !c.Identifiers?.length || c.Identifiers.includes(a.Identifier)).map((a) => ({ Identifier: a.Identifier, Name: a.Name, Version: '1.0', ShortVersion: '1.0', BundleSize: 1e7, DynamicSize: 0, IsValidated: true, Installing: false })) }),
  ManagedApplicationList: () => ({ ManagedApplicationList: Object.fromEntries(Object.values(m.apps).map((a) => [a.Identifier, { Status: 'Managed', ManagementFlags: 0, HasConfiguration: false, HasFeedback: false, IsValidated: true }])) }),
  CertificateList: () => ({ CertificateList: [{ CommonName: device.serial, Data: new crypto.X509Certificate(m.enrolment.identity.cert).raw, IsIdentity: true }] }),
  InstallProfile(c) {
    let profile;
    try {
      if (!Buffer.isBuffer(c.Payload)) throw new Error('The command has no Payload with the profile in it.');
      profile = readProfile(c.Payload);
      if (!profile.PayloadIdentifier || !profile.PayloadUUID) throw new Error('The profile has no PayloadIdentifier or no PayloadUUID.');
    } catch (err) {
      sim.check('settings', 'bad', `A profile arrived but a phone cannot install it. ${err.message}`);
      return failed(1000, 'MCProfileErrorDomain', `The profile is not valid. ${err.message}`);
    }
    const parts = profile.PayloadContent;
    m.profiles[profile.PayloadIdentifier] = {
      PayloadIdentifier: profile.PayloadIdentifier, PayloadUUID: profile.PayloadUUID, PayloadDisplayName: profile.PayloadDisplayName, PayloadVersion: profile.PayloadVersion || 1, IsManaged: true, IsEncrypted: false, HasRemovalPasscode: false, PayloadRemovalDisallowed: Boolean(profile.PayloadRemovalDisallowed),
      PayloadContent: parts.map((p) => ({ PayloadType: p.PayloadType, PayloadIdentifier: p.PayloadIdentifier, PayloadUUID: p.PayloadUUID, PayloadDisplayName: p.PayloadDisplayName, PayloadVersion: p.PayloadVersion || 1 })),
    };
    const settings = {};
    for (const p of parts) {
      let label = PAYLOAD_NAMES[p.PayloadType] || p.PayloadType || 'Unknown part';
      for (let n = 2, base = label; label in settings; n += 1) label = `${base} ${n}`;
      settings[label] = forDisplay(Object.fromEntries(Object.entries(p).filter(([k]) => !FRAME.has(k))));
    }
    sim.receive({ id: `profile:${profile.PayloadIdentifier}`, name: profile.PayloadDisplayName || profile.PayloadIdentifier, type: `Profile: ${Object.keys(settings).join(', ') || 'empty'}`, settings });
    latest();
    return {};
  },
  RemoveProfile(c) {
    if (!m.profiles[c.Identifier]) return failed(12075, 'MCMDMErrorDomain', `The profile “${c.Identifier}” is not installed.`);
    delete m.profiles[c.Identifier];
    sim.forget(`profile:${c.Identifier}`);
    latest();
    return {};
  },
  async InstallApplication(c) {
    let app = null;
    if (c.iTunesStoreID && APNS) {
      app = JSON.parse((await call(`${APNS}/_sim/licence?${new URLSearchParams({ app: c.iTunesStoreID, serial: device.serial })}`)).body);
      // PurchaseMethod 1 means the licence was given to the device, not to the person using it.
      if (c.Options?.PurchaseMethod === 1 && !app.licensed) return failed(12064, 'MCMDMErrorDomain', `This phone has no licence for “${app.name}” (${app.id}). Give one to ${device.serial} through Apps and Books first.`);
    }
    const id = c.Identifier || app?.bundleId || (c.iTunesStoreID ? `app-store-${c.iTunesStoreID}` : c.ManifestURL ? new URL(c.ManifestURL).pathname.split('/').pop() : '');
    if (!id) return failed(12024, 'MCMDMErrorDomain', 'The command names no app.');
    m.apps[id] = { Identifier: id, Name: app?.name || id };
    sim.receive({ id: `app:${id}`, name: app?.name || id, type: 'App', settings: forDisplay({ ...(c.Configuration || {}), ...(c.ManifestURL ? { ManifestURL: c.ManifestURL } : {}) }) });
    latest();
    return { Identifier: id, State: 'Managed' };
  },
  RemoveApplication(c) {
    delete m.apps[c.Identifier];
    sim.forget(`app:${c.Identifier}`);
    latest();
    return {};
  },
  Settings(c) {
    const items = (c.Settings || []).map((s) => {
      if (s.Item === 'DeviceName') m.name = s.DeviceName;
      return { Item: s.Item, Status: 'Acknowledged' };
    });
    if (items.length) {
      sim.receive({ id: 'settings', name: items.map((i) => i.Item).join(', '), type: 'Device settings', settings: forDisplay(Object.fromEntries(c.Settings.map(({ Item, ...rest }) => [Item, rest]))) });
      latest();
    }
    return { Settings: items };
  },
  EnableLostMode: (c) => { m.lost = { message: c.Message }; return {}; },
  DisableLostMode: () => { m.lost = null; return {}; },
  DeviceLock: () => ({}),
  ClearPasscode: () => { m.passcodeCleared = true; return {}; },
  RestartDevice: () => ({}),
  ShutDownDevice: () => ({}),
  AvailableOSUpdates: () => ({ AvailableOSUpdates: [] }),
  OSUpdateStatus: () => ({ OSUpdateStatus: [] }),
  ScheduleOSUpdate: () => ({ UpdateResults: [] }),
  ProvisioningProfileList: () => ({ ProvisioningProfileList: [] }),
  Restrictions: () => ({ GlobalRestrictions: {} }),
  DeviceConfigured: () => ({}),
  DeviceLocation: () => (m.lost ? { Latitude: 24.7136, Longitude: 46.6753, HorizontalAccuracy: 10, VerticalAccuracy: 10, Altitude: 612, Speed: 0, Course: 0, Timestamp: now() } : failed(12067, 'MCMDMErrorDomain', 'The device is not in Lost Mode.')),
  DeclarativeManagement: () => ({}),
  EraseDevice: () => ({}),
};

/** Declarative management: the phone reads the list of declarations, fetches new ones and reports. */
async function declarations() {
  const ask = async (endpoint, data) => {
    const answer = await checkIn({ MessageType: 'DeclarativeManagement', Endpoint: endpoint, ...(data ? { Data: Buffer.from(JSON.stringify(data)) } : {}) });
    if (!answered(`declarations (${endpoint})`, answer)) return null;
    return data ? {} : JSON.parse(answer.body);
  };
  const items = await ask('declaration-items');
  if (!items) return;
  const report = { activations: [], assets: [], configurations: [], management: [] };
  const keep = new Set();
  for (const [group, singular] of [['Activations', 'activation'], ['Assets', 'asset'], ['Configurations', 'configuration'], ['Management', 'management']]) {
    for (const item of items.Declarations?.[group] || []) {
      const d = await ask(`declaration/${singular}/${item.Identifier}`);
      const valid = Boolean(d?.Type && d.Payload);
      report[group.toLowerCase()].push({ identifier: item.Identifier, 'server-token': item.ServerToken, active: valid, valid: valid ? 'valid' : 'invalid' });
      if (group !== 'Configurations' || !valid) continue;
      keep.add(`ddm:${item.Identifier}`);
      sim.receive({ id: `ddm:${item.Identifier}`, name: item.Identifier, type: `Declaration: ${d.Type}`, settings: forDisplay(d.Payload) });
    }
  }
  for (const r of sim.received.filter((x) => x.id.startsWith('ddm:') && !keep.has(x.id))) sim.forget(r.id);
  latest();
  await ask('status', { StatusItems: { management: { declarations: report }, device: { identifier: { 'serial-number': device.serial, udid: device.udid }, model: { family: 'iPhone', identifier: device.model, 'marketing-name': device.name, number: 'MYMG3' }, 'operating-system': { family: 'iOS', version: device.os, 'build-version': device.build, 'marketing-name': `iOS ${device.os}`, supplemental: { 'build-version': device.build, 'extra-version': '' } }, power: { 'battery-health': 'normal' } } }, Errors: [] });
}

/** Asks the server for commands and answers each, until it has no more. */
async function fetchCommands() {
  const e = m.enrolment;
  let message = { Status: 'Idle' };
  let what = 'a request for commands';
  for (let n = 0; n < 500; n += 1) {
    const answer = await put(e.serverUrl, 'application/x-apple-aspen-mdm', { ...message, UDID: device.udid });
    if (!answered(what, answer)) {
      if (answer.status === 401) {
        // iOS takes a 401 here as "you are no longer managed" and removes the enrolment.
        e.done = false;
        sim.check('enrolled', 'bad', 'The server answered 401, which tells an iPhone to remove its enrolment.');
      }
      return n;
    }
    if (!answer.body.length) return n;
    const { CommandUUID, Command } = parsePlist(answer.body);
    const type = Command?.RequestType || '';
    let result;
    if (!Object.hasOwn(COMMANDS, type)) {
      // Not saying "Acknowledged" to something the simulator did not do.
      result = failed(12021, 'MCMDMErrorDomain', `“${type}” is not a command this simulator knows.`);
    } else {
      try {
        result = await COMMANDS[type](Command);
      } catch (err) {
        result = failed(12024, 'MCMDMErrorDomain', err.message);
      }
    }
    message = { Status: 'Acknowledged', CommandUUID, ...result };
    const bad = message.Status === 'Error';
    what = `the result of ${type}`;
    sim.say(bad ? `Could not carry out ${type}` : `Carried out ${type}`, { ok: !bad, detail: bad ? message.ErrorChain[0].LocalizedDescription : '' });
    sim.save();
    if (type === 'DeclarativeManagement') await declarations();
    if (type === 'EraseDevice') {
      await put(e.serverUrl, 'application/x-apple-aspen-mdm', { ...message, UDID: device.udid });
      erase();
      return n + 1;
    }
  }
  return 500;
}

function erase() {
  Object.assign(m, { profiles: {}, apps: {}, enrolment: null, name: undefined, lost: null, passcodeCleared: false });
  sim.forget();
  facts();
  sim.check('settings', 'wait', 'The phone was erased.');
  sim.check('enrolled', 'wait', 'The phone was erased and starts over.');
  sim.say('The phone was erased');
}

// One conversation at a time, as on a real phone. A push during one means one more after it.
let busy = null;
let again = false;
function talk() {
  if (busy) { again = true; return busy; }
  busy = (async () => {
    let done = 0;
    do {
      again = false;
      if (!m.enrolment?.done) break;
      done += await fetchCommands();
    } while (again);
    return done;
  })().catch((err) => {
    sim.check('answers', 'bad', err.message);
    sim.say('Could not talk to the server', { ok: false, detail: err.message });
    return 0;
  }).finally(() => { busy = null; });
  return busy;
}

// ---- staying connected --------------------------------------------------------------------

let hangUp = null;
let listeningFor = '';
function listenForPushes() {
  const e = m.enrolment;
  if (!APNS || listeningFor === e.token) return;
  hangUp?.();
  listeningFor = e.token;
  hangUp = subscribe(`${APNS}/_sim/courier?${new URLSearchParams({ token: e.token, topic: e.topic, serial: device.serial })}`, {
    onUp: () => { if (sim.checks[1].state !== 'ok') sim.check('push', 'wait', 'Connected to the Apple simulator, waiting for a push.'); },
    onDown: (why) => { sim.check('push', 'bad', `Lost the Apple simulator: ${why}. Trying again.`); },
    onLine: (push) => {
      if (push.payload?.mdm !== e.magic) {
        sim.check('push', 'bad', 'A push arrived, but not a wake-up for this enrolment, so an iPhone ignores it.');
        sim.say('Ignored a push', { ok: false, detail: 'its “mdm” value is not the one the phone gave the server' });
        return;
      }
      sim.check('push', 'ok', 'The last push woke the phone, and it asked the server for commands.');
      sim.say('Push arrived', { ok: true });
      talk();
    },
  });
}

let wake = () => {};
sim.actions.checkin = async () => {
  if (!m.enrolment?.done) { wake(); return 'The phone is not enrolled yet. It is trying again now.'; }
  const n = await talk();
  return n ? `The phone asked the server and carried out ${n} command${n === 1 ? '' : 's'}.` : 'The phone asked the server. There were no commands waiting.';
};
/** A fresh address of the sign-in page: the token in it often lasts only minutes. */
sim.actions.signin = async () => {
  try {
    await findProfile(ACME_URL ? proof || (proof = await attested()) : null);
  } catch (err) {
    if (err.page) return { url: forBrowser(err.page) };
    return { problem: err.message };
  }
  sim.asks = '';
  wake();
  return { problem: 'Your server gave the profile without asking anyone to sign in. The phone is enrolling now.' };
};
sim.actions.profile = async (body) => {
  let profile;
  try {
    profile = readProfile(Buffer.from(body, 'base64'));
    if (!profile.PayloadContent.some((p) => p.PayloadType === 'com.apple.mdm')) throw new Error('It has no MDM part (com.apple.mdm).');
  } catch (err) {
    return { problem: `This file is not an enrolment profile. ${err.message}` };
  }
  given = { profile, what: 'the profile from the sign-in page' };
  sim.asks = '';
  if (m.enrolment) m.enrolment.done = false;
  sim.say('Took the profile from the sign-in page', { ok: true });
  wake();
  return { text: 'The phone took the profile and is enrolling.' };
};
sim.actions.enrol = async () => {
  if (busy) await busy;
  if (m.enrolment) m.enrolment.done = false;
  unused = null;
  proof = null;
  given = null;
  sim.asks = '';
  wake();
  return 'The phone is enrolling again.';
};
sim.actions.erase = async () => {
  if (busy) await busy;
  erase();
  proof = null;
  given = null;
  sim.asks = '';
  wake();
  return 'Erased the phone. It enrols again as if it were new.';
};

if (m.enrolment) showRoot(m.enrolment.identity.issued ? m.enrolment.identity : null);

listen(sim);

if (!APNS) sim.check('push', 'wait', 'No Apple simulator is linked, so no push can arrive. The phone asks the server every 15 seconds instead.');
if (m.enrolment?.done) sim.check('enrolled', 'ok', `Enrolled at ${m.enrolment.serverUrl} since ${m.enrolment.at.slice(0, 10)}.`);

for (let wait = 3000; ;) {
  let pause = POLL;
  // step-ca's certificates last a day by default. The phone starts over with a fresh one.
  if (m.enrolment?.done && new Date(new crypto.X509Certificate(m.enrolment.identity.cert).validTo) < new Date()) {
    m.enrolment.done = false;
    sim.say('The phone’s certificate ran out, so it enrols again');
  }
  if (!m.enrolment?.done && !sim.asks) {
    try {
      const done = await enrol();
      pause = done ? 0 : 5000;
      wait = 3000;
    } catch (err) {
      if (err.page) {
        // Every try would only make another token, so the phone waits for the person.
        sim.asks = 'signin';
        sim.check('enrolled', 'wait', 'Your server accepted the phone, and wants a person to sign in before it gives the profile. Use “Sign in for the phone” below.');
        sim.say('Your server wants a person to sign in', { detail: withoutTokens(err.page) });
        continue;
      }
      sim.check('enrolled', 'bad', err.message);
      sim.say('Could not enrol', { ok: false, detail: err.message });
      pause = wait;
      wait = Math.min(wait * 2, 30000);
    }
  }
  if (m.enrolment?.done) {
    listenForPushes();
    if (!APNS) await talk();
  }
  await Promise.race([sleep(pause), new Promise((r) => { wake = r; })]);
}
