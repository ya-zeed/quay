// Run before Quay starts: installs dependencies and builds the interface when an update
// changed them. Does nothing, quickly, when everything is in place.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { builtId, sourceId } from '../server/build.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const npm = (...args) => {
  // npm is a script on Windows, which only a shell can start.
  const { status } = spawnSync(`npm ${args.join(' ')}`, { cwd: root, stdio: 'inherit', shell: true });
  if (status !== 0) {
    console.error(`npm ${args.join(' ')} failed.`);
    process.exit(1);
  }
};

const mark = path.join(root, 'node_modules', '.quay-lock');
const lock = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'package-lock.json'), 'latin1').replace(/\r\n/g, '\n')).digest('hex');
if (!fs.existsSync(mark) || fs.readFileSync(mark, 'utf8') !== lock) {
  console.log('Installing dependencies. This takes about a minute the first time.');
  npm('install', '--no-audit', '--no-fund', '--include=dev');
  fs.writeFileSync(mark, lock);
}
if (builtId(root) !== sourceId(root)) {
  console.log('Building the interface...');
  npm('run', 'build');
}
