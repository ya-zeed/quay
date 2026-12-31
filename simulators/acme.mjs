// Managed Device Attestation: how an iPhone proves to an ACME server (step-ca) which device it
// is, and gets a certificate for it. Apple signs the real attestation; here the simulators'
// own authority does, so step-ca needs a provisioner that trusts that authority for this.
import crypto from 'node:crypto';
import { ca, call } from './common.mjs';
import { keyPem, makeCertificate, makeRequest, newKey } from './der.mjs';

const b64 = (v) => Buffer.from(typeof v === 'string' || Buffer.isBuffer(v) ? v : JSON.stringify(v)).toString('base64url');

/** Just enough CBOR for an attestation: maps, lists, text and bytes. */
export function cbor(value) {
  const head = (major, n) => (n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]));
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  const entries = Object.entries(value);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}

/** Apple's attestation certificate: the phone's key, serial number, ID and the server's challenge. */
export function attestation({ key, device, token }) {
  const apple = '1.2.840.113635.100.8';
  const cert = makeCertificate({
    subject: { cn: 'Simulated device attestation', o: 'Quay simulator' }, key, issuer: ca(), days: 1,
    extra: [[`${apple}.9.1`, Buffer.from(device.serial)], [`${apple}.9.2`, Buffer.from(device.udid)], [`${apple}.10.2`, Buffer.from(device.os)], [`${apple}.11.1`, crypto.createHash('sha256').update(token).digest()]],
  });
  return cbor({ fmt: 'apple', attStmt: { x5c: [new crypto.X509Certificate(cert).raw] } });
}

/**
 * Asks the ACME server for a certificate. `identifier` is the phone's serial number or ID.
 * Returns { cert (with its chain), key, root }.
 */
export async function attest({ directory, device, identifier = device.serial, subject = { cn: identifier }, trust = [] }) {
  const host = new URL(directory).host;
  const roots = await call(new URL('/roots.pem', directory).href).catch(() => null);
  const trusted = [...trust, ...(roots?.status === 200 && /BEGIN CERTIFICATE/.test(roots.body) ? [roots.body.toString()] : [])];
  const found = await call(directory, { trust: trusted });
  if (found.status === 404) throw new Error(`${host} has no ACME provisioner at ${new URL(directory).pathname}. Press “Attest with step-ca” in this phone’s tab to add it`);
  if (found.status !== 200) throw new Error(`${host} answered ${found.status} when asked for its ACME directory`);
  const urls = JSON.parse(found.body);

  const account = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { kty, crv, x, y } = account.publicKey.export({ format: 'jwk' });
  let kid = '';
  let nonce = '';
  const post = async (url, payload, again = true) => {
    if (!nonce) nonce = (await call(urls.newNonce, { method: 'HEAD', trust: trusted })).headers['replay-nonce'];
    const head = b64({ alg: 'ES256', nonce, url, ...(kid ? { kid } : { jwk: { crv, kty, x, y } }) });
    const body = payload === null ? '' : b64(payload);
    const signature = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: account.privateKey, dsaEncoding: 'ieee-p1363' });
    const answer = await call(url, { method: 'POST', headers: { 'content-type': 'application/jose+json' }, body: JSON.stringify({ protected: head, payload: body, signature: b64(signature) }), trust: trusted });
    nonce = answer.headers['replay-nonce'] || '';
    let data = null;
    try { data = JSON.parse(answer.body); } catch { /* a certificate, not JSON */ }
    if (answer.status >= 400) {
      if (again && /badNonce/.test(data?.type || '')) return post(url, payload, false);
      throw new Error(`${host} refused: ${data?.detail || `it answered ${answer.status}`}`);
    }
    return { data, body: answer.body.toString(), location: answer.headers.location };
  };

  kid = (await post(urls.newAccount, { termsOfServiceAgreed: true })).location;
  const order = await post(urls.newOrder, { identifiers: [{ type: 'permanent-identifier', value: identifier }] });
  const authorization = (await post(order.data.authorizations[0], null)).data;
  const challenge = authorization.challenges?.find((c) => c.type === 'device-attest-01');
  if (!challenge) throw new Error(`the ACME provisioner of ${host} does not offer device attestation (device-attest-01)`);

  const key = newKey();
  const done = (await post(challenge.url, { attObj: b64(attestation({ key, device, token: challenge.token })) })).data;
  if (done.status !== 'valid') {
    const why = done.error?.detail || done.status;
    // step-ca gives a certificate only for the serial number or the ID that the attestation proves.
    if (![device.serial, device.udid].includes(identifier)) throw new Error(`the profile asks for a certificate for “${identifier}” (its ClientIdentifier), and this phone can only prove its serial number, ${device.serial}, or its ID, ${device.udid}. ${host} refuses that for a real iPhone too. It said: ${why}`);
    throw new Error(`${host} did not accept the attestation: ${why}. Its ACME provisioner has to trust the simulators, which Quay sets up from this phone’s tab`);
  }
  const final = (await post(order.data.finalize, { csr: b64(makeRequest({ subject, key })) }).catch((err) => {
    if (subject.cn === identifier || !/CSR/.test(err.message)) throw err;
    throw new Error(`${err.message}. The profile’s Subject has the name (CN) “${subject.cn}”, and step-ca wants the same value as the ClientIdentifier, “${identifier}”`);
  })).data;
  if (!final.certificate) throw new Error(`${host} did not issue the certificate: ${final.error?.detail || final.status}`);
  const { body } = await post(final.certificate, null);
  return { cert: body, key: keyPem(key), issued: true, root: roots?.status === 200 ? roots.body.toString() : '' };
}
