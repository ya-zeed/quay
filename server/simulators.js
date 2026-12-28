// Hands the simulators' programs, and the certificate authority they share, to the compose builder.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { makeCa } from '../simulators/der.mjs';
import { provideSimulators } from '../shared/simulators.js';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'simulators');
const MONTH = 30 * 24 * 60 * 60 * 1000;

/**
 * Every install has an authority of its own, made on first use. Only containers linked to a
 * simulator on this machine are told to trust it, and it never enters a production file.
 */
function authority(dataDir) {
  const file = path.join(dataDir, 'simulator-ca.json');
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const cert = new crypto.X509Certificate(saved.cert);
    if (new Date(cert.validTo) - Date.now() > MONTH && cert.checkPrivateKey(crypto.createPrivateKey(saved.key))) return saved;
  } catch { /* none yet, or one that cannot be read */ }
  const made = makeCa();
  fs.writeFileSync(`${file}.new`, JSON.stringify(made), { mode: 0o600 });
  fs.renameSync(`${file}.new`, file);
  return made;
}

/** Loads the kit once; returns what the page needs to build the same files. */
export function loadSimulators(dataDir) {
  const files = {};
  for (const name of fs.readdirSync(source).filter((n) => n.endsWith('.mjs')).sort()) files[name] = fs.readFileSync(path.join(source, name), 'utf8').replace(/\r\n/g, '\n');
  const kit = { files, ca: authority(dataDir) };
  provideSimulators(kit);
  return kit;
}
