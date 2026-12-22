// The Docker Engine as a whole: everything on this machine, not only the open stack.
import os from 'node:os';
import { getDocker, dockerInfo } from './docker.js';
import { BUILTIN_NETWORKS, cleanupPlan, networkRows, registryProblem, summariseDisk, updateStatus, volumeRows } from '../shared/engine.js';

export class EngineError extends Error {
  constructor(status, message) {
    super(message);
    this.statusCode = status;
  }
}

async function need() {
  const docker = await getDocker();
  if (!docker) throw new EngineError(503, dockerInfo().error);
  return docker;
}

// Inside a container the host name is the container's own short id, unless it was renamed.
const HOSTNAME = os.hostname();
const IN_DOCKER = Boolean(process.env.QUAY_IN_DOCKER);
export const selfId = () => (IN_DOCKER && /^[0-9a-f]{12}$/.test(HOSTNAME) ? HOSTNAME : '');
export const isSelf = (id) => Boolean(selfId()) && (String(id).startsWith(selfId()) || selfId().startsWith(String(id)));

/** Refuses to stop or remove the container Quay itself runs in. */
export function guardSelf(id, action) {
  if (isSelf(id) && ['stop', 'remove'].includes(action)) {
    throw new EngineError(409, 'This container is Quay itself. Stop it from the command line: docker compose down');
  }
}

export async function engineOverview(docker) {
  docker = docker || (await need());
  const [info, df] = await Promise.all([docker.info(), docker.df()]);
  return {
    host: {
      name: info.Name || '',
      os: info.OperatingSystem || '',
      kernel: info.KernelVersion || '',
      arch: info.Architecture || '',
      cpus: info.NCPU || 0,
      memory: info.MemTotal || 0,
      version: info.ServerVersion || '',
      storage: info.Driver || '',
      root: info.DockerRootDir || '',
    },
    counts: {
      running: info.ContainersRunning || 0,
      stopped: (info.ContainersStopped || 0) + (info.ContainersPaused || 0),
    },
    disk: summariseDisk(df),
  };
}

export async function listVolumes(docker) {
  docker = docker || (await need());
  const [volumes, containers, df] = await Promise.all([docker.listVolumes(), docker.listContainers({ all: true }), docker.df()]);
  return { volumes: volumeRows(volumes.Volumes || [], containers, df) };
}

export async function removeVolume(name, docker) {
  docker = docker || (await need());
  try {
    await docker.getVolume(name).remove();
  } catch (err) {
    if (err.statusCode === 409) throw new EngineError(409, `${name} is still mounted by a container. Remove that container first.`);
    throw err;
  }
}

export async function listNetworks(docker) {
  docker = docker || (await need());
  const [networks, containers] = await Promise.all([docker.listNetworks(), docker.listContainers({ all: true })]);
  return { networks: networkRows(networks, containers) };
}

export async function removeNetwork(id, docker) {
  docker = docker || (await need());
  const network = docker.getNetwork(id);
  const details = await network.inspect();
  if (BUILTIN_NETWORKS.includes(details.Name)) throw new EngineError(409, `${details.Name} is one of Docker's own networks and cannot be removed.`);
  try {
    await network.remove();
  } catch (err) {
    if (err.statusCode === 403 || err.statusCode === 409) throw new EngineError(409, `${details.Name} still has containers attached. Remove or disconnect them first.`);
    throw err;
  }
}

/** Removes one name of an image. The image itself goes when that was its last name. */
export async function removeImage(ref, docker) {
  docker = docker || (await need());
  try {
    await docker.getImage(ref).remove();
  } catch (err) {
    if (err.statusCode === 409) throw new EngineError(409, `${ref} is used by a container. Remove that container first.`);
    throw err;
  }
}

async function cleanupInput(docker) {
  const [containers, images, networks, df] = await Promise.all([
    docker.listContainers({ all: true }),
    docker.listImages({ all: false }),
    docker.listNetworks(),
    docker.df(),
  ]);
  return { containers, images, networks, df, selfId: selfId() };
}

export async function cleanupPreview(docker) {
  docker = docker || (await need());
  return cleanupPlan(await cleanupInput(docker));
}

/**
 * Removes what the user ticked. `label` narrows every step to things carrying that label;
 * the interface never sends it, the tests do.
 */
export async function cleanup(what = {}, { docker, label } = {}) {
  docker = docker || (await need());
  const filters = (extra = {}) => {
    const all = { ...extra, ...(label ? { label: [label] } : {}) };
    return Object.keys(all).length ? { filters: JSON.stringify(all) } : {};
  };
  const done = {};
  // Containers first: an image or network is only unused once its stopped containers are gone.
  if (what.containers) {
    const r = await docker.pruneContainers(filters());
    done.containers = { removed: (r.ContainersDeleted || []).length, freed: r.SpaceReclaimed || 0 };
  }
  if (what.unusedImages || what.dangling) {
    const r = await docker.pruneImages(filters({ dangling: [what.unusedImages ? 'false' : 'true'] }));
    const deleted = r.ImagesDeleted || [];
    done.images = { removed: deleted.filter((d) => d.Deleted).length, untagged: deleted.filter((d) => d.Untagged).length, freed: r.SpaceReclaimed || 0 };
  }
  if (what.networks) {
    const r = await docker.pruneNetworks(filters());
    done.networks = { removed: (r.NetworksDeleted || []).length };
  }
  if (what.buildCache && !label) {
    const r = await docker.pruneBuilder();
    done.buildCache = { freed: r.SpaceReclaimed || 0 };
  }
  return done;
}

const withTimeout = (promise, ms) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), ms))]);

/**
 * Asks each image's registry, through Docker, whether its tag now points at a newer image.
 * This is the only part of Quay that makes Docker contact a registry without a pull or a deploy,
 * and it only runs when the user asks.
 */
export async function imageUpdates(refs = [], docker) {
  docker = docker || (await need());
  const list = [...new Set(refs.filter((r) => typeof r === 'string' && r && !r.includes('@')))].slice(0, 60);
  const out = {};
  const check = async (ref) => {
    let digests = [];
    try {
      digests = (await docker.getImage(ref).inspect()).RepoDigests || [];
    } catch {
      out[ref] = { status: 'missing', note: 'This image is not on this machine yet.' };
      return;
    }
    // The digests of other names of the same image say nothing about this one.
    const repo = ref.slice(0, ref.lastIndexOf(':') > ref.lastIndexOf('/') ? ref.lastIndexOf(':') : ref.length);
    const mine = digests.filter((d) => d.split('@')[0] === repo || d.split('@')[0].endsWith(`/${repo}`));
    if (!mine.length) {
      out[ref] = { status: 'local', note: 'Built or loaded on this machine, so there is no registry copy to compare with.' };
      return;
    }
    try {
      const remote = await withTimeout(docker.getImage(ref).distribution(), 20000);
      const status = updateStatus(mine, remote?.Descriptor?.digest);
      out[ref] = { status, note: status === 'newer' ? 'The registry has a newer image under this tag.' : status === 'current' ? 'Same as the registry.' : 'The registry gave no answer to compare with.' };
    } catch (err) {
      out[ref] = { status: 'unknown', note: registryProblem(err.json?.message || err.message) };
    }
  };
  const queue = [...list];
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) await check(queue.shift());
  }));
  return { results: out };
}
