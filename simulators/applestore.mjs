// The App Store side of the Apple simulator: Apps and Books licences (VPP, both the current v2
// API and the legacy one) and the app details of iTunes. Formats follow Apple's documentation
// for managing apps and books through web services.
import crypto from 'node:crypto';
import { call, forDisplay, readBody, sendJson } from './common.mjs';

export const VPP_HOST = 'vpp.itunes.apple.com';
export const STORE_HOSTS = ['itunes.apple.com', 'uclient-api.itunes.apple.com', 'api.ent.apple.com'];
export const STORE_PATHS = /^\/(mdm\/|WebObjects\/|lookup$|search$|([a-z]{2}|sa)\/lookup$|v1\/catalog\/)/i;

const NOTIFY_URL = (process.env.VPP_NOTIFY_URL || '').trim();
const KNOWN = [['361309726', 'Pages', 'com.apple.Pages'], ['361304891', 'Numbers', 'com.apple.Numbers'], ['361285480', 'Keynote', 'com.apple.Keynote']];
const LICENCES = 100;
const ERRORS = {
  9600: [400, 'Missing required argument'], 9602: [400, 'Invalid argument'], 9603: [500, 'Internal error'], 9609: [400, 'Unable to find the registered user'], 9621: [401, 'Token expired'], 9622: [401, 'Invalid authentication token'],
  9708: [400, 'Event ID not found'], 9709: [400, 'Not enough assets available'], 9716: [400, 'User already exists'], 9722: [401, "The Authorization header must match 'Bearer {sToken}'"], 9726: [405, 'Invalid HTTP method'],
};
const TYPES = ['ASSET_MANAGEMENT', 'USER_MANAGEMENT', 'USER_ASSOCIATED', 'ASSET_COUNT'];

class Refused extends Error {
  constructor(number, detail = '') {
    super(ERRORS[number][1]);
    Object.assign(this, { number, status: ERRORS[number][0], detail });
  }
}

/** `tally(what)` counts an answer and `refuse(text)` a refusal, in the simulator's own questions. */
export function createStore(sim, { tally, refuse }) {
  const m = sim.memory;
  m.vpp ||= { uId: String(crypto.randomInt(1e6, 1e7)), assets: {}, assignments: [], users: {}, events: {}, client: {}, version: 1 };
  const v = m.vpp;
  const expires = new Date(Date.now() + 365 * 864e5).toISOString();
  m.vppToken ||= Buffer.from(JSON.stringify({ token: crypto.randomBytes(48).toString('base64'), expDate: expires, orgName: 'Quay simulator' })).toString('base64');

  // Your server knows apps by their App Store number. Every number is accepted, because the
  // simulator cannot know which apps your organisation really bought.
  const appOf = (id) => {
    const known = KNOWN.find(([adamId]) => adamId === String(id));
    return known ? { id: known[0], name: known[1], bundleId: known[2] } : { id: String(id), name: `App ${id}`, bundleId: `app.simulated.id${id}` };
  };
  const assetOf = (adamId, pricingParam = 'STDQ') => {
    if (!/^\d+$/.test(String(adamId || ''))) throw new Refused(9602, `“${adamId}” is not an App Store number`);
    return (v.assets[`${adamId}/${pricingParam}`] ||= { adamId: String(adamId), pricingParam });
  };
  for (const [id] of KNOWN) assetOf(id);
  const used = (a) => v.assignments.filter((x) => x.adamId === a.adamId && x.pricingParam === a.pricingParam).length;
  const describe = (a) => ({ adamId: a.adamId, assignedCount: used(a), availableCount: LICENCES - used(a), deviceAssignable: true, pricingParam: a.pricingParam, productType: 'App', retiredCount: 0, revocable: true, supportedPlatforms: ['iOS'], totalCount: LICENCES });

  function readToken(token) {
    let data;
    try { data = JSON.parse(Buffer.from(token, 'base64').toString('utf8')); } catch { throw new Refused(9622, 'the token is not the text of a content token (.vpptoken) from Apple Business Manager'); }
    if (!data?.token) throw new Refused(9622, 'the content token holds no token');
    // Apple writes the zone without a colon: 2027-01-31T10:00:00-0800.
    const until = Date.parse(String(data.expDate || '').replace(/([+-]\d\d)(\d\d)$/, '$1:$2'));
    if (until < Date.now()) throw new Refused(9621, `the content token expired on ${data.expDate}`);
    sim.check('settings', 'ok', `Your server signed in to Apps and Books (VPP) with the content token of ${data.orgName || 'an organisation'}.`);
    sim.receive({ id: 'vpp', name: 'Content token', type: 'Apps and Books (VPP)', settings: { organisation: data.orgName || '', expires: String(data.expDate || '') } });
    return { tokenExpirationDate: data.expDate || expires, uId: v.uId };
  }

  // ---- notifications ----------------------------------------------------------------------

  // Your settings may name your public server. A test must not write to that one, so only
  // addresses on this Docker network are used unless another one was set for the test.
  const inside = (url) => {
    try {
      const host = new URL(url).hostname;
      return !host.includes('.') || /^(10|127|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host);
    } catch { return false; }
  };
  async function notify(type, notification) {
    const { notificationUrl, notificationAuthToken, subscribedNotificationTypes = [] } = v.client;
    if (!notificationUrl || (type !== 'TEST_NOTIFICATION' && !subscribedNotificationTypes.includes(type))) return;
    const asked = /^https?:\/\//.test(notificationUrl) ? notificationUrl : `https://${notificationUrl}`;
    const url = NOTIFY_URL || asked;
    if (!NOTIFY_URL && !inside(url)) {
      sim.say(`Kept back a ${type} notification`, { detail: `${new URL(url).hostname} is outside this Docker network. Set “Send VPP notifications to” to receive it here` });
      return;
    }
    try {
      const answer = await call(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(notificationAuthToken ? { authorization: `Bearer ${notificationAuthToken}` } : {}) }, body: JSON.stringify({ notification, notificationId: crypto.randomUUID(), notificationType: type, uId: v.uId }) });
      const ok = answer.status >= 200 && answer.status < 300;
      sim.say(`Sent your server a ${type} notification`, { ok, detail: ok ? '' : `it answered ${answer.status}` });
    } catch (err) {
      sim.say(`Could not send your server a ${type} notification`, { ok: false, detail: err.message });
    }
  }

  // ---- licences and users -----------------------------------------------------------------

  const who = (x) => (x.serialNumber ? { serialNumber: x.serialNumber } : { clientUserId: x.clientUserId });
  const same = (a, b) => a.adamId === b.adamId && a.pricingParam === b.pricingParam && a.serialNumber === b.serialNumber && a.clientUserId === b.clientUserId;
  const targets = (body) => {
    const list = [...(body.serialNumbers || []).map((serialNumber) => ({ serialNumber })), ...(body.clientUserIds || []).map((clientUserId) => ({ clientUserId }))];
    if (!list.length) throw new Refused(9600, 'it names no serialNumbers and no clientUserIds');
    for (const t of list) if (t.clientUserId && !v.users[t.clientUserId]) throw new Refused(9609, `no user “${t.clientUserId}” was created`);
    return list;
  };

  /** Records what was asked under an event ID, which the server looks up or is notified about. */
  function finish(eventType, numRequested, failures = []) {
    const eventId = crypto.randomUUID();
    v.version += 1;
    v.events[eventId] = { eventStatus: failures.length ? 'FAILED' : 'COMPLETE', eventType, numCompleted: failures.length ? 0 : numRequested, numRequested, ...(failures.length ? { failures } : {}) };
    for (const old of Object.keys(v.events).slice(0, -200)) delete v.events[old];
    return eventId;
  }

  function manage(type, body) {
    let changes;
    if (type === 'REVOKE') changes = v.assignments.filter((x) => targets(body).some((t) => t.serialNumber === x.serialNumber && t.clientUserId === x.clientUserId));
    else {
      if (!Array.isArray(body.assets) || !body.assets.length) throw new Refused(9600, 'it names no assets');
      changes = body.assets.flatMap((a) => targets(body).map((t) => ({ adamId: assetOf(a.adamId, a.pricingParam).adamId, pricingParam: a.pricingParam || 'STDQ', ...t })));
    }
    const failures = [];
    if (type === 'ASSOCIATE') {
      const fresh = changes.filter((c) => !v.assignments.some((x) => same(x, c)));
      for (const a of body.assets) {
        const asset = assetOf(a.adamId, a.pricingParam);
        const wanted = fresh.filter((c) => c.adamId === asset.adamId && c.pricingParam === asset.pricingParam).length;
        if (used(asset) + wanted > LICENCES) failures.push({ errorNumber: 9709, errorMessage: ERRORS[9709][1], errorInfo: { adamId: asset.adamId } });
      }
      if (!failures.length) v.assignments.push(...fresh);
    } else v.assignments = v.assignments.filter((x) => !changes.some((c) => same(x, c)));
    const eventId = finish(type, changes.length, failures);
    const names = [...new Set(changes.map((c) => appOf(c.adamId).name))].join(', ');
    const people = [...new Set(changes.map((c) => c.serialNumber || c.clientUserId))];
    sim.receive({ id: `licence:${type}`, name: names || 'Nothing', type: { ASSOCIATE: 'Licences given', DISASSOCIATE: 'Licences taken back', REVOKE: 'All licences taken back' }[type], settings: { to: people } });
    notify('ASSET_MANAGEMENT', { assignments: changes.map((c) => ({ adamId: c.adamId, pricingParam: c.pricingParam, ...who(c) })), eventId, result: failures.length ? 'FAILURE' : 'SUCCESS', type: type === 'ASSOCIATE' ? 'ASSOCIATE' : 'DISASSOCIATE', ...(failures.length ? { error: failures[0] } : {}) });
    if (!failures.length) for (const adamId of new Set(changes.map((c) => c.adamId))) {
      const n = changes.filter((c) => c.adamId === adamId);
      notify('ASSET_COUNT', { adamId, countDelta: type === 'ASSOCIATE' ? -n.length : n.length, pricingParam: n[0].pricingParam });
    }
    return { eventId, said: `${changes.length} licence${changes.length === 1 ? '' : 's'} ${type === 'ASSOCIATE' ? 'given' : 'taken back'}` };
  }

  function users(type, body) {
    if (!Array.isArray(body.users) || !body.users.length) throw new Refused(9600, 'it names no users');
    const changed = body.users.map((u) => {
      if (!u.clientUserId) throw new Refused(9600, 'a user has no clientUserId');
      const old = v.users[u.clientUserId];
      if (type === 'CREATE' && old && old.status !== 'Retired') throw new Refused(9716, `“${u.clientUserId}” is there already`);
      if (type !== 'CREATE' && !old) throw new Refused(9609, `no user “${u.clientUserId}” was created`);
      v.users[u.clientUserId] = type === 'RETIRE' ? { ...old, status: 'Retired' } : { status: 'Registered', inviteCode: crypto.randomBytes(16).toString('hex'), ...old, ...(type === 'CREATE' ? { status: 'Registered' } : {}), ...u };
      if (type === 'RETIRE') v.assignments = v.assignments.filter((x) => x.clientUserId !== u.clientUserId);
      return v.users[u.clientUserId];
    });
    const eventId = finish(type, changed.length);
    notify('USER_MANAGEMENT', { eventId, result: 'SUCCESS', type, users: changed });
    return { eventId, said: `${changed.length} user${changed.length === 1 ? '' : 's'} ${{ CREATE: 'created', UPDATE: 'changed', RETIRE: 'retired' }[type]}` };
  }

  const page = (key, list, query) => {
    const size = 1000;
    const at = Number(query.get('pageIndex')) || 0;
    const totalPages = Math.max(1, Math.ceil(list.length / size));
    if (at >= totalPages) throw new Refused(9602, 'there is no such page');
    const part = list.slice(at * size, (at + 1) * size);
    return { [key]: part, currentPageIndex: at, size: part.length, totalPages, versionId: String(v.version) };
  };
  const matches = (query, keys) => (x) => keys.every((k) => !query.has(k) || String(x[k]) === query.get(k));

  // ---- the current API --------------------------------------------------------------------

  const V2 = {
    'GET service/config': () => {
      const at = (path) => `https://${VPP_HOST}/mdm/v2/${path}`;
      return [{
        errorCodes: Object.entries(ERRORS).map(([n, [, errorMessage]]) => ({ errorMessage, errorNumber: Number(n) })),
        limits: { maxAssets: 25, maxUsers: 100, maxNotificationLength: 512, maxRevokeClientUserIds: 100, maxClientUserIds: 1000, maxSerialNumbers: 1000, maxRevokeSerialNumbers: 100, maxRequestPerSecond: 15, maxMdmNameLength: 100, maxMdmMetadataLength: 255, maxMdmIdLength: 100 },
        notificationTypes: TYPES,
        urls: { invitationEmail: `https://${VPP_HOST}/invite?simulated=%inviteCode%`, clientConfig: at('client/config'), createUsers: at('users/create'), updateUsers: at('users/update'), retireUsers: at('users/retire'), getUsers: at('users'), getAssets: at('assets'), getAssignments: at('assignments'), associateAssets: at('assets/associate'), disassociateAssets: at('assets/disassociate'), revokeAssets: at('assets/revoke'), eventStatus: at('status'), contentMetadataLookup: 'https://uclient-api.itunes.apple.com/WebObjects/MZStorePlatform.woa/wa/lookup' },
      }, 'service details returned'];
    },
    'GET client/config': () => [clientConfig(), 'client settings returned'],
    'POST client/config': async (body) => {
      for (const t of body.notificationTypes || []) if (!TYPES.includes(t) && !/^(TEST_NOTIFICATION|SUBSCRIPTION_|UNLIMITED_ASSET)/.test(t)) throw new Refused(9602, `“${t}” is not a notification type`);
      const { notificationTypes, ...rest } = body;
      Object.assign(v.client, rest, notificationTypes ? { subscribedNotificationTypes: notificationTypes } : {});
      sim.receive({ id: 'vpp-client', name: body.mdmInfo?.name || 'Client settings', type: 'Apps and Books settings', settings: forDisplay(body) });
      if (body.notificationUrl) await notify('TEST_NOTIFICATION', {});
      return [clientConfig(), 'client settings saved'];
    },
    'GET assets': (_b, q) => [page('assets', Object.values(v.assets).map(describe).filter(matches(q, ['adamId', 'pricingParam', 'productType', 'revocable', 'deviceAssignable'])).filter((a) => a.availableCount >= Number(q.get('minAvailableCount') || 0) && a.availableCount <= Number(q.get('maxAvailableCount') || Infinity) && a.assignedCount >= Number(q.get('minAssignedCount') || 0) && a.assignedCount <= Number(q.get('maxAssignedCount') || Infinity)), q), 'apps returned'],
    'GET assignments': (_b, q) => [page('assignments', v.assignments.filter(matches(q, ['adamId', 'clientUserId', 'serialNumber', 'pricingParam'])), q), 'licences returned'],
    'GET users': (_b, q) => [page('users', Object.values(v.users).filter(matches(q, ['clientUserId'])).filter((u) => (q.get('retiredOnly') === 'true' ? u.status === 'Retired' : q.get('activeOnly') === 'true' ? u.status !== 'Retired' : true)), q), 'users returned'],
    'GET status': (_b, q) => {
      const e = v.events[q.get('eventId')];
      if (!e) throw new Refused(9708, 'no request got this event ID');
      return [e, `the outcome of ${e.eventType} returned`];
    },
  };
  for (const [path, type] of [['associate', 'ASSOCIATE'], ['disassociate', 'DISASSOCIATE'], ['revoke', 'REVOKE']]) V2[`POST assets/${path}`] = (body) => { const { eventId, said } = manage(type, body); return [{ eventId }, said]; };
  for (const [path, type] of [['create', 'CREATE'], ['update', 'UPDATE'], ['retire', 'RETIRE']]) V2[`POST users/${path}`] = (body) => { const { eventId, said } = users(type, body); return [{ eventId }, said]; };
  const clientConfig = () => ({ countryISO2ACode: 'US', defaultPlatform: 'enterprisestore', locationName: 'Quay simulator', websiteURL: 'https://business.apple.com', ...v.client });

  // ---- the legacy API ---------------------------------------------------------------------

  const old = {
    location: { locationId: 1, locationName: 'Quay simulator' },
    user: (u) => ({ userId: parseInt(crypto.createHash('sha1').update(u.clientUserId).digest('hex').slice(0, 8), 16), clientUserIdStr: u.clientUserId, email: u.email, status: u.status, inviteCode: u.inviteCode }),
  };
  const V1 = {
    VPPServiceConfigSrv: () => {
      const names = { clientConfigSrvUrl: 'VPPClientConfigSrv', getVPPAssetsSrvUrl: 'getVPPAssetsSrv', getAssignmentsSrvUrl: 'getAssignments', manageVPPLicensesByAdamIdSrvUrl: 'manageVPPLicensesByAdamIdSrv', getUsersSrvUrl: 'getVPPUsersSrv', getUserSrvUrl: 'getVPPUserSrv', registerUserSrvUrl: 'registerVPPUserSrv', editUserSrvUrl: 'editVPPUserSrv', retireUserSrvUrl: 'retireVPPUserSrv' };
      return [{ ...Object.fromEntries(Object.entries(names).map(([k, n]) => [k, `https://${VPP_HOST}/mdm/${n}`])), contentMetadataLookupUrl: 'https://uclient-api.itunes.apple.com/WebObjects/MZStorePlatform.woa/wa/lookup', maxBatchAssociateLicenseCount: 10, maxBatchDisassociateLicenseCount: 10, errorCodes: [] }, 'service details returned'];
    },
    VPPClientConfigSrv: (b) => {
      if (b.clientContext !== undefined) v.client.clientContext = b.clientContext;
      return [{ clientContext: v.client.clientContext, countryCode: 'US', defaultPlatform: 'enterprisestore', organizationId: v.uId, location: old.location }, 'client settings returned'];
    },
    getVPPAssetsSrv: () => {
      const assets = Object.values(v.assets).map(describe).map((a) => ({ adamIdStr: a.adamId, assignedCount: a.assignedCount, availableCount: a.availableCount, deviceAssignable: true, isIrrevocable: false, pricingParam: a.pricingParam, productTypeId: 8, productTypeName: 'Application', retiredCount: 0, totalCount: a.totalCount }));
      return [{ assets, totalCount: assets.length, location: old.location }, 'apps returned'];
    },
    getAssignments: (b) => {
      const list = v.assignments.filter((a) => (!b.adamIdStr || a.adamId === b.adamIdStr) && (!b.clientUserIdStr || a.clientUserId === b.clientUserIdStr) && (!b.serialNumber || a.serialNumber === b.serialNumber));
      return [{ assignments: list.map((a) => ({ adamIdStr: a.adamId, pricingParam: a.pricingParam, ...(a.serialNumber ? { serialNumber: a.serialNumber } : { clientUserIdStr: a.clientUserId }) })), assignmentsInCurrentPage: list.length, currentPageIndex: 0, totalAssignments: list.length, totalPages: 1, location: old.location }, 'licences returned'];
    },
    manageVPPLicensesByAdamIdSrv: (b) => {
      const assets = [{ adamId: b.adamIdStr, pricingParam: b.pricingParam || 'STDQ' }];
      const give = { assets, serialNumbers: b.associateSerialNumbers, clientUserIds: b.associateClientUserIdStrs };
      const take = { assets, serialNumbers: b.disassociateSerialNumbers, clientUserIds: b.disassociateClientUserIdStrs };
      const given = give.serialNumbers?.length || give.clientUserIds?.length;
      if (take.serialNumbers?.length || take.clientUserIds?.length) manage('DISASSOCIATE', take);
      else if (!given) throw new Refused(9600, 'it names nobody to give a licence to or take one from');
      if (given) {
        const { eventId } = manage('ASSOCIATE', give);
        if (v.events[eventId].failures) throw new Refused(9709);
      }
      const associations = [...(give.serialNumbers || []).map((serialNumber) => ({ serialNumber })), ...(give.clientUserIds || []).map((clientUserIdStr) => ({ clientUserIdStr }))];
      return [{ adamIdStr: b.adamIdStr, associations: associations.map((a, i) => ({ licenseIdStr: `${b.adamIdStr}${i}`, ...a })), isIrrevocable: false, pricingParam: assets[0].pricingParam, productTypeId: 8, productTypeName: 'Application', location: old.location }, given ? 'licences given' : 'licences taken back'];
    },
    getVPPUsersSrv: () => [{ users: Object.values(v.users).map(old.user), totalCount: Object.keys(v.users).length, batchCount: 1, totalBatchCount: 1, sinceModifiedToken: String(v.version), location: old.location }, 'users returned'],
    getVPPUserSrv: (b) => {
      if (!v.users[b.clientUserIdStr]) throw new Refused(9609);
      return [{ user: old.user(v.users[b.clientUserIdStr]) }, 'user returned'];
    },
    registerVPPUserSrv: (b) => { users('CREATE', { users: [{ clientUserId: b.clientUserIdStr, email: b.email }] }); return [{ user: old.user(v.users[b.clientUserIdStr]) }, 'user created']; },
    editVPPUserSrv: (b) => { users('UPDATE', { users: [{ clientUserId: b.clientUserIdStr, email: b.email }] }); return [{ user: old.user(v.users[b.clientUserIdStr]) }, 'user changed']; },
    retireVPPUserSrv: (b) => { users('RETIRE', { users: [{ clientUserId: b.clientUserIdStr }] }); return [{}, 'user retired']; },
  };

  // ---- app details ------------------------------------------------------------------------

  const STORE_NOTE = 'made up, because only the App Store knows the real ones';
  const itunes = (a) => ({ wrapperType: 'software', kind: 'software', trackId: Number(a.id), trackName: a.name, bundleId: a.bundleId, version: '1.0', price: 0, formattedPrice: 'Free', currency: 'USD', sellerName: 'Quay simulator', artistName: 'Quay simulator', artistId: 1, minimumOsVersion: '16.0', fileSizeBytes: '10000000', primaryGenreName: 'Business', genres: ['Business'], description: 'Simulated', releaseDate: '2024-01-01T00:00:00Z', currentVersionReleaseDate: '2024-01-01T00:00:00Z', trackViewUrl: `https://apps.apple.com/us/app/id${a.id}`, artworkUrl60: '', artworkUrl100: '', artworkUrl512: '', supportedDevices: ['iPhone16-iPhone16'], isVppDeviceBasedLicensingEnabled: true });
  const ids = (q, ...keys) => keys.flatMap((k) => (q.get(k) || '').split(',')).map((x) => x.trim()).filter((x) => /^\d+$/.test(x)).slice(0, 200);
  const byBundle = (b) => {
    const known = KNOWN.find(([, , bundle]) => bundle === b);
    return appOf(known ? known[0] : /^app\.simulated\.id(\d+)$/.exec(b)?.[1] || parseInt(crypto.createHash('sha1').update(b).digest('hex').slice(0, 7), 16) + 1e9);
  };
  function details(url) {
    const q = url.searchParams;
    if (/\/wa\/lookup$/.test(url.pathname)) {
      const list = ids(q, 'id').map(appOf);
      return [{ results: Object.fromEntries(list.map((a) => [a.id, { id: a.id, name: a.name, bundleId: a.bundleId, kind: 'iosSoftware', artistName: 'Quay simulator', artwork: { url: '', width: 1024, height: 1024 }, offers: [{ version: { display: '1.0', externalId: 1 }, price: 0, priceFormatted: '$0.00' }], isVppDeviceBasedLicensingEnabled: true, latestVersionReleaseDate: '2024-01-01', minimumOSVersion: '16.0' }])), version: 2 }, list.length];
    }
    if (/lookup$/.test(url.pathname)) {
      const list = [...ids(q, 'id', 'trackId').map(appOf), ...(q.get('bundleId') || '').split(',').filter(Boolean).map((b) => ({ ...byBundle(b), bundleId: b }))];
      return [{ resultCount: list.length, results: list.map(itunes) }, list.length];
    }
    if (/^\/search$/.test(url.pathname)) {
      const term = (q.get('term') || '').toLowerCase();
      const list = KNOWN.filter(([, name]) => name.toLowerCase().includes(term)).map(([id]) => appOf(id));
      return [{ resultCount: list.length, results: list.map(itunes) }, list.length];
    }
    const catalog = /^\/v1\/catalog\/[a-z]{2}\/(?:stoken-authenticated-)?apps(?:\/(\d+))?$/i.exec(url.pathname);
    if (!catalog) return null;
    const list = (catalog[1] ? [catalog[1]] : ids(q, 'ids')).map(appOf);
    return [{ data: list.map((a) => ({ id: a.id, type: 'apps', attributes: { name: a.name, artistName: 'Quay simulator', deviceFamilies: ['iphone', 'ipad'], platformAttributes: { ios: { bundleId: a.bundleId, artwork: { url: '', width: 1024, height: 1024 }, latestVersionInfo: { versionDisplay: '1.0' }, minimumOSVersion: '16.0' } } } })) }, list.length];
  }

  // ---- the addresses ----------------------------------------------------------------------

  async function handle(req, res, url) {
    const what = `${req.method} ${url.pathname}`;
    const legacy = /^\/(?:mdm|WebObjects\/MZFinance\.woa\/wa)\/(\w+)$/.exec(url.pathname)?.[1];
    const isLegacy = legacy && legacy !== 'v2';
    try {
      const text = (await readBody(req)).toString('utf8');
      const isVpp = isLegacy || url.pathname.startsWith('/mdm/');
      if (!isVpp) {
        const got = details(url);
        if (!got) { refuse(`Refused ${what}: the simulator does not have this App Store address.`, what); sendJson(res, 404, { errors: [{ status: '404', title: 'Not Found' }] }); return; }
        tally(`details of ${got[1]} app${got[1] === 1 ? '' : 's'} returned`, `App Store: ${got[1]} app${got[1] === 1 ? '' : 's'} looked up`, STORE_NOTE);
        sendJson(res, 200, got[0]);
        return;
      }
      let body = {};
      if (text) try { body = JSON.parse(text); } catch { throw new Refused(9602, 'the body is not JSON'); }
      let data;
      let said;
      let about = {};
      if (isLegacy) {
        if (!Object.hasOwn(V1, legacy)) throw new Refused(9602, `the simulator does not have ${legacy}`);
        if (legacy !== 'VPPServiceConfigSrv') { about = { uId: readToken(body.sToken || '').uId }; }
        [data, said] = V1[legacy](body);
        about.status = 0;
      } else {
        const path = url.pathname.replace(/^\/mdm\/v2\//, '');
        const route = V2[`${req.method} ${path}`];
        if (!route) throw new Refused(Object.keys(V2).some((k) => k.endsWith(` ${path}`)) ? 9726 : 9602, 'there is no such address');
        if (path !== 'service/config') {
          const token = /^Bearer\s+(\S+)$/.exec(req.headers.authorization || '')?.[1];
          if (!token) throw new Refused(9722, 'the content token is not in the Authorization header');
          about = readToken(token);
        }
        [data, said] = await route(body, url.searchParams);
      }
      sim.save();
      tally(said, `Apps and Books: ${said}`);
      sendJson(res, 200, { ...data, ...about });
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      refuse(`Refused ${what} with error ${err.number}, ${err.message}${err.detail ? `: ${err.detail}` : ''}.`, what, err.detail || err.message);
      if (isLegacy) sendJson(res, 200, { status: -1, errorNumber: err.number, errorMessage: err.message });
      else sendJson(res, err.status, { errorNumber: err.number, errorMessage: err.message });
    }
  }

  /** What an iPhone finds when it is told to install an app: the app, and whether it has a licence. */
  const licence = (adamId, serialNumber) => ({ ...appOf(adamId), licensed: v.assignments.some((a) => a.adamId === String(adamId) && a.serialNumber === serialNumber) });
  return { handle, licence };
}
