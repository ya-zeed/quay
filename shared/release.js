// The files of an export, and of a release: one folder that installs the stack on a server
// with no internet access, with every image saved under one tag.
import { buildCompose, FILL_IN } from './compose.js';
import { buildHandoff } from './handoff.js';
import { withoutSimulators } from './simulators.js';
import { setupFiles, startScript } from './start.js';

export const TAG_OK = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
export const TAG_HINT = 'A tag can use letters, digits, dots, dashes and underscores, and cannot start with a dot or a dash.';

const repoPart = (s) => String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '') || 'x';

/** The name every service's image gets in a release: <stack>/<service>:<tag>. */
export const releaseImage = (stack, serviceId, tag) => `${repoPart(stack.name || 'stack')}/${repoPart(serviceId)}:${tag}`;

/** Today's date as a tag, for example 2026.12.21. */
export function defaultTag(now = new Date()) {
  return `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}.${String(now.getDate()).padStart(2, '0')}`;
}

export function releaseOptions(stack, tag, extra = {}) {
  return {
    mode: 'production',
    externalizeSecrets: true,
    registryImages: false,
    logRotation: true,
    proxyOnly: true,
    ...extra,
    envFiles: true,
    imageOverrides: Object.fromEntries(stack.services.map((s) => [s.id, releaseImage(stack, s.id, tag)])),
  };
}

/** The .env next to the compose file, with its values or with each marked as missing. */
const rootEnvText = (built, includeSecrets) => (includeSecrets ? built.env
  : built.envExample.replace(/^([A-Za-z_][A-Za-z0-9_]*)=$/gm, `$1=${FILL_IN}`).replace(/^# Copy to \.env and fill in.*$/m, `# Replace every ${FILL_IN} with the real value.`));

/** Every file that starts a built stack: [{ name, text, mode, service? }]. */
export function stackFiles(stack, built, includeSecrets) {
  return [
    { name: 'docker-compose.yml', text: built.yaml, mode: 0o644 },
    { name: 'start.sh', text: startScript(stack, built), mode: 0o755 },
    ...(built.env ? [{ name: '.env', text: rootEnvText(built, includeSecrets), mode: 0o600 }] : []),
    ...built.envFiles.map((f) => ({ name: f.name, text: includeSecrets ? f.text : f.blanked, mode: 0o600, env: true })),
    ...built.extraFiles.map((f) => ({ name: f.name, text: f.text, mode: 0o644, service: f.service })),
    ...setupFiles(built),
  ];
}

const installScript = (name, tag) => `#!/bin/sh
# Installs ${name} ${tag} on this server, or updates it. No internet access is needed.
#
#   sh install.sh
set -eu
cd "$(dirname "$0")"

docker info >/dev/null 2>&1 || { echo "Docker is not installed here, or this user cannot reach it. Install it, or run this with sudo."; exit 1; }
echo "Loading the images (a few minutes for a large stack)"
docker load -i images.tar
exec sh start.sh
`;

/**
 * The text files of a release. `images` is [{ service, ref, from, id, arch, bytes }], known
 * once the images are tagged; without it the files are still complete enough to preview.
 */
export function buildRelease(canvas, { tag, includeSecrets = true, images = [], imagesBytes = 0, options = {} }) {
  const stack = withoutSimulators(canvas);
  const o = releaseOptions(stack, tag, options);
  const built = buildCompose(stack, o);
  const name = stack.name || 'stack';
  const files = [...stackFiles(stack, built, includeSecrets), { name: 'install.sh', text: installScript(name, tag), mode: 0o755 }];
  const list = images.length ? images : stack.services.map((s) => ({ service: s.id, ref: o.imageOverrides[s.id], from: '' }));
  const width = Math.max(...list.map((i) => i.ref.length), 5);
  files.push({
    name: 'IMAGES.txt',
    text: `# Images in images.tar. Each is the image of one service, saved under the tag ${tag}.\n# ${'image'.padEnd(width)}  made from\n${list
      .map((i) => `${i.ref.padEnd(width + 2)}  ${[i.from, i.id ? i.id.replace(/^sha256:/, '').slice(0, 12) : '', i.arch || ''].filter(Boolean).join('  ')}`.trimEnd())
      .join('\n')}\n`,
  });
  const arch = [...new Set(images.map((i) => i.arch).filter(Boolean))];
  files.push({ name: 'DEPLOY.md', text: buildHandoff(stack, o, built, { files, release: { tag, imagesBytes, arch } }) });
  return { folder: `${name}-${tag}`, files, built, options: o };
}
