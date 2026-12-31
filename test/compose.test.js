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
  assert.equal(doc.services.postgres.ports, undefined);
  assert.equal(doc.services['api-1'].build, undefined);
  assert.equal(doc.services['api-1'].depends_on.postgres.condition, 'service_healthy');
  assert.equal(doc.services['api-2'].depends_on.nanomdm.condition, 'service_started');
  assert.ok('postgres-data' in doc.volumes);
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

test('the deploy page lists services, ports, what to bring and what to back up', async () => {
  const { buildHandoff } = await import('../shared/handoff.js');
  const options = { mode: 'production', externalizeSecrets: true, registryImages: true, logRotation: true };
  const stack = starterStack();
  const built = buildCompose(stack, options);
  const files = [{ name: '.env', text: 'POSTGRES_PASSWORD=__FILL_IN__\n' }, { name: 'env/redis.env', text: 'A=1\n' }];
  const notes = buildHandoff(stack, options, built, { files });
  assert.match(notes, /```bash\nsh start\.sh\n```/);
  assert.match(notes, /\| postgres \| PostgreSQL \| none \| `postgres:16-alpine` \|/);
  assert.match(notes, /\| web \| Angular \| `8080` \|/);
  assert.match(notes, /replace every `__FILL_IN__` in `\.env`\./);
  // What the server has to have; the broker's configuration comes with the files.
  assert.match(notes, /`\.\/nanomdm\/certs` \(for nanomdm\)/);
  assert.ok(!/mosquitto\.conf/.test(notes));
  assert.match(notes, /`my-stack_postgres-data`/);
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
  assert.equal(doc.services.web.ports, undefined);
  assert.equal(doc.services['api-1'].ports, undefined);
  assert.deepEqual(doc.services.mqtt.ports, ['1883:1883']);
  assert.ok(doc.services.proxy.depends_on.includes('web'));
  assert.ok(doc.services.proxy.volumes.includes('./config/Caddyfile:/etc/caddy/Caddyfile:ro'));
  assert.ok(prod.extraFiles.some((f) => f.name === 'config/Caddyfile'));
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

test('nginx routes produce a config that proxies paths and serves files for the rest', async () => {
  const { createService, detectKind } = await import('../shared/templates.js');
  const { buildNginxConf } = await import('../shared/compose.js');
  assert.equal(detectKind('nginx:1.27-alpine'), 'nginx');
  assert.equal(detectKind('jwilder/nginx-proxy'), 'proxy');

  const stack = starterStack();
  const nginx = createService('nginx', stack.services.map((s) => s.id));
  const empty = buildNginxConf(nginx);
  assert.match(empty, /location = \/nginx-health/);
  assert.match(empty, /try_files \$uri \$uri\/ \/index\.html;/);
  assert.doesNotMatch(empty, /proxy_pass/);

  nginx.routes = [
    { host: '', path: '/api', service: 'api-1', port: '3000' },
    { host: 'mdm.example.com', path: '', service: 'nanomdm', port: '9000' },
    { host: '', path: '', service: '', port: '' }, // a half-filled row is left out
  ];
  stack.services.push(nginx);
  const conf = buildNginxConf(nginx);
  assert.match(conf, /resolver 127\.0\.0\.11 valid=10s ipv6=off;/);
  assert.match(conf, /server_name _;[\s\S]*location \/api \{\n {8}set \$quay_upstream_1 http:\/\/api-1:3000;\n {8}proxy_pass \$quay_upstream_1;/);
  assert.match(conf, /proxy_set_header Upgrade \$http_upgrade;/);
  // The default server has no route for "/", so it still serves the built site.
  assert.match(conf.split('server_name mdm.example.com')[0], /root \/usr\/share\/nginx\/html;/);
  assert.match(conf, /server_name mdm\.example\.com;[\s\S]*location \/ \{\n {8}set \$quay_upstream_2 http:\/\/nanomdm:9000;/);

  const prod = buildCompose(stack);
  const doc = YAML.parse(prod.yaml);
  assert.ok(doc.services.nginx.volumes.includes('./config/nginx.conf:/etc/nginx/conf.d/default.conf:ro'));
  assert.deepEqual(prod.extraFiles.map((f) => f.name).filter((n) => /nginx/.test(n)), ['config/nginx.conf']);
  // nginx starts once the services it forwards to have started; it does not wait for their health.
  assert.ok(doc.services.nginx.depends_on.includes('api-1'));
  assert.equal(doc.services['api-1'].ports, undefined, 'a routed service stops publishing its own port in production');
  assert.equal(doc.services.nginx.labels, undefined, 'the production file carries no Quay label');
  assert.ok(!prod.issues.some((i) => i.service === 'nginx' && i.level === 'error'));
  assert.ok(prod.issues.some((i) => i.service === 'nginx' && /plain HTTP/.test(i.message)));

  // Quay's own deploy marks the service with the file's fingerprint, so a changed route recreates it.
  const local = (st) => YAML.parse(buildCompose(st, { mode: 'local', externalizeSecrets: false, generatedDir: '/tmp/d' }).yaml).services.nginx;
  const before = local(stack);
  assert.ok(before.volumes.includes('/tmp/d/nginx.conf:/etc/nginx/conf.d/default.conf:ro'));
  assert.match(before.labels['quay.config'], /^[0-9a-f]{8}$/);
  nginx.routes[0].port = '3001';
  assert.notEqual(local(stack).labels['quay.config'], before.labels['quay.config']);

  // A second nginx gets its own file instead of silently sharing the first one's.
  const second = createService('nginx', stack.services.map((s) => s.id));
  stack.services.push(second);
  const two = buildCompose(stack);
  assert.deepEqual(two.extraFiles.map((f) => f.name).filter((n) => /nginx/.test(n)), ['config/nginx.conf', 'config/nginx-2-nginx.conf']);
  assert.ok(YAML.parse(two.yaml).services['nginx-2'].volumes.includes('./config/nginx-2-nginx.conf:/etc/nginx/conf.d/default.conf:ro'));
});

test('a service made from a local image, and a duplicate, do not collide with what is on the canvas', async () => {
  const { serviceFromImage, duplicateService } = await import('../shared/templates.js');
  const stack = starterStack();

  // A known image starts from its template, keeps the local tag and moves off a taken host port.
  const pg = serviceFromImage({ ref: 'postgres:15-alpine', exposedPorts: [{ port: 5432, protocol: 'tcp' }], volumes: ['/var/lib/postgresql/data'] }, stack.services);
  assert.equal(pg.id, 'postgres-2');
  assert.equal(pg.kind, 'postgres');
  assert.equal(pg.source.image, 'postgres:15-alpine');
  assert.equal(pg.ports[0].host, '5433');
  assert.ok(pg.healthcheck);

  // Anything else starts from what the image declares; low ports move above 8000.
  const app = serviceFromImage({ ref: 'registry.local/team/billing:2.1', exposedPorts: [{ port: 80, protocol: 'tcp' }, { port: 3000, protocol: 'tcp' }], volumes: ['/data/uploads'] }, stack.services);
  assert.equal(app.id, 'billing');
  assert.deepEqual(app.ports.map((p) => `${p.host}:${p.container}:${p.access}`), ['8081:80:dev', '3002:3000:dev']);
  assert.deepEqual(app.volumes.map((v) => `${v.source}:${v.target}`), ['billing-uploads:/data/uploads']);

  const original = stack.services.find((s) => s.id === 'postgres');
  original.boundContainer = 'some-container';
  const copy = duplicateService(original, stack.services);
  assert.equal(copy.id, 'postgres-copy');
  assert.equal(copy.boundContainer, undefined);
  assert.equal(copy.ports[0].host, '5433');
  assert.equal(copy.volumes[0].source, 'postgres-data-copy');
  assert.equal(original.volumes[0].source, 'postgres-data', 'the original is untouched');
});

test('every ready-made service has what it needs and none collides with another', async () => {
  const { KINDS, GROUPS, avoidPortClashes, createService, detectKind } = await import('../shared/templates.js');
  const { isSimulator, provideSimulators, simulatorFromCommand } = await import('../shared/simulators.js');
  provideSimulators({ files: { 'main.mjs': '' }, ca: { cert: '', key: '' } });
  const stack = { ...starterStack(), services: [] };
  for (const kind of Object.keys(KINDS)) {
    assert.ok(GROUPS.includes(KINDS[kind].group), `${kind} is in a known group`);
    assert.ok(KINDS[kind].hint, `${kind} has a one-line description`);
    if (kind === 'custom') continue; // deliberately blank
    // Kinds that only recognise imported containers, or are added through a guide, have no template.
    if (KINDS[kind].hidden || KINDS[kind].guide) continue;
    const svc = avoidPortClashes(createService(kind, stack.services.map((s) => s.id)), stack.services);
    stack.services.push(svc);
    // The simulated phones only call out, as real ones do.
    if (!['iphone', 'samsung', 'windows'].includes(kind)) assert.ok(svc.ports.length, `${kind} publishes a port`);
    assert.ok(svc.healthcheck || svc.probes.length, `${kind} has a health check or an outside check`);
    // An image-based template must be recognised again when it is imported from Docker.
    // Simulators run on a plain Node image, so their start command tells them apart.
    if (isSimulator(svc)) assert.equal(simulatorFromCommand(svc.command), kind);
    else if (svc.source.type === 'image') assert.equal(detectKind(svc.source.image), kind, `${svc.source.image} is detected as ${kind}`);
    // A page to open in the browser has to be one of the published ports.
    const web = KINDS[kind].web;
    if (typeof web === 'number') assert.ok(svc.ports.some((p) => String(p.container) === String(web)), `${kind} publishes its web port ${web}`);
  }
  const hosts = stack.services.flatMap((s) => s.ports.map((p) => String(p.host)));
  assert.equal(new Set(hosts).size, hosts.length, 'no two services ask for the same host port');

  const built = buildCompose(stack, { mode: 'local', externalizeSecrets: false });
  provideSimulators(null);
  assert.deepEqual(built.issues.filter((i) => i.level === 'error'), []);
  const doc = YAML.parse(built.yaml);
  assert.equal(Object.keys(doc.services).length, stack.services.length);
  assert.deepEqual(doc.services.mysql.healthcheck.test, ['CMD-SHELL', 'mysqladmin ping -h 127.0.0.1 -uroot -p"$${MYSQL_ROOT_PASSWORD}" --silent']);
  assert.equal(doc.services.nats.command, '-js -sd /data -m 8222');

  // Lookalike images are not mistaken for the real thing.
  assert.equal(detectKind('redis/redisinsight:2.60'), 'redisinsight');
  assert.equal(detectKind('grafana/loki:3'), 'custom');
  assert.equal(detectKind('mongo-express:1'), 'custom');
});

test('a service stuck on Starting says why, and a health check on the wrong port is flagged', async () => {
  const { findProblems, healthCheckMismatch, healthCommand, statusOf } = await import('../shared/runtime.js');
  const { createService } = await import('../shared/templates.js');

  // A NestJS app moved to HTTPS on 3333 while its check still calls http://127.0.0.1:3000.
  const api = createService('nestjs', [], 'api');
  api.ports = [{ host: '3333', container: '3333', access: 'public', protocol: 'tcp', hostIp: '' }];
  api.env.find((e) => e.key === 'PORT').value = '3333';
  api.healthcheck.test = 'wget -qO- http://127.0.0.1:3000/health || exit 1';
  assert.match(healthCheckMismatch(api), /calls port 3000, but this service's port is 3333/);

  const container = { state: 'running', health: 'starting', healthOutput: "wget: can't connect to remote host (127.0.0.1): Connection refused", healthFailing: 3, startedAt: new Date(Date.now() - 120000).toISOString() };
  assert.equal(statusOf(container), 'starting');
  const problems = findProblems({ services: [api] }, { api: container }).map((p) => p.message);
  assert.ok(problems.some((m) => /health check has not passed yet \(3 tries\): wget: can't connect/.test(m)));
  assert.ok(problems.some((m) => /calls port 3000/.test(m)));
  assert.ok(buildCompose({ name: 'x', services: [api] }).issues.some((i) => /calls port 3000/.test(i.message)));

  // The written-for-me commands use the real port, and node for Node apps.
  assert.match(healthCommand(api, 'port'), /^node -e "require\('net'\)\.connect\(3333,'127\.0\.0\.1'\)/);
  assert.match(healthCommand(api, 'https'), /require\('https'\)\.get\(\{host:'127\.0\.0\.1',port:3333,path:'\/',rejectUnauthorized:false\}/);
  api.healthcheck.test = healthCommand(api, 'port');
  assert.equal(healthCheckMismatch(api), '');
  assert.equal(healthCommand(createService('postgres', []), 'port'), 'nc -z 127.0.0.1 5432 || exit 1');

  // The template check follows PORT, so it has no fixed port to fall out of step.
  const fresh = createService('nestjs', [], 'api-x');
  assert.match(fresh.healthcheck.test, /process\.env\.PORT\|\|3000/);
  assert.equal(healthCheckMismatch(fresh), '');
  // A check that is healthy or simply young raises nothing.
  assert.deepEqual(findProblems({ services: [fresh] }, { 'api-x': { state: 'running', health: 'starting', healthOutput: '', healthFailing: 0, startedAt: new Date().toISOString() } }), []);
});

test('the three-tier view sorts services into presentation, application and data columns', async () => {
  const { TIERS, tierLayout, tierOf, tierSlot } = await import('../shared/tiers.js');
  const { createService } = await import('../shared/templates.js');
  const stack = starterStack();
  const tiers = Object.fromEntries(stack.services.map((s) => [s.id, tierOf(s)]));
  assert.deepEqual(tiers, {
    web: 'presentation', 'api-1': 'application', 'api-2': 'application', nanomdm: 'application', 'step-ca': 'application',
    postgres: 'data', redis: 'data', mqtt: 'data',
  });

  tierLayout(stack.services);
  const xOf = (tier) => [...new Set(stack.services.filter((s) => tierOf(s) === tier).map((s) => s.position.x))];
  // One column each here, in order from left to right, with no two cards in the same place.
  assert.equal(xOf('presentation').length, 1);
  assert.ok(Math.max(...xOf('presentation')) < Math.min(...xOf('application')));
  assert.ok(Math.max(...xOf('application')) < Math.min(...xOf('data')));
  const spots = stack.services.map((s) => `${s.position.x},${s.position.y}`);
  assert.equal(new Set(spots).size, spots.length);

  // A tier with more than five services grows a second column instead of a very tall one.
  const many = Array.from({ length: 7 }, (_, i) => ({ ...createService('nestjs', [], `svc-${i}`), position: { x: 0, y: i } }));
  tierLayout(many);
  assert.equal(new Set(many.map((s) => s.position.x)).size, 2);
  assert.ok(Math.max(...many.map((s) => s.position.y)) <= 3 * 190);

  // A service put in a tier by hand stays there; a new one lands under the last card of its tier.
  const web = stack.services.find((s) => s.id === 'web');
  web.tier = 'application';
  assert.equal(tierOf(web), 'application');
  web.tier = 'nonsense';
  assert.equal(tierOf(web), 'presentation');
  const slot = tierSlot(stack.services, 'data');
  const data = stack.services.filter((s) => tierOf(s) === 'data');
  assert.equal(slot.x, data[0].position.x);
  assert.equal(slot.y, Math.max(...data.map((s) => s.position.y)) + 190);
  assert.equal(TIERS.length, 3);

  // The view is a canvas setting only: it never reaches the compose file.
  stack.layout = 'tiers';
  const yaml = buildCompose(stack).yaml;
  assert.doesNotMatch(yaml, /tier|layout/);
});

test('an edited health check counts as a difference from the running container', async () => {
  const { findDrift } = await import('../shared/drift.js');
  const expected = { image: 'redis:7-alpine', healthcheck: { test: ['CMD-SHELL', 'nc -z 127.0.0.1 6379 || exit 1'] } };
  const actual = { image: 'redis:7-alpine', env: {}, cmd: [], restart: 'no', ports: [], mounts: [], healthTest: ['CMD-SHELL', 'wget -qO- http://127.0.0.1:3000/health || exit 1'] };
  assert.deepEqual(findDrift(expected, actual, {}).map((d) => d.field), ['health check']);
  assert.deepEqual(findDrift(expected, { ...actual, healthTest: ['CMD-SHELL', 'nc -z 127.0.0.1 6379 || exit 1'] }, {}), []);
  // No check on the canvas means the image's own check applies, which is not a difference.
  assert.deepEqual(findDrift({ image: 'redis:7-alpine' }, actual, {}), []);
});

test('deploy can carry generated files inside the compose file instead of mounting them', async () => {
  const { createService } = await import('../shared/templates.js');
  const stack = { version: 1, name: 'inline', services: [], extraTop: {} };
  const mqtt = createService('mqtt', []);
  const nginx = createService('nginx', [mqtt.id]);
  stack.services.push(mqtt, nginx);

  const built = buildCompose(stack, { mode: 'local', externalizeSecrets: false, inlineGenerated: true });
  const doc = YAML.parse(built.yaml);
  const svc = doc.services[mqtt.id];
  // No generated file is mounted from a path on the Docker host.
  for (const v of [...(svc.volumes || []), ...(doc.services[nginx.id].volumes || [])]) {
    assert.ok(!/mosquitto\.conf|quay-start\.sh|nginx\.conf/.test(v), v);
  }
  const targets = svc.configs.map((c) => c.target).sort();
  assert.deepEqual(targets, ['/mosquitto/config/mosquitto.conf', '/mosquitto/quay-start.sh']);
  assert.equal(doc.services[nginx.id].configs.length, 1);
  for (const c of [...svc.configs, ...doc.services[nginx.id].configs]) assert.ok(doc.configs[c.source].content.length > 0);

  // Every $ is doubled so compose hands the text over unchanged.
  const start = built.extraFiles.find((f) => f.name === 'mosquitto-start.sh');
  const ref = svc.configs.find((c) => c.target === '/mosquitto/quay-start.sh');
  assert.ok(start.text.includes('$'));
  assert.equal(doc.configs[ref.source].content.replace(/\$\$/g, '$'), start.text);
  assert.ok(!/(^|[^$])\$([^$]|$)/.test(doc.configs[ref.source].content));

  // An edited file still forces a new container.
  assert.match(svc.labels['quay.config'], /^[0-9a-f]{8}$/);

  // The production file mounts them from config/.
  const prod = YAML.parse(buildCompose(stack).yaml);
  assert.equal(prod.configs, undefined);
  assert.ok(prod.services[mqtt.id].volumes.some((v) => v.startsWith('./config/mosquitto.conf:')));
});
