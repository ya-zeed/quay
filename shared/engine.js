// What Quay says about the Docker Engine as a whole: every container, image, volume and
// network on the machine, how much disk they take, and what can be cleaned up.
// Everything here works on the plain answers of the Docker API, so it can be tested
// without an engine.

export const BUILTIN_NETWORKS = ['bridge', 'host', 'none'];
const STOPPED = new Set(['exited', 'created', 'dead']);
const nameOf = (c) => (c.Names?.[0] || '').replace(/^\//, '') || String(c.Id || '').slice(0, 12);
const realTags = (img) => (img.RepoTags || []).filter((t) => t && t !== '<none>:<none>');
const positive = (n) => (Number.isFinite(n) && n > 0 ? n : 0);

/** Disk use per kind of thing, from `docker system df`. `reclaimable` is what a cleanup frees. */
export function summariseDisk(df = {}) {
  const images = df.Images || [];
  const containers = df.Containers || [];
  const volumes = df.Volumes || [];
  const cache = df.BuildCache || [];
  // An image's layers can be shared with other images, so only its own part comes back.
  const ownSize = (img) => positive(img.SharedSize >= 0 ? img.Size - img.SharedSize : img.Size);
  const sum = (list, fn) => list.reduce((total, item) => total + positive(fn(item)), 0);
  return {
    images: {
      count: images.length,
      size: positive(df.LayersSize) || sum(images, (i) => i.Size),
      reclaimable: sum(images.filter((i) => !i.Containers), ownSize),
    },
    containers: {
      count: containers.length,
      size: sum(containers, (c) => c.SizeRw),
      reclaimable: sum(containers.filter((c) => STOPPED.has(c.State)), (c) => c.SizeRw),
    },
    volumes: {
      count: volumes.length,
      size: sum(volumes, (v) => v.UsageData?.Size),
      reclaimable: sum(volumes.filter((v) => v.UsageData?.RefCount === 0), (v) => v.UsageData?.Size),
    },
    buildCache: {
      count: cache.length,
      size: sum(cache.filter((b) => !b.Shared), (b) => b.Size),
      reclaimable: sum(cache.filter((b) => !b.Shared && !b.InUse), (b) => b.Size),
    },
  };
}

const ANONYMOUS = /^[0-9a-f]{64}$/;

/** Every volume with its size, the stack that made it and the containers that mount it. */
export function volumeRows(volumes = [], containers = [], df = {}) {
  const usage = new Map((df.Volumes || []).map((v) => [v.Name, v.UsageData || {}]));
  const usedBy = new Map();
  for (const c of containers) {
    for (const m of c.Mounts || []) {
      if (m.Type !== 'volume' || !m.Name) continue;
      if (!usedBy.has(m.Name)) usedBy.set(m.Name, []);
      usedBy.get(m.Name).push(nameOf(c));
    }
  }
  return volumes
    .map((v) => ({
      name: v.Name,
      driver: v.Driver || 'local',
      created: v.CreatedAt ? Date.parse(v.CreatedAt) || null : null,
      project: v.Labels?.['com.docker.compose.project'] || '',
      anonymous: ANONYMOUS.test(v.Name),
      size: usage.has(v.Name) && usage.get(v.Name).Size >= 0 ? usage.get(v.Name).Size : null,
      usedBy: [...new Set(usedBy.get(v.Name) || [])].sort(),
    }))
    .sort((a, b) => Number(a.anonymous) - Number(b.anonymous) || a.name.localeCompare(b.name));
}

/**
 * Every network with its address range and the containers attached to it.
 * `usedBy` names every container set up on the network; `running` only those that run.
 * Docker itself only counts running containers: it lets a network go, and removes it in
 * a cleanup, while stopped containers still refer to it.
 */
export function networkRows(networks = [], containers = []) {
  const usedBy = new Map();
  const running = new Map();
  const add = (map, key, name) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(name);
  };
  for (const c of containers) {
    for (const [name, net] of Object.entries(c.NetworkSettings?.Networks || {})) {
      for (const key of [net?.NetworkID, name]) {
        add(usedBy, key, nameOf(c));
        if (c.State === 'running' || c.State === 'restarting' || c.State === 'paused') add(running, key, nameOf(c));
      }
    }
  }
  const names = (map, n) => [...new Set([...(map.get(n.Id) || []), ...(map.get(n.Name) || [])])].sort();
  return networks
    .map((n) => ({
      id: n.Id,
      name: n.Name,
      driver: n.Driver || '',
      builtin: BUILTIN_NETWORKS.includes(n.Name),
      internal: Boolean(n.Internal),
      subnet: (n.IPAM?.Config || []).map((c) => c.Subnet).filter(Boolean).join(', '),
      project: n.Labels?.['com.docker.compose.project'] || '',
      usedBy: names(usedBy, n),
      running: names(running, n),
    }))
    .sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name));
}

/**
 * What a cleanup would remove, by name, so nothing is deleted unseen.
 * Volumes are never part of it: they hold data and are removed one by one.
 */
export function cleanupPlan({ containers = [], images = [], networks = [], df = {}, selfId = '' } = {}) {
  const stopped = containers
    .filter((c) => STOPPED.has(c.State) && !(selfId && String(c.Id).startsWith(selfId)))
    .map((c) => ({ id: c.Id, name: nameOf(c), image: c.Image, status: c.Status || c.State, project: c.Labels?.['com.docker.compose.project'] || '' }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const usedImages = new Set(containers.map((c) => c.ImageID));
  const tagged = (img) => ({ id: img.Id, refs: realTags(img).sort(), size: positive(img.Size) });
  const dangling = images.filter((img) => !realTags(img).length && !usedImages.has(img.Id));
  const unused = images.filter((img) => realTags(img).length && !usedImages.has(img.Id)).map(tagged).sort((x, y) => y.size - x.size);
  // Docker removes every network no running container is on, stopped containers or not.
  const idle = networkRows(networks, containers).filter((n) => !n.builtin && !n.running.length);
  // Removing the stopped containers frees the images only they were using.
  const gone = new Set(stopped.map((c) => c.id));
  const usedAfter = new Set(containers.filter((c) => !gone.has(c.Id)).map((c) => c.ImageID));
  const freedImages = images.filter((img) => realTags(img).length && usedImages.has(img.Id) && !usedAfter.has(img.Id)).map(tagged).sort((x, y) => y.size - x.size);
  const total = (list) => list.reduce((sum, img) => sum + img.size, 0);
  const disk = summariseDisk(df);
  return {
    containers: { items: stopped },
    dangling: { count: dangling.length, size: dangling.reduce((sum, img) => sum + positive(img.Size), 0) },
    // `withContainers` lists what also becomes unused once the stopped containers are removed.
    unusedImages: { items: unused, size: total(unused), withContainers: freedImages },
    networks: { items: idle.map((n) => ({ id: n.id, name: n.name, project: n.project, stopped: n.usedBy })) },
    buildCache: { size: disk.buildCache.reclaimable },
  };
}

/**
 * Compares the image on this machine with what its registry serves under the same tag.
 * `repoDigests` come from the local image, `remoteDigest` from the registry.
 */
export function updateStatus(repoDigests, remoteDigest) {
  const local = (repoDigests || []).map((d) => String(d).split('@')[1]).filter(Boolean);
  if (!local.length) return 'local';
  if (!remoteDigest) return 'unknown';
  return local.includes(remoteDigest) ? 'current' : 'newer';
}

/** Turns a registry error into one plain sentence. */
export function registryProblem(message = '') {
  const text = String(message);
  if (/unauthorized|authentication required|denied|401|403/i.test(text)) return 'The registry has no such image, or it needs a login. This is normal for an image built on this machine.';
  if (/not found|manifest unknown|404/i.test(text)) return 'The registry no longer has this tag.';
  if (/timeout|timed out|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|no such host|connection refused|network/i.test(text)) return 'The registry could not be reached from this machine.';
  return text.split('\n')[0].slice(0, 160) || 'The registry did not answer.';
}
