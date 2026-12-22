// Every stack is one canvas, saved as its own file: <data>/stacks/<id>.json.
// The id never changes; the name inside the file is the Docker Compose project name and
// can be changed, but two stacks may not share it, or they would fight over the same
// containers.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const STACK_ID = /^[a-z0-9]{6,20}$/;
export const STACK_NAME = /^[a-z0-9][a-z0-9_-]*$/;
export const newStackId = () => crypto.randomBytes(5).toString('hex');

export class StackError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createStackStore(dataDir) {
  const dir = path.join(dataDir, 'stacks');
  const file = (id) => path.join(dir, `${id}.json`);

  // Quay used to keep a single canvas in <data>/stack.json. It becomes the first stack.
  // The old file is left where it is, untouched.
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    const old = path.join(dataDir, 'stack.json');
    if (fs.existsSync(old)) {
      try {
        JSON.parse(fs.readFileSync(old, 'utf8'));
        fs.copyFileSync(old, file(newStackId()));
      } catch {
        /* an unreadable old file is not carried over */
      }
    }
  }

  const read = (id) => {
    if (!STACK_ID.test(id || '')) return null;
    try {
      const stack = JSON.parse(fs.readFileSync(file(id), 'utf8'));
      return stack && Array.isArray(stack.services) ? stack : null;
    } catch {
      return null;
    }
  };

  const list = () => {
    const out = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      const stack = read(id);
      if (stack) out.push({ id, name: stack.name || '', services: stack.services.length });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  };

  const nameTaken = (name, exceptId) => list().some((s) => s.id !== exceptId && s.name === name);

  const write = (id, stack) => {
    if (!STACK_ID.test(id || '')) throw new StackError(400, 'This stack has no valid id.');
    if (!stack || !Array.isArray(stack.services)) throw new StackError(400, 'A stack needs a list of services.');
    if (stack.name && nameTaken(stack.name, id)) throw new StackError(409, `Another stack is already called ${stack.name}. Pick a different name.`);
    const tmp = `${file(id)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(stack, null, 2));
    fs.renameSync(tmp, file(id));
  };

  return {
    list,
    read,
    write,

    /** Makes a stack: empty, or a copy of another one. Returns its id. */
    create({ name, copyOf } = {}) {
      const clean = String(name || '').trim();
      if (!STACK_NAME.test(clean)) throw new StackError(400, 'Use lowercase letters, digits, dashes or underscores, starting with a letter or digit.');
      if (nameTaken(clean)) throw new StackError(409, `Another stack is already called ${clean}. Pick a different name.`);
      let stack = { version: 1, name: clean, projectDir: '', services: [], extraTop: {} };
      if (copyOf) {
        const source = read(copyOf);
        if (!source) throw new StackError(404, 'The stack to copy no longer exists.');
        stack = structuredClone(source);
        stack.name = clean;
        // A copy starts with no containers of its own: a fixed container name or a bound
        // container would make both stacks claim the same container.
        for (const svc of stack.services) {
          delete svc.boundContainer;
          if (svc.containerName) svc.containerName = '';
        }
      }
      const id = newStackId();
      write(id, stack);
      return id;
    },

    /** Deletes the saved canvas. Containers are not touched. */
    remove(id) {
      if (!read(id)) throw new StackError(404, 'This stack no longer exists.');
      fs.rmSync(file(id), { force: true });
    },
  };
}
