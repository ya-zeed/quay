// Builds a release: finds the image of every service, tags it <stack>/<service>:<tag>,
// saves all of them into one file, and serves the whole release as a single .tar download.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { TAG_OK, TAG_HINT, buildRelease, releaseImage } from '../shared/release.js';
import { withoutSimulators } from '../shared/simulators.js';
import { matchContainers } from '../shared/runtime.js';
import { dockerInfo, getDocker, getRuntime } from './docker.js';

const KEEP_MS = 2 * 60 * 60 * 1000;
const releases = new Map(); // id -> { dir, folder, files, imagesPath, imagesBytes, timer }

const human = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`);

function forget(id) {
  const r = releases.get(id);
  if (!r) return;
  clearTimeout(r.timer);
  releases.delete(id);
  fs.rmSync(r.dir, { recursive: true, force: true });
}

/** Removes release files left behind by an earlier run of the server. */
export function clearOldReleases(dataDir) {
  fs.rmSync(path.join(dataDir, 'releases'), { recursive: true, force: true });
}

function run(cmd, args, onLine) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env: { ...process.env, DOCKER_HOST: dockerInfo().dockerHost } });
    const feed = (d) => String(d).split(/\r?\n/).filter(Boolean).forEach(onLine);
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('error', (err) => { onLine(err.message); resolve(127); });
    child.on('close', resolve);
  });
}

async function inspectImage(docker, ref) {
  try {
    return await docker.getImage(ref).inspect();
  } catch {
    return null;
  }
}

/**
 * The image to ship for a service. The image of its running container comes first: that
 * is the one that was tested. Without a container, the image named on the card is used,
 * and pulled when it is not on this machine yet.
 */
async function findImage(docker, stack, svc, container, say) {
  if (container) {
    const info = await docker.getContainer(container.id).inspect().catch(() => null);
    const image = info ? await inspectImage(docker, info.Image) : null;
    if (image) return { image, from: `the container of ${svc.id} (${info.Config?.Image || svc.source?.image || 'built here'})` };
  }
  const src = svc.source || {};
  const candidates = src.type === 'build' ? [`${stack.name}-${svc.id}`, src.image].filter(Boolean) : [src.image].filter(Boolean);
  for (const ref of candidates) {
    const image = await inspectImage(docker, ref);
    if (image) return { image, from: ref };
  }
  if (src.type !== 'build' && src.image) {
    say(`  ${svc.id}: ${src.image} is not on this machine, pulling it`);
    const code = await run('docker', ['pull', src.image], (l) => say(`    ${l}`));
    const image = code === 0 ? await inspectImage(docker, src.image) : null;
    if (image) return { image, from: src.image };
    return { error: `${svc.id}: could not pull ${src.image}.` };
  }
  return { error: `${svc.id} is built from source and has no image here yet. Deploy it once, so there is a tested image to ship.` };
}

/** Streams the progress of building a release. The last line names the download. */
export async function prepareRelease(res, body, dataDir) {
  const { tag, includeSecrets = true, options = {} } = body || {};
  const fail = (status, error) => res.status(status).json({ error });
  // Simulators stay on this machine.
  const stack = Array.isArray(body?.stack?.services) ? withoutSimulators(body.stack) : null;
  if (!stack || !stack.services.length) return fail(400, 'The canvas has no services to release.');
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(stack.name || '')) return fail(400, 'Give the stack a name made of lowercase letters, digits, dashes or underscores.');
  if (!TAG_OK.test(tag || '')) return fail(400, TAG_HINT);
  const docker = await getDocker();
  if (!docker) return fail(503, dockerInfo().error || 'Docker is not running.');

  const draft = buildRelease(stack, { tag, includeSecrets, options });
  const errors = draft.built.issues.filter((i) => i.level === 'error');
  if (errors.length) return fail(400, errors.map((e) => `${e.service}: ${e.message}`).join('\n'));

  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  const say = (line) => res.write(`${line}\n`);
  const stop = (line) => { say(`\n${line}`); say('[failed]'); res.end(); };
  let dir = '';
  try {
    say(`Finding the image of each service`);
    const runtime = await getRuntime();
    const matched = matchContainers(stack, runtime.containers);
    const images = [];
    const problems = [];
    for (const svc of stack.services) {
      const found = await findImage(docker, stack, svc, matched[svc.id], say);
      if (found.error) { problems.push(found.error); continue; }
      const ref = releaseImage(stack, svc.id, tag);
      images.push({ service: svc.id, ref, from: found.from, id: found.image.Id, arch: `${found.image.Os}/${found.image.Architecture}`, bytes: found.image.Size });
      say(`  ${svc.id}: ${found.from}`);
    }
    if (problems.length) return stop(problems.join('\n'));

    say(`\nTagging ${images.length} image${images.length === 1 ? '' : 's'} as ${tag}`);
    for (const i of images) {
      const [repo] = i.ref.split(/:(?=[^:/]+$)/);
      await docker.getImage(i.id).tag({ repo, tag });
      say(`  ${i.ref}`);
    }

    for (const old of [...releases.keys()]) forget(old);
    const id = crypto.randomBytes(12).toString('hex');
    dir = path.join(dataDir, 'releases', id);
    fs.mkdirSync(dir, { recursive: true });
    const imagesPath = path.join(dir, 'images.tar');

    say('\nSaving the images into one file');
    let saved = 0;
    let lastSaid = Date.now();
    const code = await new Promise((resolve) => {
      const child = spawn('docker', ['save', ...images.map((i) => i.ref)], { env: { ...process.env, DOCKER_HOST: dockerInfo().dockerHost } });
      const out = fs.createWriteStream(imagesPath);
      let err = '';
      child.stdout.on('data', (d) => {
        saved += d.length;
        if (Date.now() - lastSaid > 2500) { say(`  ${human(saved)} saved`); lastSaid = Date.now(); }
      });
      child.stdout.pipe(out);
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', (e) => { err += e.message; });
      out.on('error', (e) => { err += e.message; child.kill(); });
      let exit = null;
      const done = () => { if (err.trim()) say(`  ${err.trim()}`); resolve(exit); };
      child.on('close', (c) => { exit = c ?? 1; if (out.closed) done(); });
      out.on('close', () => { if (exit !== null) done(); });
    });
    if (code !== 0) return stop('Docker could not save the images. The lines above say why.');
    const imagesBytes = fs.statSync(imagesPath).size;
    say(`  ${human(imagesBytes)} in total`);

    const final = buildRelease(stack, { tag, includeSecrets, images, imagesBytes, options });
    const total = tarSize(final.files, imagesBytes, final.folder);
    releases.set(id, { dir, folder: final.folder, files: final.files, imagesPath, imagesBytes, timer: setTimeout(() => forget(id), KEEP_MS) });
    say(`\nThe release is ready: ${final.folder}.tar, ${human(total)}.`);
    say(`[release ${JSON.stringify({ id, file: `${final.folder}.tar`, bytes: total, images: images.map((i) => ({ service: i.service, ref: i.ref })) })}]`);
    res.end();
  } catch (err) {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    stop(`Building the release stopped: ${err.message}`);
  }
}

// ---- a minimal tar writer ------------------------------------------------------------------

const pad = (n) => (512 - (n % 512)) % 512;

function tarHeader(name, size, mode, type = '0') {
  const b = Buffer.alloc(512);
  let base = name;
  let prefix = '';
  // A long path is split at a slash: the last part goes in the name field, the rest in the prefix.
  for (let i = base.indexOf('/'); Buffer.byteLength(base) > 100 && i > 0 && i < base.length - 1; i = base.indexOf('/')) {
    prefix = prefix ? `${prefix}/${base.slice(0, i)}` : base.slice(0, i);
    base = base.slice(i + 1);
  }
  b.write(base, 0, 100, 'utf8');
  b.write(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  b.write('0000000\0', 108);
  b.write('0000000\0', 116);
  if (size < 8 ** 11) b.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  else {
    // Files of 8 GB and more do not fit the octal field; tar's binary size form is used.
    b[124] = 0x80;
    let n = BigInt(size);
    for (let i = 135; i > 124; i -= 1) { b[i] = Number(n & 0xffn); n >>= 8n; }
  }
  b.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136);
  b.fill(0x20, 148, 156);
  b.write(type, 156);
  b.write('ustar\0', 257);
  b.write('00', 263);
  b.write('root', 265);
  b.write('root', 297);
  if (prefix) b.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return b;
}

const folders = (files, folder) => [...new Set([`${folder}/`, ...files.filter((f) => f.name.includes('/')).map((f) => `${folder}/${f.name.slice(0, f.name.lastIndexOf('/') + 1)}`)])];

function tarSize(files, imagesBytes, folder) {
  let total = folders(files, folder).length * 512;
  for (const f of files) {
    const n = Buffer.byteLength(f.text);
    total += 512 + n + pad(n);
  }
  return total + 512 + imagesBytes + pad(imagesBytes) + 1024;
}

/** Sends a built release as one .tar file. */
export function sendRelease(req, res) {
  const r = releases.get(req.params.id);
  if (!r || !fs.existsSync(r.imagesPath)) {
    res.status(404).type('text').send('This release is no longer kept. Build it again.');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'application/x-tar',
    'Content-Disposition': `attachment; filename="${r.folder}.tar"`,
    'Content-Length': tarSize(r.files, r.imagesBytes, r.folder),
    'Cache-Control': 'no-store',
  });
  for (const d of folders(r.files, r.folder)) res.write(tarHeader(d, 0, 0o755, '5'));
  for (const f of r.files) {
    const data = Buffer.from(f.text, 'utf8');
    res.write(tarHeader(`${r.folder}/${f.name}`, data.length, f.mode || 0o644));
    res.write(data);
    if (pad(data.length)) res.write(Buffer.alloc(pad(data.length)));
  }
  res.write(tarHeader(`${r.folder}/images.tar`, r.imagesBytes, 0o644));
  const stream = fs.createReadStream(r.imagesPath);
  stream.on('error', () => res.destroy());
  stream.on('end', () => {
    res.end(Buffer.alloc(pad(r.imagesBytes) + 1024));
  });
  stream.pipe(res, { end: false });
}
