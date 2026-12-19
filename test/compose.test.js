import test from 'node:test';
import assert from 'node:assert/strict';
import YAML from 'yaml';
import { buildCompose, parseCompose } from '../shared/compose.js';
import { starterStack } from '../shared/templates.js';

test('production export moves secrets to .env and resolves references', () => {
  const { yaml, env, envExample, issues } = buildCompose(starterStack());
  const doc = YAML.parse(yaml);
  assert.equal(Object.keys(doc.services).length, 8);
  assert.equal(doc.services.postgres.environment.POSTGRES_PASSWORD, '${POSTGRES_PASSWORD}');
  assert.equal(doc.services['api-1'].environment.DATABASE_URL, 'postgres://app:${POSTGRES_PASSWORD}@postgres:5432/app');
  assert.equal(doc.services['api-2'].environment.NANOMDM_API_KEY, '${NANOMDM_API_KEY}');
  assert.match(doc.services.nanomdm.command, /-api \$\{NANOMDM_API_KEY\} /);
  assert.match(env, /^POSTGRES_PASSWORD=change-me$/m);
  assert.match(envExample, /^POSTGRES_PASSWORD=$/m);
  assert.ok(!yaml.includes('change-me'));
  // dev-only ports are not published in production, build is replaced by the registry image
  assert.equal(doc.services.postgres.ports, undefined);
  assert.deepEqual(doc.services.postgres.expose, ['5432']);
  assert.equal(doc.services['api-1'].build, undefined);
  assert.equal(doc.services['api-1'].depends_on.postgres.condition, 'service_healthy');
  assert.equal(doc.services['api-2'].depends_on.nanomdm.condition, 'service_started');
  assert.ok(doc.volumes['postgres-data']);
  assert.equal(issues.filter((i) => i.level === 'error').length, 0);
});

test('local export keeps builds, dev ports and inline values', () => {
  const { yaml, env } = buildCompose(starterStack(), { mode: 'local', externalizeSecrets: false });
  const doc = YAML.parse(yaml);
  assert.equal(doc.services.postgres.environment.POSTGRES_PASSWORD, 'change-me');
  assert.deepEqual(doc.services.postgres.ports, ['5432:5432']);
  assert.equal(doc.services['api-1'].build, './api-1');
  assert.equal(doc.services['api-1'].logging, undefined);
  assert.equal(env, '');
});

test('same secret key with different values gets a per-service name', () => {
  const stack = starterStack();
  stack.services.find((s) => s.id === 'api-2').env.push({ key: 'JWT_SECRET', value: 'other', secret: true });
  const { yaml, env } = buildCompose(stack);
  const doc = YAML.parse(yaml);
  assert.equal(doc.services['api-1'].environment.JWT_SECRET, '${API_1_JWT_SECRET}');
  assert.equal(doc.services['api-2'].environment.JWT_SECRET, '${API_2_JWT_SECRET}');
  assert.match(env, /^API_2_JWT_SECRET=other$/m);
});

test('reports duplicate host ports, missing references and loops', () => {
  const stack = starterStack();
  stack.services.find((s) => s.id === 'api-2').ports[0].host = 3000;
  stack.services.find((s) => s.id === 'web').env.push({ key: 'X', value: '${{nope.Y}}', secret: false });
  stack.services.find((s) => s.id === 'postgres').dependsOn.push({ service: 'api-1', condition: 'auto' });
  const { issues } = buildCompose(stack);
  const errors = issues.filter((i) => i.level === 'error').map((i) => i.message).join('\n');
  assert.match(errors, /Host port 3000/);
  assert.match(errors, /does not exist/);
  assert.match(errors, /loop/);
});

test('imports a compose file and round-trips it', () => {
  const source = `
name: demo
services:
  api:
    build:
      context: ./api
      args: { NODE_VERSION: "22" }
    command: ["node", "dist/main.js"]
    environment:
      - DATABASE_URL=postgres://u:p@db:5432/app
      - PORT=3000
    ports: ["127.0.0.1:3000:3000", "9229"]
    depends_on: [db]
    networks: [backend]
    labels: { traefik.enable: "true" }
  db:
    image: postgres:16
    environment: { POSTGRES_PASSWORD: s3cret$$x }
    volumes: ["pgdata:/var/lib/postgresql/data", "./init.sql:/docker-entrypoint-initdb.d/init.sql:ro"]
    healthcheck: { test: ["CMD-SHELL", "pg_isready"], interval: 5s, retries: 3 }
    deploy: { resources: { limits: { memory: 512M } } }
networks:
  backend: {}
volumes:
  pgdata: {}
`;
  const stack = parseCompose(source);
  assert.equal(stack.name, 'demo');
  const api = stack.services.find((s) => s.id === 'api');
  const db = stack.services.find((s) => s.id === 'db');
  assert.equal(api.source.type, 'build');
  assert.deepEqual(api.source.buildExtra, { args: { NODE_VERSION: '22' } });
  assert.equal(api.command, 'node dist/main.js');
  assert.equal(api.env[0].secret, true);
  assert.deepEqual(api.ports[0], { host: '3000', container: '3000', protocol: 'tcp', hostIp: '127.0.0.1', access: 'public' });
  assert.equal(api.ports[1].access, 'internal');
  assert.deepEqual(api.extra.networks, ['backend']);
  assert.equal(db.kind, 'postgres');
  assert.equal(db.volumes[1].type, 'bind');
  assert.equal(db.volumes[1].readOnly, true);
  assert.equal(db.healthcheck.test, 'pg_isready');
  assert.equal(db.resources.memory, '512M');
  assert.ok(api.position.x < db.position.x);

  const out = YAML.parse(buildCompose(stack, { mode: 'local', externalizeSecrets: false }).yaml);
  assert.deepEqual(out.services.api.build, { args: { NODE_VERSION: '22' }, context: './api' });
  assert.deepEqual(out.services.api.ports, ['127.0.0.1:3000:3000']);
  assert.deepEqual(out.services.api.expose, ['9229']);
  assert.deepEqual(out.services.api.networks, ['backend']);
  assert.equal(out.services.api.depends_on.db.condition, 'service_healthy');
  assert.equal(out.services.db.environment.POSTGRES_PASSWORD, 's3cret$$x');
  assert.deepEqual(out.services.db.healthcheck.test, ['CMD-SHELL', 'pg_isready']);
  assert.equal(out.services.db.deploy.resources.limits.memory, '512M');
  assert.deepEqual(out.networks, { backend: {} });

  const prod = buildCompose(stack);
  assert.match(prod.env, /^POSTGRES_PASSWORD='s3cret\$x'$/m);
});

test('rejects text that is not a compose file', () => {
  assert.throws(() => parseCompose('hello: world'), /No "services" section/);
});

test('cards only attach to containers of their own stack', async () => {
  const { matchContainers } = await import('../shared/runtime.js');
  const stack = starterStack();
  const containers = [
    { id: 'a', name: 'mulem-postgres', project: 'mulem-api', service: 'postgres' },
    { id: 'b', name: 'my-stack-redis-1', project: 'my-stack', service: 'redis' },
    { id: 'c', name: 'mqtt', project: '', service: '' },
  ];
  const matched = matchContainers(stack, containers);
  assert.equal(matched.postgres, undefined);
  assert.equal(matched.redis.id, 'b');
  assert.equal(matched.mqtt.id, 'c');
  stack.services.find((s) => s.id === 'postgres').boundContainer = 'mulem-postgres';
  assert.equal(matchContainers(stack, containers).postgres.id, 'a');
});

test('deploy notes list images, secrets, host folders and start order', async () => {
  const { buildHandoff } = await import('../shared/handoff.js');
  const options = { mode: 'production', externalizeSecrets: true, registryImages: true, logRotation: true };
  const stack = starterStack();
  const built = buildCompose(stack, options);
  const notes = buildHandoff(stack, options, built);
  assert.match(notes, /`postgres:16-alpine` \(postgres\)/);
  assert.match(notes, /`POSTGRES_PASSWORD`, used by postgres, api-1, api-2, nanomdm/);
  assert.match(notes, /`\.\/mosquitto\/mosquitto\.conf` → `\/mosquitto\/config\/mosquitto\.conf` in mqtt \(read-only\)/);
  assert.match(notes, /`8080:80` \(web\)/);
  assert.ok(!/5432:5432/.test(notes));
  assert.match(notes, /postgres → redis → mqtt → api-1/);
  assert.match(notes, /- `postgres-data`/);
  assert.ok(!notes.includes('change-me'));
});

test('finds host ports held by other containers and describes docker events', async () => {
  const { findPortConflicts, activityFor, matchContainers } = await import('../shared/runtime.js');
  const stack = starterStack();
  const containers = [
    { id: 'x', name: 'mulem-postgres', state: 'running', project: 'mulem-api', service: 'postgres', ports: [{ host: '5432', container: '5432', protocol: 'tcp' }] },
    { id: 'y', name: 'my-stack-redis-1', state: 'running', project: 'my-stack', service: 'redis', ports: [{ host: '6379', container: '6379', protocol: 'tcp' }] },
  ];
  const matched = matchContainers(stack, containers);
  const conflicts = findPortConflicts(stack, containers, matched);
  assert.deepEqual(conflicts, [{ service: 'postgres', port: '5432', container: 'mulem-postgres' }]);

  const events = [
    { at: 1, action: 'start', detail: '', containerId: 'y', project: 'my-stack', service: 'redis', exitCode: null },
    { at: 2, action: 'die', detail: '', containerId: 'gone', project: 'my-stack', service: 'api-1', exitCode: 137 },
    { at: 3, action: 'die', detail: '', containerId: 'x', project: 'mulem-api', service: 'postgres', exitCode: 1 },
    { at: 4, action: 'health_status', detail: 'unhealthy', containerId: 'y', project: 'my-stack', service: 'redis', exitCode: null },
  ];
  const all = activityFor(stack, matched, events);
  assert.deepEqual(all.map((e) => `${e.service}: ${e.text}`), ['redis: Health check started failing', 'api-1: Exited with code 137', 'redis: Started']);
  assert.equal(all[1].tone, 'bad');
  assert.equal(activityFor(stack, matched, events, 'api-1').length, 1);
});

test('drift lists what differs between the canvas and a running container', async () => {
  const { findDrift, shellSplit } = await import('../shared/drift.js');
  assert.deepEqual(shellSplit(`node dist/main.js --name "two words" 'it''s' a\\ b`), ['node', 'dist/main.js', '--name', 'two words', 'its', 'a b']);
  const svc = { source: { type: 'image' } };
  const expected = {
    image: 'redis:7-alpine',
    restart: 'unless-stopped',
    command: 'redis-server --appendonly yes',
    environment: { MODE: 'one', PRICE: 'a$$b', FROM_HOST: '${HOSTNAME}' },
    ports: ['127.0.0.1:6379:6379', '9000'],
    volumes: ['data:/data', './conf:/etc/redis:ro'],
  };
  const actual = {
    image: 'redis:7-alpine',
    restart: 'unless-stopped',
    cmd: ['redis-server', '--appendonly', 'yes'],
    env: { MODE: 'one', PRICE: 'a$b', PATH: '/usr/bin', FROM_HOST: 'whatever' },
    ports: [{ hostIp: '127.0.0.1', host: '6379', container: '6379', protocol: 'tcp' }, { hostIp: '', host: '', container: '9000', protocol: 'tcp' }],
    mounts: ['/data', '/etc/redis'],
  };
  assert.deepEqual(findDrift(expected, actual, svc), []);

  const changed = findDrift(
    { ...expected, image: 'redis:8', restart: 'always', command: 'redis-server', environment: { MODE: 'two', NEW: 'x' }, ports: ['6380:6379'], volumes: ['data:/data', 'more:/more'] },
    actual,
    svc,
  );
  assert.deepEqual(changed.map((d) => d.field), ['image', 'variables', 'ports', 'command', 'restart', 'storage']);
  assert.match(changed[1].detail, /MODE, NEW/);
  // A service built from source gets its image name from compose, so the name is not compared.
  const built = { image: 'registry/x:1', restart: 'unless-stopped', ports: ['127.0.0.1:6379:6379'] };
  assert.deepEqual(findDrift(built, { ...actual, image: 'stack-api' }, { source: { type: 'build' } }), []);
});

test('proxy routes produce a Caddyfile and take web ports off the host in production', async () => {
  const { createService } = await import('../shared/templates.js');
  const { buildCaddyfile } = await import('../shared/compose.js');
  const stack = starterStack();
  const proxy = createService('proxy', stack.services.map((s) => s.id));
  proxy.routes = [
    { host: 'app.example.com', path: '', service: 'web', port: '80' },
    { host: 'app.example.com', path: '/api', service: 'api-1', port: '3000' },
    { host: 'mdm.office.lan', path: '/', service: 'nanomdm', port: '9000' },
  ];
  stack.services.push(proxy);

  const caddy = buildCaddyfile(proxy);
  assert.match(caddy, /app\.example\.com \{\n\tencode zstd gzip\n\thandle \/api\/\* \{\n\t\treverse_proxy api-1:3000\n\t\}\n\thandle \{\n\t\treverse_proxy web:80\n\t\}\n\}/);
  assert.match(caddy, /mdm\.office\.lan \{\n\ttls internal\n\tencode zstd gzip\n\treverse_proxy nanomdm:9000\n\}/);

  const prod = buildCompose(stack);
  const doc = YAML.parse(prod.yaml);
  assert.deepEqual(doc.services.proxy.ports, ['80:80', '443:443']);
  assert.equal(doc.services.web.ports, undefined);
  assert.deepEqual(doc.services.web.expose, ['80']);
  assert.equal(doc.services['api-1'].ports, undefined);
  assert.deepEqual(doc.services.mqtt.ports, ['1883:1883']);
  assert.equal(doc.services.proxy.depends_on.web.condition, 'service_started');
  assert.ok(doc.services.proxy.volumes.includes('./Caddyfile:/etc/caddy/Caddyfile:ro'));
  assert.deepEqual(prod.extraFiles.map((f) => f.name), ['Caddyfile']);
  assert.ok(prod.issues.some((i) => /placeholder domain/.test(i.message)));

  const open = YAML.parse(buildCompose(stack, { proxyOnly: false }).yaml);
  assert.deepEqual(open.services.web.ports, ['8080:80']);
  const local = YAML.parse(buildCompose(stack, { mode: 'local', externalizeSecrets: false, generatedDir: '/tmp/deploy/x' }).yaml);
  assert.ok(local.services.proxy.volumes.includes('/tmp/deploy/x/Caddyfile:/etc/caddy/Caddyfile:ro'));
  assert.deepEqual(local.services.web.ports, ['8080:80']);
});

test('probes change status and certificates raise findings before they expire', async () => {
  const { statusOf, findProblems, certFindings } = await import('../shared/runtime.js');
  const old = new Date(Date.now() - 3600000).toISOString();
  const running = { id: 'n', name: 'nanomdm', state: 'running', health: null, startedAt: old, restartCount: 0, ports: [] };
  assert.equal(statusOf(running), 'running');
  assert.equal(statusOf(running, [{ ok: true }]), 'healthy');
  assert.equal(statusOf(running, [{ ok: null }]), 'running');
  assert.equal(statusOf(running, [{ ok: true }, { ok: false }]), 'unresponsive');
  assert.equal(statusOf({ ...running, startedAt: new Date().toISOString() }, [{ ok: false }]), 'starting');
  assert.equal(statusOf({ ...running, health: 'unhealthy' }, [{ ok: true }]), 'unhealthy');

  const cert = (daysLeft, role = 'leaf', lifetimeDays = 365) => ({ role, name: 'Internal CA', daysLeft, hoursLeft: daysLeft * 24, lifetimeDays, expires: '2027-01-01T00:00:00.000Z' });
  assert.deepEqual(certFindings({ port: '9000', certs: [cert(200)] }), []);
  assert.equal(certFindings({ port: '9000', certs: [cert(20, 'intermediate')] })[0].level, 'warn');
  assert.equal(certFindings({ port: '9000', certs: [cert(3)] })[0].level, 'error');
  assert.match(certFindings({ port: '9000', certs: [cert(-2)] })[0].message, /expired 2 days ago/);
  // step-ca issues 24-hour certificates that renew on their own: 9 hours left is normal,
  // one hour left means renewal stopped.
  const shortLived = (hoursLeft) => ({ role: 'leaf', name: 'step-ca', daysLeft: 0, hoursLeft, lifetimeDays: 1, expires: '2027-01-01T00:00:00.000Z' });
  assert.deepEqual(certFindings({ port: '9000', certs: [shortLived(9)] }), []);
  assert.match(certFindings({ port: '9000', certs: [shortLived(1)] })[0].message, /in 1 hour and has not been renewed/);
  assert.equal(certFindings({ port: '9000', certs: [shortLived(-1)] })[0].level, 'error');

  const stack = starterStack();
  const matched = { nanomdm: running };
  const problems = findProblems(stack, matched, {
    probes: { nanomdm: [{ type: 'http', port: '9000', path: '/version', ok: false, detail: 'connection refused' }] },
    drift: { nanomdm: [{ field: 'image', detail: 'x' }] },
  });
  assert.match(problems[0].message, /HTTP :9000\/version does not answer: connection refused/);
  assert.ok(problems.some((p) => /Redeploy to apply/.test(p.message)));
});
