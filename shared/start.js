// start.sh, the one command that starts or updates an exported stack. The compose file holds
// only the services; what has to happen once on a server lives in setup/, one small file for
// each step, and start.sh runs those at the right moment and never twice.
import { ONCE_VOLUME } from './once.js';
import { FILL_IN } from './compose.js';

export const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/** The files of the run-once steps: just the command, as it was written. */
export const setupFiles = (built) => built.once.map((o) => ({ name: o.file, text: `# ${o.when === 'after' ? `Runs once, when ${o.service} is up` : `Runs once, before ${o.service} starts`}, inside a container of ${o.service}.\n${o.command}\n`, mode: 0o644, service: o.service }));

/** Files and folders the server has to have, because the stack mounts or builds them. */
function needed(stack, services) {
  const out = [];
  for (const svc of stack.services) {
    for (const v of svc.volumes) if (!v.raw && v.type === 'bind' && v.source && !v.generated) out.push([v.source, svc.id]);
    const build = services[svc.id]?.build;
    if (build) out.push([typeof build === 'string' ? build : build.context, svc.id]);
  }
  // A variable in a path is known only to compose, and a web address needs no folder.
  return out.filter(([path]) => path && !/\$|:\/\//.test(path));
}

/** The text of start.sh for a built production file. */
export function startScript(stack, built) {
  const name = stack.name || 'stack';
  const services = built.composed?.services || {};
  const ids = Object.keys(services);
  const pulled = ids.filter((k) => services[k].image && !services[k].build && services[k].pull_policy !== 'never');
  const up = `docker compose up -d${ids.some((k) => services[k].build) ? ' --build' : ''} --remove-orphans`;
  const need = needed(stack, services);
  const ports = ids.flatMap((k) => (services[k].ports || []).filter((p) => typeof p === 'string').map((p) => `${p.replace(/:\d+(?:\/\w+)?$/, '')}  ${k}`.replace(/[$`"\\]/g, '\\$&')));
  const volumes = Object.keys(built.composed?.volumes || {});
  const image = (id) => services[id].image || `${name}-${id}`;
  const steps = (when) => built.once.filter((o) => o.when === when).map((o) => `step ${quote(o.task)} ${quote(o.service)} ${quote(o.file)}`).join('\n');
  const once = built.once.length > 0;

  return `#!/bin/sh
# Starts ${name}, or updates it when it runs already. Run it from any folder:
#
#   sh start.sh
#
# Running it again is safe: it changes only what is different and keeps the data.
set -eu
cd "$(dirname "$0")"

say() { printf '\\n== %s\\n' "$1"; }
stop() { printf '\\n%s\\n' "$1" >&2; exit 1; }

# ---- What the server needs ---------------------------------------------------

command -v docker >/dev/null 2>&1 || stop "Docker is not installed on this server. See https://docs.docker.com/engine/install/ and run this again."
docker compose version >/dev/null 2>&1 || stop "The docker compose plugin is missing. Install it, then run this again."
docker info >/dev/null 2>&1 || stop "This user cannot reach Docker. Run this with sudo, or add the user to the docker group."

empty=$(grep -l '=${FILL_IN}$' .env env/*.env 2>/dev/null || true)
[ -z "$empty" ] || stop "Some values are still missing. In $(pwd), replace every ${FILL_IN} in:
$empty
Then run this again."
chmod 600 .env env/*.env 2>/dev/null || true
${need.length ? `
absent=""
need() { [ -e "$1" ] || absent="$absent
  $1   (for $2)"; }
${need.map(([path, id]) => `need ${quote(path)} ${quote(id)}`).join('\n')}
[ -z "$absent" ] || stop "These files or folders have to be here first. Relative ones go in $(pwd):$absent"
` : ''}${pulled.length ? `
say "Getting the images"
docker compose pull ${pulled.map(quote).join(' ')} || echo "Some images could not be pulled. Going on with the ones that are here."
` : ''}${once ? `
# ---- Steps that run once -----------------------------------------------------
# What is done is remembered in the Docker volume ${name}_${ONCE_VOLUME}.

done_volume=${quote(`${name}_${ONCE_VOLUME}`)}
remember() { docker run --rm --network none -u 0 -v "$done_volume:/${ONCE_VOLUME}" --entrypoint sh ${quote(image(built.once[0].service))} -c "$1"; }

${volumes.length ? `# When the data was deleted, the steps have to run again: forget what was done before it.
if docker volume inspect "$done_volume" >/dev/null 2>&1; then
  made=$(docker volume inspect -f '{{if index .Labels "quay.done"}}{{.CreatedAt}}{{end}}' "$done_volume")
  data=$(docker volume inspect -f '{{.CreatedAt}}' ${volumes.map((v) => quote(`${name}_${v}`)).join(' ')} 2>/dev/null | sort | head -n 1 || true)
  if [ -n "$made" ] && { [ -z "$data" ] || [ "$(printf '%s\\n%s\\n' "$made" "$data" | sort | head -n 1)" != "$data" ]; }; then
    docker volume rm "$done_volume" >/dev/null
  fi
fi
` : ''}if ! docker volume inspect "$done_volume" >/dev/null 2>&1; then
  # The data comes first, so that its age tells the two apart.
  docker compose create${ids.some((k) => services[k].build) ? ' --build' : ''} >/dev/null
  sleep 1
  docker volume create --label quay.done=yes "$done_volume" >/dev/null
fi
finished=" $(remember 'ls /${ONCE_VOLUME}' | tr '\\n' ' ') "

# step NAME SERVICE FILE
step() {
  case "$finished" in *" $2.$1.done "*) return 0 ;; esac
  say "First-time setup: $1 ($2)"
  if docker compose run --rm -T -v "$(pwd)/$3:/setup.sh:ro,z" --entrypoint sh "$2" /setup.sh </dev/null; then
    remember "touch /${ONCE_VOLUME}/$2.$1.done"
  else
    stop "The step $1 of $2 failed. The lines above say why. Fix it and run this again; the steps that are done are skipped."
  fi
}
` : ''}
# state SERVICE: its state, its health and its exit code.
state() {
  id=$(docker compose ps -aq "$1" | head -n 1)
  if [ -n "$id" ]; then docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.State.ExitCode}}' "$id"; else echo "missing none 1"; fi
}

# wait_for SERVICE...: at most 5 minutes, then shows the last lines of what is not up.
wait_for() {
  tries=0
  while :; do
    waiting=""
    failed=""
    for s in "$@"; do
      case "$(state "$s")" in
        "running healthy "*|"running none "*|"exited "*" 0") ;;
        "running starting "*|"created "*) waiting="$waiting $s" ;;
        *) failed="$failed $s" ;;
      esac
    done
    tries=$((tries + 1))
    # A container that restarts, or a health check that fails, gets a while to recover.
    if [ -z "$waiting" ] && { [ -z "$failed" ] || [ "$tries" -ge 20 ]; }; then break; fi
    [ "$tries" -lt 100 ] || break
    sleep 3
  done
  [ -n "$failed$waiting" ] || return 0
  docker compose ps -a
  for s in $failed $waiting; do
    say "The last lines of $s"
    docker compose logs --no-color --no-log-prefix --tail 25 "$s"
  done
  stop "Not everything is up:$failed$waiting. The lines above say why."
}

# ---- Start -------------------------------------------------------------------
${steps('before') ? `\n${steps('before')}\n` : ''}
say "Starting ${name}"
${up} || { docker compose ps -a; stop "It did not start. The messages above say why. Fix it and run this again."; }
# Set by the deploy script when a configuration file changed: Docker Compose does not notice that.
[ -z "\${RESTART:-}" ] || docker compose restart $RESTART

say "Waiting until everything is up"
wait_for ${ids.map(quote).join(' ')}
${steps('after') ? `\n${steps('after')}\n` : ''}
docker compose ps
say "${name} is running."
cat <<END
Folder:  $(pwd)${ports.length ? `\nPorts:   ${ports.join('\n         ')}` : ''}
Logs:    docker compose logs -f --tail=100
Stop:    docker compose down      (keeps the data)
END
`;
}
