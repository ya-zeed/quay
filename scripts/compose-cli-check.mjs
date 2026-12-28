// Runs the generated files through `docker compose config`, the same parser production uses.
// Skips quietly when the docker CLI is not installed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCompose } from '../shared/compose.js';
import { releaseOptions } from '../shared/release.js';
import { createService, starterStack } from '../shared/templates.js';
import { linkNewSimulator } from '../shared/simulators.js';
import { loadSimulators } from '../server/simulators.js';

const kitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quay-ci-kit-'));
loadSimulators(kitDir);
fs.rmSync(kitDir, { recursive: true, force: true });

// The starter stack with every simulator, and NanoMDM and a backend sent to them.
function withSims() {
  const stack = starterStack();
  for (const kind of ['apple-server', 'google-server', 'iphone', 'samsung']) {
    stack.services.push(createService(kind, stack.services.map((s) => s.id)));
    linkNewSimulator(stack, kind);
  }
  const link = (from, to) => stack.services.find((s) => s.id === from).dependsOn.push({ service: to, condition: 'auto' });
  link('nanomdm', 'apple-server');
  link('api-2', 'google-server');
  return stack;
}

// The starter stack with a run-once task before a service and one after it.
function withTasks() {
  const stack = starterStack();
  const api = stack.services.find((s) => s.kind === 'nestjs');
  api.once = [{ name: 'seed', command: 'npm run seed', when: 'before' }, { name: 'warm', command: 'echo "$$HOSTNAME is up"', when: 'after' }];
  return stack;
}

if (spawnSync('docker', ['compose', 'version']).status !== 0) {
  console.log('docker compose is not available; skipping.');
  process.exit(0);
}

let failed = false;
for (const [label0, stack, options] of [
  ['', starterStack(), { mode: 'production' }],
  ['', starterStack(), { mode: 'production', externalizeSecrets: false, registryImages: false }],
  ['', starterStack(), { mode: 'local', externalizeSecrets: false }],
  ['env files ', starterStack(), { mode: 'production', envFiles: true }],
  ['run-once tasks ', withTasks(), { mode: 'production', envFiles: true }],
  ['run-once tasks, local ', withTasks(), { mode: 'local', externalizeSecrets: false, inlineGenerated: true }],
  ['simulators, local ', withSims(), { mode: 'local', externalizeSecrets: false, inlineGenerated: true }],
  ['simulators, production ', withSims(), { mode: 'production', envFiles: true }],
  ['release ', withTasks(), releaseOptions(withTasks(), '1.0.0')],
]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quay-ci-'));
  const built = buildCompose(stack, options);
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), built.yaml);
  fs.writeFileSync(path.join(dir, '.env'), built.env);
  for (const f of built.envFiles) {
    fs.mkdirSync(path.join(dir, 'env'), { recursive: true });
    fs.writeFileSync(path.join(dir, f.name), f.text);
  }
  const result = spawnSync('docker', ['compose', '--project-directory', dir, '-f', path.join(dir, 'docker-compose.yml'), 'config', '-q'], { encoding: 'utf8' });
  const label = `${label0}${JSON.stringify({ ...options, imageOverrides: options.imageOverrides ? '…' : undefined })}`;
  if (result.status === 0) console.log(`ok   ${label}`);
  else {
    failed = true;
    console.error(`FAIL ${label}\n${result.stderr}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
