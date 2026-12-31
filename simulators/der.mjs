// Certificates and signed messages without any package: just enough ASN.1 (DER) for what an
// iPhone and Apple's servers exchange. Quay itself uses it to make the simulators' own CA.
import crypto from 'node:crypto';

// ---- writing ------------------------------------------------------------------------------

export function tlv(tag, ...parts) {
  const body = Buffer.concat(parts);
  const n = body.length;
  if (n < 128) return Buffer.concat([Buffer.from([tag, n]), body]);
  const size = n < 256 ? [n] : n < 65536 ? [n >> 8, n & 255] : [n >> 16, (n >> 8) & 255, n & 255];
  return Buffer.concat([Buffer.from([tag, 0x80 | size.length, ...size]), body]);
}
export const seq = (...parts) => tlv(0x30, ...parts);
export const set = (...parts) => tlv(0x31, ...parts);
export const octet = (buf) => tlv(0x04, buf);
export const bits = (buf, unused = 0) => tlv(0x03, Buffer.from([unused]), buf);
export const nul = () => tlv(0x05);
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
export const printable = (s) => tlv(0x13, Buffer.from(String(s), 'latin1'));
const utf8 = (s) => tlv(0x0c, Buffer.from(String(s), 'utf8'));
export function int(value) {
  let b = Buffer.isBuffer(value) ? value : Buffer.from([value]);
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  return tlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
}
export function oid(dotted) {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [a * 40 + b];
  for (const n of rest) {
    const chunk = [n & 127];
    for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v & 127) | 128);
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}
function time(date) {
  const s = new Date(date).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  // Years before 2050 use the short form, as X.509 asks.
  return date.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(`${s.slice(2)}Z`)) : tlv(0x18, Buffer.from(`${s}Z`));
}

// ---- reading ------------------------------------------------------------------------------

/** Reads one element. Knows the open-ended lengths that signed Apple profiles use. */
export function read(buf, at = 0) {
  if (at + 2 > buf.length) throw new Error('The data ends too early.');
  const tag = buf[at];
  let p = at + 1;
  let len = buf[p];
  p += 1;
  if (len === 0x80) {
    const kids = [];
    let q = p;
    while (!(buf[q] === 0 && buf[q + 1] === 0)) {
      const kid = read(buf, q);
      kids.push(kid);
      q = kid.end;
    }
    return { tag, raw: buf.subarray(at, q + 2), body: buf.subarray(p, q), end: q + 2, kids };
  }
  if (len > 0x80) {
    const n = len & 127;
    if (n > 4) throw new Error('The data is not valid.');
    len = 0;
    for (let i = 0; i < n; i += 1) len = len * 256 + buf[p + i];
    p += n;
  }
  const end = p + len;
  if (end > buf.length) throw new Error('The data ends too early.');
  return { tag, raw: buf.subarray(at, end), body: buf.subarray(p, end), end, get kids() { return children(buf.subarray(p, end)); } };
}
function children(body) {
  const out = [];
  for (let at = 0; at < body.length;) {
    const kid = read(body, at);
    out.push(kid);
    at = kid.end;
  }
  return out;
}
/** The bytes of an octet string, also when it was written in pieces. */
const bytesOf = (node) => (node.tag & 0x20 ? Buffer.concat(node.kids.map(bytesOf)) : node.body);
const isOid = (node, dotted) => node.tag === 0x06 && node.raw.equals(oid(dotted));

export function pem(label, der) {
  return `-----BEGIN ${label}-----\n${Buffer.from(der).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
}

// ---- certificates -------------------------------------------------------------------------

const OID = {
  c: '2.5.4.6', cn: '2.5.4.3', o: '2.5.4.10', uid: '0.9.2342.19200300.100.1.1',
  sha256Rsa: '1.2.840.113549.1.1.11', rsa: '1.2.840.113549.1.1.1', sha256: '2.16.840.1.101.3.4.2.1',
  data: '1.2.840.113549.1.7.1', signed: '1.2.840.113549.1.7.2', enveloped: '1.2.840.113549.1.7.3',
  contentType: '1.2.840.113549.1.9.3', digest: '1.2.840.113549.1.9.4', signingTime: '1.2.840.113549.1.9.5', challenge: '1.2.840.113549.1.9.7',
  aes128: '2.16.840.1.101.3.4.1.2', aes256: '2.16.840.1.101.3.4.1.42', des3: '1.2.840.113549.3.7', des: '1.3.14.3.2.7',
  gcm128: '2.16.840.1.101.3.4.1.6', gcm256: '2.16.840.1.101.3.4.1.46',
};
const ALG_SIGN = () => seq(oid(OID.sha256Rsa), nul());
const name = (parts) => seq(...Object.entries(parts).map(([k, v]) => set(seq(oid(OID[k]), k === 'c' ? printable(v) : utf8(v)))));
const ext = (id, critical, value) => seq(oid(id), ...(critical ? [bool(true)] : []), octet(value));
const sha1 = (b) => crypto.createHash('sha1').update(b).digest();

export const newKey = (bits = 2048) => crypto.generateKeyPairSync('rsa', { modulusLength: bits }).privateKey;
export const keyPem = (key) => key.export({ type: 'pkcs8', format: 'pem' });
const spkiOf = (key) => (key.type === 'public' ? key : crypto.createPublicKey(key)).export({ type: 'spki', format: 'der' });

/** The serial number, issuer and subject of a certificate, as raw DER. */
function certFields(der) {
  const parts = read(der).kids[0].kids;
  const i = parts[0].tag === 0xa0 ? 1 : 0;
  return { serial: parts[i].raw, issuer: parts[i + 2].raw, subject: parts[i + 4].raw };
}

/**
 * Makes a certificate for `key`. `issuer` is { cert, key } in PEM; without it the
 * certificate signs itself. `names` are DNS names, `use` is 'server' or
 * 'client', `extra` is more extensions as [OID, bytes].
 */
export function makeCertificate({ subject, key, issuer, days = 825, ca = false, names = [], use, extra = [] }) {
  const subjectName = name(subject);
  const signer = issuer ? crypto.createPrivateKey(issuer.key) : key;
  const issuerDer = issuer ? new crypto.X509Certificate(issuer.cert).raw : null;
  const spki = spkiOf(key);
  const now = Date.now();
  const extensions = [
    ext('2.5.29.19', true, ca ? seq(bool(true)) : seq()),
    ext('2.5.29.15', true, ca ? bits(Buffer.from([0x06]), 1) : bits(Buffer.from([0xa0]), 5)),
    ext('2.5.29.14', false, octet(sha1(spki))),
  ];
  if (issuer) extensions.push(ext('2.5.29.35', false, seq(tlv(0x80, sha1(spkiOf(signer))))));
  if (use) extensions.push(ext('2.5.29.37', false, seq(oid(use === 'server' ? '1.3.6.1.5.5.7.3.1' : '1.3.6.1.5.5.7.3.2'))));
  if (names.length) extensions.push(ext('2.5.29.17', false, seq(...names.map((n) => tlv(0x82, Buffer.from(n))))));
  for (const [id, value] of extra) extensions.push(ext(id, false, value));
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const tbs = seq(
    tlv(0xa0, int(2)), int(serial), ALG_SIGN(), issuerDer ? certFields(issuerDer).subject : subjectName,
    // An hour of slack, so a clock that is slightly behind does not refuse it.
    seq(time(new Date(now - 3600e3)), time(new Date(now + days * 864e5))),
    subjectName, spki, tlv(0xa3, seq(...extensions)),
  );
  return pem('CERTIFICATE', seq(tbs, ALG_SIGN(), bits(crypto.sign('sha256', tbs, signer))));
}

/** The certificate authority every simulator on this machine trusts and signs with. */
export function makeCa() {
  const key = newKey();
  return { cert: makeCertificate({ subject: { cn: 'Quay simulator CA (testing only)', o: 'Quay' }, key, ca: true, days: 3650 }), key: keyPem(key) };
}

/** Reads a certificate request (DER): its public key, and whether the owner of the key signed it. */
export function readRequest(der) {
  const [info, , signature] = read(der).kids;
  const key = crypto.createPublicKey({ key: info.kids[2].raw, format: 'der', type: 'spki' });
  const signed = ['sha256', 'sha1', 'sha384', 'sha512'].some((hash) => crypto.verify(hash, info.raw, key, signature.body.subarray(1)));
  return { key, signed };
}

/** A certificate request with a challenge password, as SCEP wants it. */
export function makeRequest({ subject, key, challenge }) {
  const attributes = challenge ? tlv(0xa0, seq(oid(OID.challenge), set(utf8(challenge)))) : tlv(0xa0);
  const info = seq(int(0), name(subject), spkiOf(key), attributes);
  return seq(info, ALG_SIGN(), bits(crypto.sign('sha256', info, key)));
}

// ---- signed and encrypted messages (PKCS #7) ----------------------------------------------

/** Signs `content`. Detached leaves the content itself out, as the Mdm-Signature header does. */
export function signMessage({ content, cert, key, detached = false, attributes = [] }) {
  // The signer's certificate comes first; the ones after it in the PEM text go along, as Apple's devices do.
  const chain = cert.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g).map((c) => new crypto.X509Certificate(c).raw);
  const { serial, issuer } = certFields(chain[0]);
  const attr = (id, value) => seq(oid(id), set(value));
  const list = [
    attr(OID.contentType, oid(OID.data)),
    attr(OID.signingTime, time(new Date())),
    attr(OID.digest, octet(crypto.createHash('sha256').update(content).digest())),
    ...attributes.map(([id, value]) => attr(id, value)),
  ].sort(Buffer.compare);
  const algorithm = seq(oid(OID.sha256), nul());
  const signature = crypto.sign('sha256', set(...list), key);
  const signer = seq(int(1), seq(issuer, serial), algorithm, tlv(0xa0, ...list), seq(oid(OID.rsa), nul()), octet(signature));
  const inner = detached ? seq(oid(OID.data)) : seq(oid(OID.data), tlv(0xa0, octet(content)));
  return seq(oid(OID.signed), tlv(0xa0, seq(int(1), set(algorithm), inner, tlv(0xa0, ...chain), set(signer))));
}

/** Opens a signed message without checking who signed it: { content, certs, attributes }. */
export function openMessage(der) {
  const outer = read(der).kids;
  if (!isOid(outer[0], OID.signed)) throw new Error('This is not a signed message.');
  const parts = outer[1].kids[0].kids;
  const inner = parts[2].kids;
  const signers = parts[parts.length - 1].kids;
  const attributes = {};
  const signed = signers[0]?.kids.find((k) => k.tag === 0xa0);
  for (const a of signed?.kids || []) attributes[a.kids[0].raw.toString('hex')] = a.kids[1].kids[0]?.body;
  return {
    content: inner[1] ? bytesOf(inner[1].kids[0]) : Buffer.alloc(0),
    certs: parts.filter((p) => p.tag === 0xa0).flatMap((p) => p.kids.map((k) => k.raw)),
    attribute: (id) => attributes[oid(id).toString('hex')],
  };
}

/** Encrypts `content` so that only the owner of the certificate reads it, with 'aes256', 'aes128' or 'des3'. */
export function encryptFor(certDer, content, method = 'aes128') {
  const { serial, issuer } = certFields(certDer);
  const [name, size, block] = { aes256: ['aes-256-cbc', 32, 16], aes128: ['aes-128-cbc', 16, 16], des3: ['des-ede3-cbc', 24, 8] }[method];
  const key = crypto.randomBytes(size);
  const iv = crypto.randomBytes(block);
  const cipher = crypto.createCipheriv(name, key, iv);
  const secret = Buffer.concat([cipher.update(content), cipher.final()]);
  const wrapped = crypto.publicEncrypt({ key: new crypto.X509Certificate(certDer).publicKey, padding: crypto.constants.RSA_PKCS1_PADDING }, key);
  return seq(oid(OID.enveloped), tlv(0xa0, seq(
    int(0),
    set(seq(int(0), seq(issuer, serial), seq(oid(OID.rsa), nul()), octet(wrapped))),
    seq(oid(OID.data), seq(oid(OID[method]), octet(iv)), tlv(0x80, secret)),
  )));
}

export function decryptWith(key, der) {
  const parts = read(der).kids[1].kids[0].kids;
  const wrapped = parts[1].kids[0].kids[3].body;
  const [, algorithm, secret] = parts[2].kids;
  const [id, iv] = algorithm.kids;
  // The padding is taken off by hand: some Node builds refuse this older padding outright.
  const block = crypto.privateDecrypt({ key, padding: crypto.constants.RSA_NO_PADDING }, wrapped);
  const contentKey = block.subarray(block.indexOf(0, 2) + 1);
  const data = bytesOf(secret);
  const gcm = isOid(id, OID.gcm256) ? 'aes-256-gcm' : isOid(id, OID.gcm128) ? 'aes-128-gcm' : '';
  if (gcm) {
    const d = crypto.createDecipheriv(gcm, contentKey, iv.kids[0].body);
    d.setAuthTag(data.subarray(-16));
    return Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
  }
  // step-ca and other SCEP servers answer with plain DES unless told otherwise. Node no longer
  // has it, but triple DES with the same key three times is exactly that.
  const des = isOid(id, OID.des);
  const cipher = isOid(id, OID.aes256) ? 'aes-256-cbc' : isOid(id, OID.aes128) ? 'aes-128-cbc' : des || isOid(id, OID.des3) ? 'des-ede3-cbc' : '';
  if (!cipher) throw new Error('the server encrypted its answer in a way the simulator does not know');
  const d = crypto.createDecipheriv(cipher, des ? Buffer.concat([contentKey, contentKey, contentKey]) : contentKey, iv.body);
  return Buffer.concat([d.update(data), d.final()]);
}
