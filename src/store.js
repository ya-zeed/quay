import { create } from 'zustand';
import { autoLayout } from '../shared/compose.js';
import { matchContainers, statusOf, isUp } from '../shared/runtime.js';
import { createService, uniqueId } from '../shared/templates.js';
import { api } from './api.js';

let saveTimer = null;
let toastTimer = null;

export const useStore = create((set, get) => {
  const scheduleSave = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      try {
        await api.saveStack(get().stack);
        set({ saveState: 'saved' });
      } catch {
        set({ saveState: 'failed' });
      }
    }, 500);
  };

  const mutate = (fn, extra = {}) => {
    set((s) => {
      const stack = structuredClone(s.stack);
      fn(stack);
      return { stack, matched: matchContainers(stack, s.runtime.containers), saveState: 'saving', isStarter: false, ...extra };
    });
    scheduleSave();
  };

  const notify = (message, tone = 'info') => {
    clearTimeout(toastTimer);
    set({ toast: { message, tone, at: Date.now() } });
    toastTimer = setTimeout(() => set({ toast: null }), tone === 'bad' ? 7000 : 3500);
  };

  return {
    stack: null,
    isStarter: false,
    loadError: null,
    saveState: 'saved',
    runtime: { docker: { connected: false, error: '' }, containers: [] },
    runtimeLoaded: false,
    matched: {},
    cpuHistory: {},
    selectedId: null,
    tab: 'overview',
    dialog: null, // { type: 'export' | 'import' | 'deploy', ... }
    toast: null, // { message, tone, at }
    pending: {}, // serviceId -> 'start' | 'stop' | 'restart'
    layoutVersion: 0,

    notify,

    async load() {
      try {
        const { stack, isStarter } = await api.loadStack();
        set({ stack, isStarter, loadError: null, matched: matchContainers(stack, get().runtime.containers), layoutVersion: get().layoutVersion + 1 });
      } catch (err) {
        set({ loadError: err.message });
      }
    },

    async poll() {
      try {
        const runtime = await api.runtime();
        set((s) => {
          const matched = matchContainers(s.stack, runtime.containers);
          const cpuHistory = {};
          for (const [id, c] of Object.entries(matched)) {
            const prev = s.cpuHistory[id] || [];
            cpuHistory[id] = [...prev, c.state === 'running' ? c.cpu ?? 0 : 0].slice(-40);
          }
          return { runtime, matched, cpuHistory, runtimeLoaded: true };
        });
      } catch (err) {
        set({ runtime: { docker: { connected: false, error: err.message }, containers: [] }, matched: {}, runtimeLoaded: true });
      }
    },

    select: (id, tab) => set((s) => ({ selectedId: id, tab: tab || (id === s.selectedId ? s.tab : 'overview') })),
    setTab: (tab) => set({ tab }),
    openDialog: (dialog) => set({ dialog }),
    closeDialog: () => set({ dialog: null }),

    setStackField: (key, value) => mutate((stack) => { stack[key] = value; }),

    updateService: (id, fn) => mutate((stack) => {
      const svc = stack.services.find((s) => s.id === id);
      if (svc) fn(svc);
    }),

    moveService: (id, position) => mutate((stack) => {
      const svc = stack.services.find((s) => s.id === id);
      if (svc) svc.position = position;
    }),

    addService(kind, position) {
      const taken = get().stack.services.map((s) => s.id);
      const svc = createService(kind, taken);
      svc.position = position;
      mutate((stack) => { stack.services.push(svc); }, { selectedId: svc.id, tab: 'settings' });
      return svc.id;
    },

    removeService: (id) => mutate((stack) => {
      stack.services = stack.services.filter((s) => s.id !== id);
      for (const s of stack.services) s.dependsOn = s.dependsOn.filter((d) => d.service !== id);
    }, { selectedId: null }),

    // Returns an error message, or null when the rename went through.
    renameService(id, rawNext) {
      const next = rawNext.trim();
      if (next === id) return null;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(next)) return 'Use letters, digits, dashes, dots or underscores, starting with a letter or digit.';
      if (get().stack.services.some((s) => s.id === next)) return `Another service is already called ${next}.`;
      const ref = new RegExp(`\\$\\{\\{\\s*${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`, 'g');
      const swap = (v) => (typeof v === 'string' ? v.replace(ref, `\${{${next}.`) : v);
      mutate((stack) => {
        for (const s of stack.services) {
          if (s.id === id) s.id = next;
          s.dependsOn.forEach((d) => { if (d.service === id) d.service = next; });
          s.env.forEach((e) => { e.value = swap(e.value); });
          s.command = swap(s.command);
          if (s.healthcheck) s.healthcheck.test = swap(s.healthcheck.test);
        }
      }, { selectedId: next, layoutVersion: get().layoutVersion + 1 });
      return null;
    },

    connect(consumer, dependency) {
      if (consumer === dependency) return;
      const stack = get().stack;
      const byId = new Map(stack.services.map((s) => [s.id, s]));
      // Refuse a link that would make a loop: compose cannot start one.
      const reaches = (from, to, seen = new Set()) => {
        if (from === to) return true;
        if (seen.has(from)) return false;
        seen.add(from);
        return (byId.get(from)?.dependsOn || []).some((d) => reaches(d.service, to, seen));
      };
      if (reaches(dependency, consumer)) {
        notify(`${dependency} already depends on ${consumer}. Linking back would make a loop.`, 'bad');
        return;
      }
      mutate((st) => {
        const svc = st.services.find((s) => s.id === consumer);
        if (svc && !svc.dependsOn.some((d) => d.service === dependency)) svc.dependsOn.push({ service: dependency, condition: 'auto' });
      });
    },

    disconnect: (consumer, dependency) => mutate((stack) => {
      const svc = stack.services.find((s) => s.id === consumer);
      if (svc) svc.dependsOn = svc.dependsOn.filter((d) => d.service !== dependency);
    }),

    arrange: () => mutate((stack) => { autoLayout(stack.services); }, { layoutVersion: get().layoutVersion + 1 }),

    replaceStack(stack) {
      set({ stack, selectedId: null, isStarter: false, saveState: 'saving', matched: matchContainers(stack, get().runtime.containers), layoutVersion: get().layoutVersion + 1 });
      scheduleSave();
    },

    // Adds imported services next to what is already on the canvas.
    mergeServices(services) {
      const current = get().stack.services;
      const taken = current.map((s) => s.id);
      const rename = new Map();
      const incoming = structuredClone(services).map((s) => {
        const id = uniqueId(s.id, taken);
        taken.push(id);
        rename.set(s.id, id);
        return { ...s, id };
      });
      for (const s of incoming) s.dependsOn.forEach((d) => { d.service = rename.get(d.service) || d.service; });
      const bottom = current.length ? Math.max(...current.map((s) => s.position.y)) + 220 : 0;
      autoLayout(incoming, { x: 0, y: bottom });
      mutate((stack) => { stack.services.push(...incoming); }, { layoutVersion: get().layoutVersion + 1 });
    },

    async act(serviceId, action) {
      const container = get().matched[serviceId];
      if (!container) return;
      set((s) => ({ pending: { ...s.pending, [serviceId]: action } }));
      try {
        await api.action(container.id, action);
        await get().poll();
      } catch (err) {
        notify(`${serviceId}: ${err.message}`, 'bad');
      } finally {
        set((s) => {
          const pending = { ...s.pending };
          delete pending[serviceId];
          return { pending };
        });
      }
    },

    async actAll(action) {
      const { stack, matched, act } = get();
      const targets = stack.services.filter((s) => {
        const c = matched[s.id];
        if (!c) return false;
        const up = isUp(statusOf(c));
        return action === 'start' ? !up : action === 'stop' ? up : true;
      });
      if (!targets.length) {
        notify(action === 'start' ? 'Every deployed service is already running.' : 'Nothing is running.');
        return;
      }
      await Promise.all(targets.map((s) => act(s.id, action)));
    },
  };
});
