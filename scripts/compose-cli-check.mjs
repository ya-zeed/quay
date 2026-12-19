// Runs the generated files through `docker compose config`, the same parser production uses.
// Skips quietly when the docker CLI is not installed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCompose } from '../shared/compose.js';
import { starterStack } from '../shared/templates.js';

if (spawnSync('docker', ['compose', 'version']).status !== 0) {
  console.log('docker compose is not available; skipping.');
  process.exit(0);
}

let failed = false;
for (const options of [
  { mode: 'production' },
  { mode: 'production', externalizeSecrets: false, registryImages: false },
  { mode: 'local', externalizeSecrets: false },
]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quay-ci-'));
  const built = buildCompose(starterStack(), options);
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), built.yaml);
  fs.writeFileSync(path.join(dir, '.env'), built.env);
  const result = spawnSync('docker', ['compose', '--project-directory', dir, '-f', path.join(dir, 'docker-compose.yml'), 'config', '-q'], { encoding: 'utf8' });
  const label = JSON.stringify(options);
  if (result.status === 0) console.log(`ok   ${label}`);
  else {
    failed = true;
    console.error(`FAIL ${label}\n${result.stderr}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
