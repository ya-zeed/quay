// Imports a compose file into Quay's model, exports it again and reports, service by
// service, anything that came out different. Usage: node scripts/roundtrip-check.mjs <file> [out]
import fs from 'node:fs';
import YAML from 'yaml';
import { buildCompose, parseCompose } from '../shared/compose.js';

const [file, outFile] = process.argv.slice(2);
if (!file) {
  console.error('Give the path of a compose file.');
  process.exit(2);
}
const text = fs.readFileSync(file, 'utf8');
const parsed = parseCompose(text);
const built = buildCompose(parsed, { mode: 'local', externalizeSecrets: false });
const before = YAML.parse(text);
const after = YAML.parse(built.yaml);

console.log(`name: ${parsed.name}`);
console.log(`kinds: ${parsed.services.map((s) => `${s.id}=${s.kind}`).join(', ')}`);
let different = 0;
for (const id of Object.keys(before.services)) {
  const a = before.services[id];
  const b = after.services[id] || {};
  const diffs = [];
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) diffs.push(`${key}: ${JSON.stringify(a[key])}  =>  ${JSON.stringify(b[key])}`);
  }
  different += diffs.length;
  console.log(diffs.length ? `${id}\n   ${diffs.join('\n   ')}` : `${id}: identical`);
}
for (const key of ['networks', 'volumes']) {
  if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
    different += 1;
    console.log(`top-level ${key}: ${JSON.stringify(before[key])}  =>  ${JSON.stringify(after[key])}`);
  }
}
const errors = built.issues.filter((i) => i.level === 'error');
console.log(`errors: ${errors.length ? errors.map((i) => `${i.service}: ${i.message}`).join('; ') : 'none'}`);
console.log(`differences: ${different}`);
if (outFile) fs.writeFileSync(outFile, built.yaml);
