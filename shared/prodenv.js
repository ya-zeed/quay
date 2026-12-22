// Production values: variables whose value on the production server differs from the one
// on the canvas. They are kept per service in stack.production.env and are applied only
// to production exports and releases, so this machine keeps running with its own values.
//
//   stack.production = { env: { <service id>: { KEY: 'value' | null } } }
//
// null means the variable is left out of production. A key the service does not have is
// an extra variable that only production gets.

const KEY_OK = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const productionEnv = (stack, serviceId) => stack?.production?.env?.[serviceId] || {};

export const hasProductionEnv = (stack) => Object.values(stack?.production?.env || {}).some((o) => Object.keys(o || {}).length);

/** The stack as production sees it: every production value put in place of the canvas value. */
export function withProductionEnv(stack) {
  if (!hasProductionEnv(stack)) return stack;
  return {
    ...stack,
    services: stack.services.map((svc) => {
      const over = productionEnv(stack, svc.id);
      const keys = Object.keys(over);
      if (!keys.length) return svc;
      const seen = new Set();
      const env = [];
      for (const e of svc.env || []) {
        if (!(e.key in over)) { env.push(e); continue; }
        seen.add(e.key);
        if (over[e.key] !== null) env.push({ ...e, value: over[e.key] });
      }
      for (const key of keys) {
        if (!seen.has(key) && over[key] !== null) env.push({ key, value: over[key], secret: /(PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_KEY|CREDENTIAL|DSN)/i.test(key) });
      }
      return { ...svc, env };
    }),
  };
}

function unquote(raw) {
  const v = raw.replace(/\s+$/, '');
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/\\(.)/g, '$1');
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1).replace(/\\(["\\$])/g, '$1');
  return v;
}

/** Reads NAME=value lines. Returns the values as plain text, and what is wrong with which line. */
export function parseEnvText(text) {
  const rows = [];
  const errors = [];
  const seen = new Map();
  String(text).split(/\r?\n/).forEach((line, i) => {
    if (!line.trim() || /^\s*#/.test(line)) return;
    const at = line.indexOf('=');
    const key = (at < 0 ? line : line.slice(0, at)).trim().replace(/^export\s+/, '');
    if (at < 0) { errors.push({ line: i + 1, message: `Line ${i + 1} is not NAME=value.` }); return; }
    if (!KEY_OK.test(key)) { errors.push({ line: i + 1, message: `Line ${i + 1}: "${key}" is not a valid name. Use letters, digits and underscores, not starting with a digit.` }); return; }
    if (seen.has(key)) { errors.push({ line: i + 1, message: `Line ${i + 1}: ${key} is already set on line ${seen.get(key)}.` }); return; }
    seen.set(key, i + 1);
    rows.push({ key, value: unquote(line.slice(at + 1).replace(/^\s+/, '')) });
  });
  return { rows, errors };
}

/** A plain value written the way the canvas stores it: compose reads $ as a variable, so it is doubled. */
export const toModelValue = (plain) => String(plain).replace(/\$/g, '$$$$');

/** Moves the production values of a renamed service to its new name. */
export function renameProductionEnv(stack, from, to) {
  const env = stack?.production?.env;
  if (!env || !(from in env) || from === to) return;
  env[to] = env[from];
  delete env[from];
}
