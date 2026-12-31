// A release is one folder that installs the stack on a server with no internet access:
// the compose file, one env file per service, generated configuration, every image saved
// under one tag, and a script that loads the images and starts everything.
import { buildCompose, FILL_IN } from './compose.js';
import { withoutSimulators } from './simulators.js';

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

const size = (bytes) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
};

function installScript(stack, tag, hasOnce) {
  const name = stack.name || 'stack';
  return `#!/bin/sh
# Installs or updates ${name} ${tag} on this server.
# Run it from this folder:   sh install.sh
# It needs Docker with the compose plugin. It does not need internet access.
set -eu
cd "$(dirname "$0")"

say() { printf '\\n== %s\\n' "$1"; }

command -v docker >/dev/null 2>&1 || { echo "Docker is not installed on this server."; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "The docker compose plugin is missing. Install it, then run this script again."; exit 1; }
docker info >/dev/null 2>&1 || { echo "Docker is installed but this user cannot reach it. Run the script with sudo, or add the user to the docker group."; exit 1; }

# Secret values that were left out of the release are marked ${FILL_IN}.
missing=$(grep -l "${FILL_IN}" .env env/*.env 2>/dev/null || true)
if [ -n "$missing" ]; then
  echo "Some secret values are still missing. Replace every ${FILL_IN} in:"
  echo "$missing"
  exit 1
fi

# Passwords live in these files, so only their owner may read them.
chmod 600 .env env/*.env 2>/dev/null || true

say "Loading the images of ${name} ${tag} (a few minutes for a large stack)"
docker load -i images.tar

say "Starting ${name}"
docker compose up -d --remove-orphans
${hasOnce ? `
# Run-once tasks (seeding, first-time setup) ran above if this is the first install.
# On later installs they see their marker and skip themselves.
` : ''}
say "Status"
docker compose ps -a

echo
echo "Done. Follow the logs with:   docker compose logs -f --tail=100"
`;
}

function notes(stack, tag, built, images, includeSecrets, imagesBytes) {
  const name = stack.name || 'stack';
  const services = built.composed?.services || {};
  const lines = [];
  const add = (...l) => lines.push(...l);
  const folder = `${name}-${tag}`;
  const arch = [...new Set(images.map((i) => i.arch).filter(Boolean))];

  add(`# Installing ${name} ${tag}`, '');
  add(`This folder holds everything needed to run ${name} on a server with no internet access. Built by Quay on ${new Date().toISOString().slice(0, 10)}.`, '');

  add('## What is here', '', '| File | What it is |', '| --- | --- |');
  add('| `install.sh` | Loads the images and starts the stack. Run it again to update. |');
  add(`| \`images.tar\` | Every image the stack uses${imagesBytes ? ` (${size(imagesBytes)})` : ''}. Listed in \`IMAGES.txt\`. |`);
  add('| `docker-compose.yml` | The stack definition. |');
  if (built.envFiles.length) add(`| \`env/\` | One file per service with its variables${includeSecrets ? ', passwords included' : ''}. |`);
  if (built.env) add('| `.env` | Secrets that the compose file itself reads (start commands, health checks). |');
  for (const f of built.extraFiles || []) add(`| \`${f.name}\` | Configuration for ${f.service}. Keep it next to \`docker-compose.yml\`. |`);
  add('');

  add('## What the server needs', '');
  add(`- Docker Engine with the compose plugin (\`docker compose version\` must work).`);
  if (arch.length) add(`- The same processor type the images were built for: ${arch.join(', ')}.`);
  if (imagesBytes) add(`- About ${size(imagesBytes * 2.5)} of free disk space: the images are stored once in this folder and once inside Docker.`);
  add('- No internet access is needed. Nothing is pulled or built.', '');

  add('## Install', '');
  add(`1. Copy the whole \`${folder}\` folder to the server, for example to \`/opt/${folder}\`.`);
  if (!includeSecrets) add(`2. Secret values were left out of this release. Open \`.env\` and the files in \`env/\` and replace every \`${FILL_IN}\` with the real value.`);
  add(`${includeSecrets ? 2 : 3}. In that folder, run:`, '', '```bash', 'sh install.sh', '```', '');
  add('The script stops with a clear message if Docker is missing or a secret is not filled in. Without the script, the same thing is two commands:', '', '```bash', 'docker load -i images.tar', 'docker compose up -d', '```', '');

  if (built.once.length) {
    add('## Steps that run once', '');
    add('These run by themselves during the first install and never again on this server. Nobody has to run them by hand.', '');
    for (const o of built.once) add(`- \`${o.task}\` for ${o.service}: runs ${o.when === 'after' ? `after ${o.service} is up` : `before ${o.service} starts; ${o.service} waits for it`}.`);
    add('', 'Each leaves a marker in the `quay-once` volume. A step that fails stops there and runs again on the next `sh install.sh`; see why with:', '', '```bash', `docker compose logs ${built.once[0].key}`, '```', '');
  }

  const published = [];
  for (const [id, def] of Object.entries(services)) for (const p of def.ports || []) published.push(`\`${p}\` (${id})`);
  add('## Ports', '');
  if (published.length) {
    add('These host ports must be free, and open in the firewall where access from outside is needed (host:container):', '');
    published.forEach((p) => add(`- ${p}`));
  } else add('No ports are published on the server.');
  add('');

  const domains = [...new Set(stack.services.flatMap((svc) => (svc.routes || []).filter((r) => r.host && r.service && r.port).map((r) => r.host)))];
  if (domains.length) {
    add('## Names', '', 'Point these names at the server (DNS, or the hosts file of the machines that use it):', '');
    domains.forEach((d) => add(`- \`${d}\``));
    add('');
  }

  add('## Check that it works', '', '```bash', 'docker compose ps -a', '```', '');
  const checked = stack.services.filter((s) => s.healthcheck && !s.healthcheck.disable).map((s) => s.id);
  if (checked.length) add(`These report their own health and should show \`healthy\` within a minute or two: ${checked.join(', ')}.`, '');
  if (built.once.length) add('The run-once steps show `exited (0)` when they are done. That is the expected state.', '');

  const volumes = Object.keys(built.composed?.volumes || {});
  if (volumes.length) {
    add('## Data to back up', '', 'These named volumes hold the data. `docker compose down` keeps them; `docker compose down -v` deletes them.', '');
    volumes.forEach((v) => add(`- \`${v}\``));
    add('');
  }

  add('## Update with a newer release', '');
  add('Copy the newer folder next to this one and run its `sh install.sh`. Compose replaces only the services that changed and keeps the data. If you edited files in `env/` on the server, copy your edited files into the new folder first.', '');
  add('## Go back to this release', '', 'Run `sh install.sh` in this folder again. Its images stay in Docker under the tag `' + tag + '`.', '');

  const open = built.issues.filter((i) => i.level !== 'info');
  if (open.length) {
    add('## Open points from the checks', '');
    open.forEach((i) => add(`- **${i.service}**: ${i.message}`));
    add('');
  }
  return lines.join('\n');
}

/** The .env next to the compose file, with its values or with each marked as missing. */
export const rootEnvText = (built, includeSecrets) => (includeSecrets ? built.env
  : built.envExample.replace(/^([A-Za-z_][A-Za-z0-9_]*)=$/gm, `$1=${FILL_IN}`).replace(/^# Copy to \.env and fill in.*$/m, `# Replace every ${FILL_IN} with the real value before installing.`));

/**
 * The text files of a release. `images` is [{ service, ref, from, id, arch, bytes }], known
 * once the images are tagged; without it the files are still complete enough to preview.
 */
export function buildRelease(canvas, { tag, includeSecrets = true, images = [], imagesBytes = 0, options = {} }) {
  const stack = withoutSimulators(canvas);
  const o = releaseOptions(stack, tag, options);
  const built = buildCompose(stack, o);
  const folder = `${stack.name || 'stack'}-${tag}`;
  const files = [{ name: 'docker-compose.yml', text: built.yaml }];
  for (const f of built.envFiles) files.push({ name: f.name, text: includeSecrets ? f.text : f.blanked, mode: 0o600 });
  if (built.env) files.push({ name: '.env', text: rootEnvText(built, includeSecrets), mode: 0o600 });
  for (const f of built.extraFiles) files.push({ name: f.name, text: f.text });
  files.push({ name: 'install.sh', text: installScript(stack, tag, built.once.length > 0), mode: 0o755 });
  const list = images.length ? images : stack.services.map((s) => ({ service: s.id, ref: o.imageOverrides[s.id], from: '' }));
  const width = Math.max(...list.map((i) => i.ref.length), 5);
  files.push({
    name: 'IMAGES.txt',
    text: `# Images in images.tar. Each is the image of one service, saved under the tag ${tag}.\n# ${'image'.padEnd(width)}  made from\n${list
      .map((i) => `${i.ref.padEnd(width + 2)}  ${[i.from, i.id ? i.id.replace(/^sha256:/, '').slice(0, 12) : '', i.arch || ''].filter(Boolean).join('  ')}`.trimEnd())
      .join('\n')}\n`,
  });
  files.push({ name: 'DEPLOY.md', text: notes(stack, tag, built, images, includeSecrets, imagesBytes) });
  return { folder, files, built, options: o };
}
