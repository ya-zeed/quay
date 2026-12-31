// Writes DEPLOY.md: one page for whoever runs the stack on a server.
import { KINDS } from './templates.js';
import { FILL_IN } from './compose.js';
import { withoutSimulators } from './simulators.js';

export const humanSize = (bytes) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
};

const hasMissing = (files) => files.filter((f) => /^(\.env|env\/)/.test(f.name) && f.text.includes(`=${FILL_IN}`)).map((f) => f.name);

/**
 * `files` are the files of the export. A release adds { tag, imagesBytes, arch }: it carries
 * the images and is started with install.sh.
 */
export function buildHandoff(canvas, options, built, { files = [], release = null } = {}) {
  const production = options.mode === 'production';
  const stack = production ? withoutSimulators(canvas) : canvas;
  const services = built.composed?.services || {};
  const name = stack.name || 'stack';
  const command = release ? 'sh install.sh' : 'sh start.sh';
  const out = [];
  const add = (...lines) => out.push(...lines);

  add(`# ${name}${release ? ` ${release.tag}` : ''}`, '');
  add('Start it, or update it, with one command in this folder:', '', '```bash', command, '```', '');
  add('It checks the server first, says what is missing, starts everything, and waits until it is up.', '');

  add('## Services', '', '| Service | What it is | Port on the server | Image |', '| --- | --- | --- | --- |');
  for (const [id, def] of Object.entries(services)) {
    const svc = stack.services.find((s) => s.id === id);
    const ports = (def.ports || []).filter((p) => typeof p === 'string').map((p) => `\`${p.replace(/:\d+(?:\/\w+)?$/, '')}\``).join(', ');
    add(`| ${id} | ${svc && svc.kind !== 'custom' ? KINDS[svc.kind]?.label || '' : ''} | ${ports || 'none'} | ${def.image ? `\`${def.image}\`` : 'built here'} |`);
  }
  add('');

  const before = ['Docker with the compose plugin.'];
  if (release) {
    before.push('No internet access is needed: the images are in this folder.');
    if (release.arch?.length) before.push(`The processor type the images were built for: ${release.arch.join(', ')}.`);
    if (release.imagesBytes) before.push(`About ${humanSize(release.imagesBytes * 2.5)} of free disk space.`);
  }
  const builds = Object.entries(services).filter(([, d]) => d.build).map(([id, d]) => `\`${typeof d.build === 'string' ? d.build : d.build.context}\` (source of ${id})`);
  const binds = stack.services.flatMap((svc) => svc.volumes.filter((v) => !v.raw && v.type === 'bind' && v.source && !v.generated).map((v) => `\`${v.source}\` (for ${svc.id})`));
  if (builds.length || binds.length) before.push(`These files or folders, next to \`docker-compose.yml\` when the path is relative: ${[...builds, ...binds].join(', ')}.`);
  const missing = hasMissing(files);
  if (missing.length) before.push(`The passwords: replace every \`${FILL_IN}\` in ${missing.map((f) => `\`${f}\``).join(', ')}.`);
  const domains = [...new Set(stack.services.flatMap((svc) => (svc.routes || []).filter((r) => r.host && r.service && r.port).map((r) => r.host)))];
  const autoHttps = stack.services.some((svc) => (svc.volumes || []).some((v) => v.generated === 'Caddyfile') && (svc.routes || []).some((r) => r.host));
  if (domains.length) before.push(`These names have to lead to the server: ${domains.map((d) => `\`${d}\``).join(', ')}.${autoHttps ? ' It gets their HTTPS certificates by itself, which needs ports 80 and 443 open from the internet.' : ''}`);
  add('## Before the first start', '');
  before.forEach((b) => add(`- ${b}`));
  add('');

  if (built.once?.length) {
    add('## First-time setup', '', `\`${command}\` runs these once on each server, at the right moment, and skips them afterwards:`, '');
    for (const o of built.once) add(`- \`${o.file || o.key}\`: ${o.when === 'after' ? `when ${o.service} is up` : `before ${o.service} starts`}.`);
    add('', '`docker compose up -d` alone starts the stack without them.', '');
  }

  add('## Day to day', '', '| To | Run |', '| --- | --- |');
  add('| See the state | `docker compose ps` |');
  add('| Read the logs | `docker compose logs -f --tail=100` |');
  add('| Restart one service | `docker compose restart <service>` |');
  add('| Stop, keeping the data | `docker compose down` |');
  add(`| Apply a change in \`env/\` | \`${command}\` |`);
  if (files.some((f) => f.name.startsWith('config/'))) add('| Apply a change in `config/` | `docker compose restart <service>` |');
  add('');

  const volumes = Object.keys(built.composed?.volumes || {});
  if (volumes.length) add('## Back up', '', `The data is in these Docker volumes: ${volumes.map((v) => `\`${name}_${v}\``).join(', ')}. \`docker compose down -v\` deletes them.`, '');

  add('## Update', '');
  add(release
    ? 'Put the newer folder next to this one, copy over any file in `env/` you changed on the server, and run its `sh install.sh`. To go back, run `sh install.sh` in this folder again.'
    : 'Replace the files with the newer ones, keep your own `env/` and `.env`, and run `sh start.sh`. To go back, put the older `docker-compose.yml` back and run it again.', '');

  const open = built.issues.filter((i) => i.level !== 'info');
  if (open.length) {
    add('## Still to check', '');
    open.forEach((i) => add(`- **${i.service}**: ${i.message}`));
    add('');
  }
  if (!production) add('> Exported for the machine it was made on: every port is published. Export it "For production" before using it on a server.', '');
  return out.join('\n');
}
