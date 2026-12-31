// A simulated Windows PC, managed through Microsoft's MDM protocols: it enrols from a deep
// link (MS-MDE2: Discovery, Auth, Policy, Enrollment), checks in over OMA-DM with the
// certificate it was given, keeps the settings it receives and answers. When the server
// installs the MDM agent, it plays that too, over long-polling or MQTT. It shows what
// arrived; it does not run Windows.
import crypto from 'node:crypto';
import { keyPem, makeRequest, newKey, pem } from './der.mjs';
import { mqtt } from './mqtt.mjs';
import { escapeXml as x, parseXml } from './xml.mjs';
import { call, createSim, forBrowser, forDisplay, listen, now, sleep, withoutTokens } from './common.mjs';

const env = (key) => (process.env[key] || '').trim();
const SERVER_URL = env('SERVER_URL').replace(/\/+$/, '');
const CERT_HEADER = env('CERT_HEADER');
const BROKER_URL = env('BROKER_URL');
const ENROLL_LINK = env('ENROLL_LINK');
const SIGN_IN = { user: env('SIGN_IN_USER'), password: env('SIGN_IN_PASSWORD') };
const APPRU = 'ms-app://windows.immersivecontrolpanel';
const CHECK_IN = 60000; // Windows waits minutes at first and then hours; a test should not

const sim = createSim('windows', [
  { id: 'enrolled', title: 'Enrolled in the MDM server', detail: 'Not enrolled yet.' },
  { id: 'settings', title: 'Settings received', detail: 'No setting, app or file has arrived yet.' },
  { id: 'answers', title: 'The server answers', detail: 'Nothing has been exchanged yet.' },
  { id: 'agent', title: 'Agent connected', detail: 'The server has not installed its agent on this PC.' },
]);
const m = sim.memory;
m.pc ||= {
  id: crypto.randomBytes(16).toString('hex').toUpperCase(), name: `DESKTOP-${crypto.randomBytes(4).toString('hex').slice(0, 7).toUpperCase()}`,
  serial: `QW${crypto.randomBytes(5).toString('hex').toUpperCase()}`, hardware: crypto.randomBytes(32).toString('hex').toUpperCase(),
  mac: `02-${crypto.randomBytes(5).toString('hex').toUpperCase().match(/../g).join('-')}`,
};
m.nodes ||= {}; // what the server wrote: LocURI -> { data, format }
m.apps ||= {}; // installed packages: product or family name -> { name, version }
m.reports ||= []; // install results waiting for the next session
sim.save();
const pc = { ...m.pc, os: '10.0.26100.4351', edition: '48', user: 'QuayUser' };

const facts = () => {
  sim.facts = {
    name: { label: 'Computer name', value: m.nodes[RENAME]?.data || pc.name },
    device: { label: 'Device ID', value: pc.id },
    serial: { label: 'Serial number', value: pc.serial },
    ...(m.enrolment ? { server: { label: 'Management address', value: m.enrolment.address } } : {}),
  };
};
const RENAME = './Device/Vendor/MSFT/Accounts/Domain/ComputerName';
facts();

const latest = () => {
  const n = sim.received.length;
  sim.check('settings', n ? 'ok' : 'wait', n ? `${n} on this PC. The latest is “${sim.received[0].name}”.` : 'This PC has no settings now.');
};
if (sim.received.length) latest();

// ---- talking to the server ----------------------------------------------------------------

/** The server's public address leads to the service linked in Quay, as a proxy would forward it. */
function inside(url) {
  const u = new URL(url);
  if (!SERVER_URL || !m.server || u.origin !== m.server) return url;
  const to = new URL(SERVER_URL);
  return `${to.origin}${to.pathname.replace(/\/+$/, '')}${u.pathname}${u.search}`;
}
let warned = '';
async function ask(url, options = {}) {
  const identity = m.enrolment?.identity;
  const headers = { 'user-agent': 'ENROLLClient', ...options.headers };
  if (identity && options.signed && CERT_HEADER) headers[CERT_HEADER.toLowerCase()] = encodeURIComponent(identity.cert);
  const answer = await call(inside(url), { ...options, headers, identity: options.signed ? identity : undefined, trust: m.enrolment?.trust || [] });
  if (answer.untrusted && warned !== answer.untrusted) {
    warned = answer.untrusted;
    sim.say('A real PC would refuse this server’s certificate', { ok: false, detail: answer.untrusted });
  }
  return answer;
}

let exchanged = 0;
function good(what) {
  exchanged += 1;
  sim.check('answers', 'ok', `${exchanged} message${exchanged === 1 ? '' : 's'} answered since the simulator started. The last was ${what}.`);
}

// ---- enrolling ----------------------------------------------------------------------------

/** Reads what a person would open: the deep link, or the discovery address by itself. */
function readLink(text) {
  const value = text.trim();
  if (/^https?:\/\//i.test(value)) return { discovery: value, token: '', user: '' };
  const query = /^ms-device-enrollment:\??(.*)$/is.exec(value)?.[1];
  if (query === undefined) throw new Error('This is not an enrolment link. It starts with ms-device-enrollment: or is the https address of Discovery.svc.');
  const q = new URLSearchParams(query);
  let discovery = q.get('servername') || '';
  if (!discovery) throw new Error('The link has no servername, so the PC does not know where to enrol.');
  if (!/^https?:/i.test(discovery)) discovery = `https://${discovery}`;
  if (!/\.svc$/i.test(new URL(discovery).pathname)) discovery = `${discovery.replace(/\/+$/, '')}/EnrollmentServer/Discovery.svc`;
  return { discovery, token: q.get('accesstoken') || '', user: q.get('username') || '' };
}

const NS = 'xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="http://www.w3.org/2005/08/addressing"';
const WSS = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd';
const envelope = (action, to, body, security = '') => `<s:Envelope ${NS}><s:Header><a:Action s:mustUnderstand="1">${action}</a:Action><a:MessageID>urn:uuid:${crypto.randomUUID()}</a:MessageID><a:ReplyTo><a:Address>http://www.w3.org/2005/08/addressing/anonymous</a:Address></a:ReplyTo><a:To s:mustUnderstand="1">${x(to)}</a:To>${security}</s:Header><s:Body>${body}</s:Body></s:Envelope>`;

async function soap(what, url, action, body, security) {
  const answer = await ask(url, { method: 'POST', headers: { 'content-type': 'application/soap+xml; charset=utf-8' }, body: envelope(action, url, body, security) });
  const text = answer.body.toString('utf8');
  let root;
  try { root = parseXml(text); } catch { throw new Error(`${what} answered ${answer.status}, but not in SOAP: ${text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) || 'an empty answer'}`); }
  const fault = root.find('Fault')[0];
  if (fault || answer.status !== 200) throw new Error(`${what} refused: ${fault?.find('Text')[0]?.own.trim() || `it answered ${answer.status}`}`);
  good(what);
  return root;
}

const unescapeHtml = (s) => s.replace(/&(amp|lt|gt|quot|apos|#39|#x27);/g, (_m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"' })[e] || "'");
const attr = (tag, name) => { const v = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag); return v ? unescapeHtml(v[1] ?? v[2]) : ''; };

/**
 * The sign-in page Windows opens. It ends with a form that hands Windows a token. With
 * Keycloak a person signs in first: the PC fills that form with the test account set in Quay.
 */
async function signIn(address, link) {
  let url = `${address}${address.includes('?') ? '&' : '?'}${new URLSearchParams({ appru: APPRU, ...(link.user ? { login_hint: link.user } : {}), ...(link.token ? { accesstoken: link.token } : {}) })}`;
  const first = url;
  const jar = {}; // host -> { name: value }
  let post = null;
  let tried = false;
  for (let step = 0; step < 12; step += 1) {
    const host = new URL(url).host;
    const cookie = Object.entries(jar[host] || {}).map(([k, v]) => `${k}=${v}`).join('; ');
    const answer = await ask(url, { method: post === null ? 'GET' : 'POST', body: post ?? undefined, follow: false, headers: { ...(cookie ? { cookie } : {}), ...(post === null ? {} : { 'content-type': 'application/x-www-form-urlencoded' }) } });
    for (const c of answer.headers['set-cookie'] || []) { const [pair] = c.split(';'); (jar[host] ||= {})[pair.slice(0, pair.indexOf('='))] = pair.slice(pair.indexOf('=') + 1); }
    post = null;
    if (answer.headers.location && answer.status >= 300 && answer.status < 400) { url = new URL(answer.headers.location, url).href; continue; }
    const html = answer.body.toString('utf8');
    const token = (html.match(/<input\b[^>]*>/gi) || []).find((t) => attr(t, 'name') === 'wresult');
    if (token) { good('the sign-in page'); return attr(token, 'value'); }
    if (answer.status >= 400) throw new Error(`The sign-in page answered ${answer.status}: ${html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)}`);
    const next = /location\.replace\(("(?:[^"\\]|\\.)*")\)/.exec(html)?.[1];
    if (next) { url = new URL(JSON.parse(next), url).href; continue; }
    const form = (html.match(/<form\b[\s\S]*?<\/form>/gi) || []).find((f) => /type\s*=\s*["']?password/i.test(f));
    if (!form) throw new Error('The sign-in page has no form the simulator can fill in.');
    if (!SIGN_IN.user || !SIGN_IN.password) throw new Error(`The server wants a person to sign in at ${withoutTokens(forBrowser(url))}. Give this PC a test account under Options, and deploy it again.`);
    if (tried) throw new Error('The sign-in page did not accept the test account of this PC.');
    tried = true;
    const fields = new URLSearchParams();
    for (const tag of form.match(/<input\b[^>]*>/gi) || []) {
      const [name, type] = [attr(tag, 'name'), attr(tag, 'type').toLowerCase()];
      if (!name || type === 'checkbox') continue;
      fields.set(name, type === 'password' ? SIGN_IN.password : ['text', 'email', ''].includes(type) ? SIGN_IN.user : attr(tag, 'value'));
    }
    url = new URL(attr(form.match(/<form\b[^>]*>/i)[0], 'action') || url, url).href;
    post = fields.toString();
  }
  throw new Error(`The sign-in page at ${withoutTokens(first)} led in circles.`);
}

async function enrol(link) {
  m.server = new URL(link.discovery).origin;
  if (!/^https:/.test(link.discovery)) sim.say('A real PC needs an https:// server address', { ok: false, detail: m.server });
  const probe = await ask(link.discovery);
  if (probe.status !== 200) throw new Error(`The discovery address ${link.discovery} answered ${probe.status}.`);
  const ms = 'http://schemas.microsoft.com/windows/management/2012/01/enrollment';
  const found = await soap('Discovery', link.discovery, `${ms}/IDiscoveryService/Discover`, `<Discover xmlns="${ms}"><request xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><EmailAddress>${x(link.user || 'user@local')}</EmailAddress><RequestVersion>5.0</RequestVersion><DeviceType>CIMClient_Windows</DeviceType><ApplicationVersion>${pc.os}</ApplicationVersion><OSEdition>${pc.edition}</OSEdition><AuthPolicies><AuthPolicy>OnPremise</AuthPolicy><AuthPolicy>Federated</AuthPolicy></AuthPolicies></request></Discover>`);
  const result = found.find('DiscoverResult')[0];
  const [policy, service, auth] = ['EnrollmentPolicyServiceUrl', 'EnrollmentServiceUrl', 'AuthenticationServiceUrl'].map((n) => result?.text(n) || '');
  if (!service) throw new Error('The discovery answer has no EnrollmentServiceUrl.');
  let token = link.token;
  if (result.text('AuthPolicy') === 'Federated' && auth) token = await signIn(auth, link);
  sim.say('Found the server and signed in', { ok: true, detail: m.server });

  const security = `<wsse:Security s:mustUnderstand="1" xmlns:wsse="${WSS}"><wsse:BinarySecurityToken ValueType="http://schemas.microsoft.com/5.0.0.0/ConfigurationManager/Enrollment/DeviceEnrollmentUserToken" EncodingType="${WSS}#base64binary">${Buffer.from(token).toString('base64')}</wsse:BinarySecurityToken></wsse:Security>`;
  let bits = 2048;
  if (policy) {
    const xcep = 'http://schemas.microsoft.com/windows/pki/2009/01/enrollmentpolicy';
    const answer = await soap('Policy', policy, `${xcep}/IPolicy/GetPolicies`, `<GetPolicies xmlns="${xcep}"><client><lastUpdate>0001-01-01T00:00:00</lastUpdate><preferredLanguage></preferredLanguage></client><requestFilter></requestFilter></GetPolicies>`, security);
    bits = Number(answer.find('minimalKeyLength')[0]?.own) || bits;
  }
  const key = newKey(Math.min(Math.max(bits, 2048), 4096));
  const csr = makeRequest({ subject: { cn: pc.id }, key }).toString('base64');
  const context = { UXInitiated: 'true', HWDevID: pc.hardware, Locale: 'en-US', TargetedUserLoggedIn: 'true', OSEdition: pc.edition, DeviceName: pc.name, MAC: pc.mac, DeviceID: pc.id, EnrollmentType: 'Full', DeviceType: 'CIMClient_Windows', OSVersion: pc.os, ApplicationVersion: pc.os, NotInOobe: 'false', RequestVersion: '5.0' };
  const trust = 'http://docs.oasis-open.org/ws-sx/ws-trust/200512';
  const answer = await soap('Enrollment', service, 'http://schemas.microsoft.com/windows/pki/2009/01/enrollment/RST/wstep', `<wst:RequestSecurityToken xmlns:wst="${trust}"><wst:TokenType>http://schemas.microsoft.com/5.0.0.0/ConfigurationManager/Enrollment/DeviceEnrollmentToken</wst:TokenType><wst:RequestType>${trust}/Issue</wst:RequestType><wsse:BinarySecurityToken xmlns:wsse="${WSS}" ValueType="http://schemas.microsoft.com/windows/pki/2009/01/enrollment#PKCS10" EncodingType="${WSS}#base64binary">${csr}</wsse:BinarySecurityToken><ac:AdditionalContext xmlns:ac="http://schemas.xmlsoap.org/ws/2006/12/authorization">${Object.entries(context).map(([k, v]) => `<ac:ContextItem Name="${k}"><ac:Value>${x(v)}</ac:Value></ac:ContextItem>`).join('')}</ac:AdditionalContext></wst:RequestSecurityToken>`, security);
  provision(parseXml(Buffer.from(answer.find('BinarySecurityToken')[0]?.own.replace(/\s+/g, '') || '', 'base64').toString('utf8')), key);
}

/** Applies the provisioning document: certificates, and where and as whom to check in. */
function provision(doc, key) {
  const typed = (node, ...path) => path.reduce((n, type) => n?.all('characteristic').find((c) => c.attrs.type?.toLowerCase() === type.toLowerCase()), node);
  const parm = (node, name) => node?.all('parm').find((p) => p.attrs.name === name)?.attrs.value || '';
  const root = doc.get('wap-provisioningdoc');
  const certs = (store) => (store?.all('characteristic') || []).map((c) => parm(c, 'EncodedCertificate').replace(/\s+/g, '')).filter(Boolean).map((b) => pem('CERTIFICATE', Buffer.from(b, 'base64')));
  const store = typed(root, 'CertificateStore');
  const own = [...certs(typed(store, 'My', 'User')), ...certs(typed(store, 'My', 'System'))].find((c) => new crypto.X509Certificate(c).checkPrivateKey(key));
  if (!own) throw new Error('The provisioning document has no certificate for the key of this PC.');
  const app = root.all('characteristic').find((c) => c.attrs.type === 'APPLICATION' && parm(c, 'APPID').toLowerCase() === 'w7');
  const address = parm(app, 'ADDR');
  if (!address) throw new Error('The provisioning document has no management address (APPLICATION w7, ADDR).');
  const thumb = /Thumbprint=([0-9A-F]+)/i.exec(parm(app, 'SSLCLIENTCERTSEARCHCRITERIA'))?.[1];
  const print = crypto.createHash('sha1').update(new crypto.X509Certificate(own).raw).digest('hex').toUpperCase();
  if (thumb && thumb.toUpperCase() !== print) sim.say('A real PC would not find its certificate', { ok: false, detail: `the provisioning document asks for ${thumb}, and the certificate is ${print}` });
  m.enrolment = { address, provider: parm(app, 'PROVIDER-ID') || 'MDM', identity: { cert: own, key: keyPem(key) }, thumb: print, trust: certs(typed(store, 'Root', 'System')), at: now(), user: m.link?.user || '' };
  m.link = null;
  m.nodes = {};
  sim.save();
  facts();
  sim.check('enrolled', 'ok', `Enrolled with ${m.enrolment.provider}. It checks in at ${address}.`);
  sim.say('Enrolled, and got a certificate', { ok: true, detail: new crypto.X509Certificate(own).issuer.replace(/\n/g, ', ') });
}

function unenrol(why) {
  stopAgent();
  Object.assign(m, { enrolment: null, nodes: {}, apps: {}, reports: [], agent: null });
  sim.forget();
  facts();
  sim.check('enrolled', 'wait', `${why} Give this PC a new enrolment link to enrol again.`);
  sim.check('settings', 'wait', 'The PC is no longer managed, so its settings are gone.');
  sim.check('agent', 'wait', 'The server has not installed its agent on this PC.');
  sim.say('Left the MDM server', { detail: why });
}

// ---- the settings tree --------------------------------------------------------------------

const short = (uri) => uri.replace(/^\.\/(Device\/|User\/)?(Vendor\/MSFT\/)?/, '').replace(/^Policy\/Config\//, '');
/** ./Vendor/MSFT and ./Device/Vendor/MSFT are the same place. */
const place = (uri) => decodeURIComponent(uri.replace(/\?.*$/, '')).replace(/^\.\/Vendor\//, './Device/Vendor/').replace(/\/+$/, '');

/** What this PC says about itself, by address. */
function builtIn() {
  const e = m.enrolment || {};
  const [major, minor, build] = pc.os.split('.');
  const status = './Device/Vendor/MSFT/DeviceStatus';
  const ms = './DevDetail/Ext/Microsoft';
  const health = './Device/Vendor/MSFT/Defender/Health';
  const client = `./Device/Vendor/MSFT/DMClient/Provider/${e.provider}`;
  const day = new Date().toISOString().slice(0, 10);
  return {
    './DevInfo/DevId': pc.id, './DevInfo/Man': 'Quay', './DevInfo/Mod': 'Simulated PC', './DevInfo/DmV': '1.3', './DevInfo/Lang': 'en-US',
    './DevDetail/SwV': pc.os, './DevDetail/FwV': 'QUAY-1.0', './DevDetail/HwV': 'QUAY-1.0', './DevDetail/OEM': 'Quay', './DevDetail/DevTyp': 'Simulated PC', './DevDetail/LrgObj': 'false',
    [`${ms}/DeviceName`]: m.nodes[RENAME]?.data || pc.name, [`${ms}/DNSComputerName`]: m.nodes[RENAME]?.data || pc.name, [`${ms}/OSPlatform`]: 'Windows 11 Pro', [`${ms}/SMBIOSSerialNumber`]: pc.serial, [`${ms}/SMBIOSVersion`]: '3.4', [`${ms}/SystemSKU`]: 'QUAY-PC', [`${ms}/ProcessorArchitecture`]: '9', [`${ms}/ProcessorType`]: '8664', [`${ms}/TotalRAM`]: '16384', [`${ms}/FreeStorage`]: '204800', [`${ms}/TotalStorage`]: '512000', [`${ms}/Resolution`]: '1920x1080', [`${ms}/LocalTime`]: new Date().toISOString(), [`${ms}/MobileID`]: '',
    './DevDetail/Ext/WLANMACAddress': pc.mac.replace(/-/g, ''), './DevDetail/Ext/WlanIPv4Address': '192.0.2.10', './DevDetail/Ext/WlanIPv6Address': '2001:db8::10', './DevDetail/Ext/WlanSubnetMask': '255.255.255.0', './DevDetail/Ext/WlanDnsSuffix': 'quay.invalid',
    [`${status}/OS/Edition`]: pc.edition, [`${status}/OS/Mode`]: '0', [`${status}/DomainName`]: '', [`${status}/SecureBootState`]: '1', [`${status}/Compliance/EncryptionCompliance`]: '1', [`${status}/UAC/Status`]: '0', [`${status}/TPM/SpecificationVersion`]: '2.0', [`${status}/TPM/ManufacturerIdTxt`]: 'QUAY', [`${status}/TPM/ManufacturerId`]: '1364541785', [`${status}/TPM/ManufacturerVersion`]: '1.0',
    [`${status}/Antivirus/Status`]: '0', [`${status}/Antivirus/SignatureStatus`]: '1', [`${status}/Antispyware/Status`]: '0', [`${status}/Antispyware/SignatureStatus`]: '1', [`${status}/Firewall/Status`]: '0', [`${status}/DeviceGuard/VirtualizationBasedSecurityStatus`]: '0', [`${status}/DeviceGuard/VirtualizationBasedSecurityHwReq`]: '0', [`${status}/DeviceGuard/LsaCfgCredGuardStatus`]: '0', [`${status}/DeviceGuard/HypervisorEnforcedCodeIntegrityStatus`]: '0', [`${status}/DeviceGuard/SystemGuardStatus`]: '0', [`${status}/DMA/BootDMAProtectionStatus`]: '1', [`${status}/Battery/Status`]: '1', [`${status}/Battery/EstimatedChargeRemaining`]: '82', [`${status}/Battery/EstimatedRuntime`]: '14400',
    [`${status}/NetworkIdentifiers/${pc.mac}/IPAddressV4`]: '192.0.2.10', [`${status}/NetworkIdentifiers/${pc.mac}/IsConnected`]: 'true', [`${status}/NetworkIdentifiers/${pc.mac}/Type`]: '2',
    './Device/Vendor/MSFT/BitLocker/Status/DeviceEncryptionStatus': '0', './Device/Vendor/MSFT/Update/LastSuccessfulScanTime': `${day} 08:00:00Z`,
    [`${health}/ProductStatus`]: '524288', [`${health}/ComputerState`]: '0', [`${health}/DefenderEnabled`]: 'true', [`${health}/RtpEnabled`]: 'true', [`${health}/NisEnabled`]: 'true', [`${health}/TamperProtectionEnabled`]: 'true', [`${health}/IsVirtualMachine`]: 'true', [`${health}/QuickScanOverdue`]: 'false', [`${health}/FullScanOverdue`]: 'false', [`${health}/FullScanRequired`]: 'false', [`${health}/RebootRequired`]: 'false', [`${health}/SignatureOutOfDate`]: 'false', [`${health}/EngineVersion`]: '1.1.25010.1', [`${health}/SignatureVersion`]: '1.425.1.0', [`${health}/DefenderVersion`]: '4.18.25010.11', [`${health}/QuickScanTime`]: `${day}T06:00:00Z`, [`${health}/FullScanTime`]: `${day}T05:00:00Z`,
    [`${client}/UPN`]: e.user || '', [`${client}/EnrollmentType`]: 'Full', [`${client}/EntDMID`]: '', [`${client}/AADDeviceID`]: '', [`${client}/ConfigLock/SecureCore`]: 'false', './Device/Vendor/MSFT/DMClient/HWDevID': pc.hardware,
    './Device/Vendor/MSFT/CertificateStore/MY/WSTEP/CertThumprint': e.thumb || '', './Device/Vendor/MSFT/CertificateStore/MY/WSTEP/Renew/Status': '0',
    './Device/Vendor/MSFT/WindowsLicensing/Edition': pc.edition, './Device/Vendor/MSFT/Policy/DeviceLock/Major': major, './Device/Vendor/MSFT/Policy/DeviceLock/Minor': `${minor}.${build}`,
  };
}

const MSI = /\/EnterpriseDesktopAppManagement\/MSI\/([^/]+)(?:\/(\w+))?$/i;
const APPX = /\/EnterpriseModernAppManagement\/AppInstallation\/([^/]+)(?:\/(\w+))?$/i;

/** The value at an address, or undefined when this PC has nothing there. */
function read(uri) {
  const at = place(uri);
  const app = MSI.exec(at);
  if (app) {
    const had = m.apps[app[1].toUpperCase()];
    return had && { Status: String(had.status), Version: had.version, Name: had.name, LastError: String(had.error || 0), ProductCode: app[1] }[app[2] || 'Status'];
  }
  // A policy is read back under Result, and the server may also ask Config.
  const node = m.nodes[at] || m.nodes[at.replace('/Policy/Result/', '/Policy/Config/')];
  return node ? node.data : builtIn()[at];
}
/** Every value below an address, for a Get of a branch with ?list=StructData. */
function below(uri) {
  const at = `${place(uri)}/`;
  if (/\/EnterpriseModernAppManagement\/AppManagement\/$/.test(at)) {
    // Every Windows has apps of its own, so the list is never empty.
    const own = [['Microsoft.WindowsCalculator', '11.2502.2.0'], ['Microsoft.WindowsNotepad', '11.2501.31.0']].map(([name, version]) => ({ name, version, appx: `${name}_8wekyb3d8bbwe` }));
    return [...own, ...Object.values(m.apps).filter((a) => a.appx)].flatMap((a) => Object.entries({ Name: a.name, Version: a.version, Publisher: 'Simulated', Architecture: '9', PackageStatus: '0' }).map(([k, v]) => [`${at}nonStore/${a.appx}/${a.name}_${a.version}_x64/${k}`, v]));
  }
  return Object.entries({ ...builtIn(), ...Object.fromEntries(Object.entries(m.nodes).map(([k, n]) => [k, n.data])) }).filter(([k]) => k.startsWith(at));
}

function shown(uri, data, format) {
  // Settings that carry their own XML, such as a Wi-Fi profile or a job, are shown by their parts.
  if (/^\s*</.test(data)) {
    try {
      const flat = (n) => (n.kids.length ? n.kids.reduce((o, k) => { let key = k.name; for (let i = 2; key in o; i += 1) key = `${k.name} ${i}`; return { ...o, [key]: flat(k) }; }, {}) : n.own.trim());
      return forDisplay(flat(parseXml(data)));
    } catch { /* not XML after all */ }
  }
  const leaf = uri.split('/').pop();
  return forDisplay({ [leaf]: format === 'b64' ? `(${Buffer.from(data, 'base64').length} bytes)` : data });
}

function write(uri, data, format) {
  const at = place(uri);
  m.nodes[at] = { data, format };
  const parts = short(at).split('/');
  sim.receive({ id: `node:${at}`, name: parts.slice(-2).join(' › '), type: at.includes('/Policy/Config/') ? 'Policy' : `Setting (${parts[0]})`, settings: shown(at, data, format) });
  latest();
  if (at === RENAME) facts();
}

// ---- apps ---------------------------------------------------------------------------------

/** Downloads a package as Windows does: from the address in the job, with the hash it must have. */
async function download(url, hash) {
  const sum = crypto.createHash('sha256');
  let size = 0;
  const answer = await ask(url, { timeout: 60000, sink: (part) => { sum.update(part); size += part.length; } });
  if (answer.status !== 200) throw new Error(`the download answered ${answer.status}`);
  const got = sum.digest('hex');
  if (hash && got !== hash.toLowerCase()) throw new Error(`its SHA-256 is ${got}, and the server said ${hash}`);
  // The name a server gives the file says more than an address made of an ID.
  const given = /filename\*?=(?:UTF-8'')?"?([^";]+)/i.exec(answer.headers['content-disposition'] || '')?.[1];
  return { size, name: given ? decodeURIComponent(given) : '' };
}

async function installMsi(uri, xml) {
  const id = MSI.exec(place(uri))[1].toUpperCase();
  const job = parseXml(xml);
  const [url, hash, line] = [job.find('ContentURL')[0]?.own.trim(), job.find('FileHash')[0]?.own.trim(), job.find('CommandLine')[0]?.own.trim() || ''];
  const version = job.find('Product')[0]?.attrs.Version || '1.0.0';
  // The properties on the command line: NAME="value" or NAME=value.
  const props = Object.fromEntries([...line.matchAll(/([A-Z_][A-Z0-9_]*)=(?:"([^"]*)"|(\S+))/g)].map(([, k, a, b]) => [k, a ?? b]));
  const isAgent = Boolean(props.SERVER && props.TOKEN && props.DEVICEID);
  let name = isAgent ? 'MDM agent' : decodeURIComponent(url?.split('?')[0].split('/').pop() || id);
  m.apps[id] = { name, version, status: 20 };
  try {
    const got = await download(url, hash);
    if (!isAgent && got.name) name = got.name;
    m.apps[id] = { name, version, status: 70 };
    sim.receive({ id: `app:${id}`, name, type: 'App (MSI)', settings: forDisplay({ version, size: `${Math.ceil(got.size / 1024)} KB`, ...(Object.keys(props).length ? { properties: props } : {}) }) });
    sim.say(`Installed ${name}`, { ok: true, detail: `version ${version}, and the hash was right` });
    m.reports.push({ source: uri, type: 'Reversed-Domain-Name:com.microsoft.mdm.win32csp_install', data: '0' });
    if (isAgent) {
      m.agent = { server: props.SERVER, device: props.DEVICEID, token: props.TOKEN, transport: (props.TRANSPORT || 'longpoll').toLowerCase(), broker: props.BROKER || '', cmd: props.CMDTOPIC || '', status: props.STATUSTOPIC || '', user: props.USERNAME || props.DEVICEID, version: `go-${/(\d+\.\d+\.\d+)/.exec(got.name)?.[1] || version}` };
      startAgent();
    }
  } catch (err) {
    m.apps[id] = { name, version, status: 60, error: 1603 };
    sim.say(`Could not install ${name}`, { ok: false, detail: err.message });
    m.reports.push({ source: uri, type: 'Reversed-Domain-Name:com.microsoft.mdm.win32csp_install', data: '1603' });
  }
  latest();
  sim.save();
}

async function installAppx(uri, xml) {
  const family = APPX.exec(place(uri))[1];
  const url = parseXml(xml).find('Application')[0]?.attrs.PackageUri;
  const report = (data) => m.reports.push({ source: uri, type: 'Reversed-Domain-Name:com.microsoft.mdm.EnterpriseHostedAppInstall.result', data });
  try {
    await download(url, '');
    m.apps[family] = { name: family.split('_')[0], version: '1.0.0.0', appx: family };
    sim.receive({ id: `app:${family}`, name: family.split('_')[0], type: 'App (MSIX)', settings: { packageFamilyName: family } });
    sim.say(`Installed ${family}`, { ok: true });
    report('0');
  } catch (err) {
    sim.say(`Could not install ${family}`, { ok: false, detail: err.message });
    report('-2147009281');
  }
  latest();
  sim.save();
}

// ---- management sessions (OMA-DM) ---------------------------------------------------------

let after = []; // work that starts once the session is over, as Windows does with installs

/** Carries out one command. Returns its status, and results for a Get. */
function carryOut(verb, uri, data, format) {
  const at = place(uri);
  if (verb === 'Get') {
    if (/[?&]list=StructData/i.test(uri)) {
      const items = below(uri);
      return items.length ? { status: 200, results: items } : { status: 404 };
    }
    const value = read(uri);
    return value === undefined ? { status: 404 } : { status: 200, results: [[uri, value]] };
  }
  if (verb === 'Exec') {
    if (/\/DMClient\/.*\/Unenroll$/i.test(at)) { after.push(() => unenrol('The server told this PC to leave.')); return { status: 200, said: 'Unenroll' }; }
    if (/\/RemoteWipe\/doWipe/i.test(at)) { after.push(() => unenrol('The server wiped this PC.')); return { status: 200, said: 'Wipe' }; }
    if (MSI.test(at)) { after.push(() => installMsi(uri, data)); return { status: 202, said: 'Install (MSI)' }; }
    if (APPX.test(at)) { after.push(() => installAppx(uri, data)); return { status: 202, said: 'Install (MSIX)' }; }
    if (/\/Reboot\/RebootNow$/i.test(at)) return { status: 200, said: 'Restart' };
    if (/\/(Defender|Update|RemoteLock|RemoteFind|DiagnosticLog|LAPS|WindowsLicensing|TenantLockdown)\//i.test(at)) return { status: 200, said: short(at) };
    return { status: 405 };
  }
  if (verb === 'Delete') {
    const app = MSI.exec(at) || APPX.exec(at) || /\/AppManagement\/[^/]+\/([^/]+)/i.exec(at);
    const id = app && [app[1], app[1].toUpperCase()].find((k) => m.apps[k]);
    const had = id || m.nodes[at] || Object.keys(m.nodes).some((k) => k.startsWith(`${at}/`));
    if (!had) return { status: 404 };
    if (id) { delete m.apps[id]; sim.forget(`app:${id}`); }
    for (const k of Object.keys(m.nodes)) if (k === at || k.startsWith(`${at}/`)) { delete m.nodes[k]; sim.forget(`node:${k}`); }
    latest();
    return { status: 200, said: `Removed ${short(at)}` };
  }
  // The node of an app is only a place to put the job in; nothing is shown for it.
  if (MSI.test(at) || APPX.test(at)) return { status: 200 };
  if (verb === 'Add' && m.nodes[at]) return { status: 418 };
  if (data === undefined) return { status: 200 };
  write(uri, data, format);
  return { status: 200, said: short(at) };
}

const VERBS = new Set(['Add', 'Replace', 'Get', 'Exec', 'Delete', 'Atomic', 'Sequence']);
const statusXml = (id, msg, ref, cmd, code) => `<Status><CmdID>${id}</CmdID><MsgRef>${msg}</MsgRef><CmdRef>${ref}</CmdRef><Cmd>${cmd}</Cmd><Data>${code}</Data></Status>`;

/** One session: this PC says who it is, then answers commands until the server has no more. */
async function session(reason) {
  const e = m.enrolment;
  m.sessions = (m.sessions || 0) + 1;
  const sid = m.sessions.toString(16).toUpperCase();
  const reports = m.reports.splice(0);
  let id = 0;
  const next = () => { id += 1; return id; };
  const info = builtIn();
  let body = `<Alert><CmdID>${next()}</CmdID><Data>1201</Data></Alert><Alert><CmdID>${next()}</CmdID><Data>1224</Data><Item><Meta><Type xmlns="syncml:metinf">com.microsoft/MDM/LoginStatus</Type></Meta><Data>user</Data></Item></Alert>`
    + reports.map((r) => `<Alert><CmdID>${next()}</CmdID><Data>1226</Data><Item><Source><LocURI>${x(r.source)}</LocURI></Source><Meta><Type xmlns="syncml:metinf">${r.type}</Type><Format xmlns="syncml:metinf">int</Format></Meta><Data>${r.data}</Data></Item></Alert>`).join('')
    + `<Replace><CmdID>${next()}</CmdID>${['DevId', 'Man', 'Mod', 'DmV', 'Lang'].map((k) => `<Item><Source><LocURI>./DevInfo/${k}</LocURI></Source><Data>${x(info[`./DevInfo/${k}`])}</Data></Item>`).join('')}</Replace>`;
  let done = 0;
  for (let msg = 1; msg <= 100; msg += 1) {
    const message = `<?xml version="1.0" encoding="UTF-8"?><SyncML xmlns="SYNCML:SYNCML1.2"><SyncHdr><VerDTD>1.2</VerDTD><VerProto>DM/1.2</VerProto><SessionID>${sid}</SessionID><MsgID>${msg}</MsgID><Target><LocURI>${x(e.address)}</LocURI></Target><Source><LocURI>${pc.id}</LocURI></Source><Meta><MaxMsgSize xmlns="syncml:metinf">524288</MaxMsgSize></Meta></SyncHdr><SyncBody>${body}<Final/></SyncBody></SyncML>`;
    let answer;
    try {
      answer = await ask(e.address, { method: 'POST', signed: true, headers: { 'content-type': 'application/vnd.syncml.dm+xml; charset=utf-8', 'user-agent': 'MSFT OMA DM Client/1.2.0.1' }, body: message });
    } catch (err) {
      m.reports.unshift(...reports);
      throw err;
    }
    if (answer.status !== 200) throw new Error(`The management address answered ${answer.status}.`);
    const doc = parseXml(answer.body.toString('utf8')).get('SyncML');
    const [hdr, sync] = [doc?.get('SyncHdr'), doc?.get('SyncBody')];
    if (!sync) throw new Error('The management address did not answer in SyncML.');
    const own = sync.all('Status').find((s) => s.text('CmdRef') === '0');
    const code = Number(own?.text('Data') || 200);
    if (code >= 400) throw new Error(`The server refused this PC with ${code}. ${own.text('Item', 'Data')}${code === 401 && !CERT_HEADER && /^http:/.test(inside(e.address)) ? ' Over plain http the certificate reaches the server only in a header: name it under Options.' : ''}`.trim());
    good(reason);

    id = 0;
    const ref = hdr.text('MsgID') || String(msg);
    const out = [statusXml(next(), ref, '0', 'SyncHdr', 200)];
    let commands = 0;
    const run = (cmd) => {
      const items = cmd.all('Item');
      const cmdId = cmd.text('CmdID');
      if (cmd.name === 'Atomic' || cmd.name === 'Sequence') {
        out.push(statusXml(next(), ref, cmdId, cmd.name, 200));
        for (const k of cmd.kids) if (VERBS.has(k.name)) run(k);
        return;
      }
      commands += 1;
      const results = [];
      let status = 200;
      for (const item of items) {
        const uri = item.text('Target', 'LocURI');
        const data = item.get('Data');
        let r;
        try { r = carryOut(cmd.name, uri, data && (data.kids.length ? data.kids.map(rebuild).join('') : data.own), item.text('Meta', 'Format')); } catch (err) { r = { status: 500 }; sim.say(`Could not carry out ${cmd.name} ${short(uri)}`, { ok: false, detail: err.message }); }
        status = r.status;
        if (r.results) results.push(...r.results);
        if (r.said) sim.say(cmd.name === 'Exec' ? `Told to: ${r.said}` : cmd.name === 'Delete' ? r.said : `Set ${r.said}`, { ok: true });
        else if (status >= 400 && cmd.name !== 'Get') sim.say(`${cmd.name} ${short(uri)} answered ${status}`, { ok: false, detail: status === 418 ? 'it is there already' : status === 404 ? 'there is nothing at that address' : 'this PC cannot do that' });
      }
      out.push(statusXml(next(), ref, cmdId, cmd.name, status));
      if (results.length) out.push(`<Results><CmdID>${next()}</CmdID><MsgRef>${ref}</MsgRef><CmdRef>${cmdId}</CmdRef>${results.map(([uri, value]) => `<Item><Source><LocURI>${x(uri)}</LocURI></Source><Meta><Format xmlns="syncml:metinf">chr</Format></Meta><Data>${x(value)}</Data></Item>`).join('')}</Results>`);
    };
    for (const cmd of sync.kids) if (VERBS.has(cmd.name)) run(cmd);
    done += commands;
    sim.save();
    if (!commands) break;
    body = out.join('');
  }
  if (done) sim.say(`Checked in and answered ${done} command${done === 1 ? '' : 's'}`, { ok: true, detail: reason });
  const work = after;
  after = [];
  for (const w of work) await w();
  return done;
}
/** Data may hold XML that was not escaped; it goes to the setting as text. */
const rebuild = (n) => `<${n.name}${Object.entries(n.attrs).map(([k, v]) => ` ${k}="${x(v)}"`).join('')}>${n.kids.length ? n.kids.map(rebuild).join('') : x(n.own)}</${n.name}>`;

let busy = null;
let again = '';
/** One session at a time; asking during one means another right after it. */
function sync(reason) {
  if (busy) { again = reason; return busy; }
  busy = (async () => {
    let n = 0;
    for (let why = reason; why && m.enrolment;) {
      again = '';
      n += await session(why);
      // The results of installs are reported at once, as Windows does.
      why = again || (m.enrolment && m.reports.length ? 'the result of an install' : '');
    }
    return n;
  })().catch((err) => {
    sim.check('answers', 'bad', err.message);
    sim.say('Could not check in', { ok: false, detail: err.message });
    return -1;
  }).finally(() => { busy = null; });
  return busy;
}

// ---- the MDM agent ------------------------------------------------------------------------

let agentRun = 0; // changes when the agent stops, so an older loop ends
let broker = null;
function stopAgent() {
  agentRun += 1;
  clearTimeout(later);
  later = null;
  broker?.end();
  broker = null;
}

const SECRET_ARG = /pass|secret|token/i;
async function doJob(job) {
  if ((job.kind || 'DOWNLOAD') === 'DOWNLOAD') {
    const { size } = await download(job.downloadUrl, job.sha256);
    const purpose = { WALLPAPER: 'Wallpaper', LOCKSCREEN: 'Lock screen' }[job.purpose] || 'File';
    sim.receive({ id: `file:${job.targetPath}`, name: job.targetPath.split(/[\\/]/).pop(), type: purpose, settings: { path: job.targetPath, size: `${Math.ceil(size / 1024)} KB`, hash: 'it matches' } });
    sim.say(`Received ${purpose.toLowerCase()} ${job.targetPath.split(/[\\/]/).pop()}`, { ok: true });
    latest();
    return '';
  }
  const args = Object.fromEntries(Object.entries(job.args || {}).map(([k, v]) => [k, SECRET_ARG.test(k) && v ? '••••••' : v]));
  sim.receive({ id: `action:${job.action}`, name: job.action, type: 'Agent action', settings: forDisplay(args) });
  sim.say(`Agent carried out ${job.action}`, { ok: true });
  latest();
  if (job.action === 'UNMANAGE' && job.args?.removeAgent) setTimeout(() => { stopAgent(); m.agent = null; sim.save(); sim.check('agent', 'wait', 'The server removed its agent from this PC.'); }, 1000);
  if (job.action === 'COLLECT_LOGS' && job.args?.collectionId) {
    const sources = Array.isArray(job.args.sources) ? job.args.sources : ['agent'];
    const entries = sim.log.slice(0, 50).map((l) => ({ source: 'agent', time: l.at, level: l.ok === false ? 'Error' : 'Information', message: `${l.what}${l.detail ? `: ${l.detail}` : ''}` }));
    await agentCall('logs', 'POST', { collectionId: job.args.collectionId, entries, sources: Object.fromEntries(sources.map((s) => [s, { count: s === 'agent' ? entries.length : 0 }])) });
    return `uploaded ${entries.length} log entries`;
  }
  return 'Carried out by the Quay simulator';
}

async function agentCall(path, method, body) {
  const a = m.agent;
  const answer = await ask(`${a.server.replace(/\/+$/, '')}/api/v1/push/agent/${path}`, { method, timeout: 45000, headers: { 'x-device-id': a.device, 'x-agent-token': a.token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  if (answer.status >= 400) throw new Error(`the server answered ${answer.status} to the agent: ${answer.body.toString('utf8').slice(0, 160)}`);
  return answer.body.length ? JSON.parse(answer.body) : {};
}
let later = null; // one report waiting for the server's pace
/** Sends a report, does the jobs that come back, and reports those, until none are left. */
async function report(extra, using) {
  let payload = extra;
  for (let round = 0; round < 20 && m.agent; round += 1) {
    const got = await agentCall('report', 'POST', { agentVersion: m.agent.version, transport: { configured: m.agent.transport, ...using }, ...payload });
    if (got.sync) sync('the agent was told to');
    else if (got.retryAfterSeconds && !later) later = setTimeout(() => { later = null; if (m.agent) report({}, using).catch(() => {}); }, Math.min(got.retryAfterSeconds, 300) * 1000);
    if (!got.jobs?.length) return;
    payload = { jobResults: await jobs(got.jobs) };
  }
}
async function jobs(list) {
  const results = [];
  for (const job of list) {
    try {
      const output = await doJob(job);
      results.push({ commandId: job.commandId, status: 'DONE', ...(output ? { output } : {}) });
    } catch (err) {
      sim.say('The agent could not do a job', { ok: false, detail: err.message });
      results.push({ commandId: job.commandId, status: 'FAILED', error: err.message });
    }
  }
  return results;
}
const inventory = () => ({
  system: { hostname: m.nodes[RENAME]?.data || pc.name, ProductName: 'Windows 11 Pro', DisplayVersion: '24H2', CurrentBuild: '26100', EditionID: 'Professional', bios: { SystemManufacturer: 'Quay', SystemProductName: 'Simulated PC', BIOSVersion: 'QUAY-1.0' }, cpu: { name: 'Simulated CPU', logicalProcessors: 8 }, memory: { totalMb: 16384, availableMb: 9000 }, disks: [{ drive: 'C:', totalMb: 512000, freeMb: 204800 }], signedInUsers: [`${pc.name}\\${pc.user}`], timeZone: 'Arab Standard Time' },
  apps: Object.values(m.apps).map((a) => ({ name: a.name, version: a.version, publisher: 'Simulated' })),
});

/** Connects to the broker and reports each time a message on the command topic wakes it. */
function overMqtt(run) {
  const a = m.agent;
  const url = BROKER_URL || a.broker;
  return new Promise((resolve, reject) => {
    if (!url || !a.cmd) { reject(new Error('the server gave the agent no broker address or topic')); return; }
    if (/^(mqtt|tcp):/.test(a.broker)) sim.say('The real agent refuses this broker', { ok: false, detail: `${a.broker} is not encrypted: it needs mqtts://` });
    const using = { active: 'mqtt' };
    let client;
    try {
      client = mqtt(url, {
        username: a.user, password: a.token, clientId: `mdm-agent-${a.device}`.slice(0, 60), tlsOptions: { rejectUnauthorized: false },
        will: a.status ? { topic: a.status, payload: JSON.stringify({ state: 'offline' }), qos: 1, retain: true } : undefined,
        on: {
          up: () => {
            client.subscribe(a.cmd, 1).then(() => {
              if (a.status) client.publish(a.status, JSON.stringify({ state: 'online', version: a.version, ts: now() }), { qos: 1, retain: true }).catch(() => {});
              sim.check('agent', 'ok', `Connected over MQTT to ${withoutTokens(url.replace(/^mqtts?:/, 'https:')).replace(/^https/, 'mqtt')}, waiting on ${a.cmd}.`);
              sim.say('The agent connected to the broker', { ok: true, detail: a.cmd });
              return report(inventory(), using);
            }).catch((err) => { client.end(); reject(err); });
          },
          message: ({ topic, payload }) => {
            sim.say('A message woke the agent', { ok: true, detail: `${topic}: ${payload.toString('utf8').slice(0, 120)}` });
            report({}, using).catch((err) => m.enrolment && sim.say('The agent could not report', { ok: false, detail: err.message }));
          },
          down: (why) => (run === agentRun ? reject(new Error(why)) : resolve()),
        },
      });
    } catch (err) { reject(err); return; }
    broker = client;
  });
}

async function startAgent() {
  stopAgent();
  const run = agentRun;
  let wait = 5000;
  let tryBroker = 0; // when to try the broker again
  let first = true;
  let brokerError = '';
  while (run === agentRun && m.agent) {
    try {
      if (m.agent.transport === 'mqtt' && Date.now() >= tryBroker) {
        try { await overMqtt(run); } catch (err) {
          brokerError = err.message;
          sim.say('The agent lost the broker, and asks the server directly', { ok: false, detail: err.message });
          tryBroker = Date.now() + wait;
          wait = Math.min(wait * 2, 300000);
        }
        if (run !== agentRun) return;
      }
      const using = { active: 'longpoll', ...(brokerError ? { error: brokerError.slice(0, 400) } : {}) };
      if (first) { await report(inventory(), using); first = false; }
      sim.check('agent', brokerError ? 'bad' : 'ok', brokerError ? `The agent asks the server directly, because the broker does not work: ${brokerError}.` : 'Connected, asking the server for work (long-polling).');
      const got = await agentCall('poll', 'GET');
      if (got.sync) sync('the agent was told to');
      if (got.jobs?.length) await report({ jobResults: await jobs(got.jobs) }, using);
      await sleep(2000);
    } catch (err) {
      if (!m.enrolment || run !== agentRun) return; // its token ended with the enrolment
      sim.check('agent', 'bad', `The agent cannot reach the server: ${err.message}.`);
      sim.say('The agent could not reach the server', { ok: false, detail: err.message });
      await sleep(10000);
    }
  }
}

// ---- running ------------------------------------------------------------------------------

let wake = () => {};
sim.actions.link = async (body) => {
  try {
    m.link = readLink(Buffer.from(body, 'base64').toString('utf8'));
  } catch (err) {
    return { problem: err.message };
  }
  if (m.enrolment) unenrol('It got a new enrolment link.');
  sim.save();
  sim.check('enrolled', 'wait', 'Enrolling with the new link.');
  wake();
  return { text: 'The PC took the link and is enrolling.' };
};
sim.actions.checkin = async () => {
  if (!m.enrolment) { wake(); return 'The PC is not enrolled yet. Give it an enrolment link first.'; }
  const n = await sync('someone pressed Sync');
  return n > 0 ? `The PC checked in and carried out ${n} command${n === 1 ? '' : 's'}.` : n < 0 ? 'The PC could not check in. See why above.' : 'The PC checked in. There were no commands waiting.';
};
sim.actions.erase = () => {
  unenrol('Someone reset this PC.');
  return 'Reset the PC. It keeps its device ID.';
};

listen(sim);
if (!m.link && !m.enrolment && ENROLL_LINK && m.usedLink !== ENROLL_LINK) {
  try { m.link = readLink(ENROLL_LINK); m.usedLink = ENROLL_LINK; } catch (err) { sim.check('enrolled', 'bad', err.message); }
}
if (m.enrolment) sim.check('enrolled', 'ok', `Enrolled with ${m.enrolment.provider} since ${m.enrolment.at.slice(0, 10)}.`);
else if (!m.link) sim.check('enrolled', 'wait', 'Paste an enrolment link from your server under “Enrol this PC”.');
if (m.agent) startAgent();

for (let wait = 5000; ;) {
  let pause = CHECK_IN;
  if (!m.enrolment && m.link) {
    try {
      await enrol(m.link);
      wait = 5000;
      pause = 500;
    } catch (err) {
      sim.check('enrolled', 'bad', err.message);
      sim.say('Could not enrol', { ok: false, detail: err.message });
      // A used or wrong token stays that way; only a server that is not there yet is worth waiting for.
      if (/refused|not an enrolment|has no|answered 4/.test(err.message)) { m.link = null; sim.save(); }
      pause = wait;
      wait = Math.min(wait * 2, 60000);
    }
  } else if (m.enrolment) await sync('the schedule');
  await Promise.race([sleep(pause), new Promise((r) => { wake = r; })]);
}
