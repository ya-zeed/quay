// One shell script that puts the whole stack on a server: it writes the files of the export
// and runs their start.sh.
import { FILL_IN, buildCompose } from './compose.js';
import { stackFiles } from './release.js';
import { withoutSimulators } from './simulators.js';
import { quote } from './start.js';

export const scriptName = (stack) => `deploy-${stack.name || 'stack'}.sh`;

/** A file inside the script. Its end mark is a line the file itself does not have. */
function embed({ name, text, mode, service = '' }) {
  if (name.startsWith('setup/')) service = ''; // read when it runs, so nothing restarts for it
  let mark = 'QUAY_END';
  const lines = new Set(text.split('\n'));
  while (lines.has(mark)) mark += '_';
  return `put ${quote(name)} ${mode.toString(8)} ${quote(service)} <<'${mark}'\n${text.replace(/\n$/, '')}\n${mark}`;
}

/** Returns { name, text, built }: the script and what it was made from. */
export function buildScript(canvas, options, { includeSecrets = true } = {}) {
  const stack = withoutSimulators(canvas);
  const built = buildCompose(stack, { ...options, mode: 'production', envFiles: true, externalizeSecrets: true });
  const name = stack.name || 'stack';
  const files = stackFiles(stack, built, includeSecrets);

  const text = `#!/bin/sh
# Puts ${name} on this server and starts it.
#
#   sh ${scriptName(stack)}              in the folder ${name}, next to this script
#   sh ${scriptName(stack)} /opt/${name}    in a folder you choose
#
# Run it again to update: it changes only what is different and keeps the data.${includeSecrets ? '\n# It holds real passwords. Keep it private, and delete it from the server when it is done.' : '\n# Passwords are left out: the first run stops and says where to fill them in.'}
set -eu

here=$(cd "$(dirname "$0")" && pwd)
dir=\${1:-"$here"/${quote(name)}}
mkdir -p "$dir"
cd "$dir"
echo "Writing the files to $(pwd)"
RESTART=""

# put FILE MODE SERVICE: writes a file from its input. A password left out of this script
# keeps the value the server has already.
put() {
  mkdir -p "$(dirname "$1")"
  (umask 077; cat > "$1.new")
  if [ -s "$1" ] && grep -q '=${FILL_IN}$' "$1.new"; then
    (umask 077; awk -v mark='${FILL_IN}' '
      { i = index($0, "="); key = i > 1 ? substr($0, 1, i - 1) : "" }
      FNR == NR { if (key != "") have[key] = $0; next }
      key != "" && substr($0, i + 1) == mark && (key in have) { print have[key]; next }
      { print }' "$1" "$1.new" > "$1.merged")
    mv "$1.merged" "$1.new"
  fi
  if [ -n "$3" ] && [ -f "$1" ] && ! cmp -s "$1" "$1.new"; then RESTART="$RESTART $3"; fi
  chmod "$2" "$1.new"
  mv "$1.new" "$1"
}

${files.map(embed).join('\n\n')}

export RESTART
exec sh start.sh
`;
  return { name: scriptName(stack), text, built };
}
