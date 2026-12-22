// The user's own reusable pieces: service templates saved from a canvas, and a backup of
// every stack in one file.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { STACK_ID, STACK_NAME, StackError, newStackId } from './stacks.js';

const BACKUP_KIND = 'quay-backup';

/** A service as it is kept in a template: no place on a canvas and no container of its own. */
function templateService(svc) {
  const copy = structuredClone(svc);
  delete copy.position;
  delete copy.boundContainer;
  copy.containerName = '';
  copy.dependsOn = [];
  return copy;
}

export function createLibrary(dataDir, stacks) {
  const file = path.join(dataDir, 'templates.json');

  const readTemplates = () => {
    try {
      const list = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(list) ? list.filter((t) => t && t.id && t.name && t.service && Array.isArray(t.service.env)) : [];
    } catch {
      return [];
    }
  };
  const writeTemplates = (list) => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
    fs.renameSync(tmp, file);
  };

  const validService = (svc) => svc && typeof svc.id === 'string' && svc.source && Array.isArray(svc.env) && Array.isArray(svc.ports) && Array.isArray(svc.volumes);

  return {
    templates: readTemplates,

    /** Saves a service as a template. A template with the same name is replaced. */
    saveTemplate({ name, hint, service } = {}) {
      const clean = String(name || '').trim().slice(0, 60);
      if (!clean) throw new StackError(400, 'Give the template a name.');
      if (!validService(service)) throw new StackError(400, 'This is not a service that can be saved as a template.');
      const list = readTemplates().filter((t) => t.name.toLowerCase() !== clean.toLowerCase());
      const template = { id: crypto.randomBytes(5).toString('hex'), name: clean, hint: String(hint || '').trim().slice(0, 120), savedAt: Date.now(), service: templateService(service) };
      list.push(template);
      writeTemplates(list.sort((a, b) => a.name.localeCompare(b.name)));
      return template;
    },

    removeTemplate(id) {
      const list = readTemplates();
      if (!list.some((t) => t.id === id)) throw new StackError(404, 'This template no longer exists.');
      writeTemplates(list.filter((t) => t.id !== id));
    },

    /** Every stack and template in one object. It holds passwords exactly as the canvases do. */
    backup() {
      return {
        kind: BACKUP_KIND,
        version: 1,
        madeAt: new Date().toISOString(),
        stacks: stacks.list().map((s) => ({ id: s.id, stack: stacks.read(s.id) })).filter((s) => s.stack),
        templates: readTemplates(),
      };
    },

    /**
     * Puts stacks from a backup back. A stack whose name is already used here replaces that
     * one; any other is added. `only` limits it to the named stacks.
     */
    restore(backup, { only, templates = true } = {}) {
      if (!backup || backup.kind !== BACKUP_KIND || !Array.isArray(backup.stacks)) throw new StackError(400, 'This file is not a Quay backup.');
      const wanted = Array.isArray(only) ? new Set(only) : null;
      const done = [];
      for (const entry of backup.stacks) {
        const stack = entry?.stack;
        if (!stack || !Array.isArray(stack.services) || !STACK_NAME.test(stack.name || '')) continue;
        if (wanted && !wanted.has(stack.name)) continue;
        const existing = stacks.list().find((s) => s.name === stack.name);
        const free = STACK_ID.test(entry.id || '') && !stacks.read(entry.id);
        const id = existing ? existing.id : free ? entry.id : newStackId();
        stacks.write(id, stack);
        done.push({ id, name: stack.name, replaced: Boolean(existing) });
      }
      let restoredTemplates = 0;
      if (templates && Array.isArray(backup.templates)) {
        const list = readTemplates();
        for (const t of backup.templates) {
          if (!t || !t.name || !validService(t.service)) continue;
          const at = list.findIndex((x) => x.name.toLowerCase() === String(t.name).toLowerCase());
          const entry = { id: crypto.randomBytes(5).toString('hex'), name: String(t.name).slice(0, 60), hint: String(t.hint || '').slice(0, 120), savedAt: t.savedAt || Date.now(), service: templateService(t.service) };
          if (at === -1) list.push(entry);
          else list[at] = entry;
          restoredTemplates += 1;
        }
        if (restoredTemplates) writeTemplates(list.sort((a, b) => a.name.localeCompare(b.name)));
      }
      return { stacks: done, templates: restoredTemplates };
    },
  };
}
