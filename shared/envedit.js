// Turns an env file edited by hand in the export window into production values.
import { buildCompose } from './compose.js';
import { parseEnvText, productionEnv, toModelValue } from './prodenv.js';

const without = (stack, serviceId) => {
  const env = { ...(stack.production?.env || {}) };
  delete env[serviceId];
  return { ...stack, production: { ...(stack.production || {}), env } };
};

function withEnv(stack, serviceId, over) {
  const env = { ...(stack.production?.env || {}) };
  if (Object.keys(over).length) env[serviceId] = over;
  else delete env[serviceId];
  return { ...(stack.production || {}), env };
}

/**
 * Compares the edited text of env/<service>.env with what the canvas alone would write.
 * Every line that differs becomes a production value of that service.
 * Returns { production } to store on the stack, or { errors } when a line cannot be read.
 */
export function editServiceEnv(stack, serviceId, text, options = {}) {
  const { rows, errors } = parseEnvText(text);
  if (errors.length) return { errors };
  const base = buildCompose(without(stack, serviceId), { ...options, mode: 'production', envFiles: true });
  const file = base.envFiles.find((f) => f.service === serviceId);
  const canvas = new Map(parseEnvText(file ? file.text : '').rows.map((r) => [r.key, r.value]));
  const over = {};
  const kept = new Set();
  for (const r of rows) {
    kept.add(r.key);
    if (!canvas.has(r.key) || canvas.get(r.key) !== r.value) over[r.key] = toModelValue(r.value);
  }
  for (const key of canvas.keys()) if (!kept.has(key)) over[key] = null;
  return { production: withEnv(stack, serviceId, over), changed: Object.keys(over) };
}

/**
 * The same for the .env next to the compose file. Each name there stands for a variable of
 * one or more services, so a changed line becomes a production value of each of them.
 */
export function editRootEnv(stack, text, options = {}) {
  const { rows, errors } = parseEnvText(text);
  if (errors.length) return { errors };
  const now = buildCompose(stack, { ...options, mode: 'production' });
  const current = new Map(parseEnvText(now.env).rows.map((r) => [r.key, r.value]));
  const problems = [];
  let production = stack.production || {};
  const changed = [];
  for (const r of rows) {
    if (!current.has(r.key)) { problems.push({ message: `${r.key} is not read by the compose file. Add a variable to a service on the canvas instead.` }); continue; }
    if (current.get(r.key) === r.value) continue;
    for (const owner of now.secretOwners[r.key] || []) {
      const over = { ...productionEnv({ production }, owner.service), [owner.key]: toModelValue(r.value) };
      production = withEnv({ production }, owner.service, over);
    }
    changed.push(r.key);
  }
  for (const key of current.keys()) if (!rows.some((r) => r.key === key)) problems.push({ message: `${key} is read by the compose file and cannot be removed here.` });
  if (problems.length) return { errors: problems };
  return { production, changed };
}

/** Drops the production values of one service, or of every service. */
export function clearProductionEnv(stack, serviceId) {
  if (!serviceId) return { ...(stack.production || {}), env: {} };
  return withEnv(stack, serviceId, {});
}
