// Certificates for services that Quay configures for TLS (the MQTT broker's mqtts listener).
// Reads what a certificate is for, checks that a key belongs to it, and can make a
// self-signed one with the openssl tool on this machine.
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

class Refused extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 400;
  }
}

const DNS_NAME = /^(\*\.)?([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** What a certificate says about itself, and whether the key (when given) belongs to it. */
export function describeCertificate(certPem, keyPem) {
  let cert;
  try {
    cert = new X509Certificate(String(certPem || ''));
  } catch {
    throw new Refused('That is not a certificate. Paste the whole block, from "-----BEGIN CERTIFICATE-----" to "-----END CERTIFICATE-----".');
  }
  let keyMatches = null;
  if (keyPem) {
    let key;
    try {
      key = createPrivateKey(String(keyPem));
    } catch {
      throw new Refused('That is not a private key Quay can read. Paste the whole block, and remove any passphrase from the key first.');
    }
    keyMatches = cert.checkPrivateKey(key);
    if (!keyMatches) throw new Refused('The private key does not belong to this certificate.');
  }
  const names = String(cert.subjectAltName || '')
    .split(',')
    .map((part) => part.trim().replace(/^(DNS|IP Address):/, ''))
    .filter(Boolean);
  const common = /CN=([^\n,]+)/.exec(cert.subject || '')?.[1];
  const expires = new Date(cert.validTo);
  return {
    names: names.length ? names : common ? [common] : [],
    expires: expires.toISOString(),
    daysLeft: Math.floor((expires.getTime() - Date.now()) / 86400000),
    selfSigned: cert.subject === cert.issuer,
    issuer: /CN=([^\n,]+)/.exec(cert.issuer || '')?.[1] || '',
    keyMatches,
  };
}

const run = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 20000 }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(stdout)));
  });

/** A self-signed certificate and key for the given DNS names and IP addresses. */
export async function selfSignedCertificate(rawNames, days = 825) {
  const names = [...new Set((rawNames || []).map((n) => String(n).trim()).filter(Boolean))];
  if (!names.length) throw new Refused('Give at least one name for the certificate, such as the service name or the domain clients use.');
  if (names.length > 20) throw new Refused('A certificate can list at most 20 names here.');
  const alt = names.map((name) => {
    const ip = IPV4.exec(name);
    if (ip && ip.slice(1).every((n) => Number(n) <= 255)) return `IP:${name}`;
    if (DNS_NAME.test(name) && name.length <= 253) return `DNS:${name}`;
    throw new Refused(`"${name}" is not a host name or an IPv4 address.`);
  });
  const validFor = Math.min(Math.max(Number(days) || 825, 1), 3650);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quay-cert-'));
  const certFile = path.join(dir, 'server.crt');
  const keyFile = path.join(dir, 'server.key');
  try {
    await run('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', String(validFor),
      '-subj', `/CN=${names[0].replace(/^\*\./, '')}`,
      '-addext', `subjectAltName=${alt.join(',')}`,
      '-addext', 'keyUsage=digitalSignature,keyEncipherment',
      '-addext', 'extendedKeyUsage=serverAuth',
      '-keyout', keyFile, '-out', certFile,
    ]);
    const cert = fs.readFileSync(certFile, 'utf8');
    const key = fs.readFileSync(keyFile, 'utf8');
    return { cert, key, ...describeCertificate(cert, key) };
  } catch (err) {
    if (err instanceof Refused) throw err;
    if (err.code === 'ENOENT') {
      throw new Refused('Making a certificate needs the openssl tool, which is not installed on the machine Quay runs on. Install it, or paste a certificate and key of your own.');
    }
    throw new Refused(`openssl could not make the certificate: ${String(err.stderr || err.message).trim().split('\n').pop()}`);
  } finally {
    // The key only ever lives in this folder for a moment.
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
