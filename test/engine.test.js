import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanupPlan, networkRows, registryProblem, summariseDisk, updateStatus, volumeRows } from '../shared/engine.js';
import { cleanup, imageUpdates } from '../server/engine.js';
import { createStackStore } from '../server/stacks.js';
import { createLibrary } from '../server/library.js';
import { serviceFromTemplate } from '../shared/templates.js';

const containers = [
  { Id: 'c1', Names: ['/shop-api-1'], Image: 'shop/api:1', ImageID: 'img-api', State: 'running', Labels: { 'com.docker.compose.project': 'shop' }, Mounts: [], NetworkSettings: { Networks: { shop_default: { NetworkID: 'n-shop' } } } },
  { Id: 'c2', Names: ['/shop-db-1'], Image: 'postgres:16', ImageID: 'img-pg', State: 'exited', Status: 'Exited (0) 2 days ago', Labels: { 'com.docker.compose.project': 'shop' }, Mounts: [{ Type: 'volume', Name: 'shop_pgdata' }, { Type: 'bind', Source: '/tmp' }], NetworkSettings: { Networks: { shop_default: { NetworkID: 'n-shop' } } } },
  { Id: 'c3', Names: ['/scratch'], Image: 'alpine', ImageID: 'img-alpine', State: 'created', Labels: {}, Mounts: [], NetworkSettings: { Networks: { bridge: { NetworkID: 'n-bridge' } } } },
];
const images = [
  { Id: 'img-api', RepoTags: ['shop/api:1'], Size: 400, SharedSize: 100, Containers: 1 },
  { Id: 'img-pg', RepoTags: ['postgres:16'], Size: 300, SharedSize: 0, Containers: 1 },
  { Id: 'img-alpine', RepoTags: ['alpine:latest'], Size: 8, SharedSize: 0, Containers: 1 },
  { Id: 'img-old', RepoTags: ['shop/api:0.9', 'shop/api:old'], Size: 390, SharedSize: 100, Containers: 0 },
  { Id: 'img-none', RepoTags: ['<none>:<none>'], Size: 50, SharedSize: -1, Containers: 0 },
];
const networks = [
  { Id: 'n-bridge', Name: 'bridge', Driver: 'bridge', IPAM: { Config: [{ Subnet: '172.17.0.0/16' }] } },
  { Id: 'n-host', Name: 'host', Driver: 'host' },
  { Id: 'n-shop', Name: 'shop_default', Driver: 'bridge', Labels: { 'com.docker.compose.project': 'shop' }, IPAM: { Config: [{ Subnet: '172.20.0.0/16' }] } },
  { Id: 'n-idle', Name: 'old_default', Driver: 'bridge', Labels: { 'com.docker.compose.project': 'old' } },
];
const df = {
  LayersSize: 1000,
  Images: images,
  Containers: [{ Id: 'c1', State: 'running', SizeRw: 10 }, { Id: 'c2', State: 'exited', SizeRw: 30 }, { Id: 'c3', State: 'created', SizeRw: 0 }],
  Volumes: [{ Name: 'shop_pgdata', UsageData: { Size: 700, RefCount: 1 } }, { Name: 'orphan', UsageData: { Size: 200, RefCount: 0 } }, { Name: 'unknown', UsageData: { Size: -1, RefCount: -1 } }],
  BuildCache: [{ Size: 500, InUse: false, Shared: false }, { Size: 80, InUse: true, Shared: false }, { Size: 999, InUse: false, Shared: true }],
};

test('disk summary counts what a cleanup frees, not what is in use', () => {
  const d = summariseDisk(df);
  assert.deepEqual(d.images, { count: 5, size: 1000, reclaimable: 290 + 50 });
  assert.deepEqual(d.containers, { count: 3, size: 40, reclaimable: 30 });
  assert.deepEqual(d.volumes, { count: 3, size: 900, reclaimable: 200 });
  assert.deepEqual(d.buildCache, { count: 3, size: 580, reclaimable: 500 });
  assert.equal(summariseDisk({}).images.size, 0);
});

test('volumes list who mounts them and which are orphaned', () => {
  const anon = 'a'.repeat(64);
  const rows = volumeRows([{ Name: anon }, { Name: 'shop_pgdata', Labels: { 'com.docker.compose.project': 'shop' } }, { Name: 'orphan' }], containers, df);
  assert.deepEqual(rows.map((r) => r.name), ['orphan', 'shop_pgdata', anon]);
  assert.deepEqual(rows[1], { name: 'shop_pgdata', driver: 'local', created: null, project: 'shop', anonymous: false, size: 700, usedBy: ['shop-db-1'] });
  assert.deepEqual(rows[0].usedBy, []);
  assert.equal(rows[2].anonymous, true);
  assert.equal(rows[2].size, null);
});

test('networks: Docker own networks are marked, and users are found by id or name', () => {
  const rows = networkRows(networks, containers);
  assert.deepEqual(rows.map((r) => r.name), ['bridge', 'host', 'old_default', 'shop_default']);
  assert.equal(rows[0].builtin, true);
  assert.deepEqual(rows[3].usedBy, ['shop-api-1', 'shop-db-1']);
  // Only the running api keeps the network; Docker does not count the stopped database.
  assert.deepEqual(rows[3].running, ['shop-api-1']);
  assert.equal(rows[3].subnet, '172.20.0.0/16');
  assert.deepEqual(rows[2].usedBy, []);
  assert.deepEqual(rows[0].usedBy, ['scratch']);
  assert.deepEqual(rows[0].running, []);
});

test('the cleanup preview names everything it would remove and never lists volumes', () => {
  const plan = cleanupPlan({ containers, images, networks, df });
  assert.deepEqual(plan.containers.items.map((c) => c.name), ['scratch', 'shop-db-1']);
  assert.deepEqual(plan.dangling, { count: 1, size: 50 });
  assert.deepEqual(plan.unusedImages.items, [{ id: 'img-old', refs: ['shop/api:0.9', 'shop/api:old'], size: 390 }]);
  assert.equal(plan.unusedImages.size, 390);
  // postgres and alpine are used only by stopped containers, so they go once those are removed.
  assert.deepEqual(plan.unusedImages.withContainers.map((i) => i.refs[0]), ['postgres:16', 'alpine:latest']);
  assert.deepEqual(plan.networks.items, [{ id: 'n-idle', name: 'old_default', project: 'old', stopped: [] }]);
  // Without the running api, Docker would remove shop_default although the stopped database refers to it.
  const alone = cleanupPlan({ containers: containers.filter((c) => c.Id !== 'c1'), images, networks, df });
  assert.deepEqual(alone.networks.items.map((n) => [n.name, n.stopped]), [['old_default', []], ['shop_default', ['shop-db-1']]]);
  assert.equal(plan.buildCache.size, 500);
  assert.equal('volumes' in plan, false);
  // Quay's own container is never offered, even when Docker reports it as stopped.
  assert.deepEqual(cleanupPlan({ containers, images, networks, df, selfId: 'c2' }).containers.items.map((c) => c.name), ['scratch']);
});

test('an image is newer only when the registry digest is not one of the local ones', () => {
  assert.equal(updateStatus(['redis@sha256:aaa'], 'sha256:aaa'), 'current');
  assert.equal(updateStatus(['redis@sha256:aaa', 'redis@sha256:bbb'], 'sha256:bbb'), 'current');
  assert.equal(updateStatus(['redis@sha256:aaa'], 'sha256:ccc'), 'newer');
  assert.equal(updateStatus([], 'sha256:ccc'), 'local');
  assert.equal(updateStatus(['redis@sha256:aaa'], ''), 'unknown');
  assert.match(registryProblem('unauthorized: authentication required'), /login/);
  assert.match(registryProblem('pull access denied for shop/api, repository does not exist or may require authorization'), /built on this machine/);
  assert.match(registryProblem('manifest unknown'), /no longer has/);
  assert.match(registryProblem('dial tcp: lookup registry-1.docker.io: no such host'), /could not be reached/);
});

function fakeDocker(log, images = {}) {
  return {
    pruneContainers: async (o) => { log.push(['containers', o]); return { ContainersDeleted: ['c2', 'c3'], SpaceReclaimed: 30 }; },
    pruneImages: async (o) => { log.push(['images', o]); return { ImagesDeleted: [{ Untagged: 'shop/api:old' }, { Deleted: 'sha256:1' }], SpaceReclaimed: 290 }; },
    pruneNetworks: async (o) => { log.push(['networks', o]); return { NetworksDeleted: ['old_default'] }; },
    pruneBuilder: async () => { log.push(['builder']); return { SpaceReclaimed: 500 }; },
    getImage: (ref) => ({
      inspect: async () => { if (!images[ref]) throw new Error('no such image'); return { RepoDigests: images[ref].local }; },
      distribution: async () => { if (images[ref].fail) throw new Error(images[ref].fail); return { Descriptor: { digest: images[ref].remote } }; },
    }),
  };
}

test('cleanup runs only the ticked steps, containers first', async () => {
  const log = [];
  const done = await cleanup({ containers: true, dangling: true, networks: true }, { docker: fakeDocker(log) });
  assert.deepEqual(log.map((l) => l[0]), ['containers', 'images', 'networks']);
  assert.deepEqual(JSON.parse(log[1][1].filters), { dangling: ['true'] });
  assert.deepEqual(done, { containers: { removed: 2, freed: 30 }, images: { removed: 1, untagged: 1, freed: 290 }, networks: { removed: 1 } });

  const all = [];
  await cleanup({ unusedImages: true, dangling: true, buildCache: true }, { docker: fakeDocker(all) });
  assert.deepEqual(all.map((l) => l[0]), ['images', 'builder']);
  assert.deepEqual(JSON.parse(all[0][1].filters), { dangling: ['false'] });

  const none = [];
  assert.deepEqual(await cleanup({}, { docker: fakeDocker(none) }), {});
  assert.equal(none.length, 0);

  // The label used by the tests narrows every step and leaves the build cache alone.
  const labelled = [];
  await cleanup({ containers: true, networks: true, buildCache: true }, { docker: fakeDocker(labelled), label: 'quay.test=1' });
  assert.deepEqual(labelled.map((l) => l[0]), ['containers', 'networks']);
  assert.deepEqual(JSON.parse(labelled[0][1].filters), { label: ['quay.test=1'] });
});

test('update check: current, newer, built here, missing and a registry that refuses', async () => {
  const docker = fakeDocker([], {
    'redis:7': { local: ['redis@sha256:aaa'], remote: 'sha256:aaa' },
    'ghcr.io/acme/api:2': { local: ['ghcr.io/acme/api@sha256:old'], remote: 'sha256:new' },
    'shop/api:1': { local: [] },
    'renamed:1': { local: ['redis@sha256:aaa'], remote: 'sha256:aaa' },
    'private/app:1': { local: ['private/app@sha256:x'], fail: 'unauthorized: authentication required' },
  });
  const { results } = await imageUpdates(['redis:7', 'ghcr.io/acme/api:2', 'shop/api:1', 'renamed:1', 'private/app:1', 'gone:1', 'redis:7', 'pinned@sha256:abc', 42], docker);
  assert.deepEqual(Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.status])), {
    'redis:7': 'current',
    'ghcr.io/acme/api:2': 'newer',
    'shop/api:1': 'local',
    'renamed:1': 'local',
    'private/app:1': 'unknown',
    'gone:1': 'missing',
  });
  assert.match(results['private/app:1'].note, /login/);
});

const svc = (id) => ({ id, kind: 'redis', source: { type: 'image', image: 'redis:7' }, containerName: 'fixed', boundContainer: 'abc', env: [{ key: 'A', value: '1' }], ports: [], volumes: [], dependsOn: ['db'], position: { x: 1, y: 2 } });

test('templates are saved without a container or a place, and replaced by name', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quay-lib-'));
  const lib = createLibrary(dir, createStackStore(dir));
  assert.deepEqual(lib.templates(), []);
  const t = lib.saveTemplate({ name: ' Cache ', hint: 'Our Redis', service: svc('cache') });
  assert.equal(t.name, 'Cache');
  assert.equal(t.service.containerName, '');
  assert.equal('boundContainer' in t.service, false);
  assert.equal('position' in t.service, false);
  assert.deepEqual(t.service.dependsOn, []);
  lib.saveTemplate({ name: 'cache', service: svc('cache2') });
  assert.deepEqual(lib.templates().map((x) => [x.name, x.service.id]), [['cache', 'cache2']]);
  assert.throws(() => lib.saveTemplate({ name: '', service: svc('x') }), /name/);
  assert.throws(() => lib.saveTemplate({ name: 'x', service: { id: 'x' } }), /not a service/);
  lib.removeTemplate(lib.templates()[0].id);
  assert.deepEqual(lib.templates(), []);
  assert.throws(() => lib.removeTemplate('nope'), /no longer exists/);
});

test('a backup restores into another Quay: new stacks are added, same-named ones replaced', () => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'quay-bak-a-'));
  const stacksA = createStackStore(a);
  const libA = createLibrary(a, stacksA);
  const shop = stacksA.create({ name: 'shop' });
  stacksA.write(shop, { version: 1, name: 'shop', services: [svc('cache')], extraTop: {} });
  stacksA.create({ name: 'blog' });
  libA.saveTemplate({ name: 'Cache', service: svc('cache') });
  const backup = JSON.parse(JSON.stringify(libA.backup()));
  assert.equal(backup.kind, 'quay-backup');
  assert.deepEqual(backup.stacks.map((s) => s.stack.name).sort(), ['blog', 'shop']);

  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'quay-bak-b-'));
  const stacksB = createStackStore(b);
  const libB = createLibrary(b, stacksB);
  const mine = stacksB.create({ name: 'shop' });
  const done = libB.restore(backup);
  assert.deepEqual(done.stacks.map((s) => [s.name, s.replaced]).sort(), [['blog', false], ['shop', true]]);
  assert.equal(done.templates, 1);
  assert.equal(stacksB.read(mine).services[0].id, 'cache');
  assert.equal(stacksB.list().length, 2);
  assert.equal(libB.templates()[0].name, 'Cache');
  // Restoring twice changes nothing more.
  libB.restore(backup);
  assert.equal(stacksB.list().length, 2);
  assert.equal(libB.templates().length, 1);

  const c = fs.mkdtempSync(path.join(os.tmpdir(), 'quay-bak-c-'));
  const stacksC = createStackStore(c);
  const only = createLibrary(c, stacksC).restore(backup, { only: ['blog'], templates: false });
  assert.deepEqual(only, { stacks: [{ id: only.stacks[0].id, name: 'blog', replaced: false }], templates: 0 });
  assert.throws(() => createLibrary(c, stacksC).restore({ stacks: [] }), /not a Quay backup/);
  for (const d of [a, b, c]) fs.rmSync(d, { recursive: true, force: true });
});

test('a service made from a template never shares a name, host port or volume with the canvas', () => {
  const tpl = { id: 'db', kind: 'postgres', source: { type: 'image', image: 'postgres:16' }, containerName: '', env: [], dependsOn: [{ service: 'gone' }], ports: [{ host: '5432', container: '5432' }], volumes: [{ type: 'volume', source: 'pgdata', target: '/var/lib/postgresql/data' }, { type: 'bind', source: './init', target: '/init' }] };
  const first = serviceFromTemplate(tpl, []);
  assert.equal(first.id, 'db');
  assert.equal(first.ports[0].host, '5432');
  assert.equal(first.volumes[0].source, 'pgdata');
  assert.deepEqual(first.dependsOn, []);
  const second = serviceFromTemplate(tpl, [first]);
  assert.equal(second.id, 'db-2');
  assert.equal(second.ports[0].host, '5433');
  assert.equal(second.volumes[0].source, 'pgdata-2');
  assert.equal(second.volumes[1].source, './init');
  const third = serviceFromTemplate(tpl, [first, second]);
  assert.deepEqual([third.id, third.ports[0].host, third.volumes[0].source], ['db-3', '5434', 'pgdata-3']);
  // The template itself is not changed by being used.
  assert.equal(tpl.volumes[0].source, 'pgdata');
});
