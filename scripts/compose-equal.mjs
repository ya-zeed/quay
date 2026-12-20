// Asks Docker Compose itself to read two compose files and reports whether it sees the
// same services in both. Usage: node scripts/compose-equal.mjs <a.yml> <b.yml>
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const read = (file) => {
  // The same project folder for both, so relative paths resolve alike.
  const out = execFileSync('docker', ['compose', '-f', file, '--project-directory', path.dirname(path.resolve(process.argv[2])), 'config', '--format', 'json'], { encoding: 'utf8' });
  return JSON.parse(out);
};
const sorted = (value) => {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sorted(value[k])]));
  return value;
};

const a = read(process.argv[2]);
const b = read(process.argv[3]);
let different = 0;
for (const id of new Set([...Object.keys(a.services), ...Object.keys(b.services)])) {
  const left = a.services[id] || {};
  const right = b.services[id] || {};
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].filter((k) => JSON.stringify(sorted(left[k])) !== JSON.stringify(sorted(right[k])));
  different += keys.length;
  console.log(keys.length ? `${id}: differs in ${keys.join(', ')}\n   ${keys.map((k) => `${k}: ${JSON.stringify(left[k])}\n   ${' '.repeat(k.length)}  ${JSON.stringify(right[k])}`).join('\n   ')}` : `${id}: the same`);
}
for (const key of ['networks', 'volumes']) {
  if (JSON.stringify(sorted(a[key])) !== JSON.stringify(sorted(b[key]))) {
    different += 1;
    console.log(`${key} differ: ${JSON.stringify(a[key])} vs ${JSON.stringify(b[key])}`);
  }
}
console.log(`differences as Docker Compose reads them: ${different}`);
process.exit(different ? 1 : 0);
