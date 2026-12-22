// Tries the "Docker on this machine" functions against a real Docker Engine.
// It only creates, lists and removes things it labels quay.test=1 or names quay-check-*,
// and every cleanup it runs is narrowed to that label, so nothing else on the machine
// is touched. CI runs it; run it by hand with: node scripts/engine-check.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { getDocker, dockerInfo } from '../server/docker.js';
import { cleanup, cleanupPreview, engineOverview, imageUpdates, listNetworks, listVolumes, removeImage, removeNetwork, removeVolume } from '../server/engine.js';

const LABEL = 'quay.test=1';
const IMAGE = 'busybox:1.36';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const quiet = (...args) => { try { docker(...args); } catch { /* it was not there */ } };
const step = (text) => console.log(`ok  ${text}`);
const refuses = async (fn, pattern) => {
  try {
    await fn();
  } catch (err) {
    assert.equal(err.statusCode, 409, err.message);
    assert.match(err.message, pattern);
    return;
  }
  assert.fail('expected a refusal');
};

function tidy() {
  quiet('rm', '-f', 'quay-check-running', 'quay-check-stopped');
  quiet('network', 'rm', 'quay-check-net');
  quiet('network', 'rm', 'quay-check-idle');
  quiet('volume', 'rm', 'quay-check-vol');
  quiet('rmi', 'quay-check/local:1');
}

if (!(await getDocker())) {
  console.error(`No Docker Engine to check against: ${dockerInfo().error}`);
  process.exit(1);
}
console.log(`Docker ${dockerInfo().version} through ${dockerInfo().socket}`);
tidy();
let failed = false;
try {
  docker('pull', '-q', IMAGE);
  docker('tag', IMAGE, 'quay-check/local:1');
  docker('volume', 'create', '--label', LABEL, 'quay-check-vol');
  docker('network', 'create', '--label', LABEL, 'quay-check-net');
  docker('network', 'create', '--label', LABEL, 'quay-check-idle');
  // One container that never started, on a network of its own, and one that runs.
  docker('create', '--label', LABEL, '--name', 'quay-check-stopped', '-v', 'quay-check-vol:/data', '--network', 'quay-check-idle', IMAGE, 'true');
  docker('run', '-d', '--label', LABEL, '--name', 'quay-check-running', '--network', 'quay-check-net', IMAGE, 'sleep', '300');

  const overview = await engineOverview();
  assert.ok(overview.host.version && overview.host.cpus > 0 && overview.host.memory > 0);
  assert.ok(overview.counts.running >= 1 && overview.counts.stopped >= 1);
  for (const kind of ['images', 'containers', 'volumes', 'buildCache']) {
    assert.ok(Number.isFinite(overview.disk[kind].size) && Number.isFinite(overview.disk[kind].reclaimable), kind);
    assert.ok(overview.disk[kind].reclaimable <= overview.disk[kind].size || kind === 'images', `${kind}: more reclaimable than used`);
  }
  assert.ok(overview.disk.images.count >= 1 && overview.disk.volumes.count >= 1);
  step(`overview: ${overview.host.os}, ${overview.host.cpus} CPUs, images ${overview.disk.images.size} bytes`);

  let volume = (await listVolumes()).volumes.find((v) => v.name === 'quay-check-vol');
  assert.deepEqual(volume.usedBy, ['quay-check-stopped']);
  assert.equal(volume.anonymous, false);
  await refuses(() => removeVolume('quay-check-vol'), /still mounted/);
  step('a mounted volume is listed with its container and cannot be removed');

  const networks = (await listNetworks()).networks;
  const net = networks.find((n) => n.name === 'quay-check-net');
  assert.deepEqual(net.usedBy, ['quay-check-running']);
  assert.deepEqual(net.running, ['quay-check-running']);
  assert.ok(net.subnet);
  const idle = networks.find((n) => n.name === 'quay-check-idle');
  assert.deepEqual(idle.usedBy, ['quay-check-stopped']);
  assert.deepEqual(idle.running, []);
  const bridge = networks.find((n) => n.name === 'bridge');
  assert.equal(bridge.builtin, true);
  await refuses(() => removeNetwork(bridge.id), /Docker's own/);
  await refuses(() => removeNetwork(net.id), /containers attached/);
  step('networks list who is attached; Docker own and busy networks cannot be removed');

  const plan = await cleanupPreview();
  assert.ok(plan.containers.items.some((c) => c.name === 'quay-check-stopped'));
  assert.ok(!plan.containers.items.some((c) => c.name === 'quay-check-running'));
  assert.deepEqual(plan.networks.items.find((n) => n.name === 'quay-check-idle')?.stopped, ['quay-check-stopped']);
  assert.ok(!plan.networks.items.some((n) => n.name === 'quay-check-net'));
  assert.ok(plan.unusedImages.items.every((i) => !i.refs.includes(IMAGE)), 'an image a running container uses is not unused');
  step('the cleanup preview names the stopped container and the network only it is on');

  // Networks alone: Docker removes the one whose only container is stopped, as the preview said.
  const nets = await cleanup({ networks: true }, { label: LABEL });
  assert.equal(nets.networks.removed, 1);
  assert.equal(docker('network', 'ls', '--filter', 'name=quay-check-', '--format', '{{.Name}}'), 'quay-check-net');
  step('a network cleanup removed exactly the network the preview named');

  const done = await cleanup({ containers: true, dangling: true }, { label: LABEL });
  assert.equal(done.containers.removed, 1);
  assert.ok(done.images && Number.isFinite(done.images.freed));
  assert.equal(docker('ps', '-a', '--filter', 'name=quay-check-', '--format', '{{.Names}}'), 'quay-check-running');
  step('cleanup removed the stopped container and left the running one');

  volume = (await listVolumes()).volumes.find((v) => v.name === 'quay-check-vol');
  assert.deepEqual(volume.usedBy, []);
  await removeVolume('quay-check-vol');
  assert.ok(!(await listVolumes()).volumes.some((v) => v.name === 'quay-check-vol'));
  step('an orphaned volume is shown as such and removed');

  const { results } = await imageUpdates([IMAGE, 'quay-check/local:1', 'quay-check/missing:1']);
  assert.equal(results[IMAGE].status, 'current', JSON.stringify(results[IMAGE]));
  // A name that exists only here: older Docker says so itself; with the containerd image
  // store the registry is asked and has nothing to compare with. Never "newer".
  assert.ok(['local', 'unknown'].includes(results['quay-check/local:1'].status), JSON.stringify(results['quay-check/local:1']));
  assert.equal(results['quay-check/missing:1'].status, 'missing');
  step(`update check: a freshly pulled image is current; a local name is "${results['quay-check/local:1'].status}"`);

  await removeImage('quay-check/local:1');
  assert.equal(docker('images', '-q', 'quay-check/local:1'), '');
  await refuses(() => removeImage(IMAGE), /used by a container/);
  step('an extra image name is removed; an image in use is refused');

  const all = await cleanup({ unusedImages: true }, { label: LABEL });
  assert.ok(all.images && Number.isFinite(all.images.freed));
  assert.notEqual(docker('images', '-q', IMAGE), '', 'the label keeps other images out of the cleanup');
  step('removing every unused image is accepted by the engine with the label filter');
} catch (err) {
  failed = true;
  console.error(`FAILED: ${err.message}`);
  if (err.stderr) console.error(String(err.stderr));
} finally {
  tidy();
}
process.exit(failed ? 1 : 0);
