// Run-once tasks: commands a service needs exactly once on a server, such as seeding a
// database or adding a provisioner to a certificate authority. Each becomes a small compose
// service that runs the command with the service's own image, variables and storage, then
// leaves a marker in a named volume. Every later `docker compose up` sees the marker and
// skips the command, so the production team never has to remember a manual step.

export const ONCE_NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
export const ONCE_VOLUME = 'quay-once';
export const ONCE_SETUP = 'quay-once-setup';
export const ONCE_DIR = '/quay-once';

/** The tasks of a service that are complete enough to run. */
export const onceTasks = (svc) => (svc.once || []).filter((t) => t && ONCE_NAME.test(t.name || '') && String(t.command || '').trim());

/** The compose service name a task runs as. */
export function onceServiceName(stack, svc, task) {
  const plain = `${svc.id}-${task.name}`;
  return stack.services.some((s) => s.id === plain) ? `${svc.id}-once-${task.name}` : plain;
}

/**
 * The shell script a task's container runs. The command sits in a subshell so an `exit`
 * inside it cannot skip the marker, and a failure stops before the marker is written.
 */
export function onceScript(svcId, task) {
  const marker = `${ONCE_DIR}/${svcId}.${task.name}.done`;
  return [
    'set -e',
    `if [ -f ${marker} ]; then echo "${task.name}: already ran on this server, skipping."; exit 0; fi`,
    `echo "${task.name}: running for the first time."`,
    '(',
    String(task.command).trim(),
    ')',
    `touch ${marker}`,
    `echo "${task.name}: finished."`,
  ].join('\n');
}

/** Problems with a service's tasks, as plain sentences. */
export function onceProblems(svc) {
  const out = [];
  const seen = new Set();
  for (const t of svc.once || []) {
    if (!t) continue;
    const name = t.name || '';
    if (!name && !String(t.command || '').trim()) continue;
    if (!ONCE_NAME.test(name)) out.push(`The run-once task "${name || 'unnamed'}" needs a name made of lowercase letters, digits and dashes.`);
    else if (seen.has(name)) out.push(`Two run-once tasks are named "${name}". Each needs its own name.`);
    else if (!String(t.command || '').trim()) out.push(`The run-once task "${name}" has no command.`);
    seen.add(name);
  }
  return out;
}
