import test from 'node:test';
import assert from 'node:assert/strict';
import YAML from 'yaml';
import { FILL_IN, buildCompose } from '../shared/compose.js';
import { buildHandoff } from '../shared/handoff.js';
import { ONCE_SETUP, ONCE_VOLUME, onceProblems, onceScript, onceServiceName } from '../shared/once.js';
import { TAG_OK, buildRelease, defaultTag, releaseImage } from '../shared/release.js';
import { createService, starterStack } from '../shared/templates.js';

test('each service gets its own env file and the compose file holds no values', () => {
  const stack = starterStack();
  const built = buildCompose(stack, { mode: 'production', envFiles: true });
  const doc = YAML.parse(built.yaml);
  for (const svc of stack.services) {
    assert.equal(doc.services[svc.id].environment, undefined, svc.id);
    if (svc.env.some((e) => e.key)) assert.equal(doc.services[svc.id].env_file, `./env/${svc.id}.env`);
  }
  // No password is written in the compose file.
  assert.ok(!/change-me/.test(built.yaml));

  // References are followed to real values, the way the file is read at start.
  const api = built.envFiles.find((f) => f.service === 'api-1');
  assert.match(api.text, /^DATABASE_URL=postgres:\/\/[^$\s]+:[^$\s]+@postgres:5432\/[^$\s]+$/m);
  assert.ok(!api.text.includes('${{'));
  // The copy for a bundle without secrets marks them instead of leaving them empty.
  assert.match(api.blanked, new RegExp(`^DATABASE_URL=${FILL_IN}$`, 'm'));
  assert.match(api.blanked, new RegExp(`^JWT_SECRET=${FILL_IN}$`, 'm'));
  assert.ok(api.secrets >= 2);
  const pg = built.envFiles.find((f) => f.service === 'postgres');
  assert.match(pg.blanked, /^POSTGRES_USER=\w+$/m);

  // The .env next to the compose file keeps only what the file itself reads. NanoMDM's
  // start command names its API key and a database address with the password in it;
  // JWT_SECRET is only ever a variable, so it stays out.
  assert.match(doc.services.nanomdm.command, /-api \$\{NANOMDM_API_KEY\}/);
  assert.match(doc.services.nanomdm.command, /:\$\{POSTGRES_PASSWORD\}@postgres/);
  assert.match(built.env, /^NANOMDM_API_KEY=/m);
  assert.match(built.env, /^POSTGRES_PASSWORD=/m);
  assert.ok(!/^JWT_SECRET=/m.test(built.env));
  assert.deepEqual(built.secrets.map((x) => x.name).sort(), ['NANOMDM_API_KEY', 'POSTGRES_PASSWORD']);

  // Without the option nothing changes.
  const inline = buildCompose(stack, { mode: 'production' });
  assert.equal(inline.envFiles.length, 0);
  assert.ok(YAML.parse(inline.yaml).services.postgres.environment);

  const notes = buildHandoff(stack, { mode: 'production', envFiles: true }, built, { files: built.envFiles.map((f) => ({ name: f.name, text: f.blanked })) });
  assert.match(notes, /replace every `__FILL_IN__` in `env\/api-1\.env`/);
});

test('a value with spaces or quotes survives the env file', () => {
  const svc = createService('custom', []);
  svc.source.image = 'alpine:3.20';
  svc.env = [{ key: 'GREETING', value: "it's a $$5 test", secret: false }, { key: 'PLAIN', value: 'a-b_c.1', secret: false }];
  const built = buildCompose({ version: 1, name: 'x', services: [svc], extraTop: {} }, { mode: 'production', envFiles: true });
  assert.match(built.envFiles[0].text, /^GREETING='it\\'s a \$5 test'$/m);
  assert.match(built.envFiles[0].text, /^PLAIN=a-b_c\.1$/m);
});

test('when Quay deploys, run-once tasks are one-shot services that leave a marker', () => {
  const stack = starterStack();
  const api = stack.services.find((s) => s.id === 'api-1');
  const pg = stack.services.find((s) => s.id === 'postgres');
  api.once = [{ name: 'seed', command: 'npm run seed', when: 'before' }, { name: '', command: '' }];
  pg.once = [{ name: 'extensions', command: 'psql -c "create extension if not exists pgcrypto"', when: 'after' }];

  const built = buildCompose(stack, { mode: 'local', externalizeSecrets: false, envFiles: true });
  const doc = YAML.parse(built.yaml);
  const seed = doc.services['api-1-seed'];
  const ext = doc.services['postgres-extensions'];
  assert.ok(seed && ext);
  assert.deepEqual(built.once.map((o) => `${o.service}/${o.task}/${o.when}`).sort(), ['api-1/seed/before', 'postgres/extensions/after']);

  // Before: the task has what the service waits for, and the service waits for the task.
  assert.equal(doc.services['api-1'].depends_on['api-1-seed'].condition, 'service_completed_successfully');
  assert.ok(seed.depends_on.postgres);
  assert.equal(seed.depends_on[ONCE_SETUP].condition, 'service_completed_successfully');
  // After: the task waits for the service to be healthy.
  assert.equal(ext.depends_on.postgres.condition, 'service_healthy');
  assert.equal(doc.services.postgres.depends_on?.['postgres-extensions'], undefined);

  // Same image, variables and storage; no ports, no health check, never restarted.
  assert.deepEqual(seed.env_file, doc.services['api-1'].env_file);
  assert.equal(ext.image, doc.services.postgres.image);
  assert.ok(ext.volumes.includes('postgres-data:/var/lib/postgresql/data'));
  assert.ok(ext.volumes.includes(`${ONCE_VOLUME}:/quay-once`));
  for (const job of [seed, ext]) {
    assert.equal(job.restart, 'no');
    assert.equal(job.ports, undefined);
    assert.equal(job.healthcheck, undefined);
    assert.equal(job.container_name, undefined);
    assert.deepEqual(job.entrypoint.slice(0, 2), ['sh', '-c']);
  }
  assert.match(seed.entrypoint[2], /if \[ -f \/quay-once\/api-1\.seed\.done \]/);
  assert.match(seed.entrypoint[2], /\(\nnpm run seed\n\)\ntouch \/quay-once\/api-1\.seed\.done/);

  // One root step opens the marker folder, with an image the stack already has.
  const setup = doc.services[ONCE_SETUP];
  assert.equal(setup.user, '0');
  assert.equal(setup.network_mode, 'none');
  assert.ok(Object.values(doc.services).some((s) => s !== setup && s.image === setup.image));
  assert.ok(ONCE_VOLUME in doc.volumes);

  // Quay's own deploy carries them too.
  const local = YAML.parse(buildCompose(stack, { mode: 'local', externalizeSecrets: false }).yaml);
  assert.ok(local.services['api-1-seed'] && local.services[ONCE_SETUP]);
  // A built service and its task share one image name, so the build happens once.
  assert.equal(local.services['api-1-seed'].image, local.services['api-1'].image);
  assert.deepEqual(local.services['api-1-seed'].build, local.services['api-1'].build);

  // A stack without tasks gains nothing.
  const plain = YAML.parse(buildCompose(starterStack(), { mode: 'production' }).yaml);
  assert.equal(plain.services[ONCE_SETUP], undefined);
  assert.equal(plain.volumes[ONCE_VOLUME], undefined);
});

test('the production file holds only the services, and start.sh runs the steps', () => {
  const stack = starterStack();
  const by = (id) => stack.services.find((s) => s.id === id);
  by('api-1').once = [{ name: 'seed', command: 'npm run seed -- "${{JWT_SECRET}}" ${{postgres.POSTGRES_DB}} $$HOME', when: 'before' }];
  by('postgres').once = [{ name: 'ext', command: 'psql -c "create extension pgcrypto"', when: 'after' }];
  const r = buildRelease(stack, { tag: '1' });
  for (const built of [r.built, buildCompose(stack, { envFiles: true })]) {
    const doc = YAML.parse(built.yaml);
    assert.deepEqual(Object.keys(doc.services).sort(), stack.services.map((s) => s.id).sort());
    assert.ok(!/quay|entrypoint|expose/.test(built.yaml.replace(/quay-start\.sh/g, '')), 'nothing of Quay is left in the file');
    assert.equal(built.yaml.match(/max-size/g).length, 1);
    assert.deepEqual(doc.services.postgres.logging, doc['x-logging']);
  }
  assert.match(r.built.yaml, /  # PostgreSQL, used by api-1, api-2 and nanomdm\n  postgres:/);

  const text = (name) => r.files.find((f) => f.name === name).text;
  // A password stays a variable of the container; the rest is filled in.
  assert.match(text('setup/api-1-seed.sh'), /\nnpm run seed -- "\$\{JWT_SECRET\}" app \$HOME\n$/);
  const start = text('start.sh');
  const at = (s) => { assert.ok(start.includes(s), s); return start.indexOf(s); };
  assert.ok(at("step 'seed' 'api-1' 'setup/api-1-seed.sh'") < at('docker compose up -d --remove-orphans'));
  assert.ok(at("step 'ext' 'postgres' 'setup/postgres-ext.sh'") > at("\nwait_for 'web'"));

  // A password that would end up in a plain file is refused, with what to do instead.
  by('api-1').once[0].command = 'seed ${{postgres.POSTGRES_PASSWORD}}';
  assert.match(buildCompose(stack).issues.find((i) => i.level === 'error').message, /Give api-1 a variable/);
  by('api-1').once[0].command = "seed '${{JWT_SECRET}}'";
  assert.match(buildCompose(stack).issues.find((i) => i.level === 'error').message, /outside single quotes/);
});

test('run-once names are checked and never collide with a service', () => {
  const stack = starterStack();
  const api = stack.services.find((s) => s.id === 'api-1');
  assert.deepEqual(onceProblems({ once: [{ name: 'Seed DB', command: 'x' }] }).length, 1);
  assert.match(onceProblems({ once: [{ name: 'a', command: 'x' }, { name: 'a', command: 'y' }] })[0], /Two run-once tasks/);
  assert.match(onceProblems({ once: [{ name: 'a', command: '  ' }] })[0], /has no command/);
  assert.deepEqual(onceProblems({ once: [{ name: '', command: '' }] }), []);
  api.once = [{ name: 'Seed DB', command: 'x' }];
  assert.ok(buildCompose(stack).issues.some((i) => i.level === 'error' && i.service === 'api-1' && /needs a name/.test(i.message)));

  // A task named like "<service>-<name>" of an existing service gets a longer name.
  const two = { services: [{ id: 'api' }, { id: 'api-seed' }] };
  assert.equal(onceServiceName(two, { id: 'api' }, { name: 'seed' }), 'api-once-seed');
  assert.equal(onceServiceName(two, { id: 'api' }, { name: 'migrate' }), 'api-migrate');
  assert.match(onceScript('api', { name: 'seed', command: ' exit 0 ' }), /\(\nexit 0\n\)/);
});

test('a release ships every image under one tag with an installer', () => {
  const stack = starterStack();
  stack.services.find((s) => s.id === 'api-1').once = [{ name: 'seed', command: 'npm run seed', when: 'before' }];
  assert.ok(TAG_OK.test('1.4.0') && TAG_OK.test(defaultTag()) && TAG_OK.test('rc_1'));
  assert.ok(!TAG_OK.test('-x') && !TAG_OK.test('.x') && !TAG_OK.test('a b') && !TAG_OK.test('') && !TAG_OK.test('a:b'));
  assert.equal(releaseImage({ name: 'My Stack' }, 'API_1', '1.0'), 'my-stack/api_1:1.0');

  const r = buildRelease(stack, { tag: '1.4.0' });
  assert.equal(r.folder, `${stack.name}-1.4.0`);
  const names = r.files.map((f) => f.name);
  for (const want of ['docker-compose.yml', 'start.sh', 'install.sh', 'IMAGES.txt', 'DEPLOY.md', 'env/api-1.env', 'env/postgres.env', '.env']) assert.ok(names.includes(want), want);
  const doc = YAML.parse(r.files.find((f) => f.name === 'docker-compose.yml').text);
  // Nothing is built or pulled on the server.
  for (const [id, svc] of Object.entries(doc.services)) {
    assert.equal(svc.build, undefined, id);
    assert.equal(svc.pull_policy, 'never', id);
    assert.match(svc.image, new RegExp(`^${stack.name}/[a-z0-9._-]+:1\\.4\\.0$`), id);
  }
  // The built services no longer raise "no registry image" warnings.
  assert.ok(!r.built.issues.some((i) => /registry|Built from source/i.test(i.message)));

  const install = r.files.find((f) => f.name === 'install.sh');
  assert.equal(install.mode, 0o755);
  assert.match(install.text, /^#!\/bin\/sh\n/);
  assert.match(install.text, /docker load -i images\.tar/);
  assert.match(install.text, /exec sh start\.sh/);
  const start = r.files.find((f) => f.name === 'start.sh');
  assert.ok(!/docker compose pull/.test(start.text));
  assert.ok(start.text.includes(`grep -l '=${FILL_IN}$' .env env/*.env`));
  assert.equal(r.files.find((f) => f.name === 'env/api-1.env').mode, 0o600);
  assert.match(r.files.find((f) => f.name === 'env/postgres.env').text, /^POSTGRES_PASSWORD=change-me$/m);
  const notes = r.files.find((f) => f.name === 'DEPLOY.md').text;
  assert.match(notes, /sh install\.sh/);
  assert.match(notes, /`setup\/api-1-seed\.sh`: before api-1 starts/);
  assert.match(r.files.find((f) => f.name === 'IMAGES.txt').text, new RegExp(`${stack.name}/postgres:1\\.4\\.0`));

  // Without secrets every secret is marked, in the env files and in .env.
  const bare = buildRelease(stack, { tag: '1.4.0', includeSecrets: false });
  assert.match(bare.files.find((f) => f.name === 'env/postgres.env').text, new RegExp(`^POSTGRES_PASSWORD=${FILL_IN}$`, 'm'));
  assert.match(bare.files.find((f) => f.name === '.env').text, new RegExp(`^NANOMDM_API_KEY=${FILL_IN}$`, 'm'));
  assert.ok(!bare.files.some((f) => /change-me/.test(f.text) && f.name !== 'DEPLOY.md'));
});

test('an env file edited for production changes production only, and references follow', async () => {
  const { editServiceEnv, editRootEnv, clearProductionEnv } = await import('../shared/envedit.js');
  const { parseEnvText } = await import('../shared/prodenv.js');
  const stack = starterStack();
  const options = { envFiles: true };
  const file = (s, id) => buildCompose(s, options).envFiles.find((f) => f.service === id).text;

  // Saving the file as it is changes nothing.
  assert.deepEqual(editServiceEnv(stack, 'postgres', file(stack, 'postgres'), options).production.env, {});

  const edited = `${file(stack, 'postgres').replace(/POSTGRES_PASSWORD=.*/, "POSTGRES_PASSWORD='pr0d \\'quoted\\' $ecret'")}TZ=Asia/Riyadh\n`.replace(/POSTGRES_DB=.*\n/, '');
  const r = editServiceEnv(stack, 'postgres', edited, options);
  assert.deepEqual(r.production.env.postgres, { POSTGRES_PASSWORD: "pr0d 'quoted' $$ecret", TZ: 'Asia/Riyadh', POSTGRES_DB: null });
  const prod = { ...stack, production: r.production };

  const rows = Object.fromEntries(parseEnvText(file(prod, 'postgres')).rows.map((x) => [x.key, x.value]));
  assert.equal(rows.POSTGRES_PASSWORD, "pr0d 'quoted' $ecret");
  assert.equal(rows.TZ, 'Asia/Riyadh');
  assert.ok(!('POSTGRES_DB' in rows));
  // A service that refers to the password gets the production one.
  assert.match(file(prod, 'api-1'), /DATABASE_URL='postgres:\/\/app:pr0d \\'quoted\\' \$ecret@postgres/);
  // Editing the edited file again without a change keeps the same production values.
  assert.deepEqual(editServiceEnv(prod, 'postgres', file(prod, 'postgres'), options).production.env.postgres, r.production.env.postgres);
  // This machine and the release of the canvas values are untouched.
  assert.ok(!/pr0d/.test(buildCompose(prod, { mode: 'local', externalizeSecrets: false }).yaml));
  assert.ok(buildRelease(prod, { tag: '1.0.0' }).files.find((f) => f.name === 'env/postgres.env').text.includes('pr0d'));
  assert.deepEqual(clearProductionEnv(prod, 'postgres').env, {});

  // The .env next to the compose file: a changed name goes to the service that owns it.
  const built = buildCompose(stack, options);
  const root = editRootEnv(stack, built.env.replace(/^NANOMDM_API_KEY=.*$/m, 'NANOMDM_API_KEY=k-9f2c'), options);
  assert.deepEqual(root.production.env, { nanomdm: { NANOMDM_API_KEY: 'k-9f2c' } });
  assert.ok(editRootEnv(stack, `${built.env}\nNEW_NAME=1\n`, options).errors.some((e) => /NEW_NAME is not read/.test(e.message)));

  // Lines that cannot be read are reported with their number.
  assert.match(editServiceEnv(stack, 'postgres', 'A=1\nnot a line\n', options).errors[0].message, /Line 2/);
  assert.match(editServiceEnv(stack, 'postgres', 'A=1\nA=2\n', options).errors[0].message, /already set on line 1/);
  assert.match(editServiceEnv(stack, 'postgres', '1A=1\n', options).errors[0].message, /not a valid name/);
});

test('the one script holds every file, and is valid shell', async () => {
  const { execFileSync, spawnSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { buildScript } = await import('../shared/script.js');
  const stack = starterStack();
  stack.services.push(createService('iphone'));
  const api = stack.services.find((s) => s.id === 'api-1');
  api.once = [{ name: 'seed', when: 'after', command: 'echo 1\nQUAY_END\nnpm run seed' }];
  api.volumes.push({ type: 'bind', source: './certs', target: '/certs', readOnly: true });
  const full = buildScript(stack, { registryImages: true });
  assert.equal(full.name, `deploy-${stack.name}.sh`);
  assert.match(full.text, /need '\.\/certs' 'api-1'/);
  assert.match(full.text, /<<'QUAY_END_'\n# Runs once, when api-1 is up/);
  assert.ok(!full.text.includes('quay-sim') && !full.text.includes(FILL_IN + '\n'));
  const bare = buildScript(stack, { registryImages: true }, { includeSecrets: false });
  assert.ok(!/change-me/.test(bare.text));

  // Runs against a Docker that only says yes, up to the files it writes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quay-script-'));
  try {
    fs.writeFileSync(path.join(dir, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
    const run = (script) => { fs.writeFileSync(path.join(dir, 's.sh'), script); return spawnSync('sh', [path.join(dir, 's.sh')], { env, encoding: 'utf8' }); };
    execFileSync('sh', ['-n', '-c', full.text]);
    const first = run(bare.text);
    assert.equal(first.status, 1);
    assert.match(first.stderr, /env\/postgres\.env/);
    const at = path.join(dir, stack.name);
    assert.equal(fs.readFileSync(path.join(at, 'docker-compose.yml'), 'utf8'), bare.built.yaml);
    assert.equal(fs.statSync(path.join(at, 'env/postgres.env')).mode & 0o777, 0o600);
    // What was filled in on the server survives the next run.
    const pg = path.join(at, 'env/postgres.env');
    fs.writeFileSync(pg, fs.readFileSync(pg, 'utf8').replace(`POSTGRES_PASSWORD=${FILL_IN}`, "POSTGRES_PASSWORD='a=b $c'"));
    run(bare.text);
    assert.match(fs.readFileSync(pg, 'utf8'), /^POSTGRES_PASSWORD='a=b \$c'$/m);
    assert.match(run(full.text).stderr, /\.\/certs {3}\(for api-1\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
