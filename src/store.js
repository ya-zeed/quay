import { create } from 'zustand';
import { renameProductionEnv } from '../shared/prodenv.js';
import { autoLayout } from '../shared/compose.js';
import { STATUS_TONE, matchContainers, statusOf, isUp } from '../shared/runtime.js';
import { avoidPortClashes, createService, duplicateService as copyOf, serviceFromImage, serviceFromTemplate, uniqueId } from '../shared/templates.js';
import { hasSimulatorKit, isSimulator, linkNewSimulator, provideSimulators } from '../shared/simulators.js';
import { keepSimulatorsApart, tierLayout, tierOf, tierSlot } from '../shared/tiers.js';
import { api, setUnauthorizedHandler } from './api.js';

let saveTimer = null;
let toastTimer = null;
const ALERTS_KEY = 'quay.desktopAlerts';
const STACK_KEY = 'quay.stack';

// Which stack this tab shows: the address bar first (so two tabs can show two stacks),
// then the one opened last.
function wantedStackId() {
  const fromHash = /^#s=([a-z0-9]+)$/.exec(window.location.hash)?.[1];
  if (fromHash) return fromHash;
  try {
    return localStorage.getItem(STACK_KEY) || '';
  } catch {
    return '';
  }
}

function rememberStackId(id) {
  try {
    localStorage.setItem(STACK_KEY, id);
  } catch {
    /* private browsing: the address bar still carries it */
  }
  if (window.location.hash !== `#s=${id}`) window.history.replaceState(null, '', `#s=${id}`);
}
const HISTORY_LIMIT = 80;

const canNotify = () => typeof Notification !== 'undefined';
const readAlertsPref = () => {
  try {
    return localStorage.getItem(ALERTS_KEY) === 'on' && canNotify() && Notification.permission === 'granted';
  } catch {
    return false;
  }
};

// Compares each service's state with the previous poll and words what changed.
/** Docker's error when a container mounts a host file or folder that is missing or of the wrong kind. */
export const staleMount = (message) => /error mounting|mount a directory onto a file|bind source path does not exist/i.test(String(message || ''));

function describeChanges(stack, prev, next, matched, pending) {
  const out = [];
  for (const svc of stack.services) {
    const before = prev[svc.id];
    const now = next[svc.id];
    if (!before || before === now || pending[svc.id]) continue;
    const c = matched[svc.id];
    if (now === 'failed') out.push({ tone: 'bad', text: c?.oomKilled ? `${svc.id} was killed for running out of memory` : `${svc.id} crashed with exit code ${c?.exitCode}` });
    else if (now === 'restarting') out.push({ tone: 'bad', text: `${svc.id} is stuck in a restart loop` });
    else if (now === 'unhealthy') out.push({ tone: 'bad', text: `${svc.id} is failing its health check` });
    else if (now === 'unresponsive') out.push({ tone: 'bad', text: `${svc.id} is running but stopped answering` });
    else if (now === 'exited' && isUp(before)) out.push({ tone: 'info', text: `${svc.id} stopped` });
    else if (now === 'missing' && isUp(before)) out.push({ tone: 'info', text: `${svc.id}'s container was removed` });
    else if ((now === 'healthy' || now === 'running') && STATUS_TONE[before] === 'bad') out.push({ tone: 'ok', text: `${svc.id} is ${now === 'healthy' ? 'healthy' : 'running'} again` });
  }
  return out;
}

export const useStore = create((set, get) => {
  const history = { past: [], future: [] };

  // Saves the open stack. Resolves once the server has it, or has refused it.
  const saveNow = async () => {
    clearTimeout(saveTimer);
    saveTimer = null;
    const { stackId, stack } = get();
    try {
      await api.saveStack(stackId, stack);
      if (get().stackId !== stackId) return;
      set({ saveState: 'saved' });
      // The server compares the saved canvas with the running containers.
      get().pollChecks();
      // A first save, or a new name or service count, changes the list of stacks.
      const known = get().stacks.find((x) => x.id === stackId);
      if (!known || known.name !== stack.name || known.services !== stack.services.length) get().loadStacks();
    } catch (err) {
      if (get().stackId !== stackId) return;
      set({ saveState: 'failed' });
      if (/already called/.test(err.message)) get().notify(err.message, 'bad');
    }
  };

  const scheduleSave = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 500);
  };

  const remember = () => {
    history.past.push(get().stack);
    if (history.past.length > HISTORY_LIMIT) history.past.shift();
    history.future = [];
  };

  const mutate = (fn, extra = {}) => {
    remember();
    set((s) => {
      const stack = structuredClone(s.stack);
      const before = stack.services.length;
      fn(stack);
      // A new card in the tier view may land on the simulators' row: move the row down.
      if (stack.layout === 'tiers' && stack.services.length > before && keepSimulatorsApart(stack.services)) extra = { ...extra, layoutVersion: s.layoutVersion + 1 };
      return { stack, matched: matchContainers(stack, s.runtime.containers), saveState: 'saving', isStarter: false, canUndo: true, canRedo: false, ...extra };
    });
    scheduleSave();
  };

  // Moves one step through history; `from` is the pile to take from, `to` the pile to add to.
  const travel = (from, to) => {
    if (!from.length) return;
    const stack = from.pop();
    to.push(get().stack);
    // A message about the step being undone would now be wrong.
    clearTimeout(toastTimer);
    set((s) => ({
      toast: null,
      stack,
      matched: matchContainers(stack, s.runtime.containers),
      selectedId: stack.services.some((x) => x.id === s.selectedId) ? s.selectedId : null,
      layoutVersion: s.layoutVersion + 1,
      saveState: 'saving',
      canUndo: history.past.length > 0,
      canRedo: history.future.length > 0,
    }));
    scheduleSave();
  };

  setUnauthorizedHandler(() => set({ auth: { required: true, authenticated: false } }));

  // Works out each service's status from Docker state and Quay's own probes, and says
  // what changed since last time.
  const evaluate = (comparable = true) => {
    const s = get();
    if (!s.stack) return;
    const connected = s.runtime.docker.connected;
    const statuses = {};
    for (const svc of s.stack.services) statuses[svc.id] = statusOf(s.matched[svc.id], s.checks.probes[svc.id]);
    const changes = comparable && connected && s.statusesReady ? describeChanges(s.stack, s.statuses, statuses, s.matched, s.pending) : [];
    set({ statuses: connected ? statuses : {}, statusesReady: connected });
    if (!changes.length) return;
    const worst = changes.find((c) => c.tone === 'bad') || changes[0];
    const more = changes.length - 1;
    notify(more ? `${worst.text}, and ${more} more change${more === 1 ? '' : 's'}` : worst.text, worst.tone);
    const bad = changes.filter((c) => c.tone === 'bad');
    if (bad.length && get().desktopAlerts && canNotify() && Notification.permission === 'granted') {
      try {
        new Notification(`Quay: ${s.stack.name || 'stack'}`, { body: bad.map((c) => c.text).join('\n'), tag: 'quay-alert' });
      } catch {
        /* notifications are best effort */
      }
    }
  };

  const notify = (message, tone = 'info') => {
    clearTimeout(toastTimer);
    set({ toast: { message, tone, at: Date.now() } });
    toastTimer = setTimeout(() => set({ toast: null }), tone === 'bad' ? 8000 : 3500);
  };

  return {
    stack: null,
    stackId: '',
    stacks: [], // every saved stack: { id, name, services }
    templates: [], // the user's own service templates: { id, name, hint, service }
    isStarter: false,
    loadError: null,
    saveState: 'saved',
    runtime: { docker: { connected: false, error: '' }, containers: [], events: [], host: {} },
    runtimeLoaded: false,
    matched: {},
    statuses: {},
    statusesReady: false,
    checks: { probes: {}, drift: {}, sims: {} }, // probe results and canvas-vs-container differences, per service
    auth: { required: false, authenticated: true },
    cpuHistory: {},
    selectedId: null,
    tab: 'overview',
    dialog: null, // { type: 'export' | 'import' | 'deploy' | 'images', ... }
    menu: null, // the right-click menu: { kind: 'node' | 'edge' | 'pane', id?, x, y }
    paletteOpen: false,
    toast: null, // { message, tone, at }
    pending: {}, // serviceId -> 'start' | 'stop' | 'restart'
    layoutVersion: 0, // bump to re-place the cards from the stack's positions
    fitVersion: 0, // bump to zoom the canvas to fit everything
    canUndo: false,
    canRedo: false,
    desktopAlerts: readAlertsPref(),

    notify,

    // Opens a stack: the one given, else the one this tab showed last.
    async load(id) {
      try {
        const { id: stackId, stack, isStarter } = await api.loadStack(id || wantedStackId());
        if (stack.layout === 'tiers') keepSimulatorsApart(stack.services);
        // The simulators' files, so a local file written here matches the one the server deploys.
        if (!hasSimulatorKit()) await api.simulators().then(provideSimulators, () => {});
        history.past = [];
        history.future = [];
        rememberStackId(stackId);
        set((s) => ({
          stack,
          stackId,
          isStarter,
          loadError: null,
          saveState: 'saved',
          matched: matchContainers(stack, s.runtime.containers),
          statuses: {},
          statusesReady: false,
          checks: { probes: {}, drift: {}, sims: {} },
          cpuHistory: {},
          pending: {},
          selectedId: null,
          tab: 'overview',
          dialog: null,
          menu: null,
          canUndo: false,
          canRedo: false,
          layoutVersion: s.layoutVersion + 1,
          fitVersion: s.fitVersion + 1,
        }));
        get().loadStacks();
        get().loadTemplates();
        if (get().runtimeLoaded) {
          get().poll();
          get().pollChecks();
        }
      } catch (err) {
        set({ loadError: err.message });
      }
    },

    // The user's own service templates, shown in Add service.
    async loadTemplates() {
      try {
        const { templates } = await api.templates();
        set({ templates });
      } catch {
        /* the list is read again the next time Add service opens */
      }
    },

    // Saves a service of the open stack as a reusable template. Returns an error message, or null.
    async saveTemplate(serviceId, name, hint) {
      const svc = get().stack.services.find((x) => x.id === serviceId);
      if (!svc) return 'This service is no longer on the canvas.';
      try {
        await api.saveTemplate(name, hint, svc);
        await get().loadTemplates();
        notify(`Saved ${serviceId} as the template “${name.trim()}”. It is under My templates in Add service, in every stack.`, 'ok');
        return null;
      } catch (err) {
        return err.message;
      }
    },

    async removeTemplate(id) {
      try {
        await api.removeTemplate(id);
      } catch (err) {
        notify(err.message, 'bad');
      }
      await get().loadTemplates();
    },

    // A new service from one of the user's templates, with its own name, ports and volumes.
    addFromTemplate(template, position) {
      const { services, layout } = get().stack;
      const svc = serviceFromTemplate(template.service, services);
      svc.position = layout === 'tiers' ? tierSlot(services, tierOf(svc)) : position;
      mutate((stack) => { stack.services.push(svc); }, { selectedId: svc.id, tab: 'settings' });
      return svc.id;
    },

    // Puts stacks from a backup file back. Returns { stacks, templates } or throws.
    async restoreBackup(backup, only, withTemplates) {
      if (saveTimer) await saveNow();
      const done = await api.restore(backup, only, withTemplates);
      const openId = get().stackId;
      // The open canvas is read again when the backup replaced it, so its old copy is not saved over it.
      if (done.stacks.some((x) => x.id === openId)) await get().load(openId);
      else await get().loadStacks();
      await get().loadTemplates();
      return done;
    },

    async loadStacks() {
      try {
        const { stacks } = await api.stacks();
        set({ stacks });
      } catch {
        /* the list is refreshed on the next change */
      }
    },

    // Leaves the open stack, saving it first if a change is still waiting.
    async switchStack(id) {
      if (id === get().stackId) return;
      if (saveTimer) await saveNow();
      await get().load(id);
    },

    // Makes a stack and opens it. Returns an error message, or null.
    async createStack(name, copyCurrent) {
      try {
        if (saveTimer) await saveNow();
        // The starter example exists only in this tab until its first save.
        if (copyCurrent && !get().stacks.some((x) => x.id === get().stackId)) await api.saveStack(get().stackId, get().stack);
        const { id } = await api.createStack(name, copyCurrent ? get().stackId : undefined);
        await get().load(id);
        return null;
      } catch (err) {
        return err.message;
      }
    },

    // Deletes a saved canvas; its containers are left alone. Returns an error message, or null.
    async deleteStack(id) {
      try {
        if (id === get().stackId) {
          clearTimeout(saveTimer);
          saveTimer = null;
        }
        await api.deleteStack(id);
        if (id === get().stackId) await get().load('');
        else await get().loadStacks();
        return null;
      } catch (err) {
        return err.message;
      }
    },

    async poll() {
      let runtime;
      try {
        runtime = await api.runtime();
      } catch (err) {
        set({ runtime: { docker: { connected: false, error: err.message }, containers: [], events: [], host: {} }, matched: {}, statuses: {}, statusesReady: false, runtimeLoaded: true });
        return;
      }
      const s = get();
      if (!s.stack) return;
      const matched = matchContainers(s.stack, runtime.containers);
      const cpuHistory = {};
      for (const [id, c] of Object.entries(matched)) {
        cpuHistory[id] = [...(s.cpuHistory[id] || []), c.state === 'running' ? c.cpu ?? 0 : 0].slice(-40);
      }
      set({ runtime, matched, cpuHistory, runtimeLoaded: true });
      evaluate();
    },

    async pollChecks() {
      try {
        const stackId = get().stackId;
        const checks = await api.checks(stackId);
        if (get().stackId !== stackId) return;
        set({ checks: { probes: checks.probes || {}, drift: checks.drift || {}, sims: checks.sims || {} } });
        evaluate();
      } catch {
        /* keep the last results; the next round tries again */
      }
    },

    async checkAuth() {
      try {
        const auth = await api.authStatus();
        set({ auth });
        return auth;
      } catch (err) {
        set({ loadError: err.message });
        return null;
      }
    },

    // Returns an error message, or null when signed in.
    async login(password) {
      try {
        await api.login(password);
      } catch (err) {
        return err.message;
      }
      set({ auth: { required: true, authenticated: true } });
      await get().load();
      return null;
    },

    async logout() {
      await api.logout().catch(() => {});
      set({ auth: { required: true, authenticated: false }, stack: null });
    },

    async removeContainer(serviceId) {
      const container = get().matched[serviceId];
      if (!container) return;
      set((st) => ({ pending: { ...st.pending, [serviceId]: 'remove' } }));
      try {
        await api.removeContainer(container.id);
        await get().poll();
        notify(`Removed ${serviceId}'s container. Deploy to create it again.`);
      } catch (err) {
        notify(`${serviceId}: ${err.message}`, 'bad');
      } finally {
        set((st) => {
          const pending = { ...st.pending };
          delete pending[serviceId];
          return { pending };
        });
      }
    },

    // Returns a message when alerts could not be switched on.
    async toggleDesktopAlerts() {
      if (get().desktopAlerts) {
        localStorage.setItem(ALERTS_KEY, 'off');
        set({ desktopAlerts: false });
        notify('Desktop alerts are off.');
        return;
      }
      if (!canNotify()) {
        notify('This browser cannot show desktop notifications.', 'bad');
        return;
      }
      const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
      if (permission !== 'granted') {
        notify('Notifications are blocked for this page. Allow them in the browser settings, then try again.', 'bad');
        return;
      }
      localStorage.setItem(ALERTS_KEY, 'on');
      set({ desktopAlerts: true });
      notify('Desktop alerts are on. You will hear about crashes even when this tab is in the background.', 'ok');
    },

    undo: () => travel(history.past, history.future),
    redo: () => travel(history.future, history.past),

    select: (id, tab) => set((s) => ({ selectedId: id, tab: tab || (id === s.selectedId ? s.tab : isSimulator(s.stack?.services.find((x) => x.id === id)) ? 'simulator' : 'overview') })),
    setTab: (tab) => set({ tab }),
    openDialog: (dialog) => set({ dialog }),
    closeDialog: () => set({ dialog: null }),
    fit: () => set((s) => ({ fitVersion: s.fitVersion + 1 })),
    openMenu: (menu) => set({ menu }),
    closeMenu: () => set({ menu: null }),
    setPalette: (open) => set({ paletteOpen: Boolean(open), menu: null }),

    setStackField: (key, value) => mutate((stack) => { stack[key] = value; }),

    // One undoable change that may touch several services at once.
    editStack: (fn) => mutate(fn),

    updateService: (id, fn) => mutate((stack) => {
      const svc = stack.services.find((s) => s.id === id);
      if (svc) fn(svc);
    }),

    moveService: (id, position) => get().moveServices([{ id, position }]),

    // Saves where one or several dragged cards ended up, as one step of history.
    moveServices(moves) {
      const byId = new Map(get().stack.services.map((s) => [s.id, s]));
      const changed = moves.filter((m) => {
        const cur = byId.get(m.id);
        return cur && (cur.position.x !== m.position.x || cur.position.y !== m.position.y);
      });
      if (!changed.length) return;
      mutate((stack) => {
        for (const m of changed) stack.services.find((s) => s.id === m.id).position = m.position;
      });
    },

    addService(kind, position) {
      const { services, layout } = get().stack;
      // A second database or web tool must not ask for a host port the first one already has.
      const svc = avoidPortClashes(createService(kind, services.map((s) => s.id)), services);
      // In the tier view a new card joins its own tier instead of landing where the pointer was.
      svc.position = layout === 'tiers' ? tierSlot(services, tierOf(svc)) : position;
      mutate((stack) => {
        stack.services.push(svc);
        linkNewSimulator(stack, svc.id);
      }, { selectedId: svc.id, tab: isSimulator(svc) ? 'simulator' : 'settings' });
      return svc.id;
    },

    // A new service for an image that is already on this machine.
    addFromImage(image, position) {
      const { services, layout } = get().stack;
      const svc = serviceFromImage(image, services);
      svc.position = layout === 'tiers' ? tierSlot(services, tierOf(svc)) : position;
      mutate((stack) => { stack.services.push(svc); }, { selectedId: svc.id, tab: 'settings' });
      return svc.id;
    },

    duplicateService(id) {
      const { services } = get().stack;
      const original = services.find((s) => s.id === id);
      if (!original) return null;
      const copy = copyOf(original, services);
      if (get().stack.layout === 'tiers') copy.position = tierSlot(services, tierOf(copy));
      mutate((stack) => { stack.services.push(copy); }, { selectedId: copy.id, tab: 'settings' });
      notify(`Copied ${id} as ${copy.id}, with its own ports and volumes.`);
      return copy.id;
    },

    removeService: (id) => get().removeServices([id]),

    // Takes services off the canvas in one step of history. Their containers keep running.
    removeServices(ids) {
      const gone = new Set(ids.filter((id) => get().stack.services.some((s) => s.id === id)));
      if (!gone.size) return;
      mutate((stack) => {
        stack.services = stack.services.filter((s) => !gone.has(s.id));
        for (const s of stack.services) s.dependsOn = s.dependsOn.filter((d) => !gone.has(d.service));
      }, gone.has(get().selectedId) ? { selectedId: null } : {});
      const undo = /Mac/i.test(navigator.platform) ? '⌘Z' : 'Ctrl+Z';
      notify(gone.size === 1 ? `Removed ${[...gone][0]}. Press ${undo} to bring it back.` : `Removed ${gone.size} services. Press ${undo} to bring them back.`);
    },

    // Start, stop or restart several services at once.
    async actMany(ids, action) {
      const { matched, act } = get();
      const targets = ids.filter((id) => {
        const c = matched[id];
        if (!c) return false;
        const up = isUp(statusOf(c));
        return action === 'start' ? !up : action === 'stop' ? up : true;
      });
      if (!targets.length) {
        notify(action === 'start' ? 'None of the selected services is stopped.' : action === 'stop' ? 'None of the selected services is running.' : 'None of the selected services has a container yet.');
        return;
      }
      await Promise.all(targets.map((id) => act(id, action)));
    },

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
        renameProductionEnv(stack, id, next);
      }, { selectedId: next });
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
      if (byId.get(consumer)?.dependsOn.some((d) => d.service === dependency)) return;
      mutate((st) => {
        st.services.find((s) => s.id === consumer).dependsOn.push({ service: dependency, condition: 'auto' });
      });
      const kind = byId.get(consumer)?.kind;
      const sim = byId.get(dependency);
      const real = { 'apple-server': 'Apple', 'google-server': 'Google' }[sim?.kind];
      if (real && !isSimulator(byId.get(consumer))) notify(`On this machine ${consumer} will talk to the simulator instead of the real ${real}. Deploy to apply it.`);
      if (kind === 'nginx' || kind === 'proxy') notify(`Linked ${consumer} to ${dependency}. Open ${consumer}'s Settings to add a route for it: its ports are listed there.`);
    },

    disconnect: (consumer, dependency) => mutate((stack) => {
      const svc = stack.services.find((s) => s.id === consumer);
      if (svc) svc.dependsOn = svc.dependsOn.filter((d) => d.service !== dependency);
    }),

    arrange: () => mutate((stack) => {
      if (stack.layout === 'tiers') tierLayout(stack.services);
      else autoLayout(stack.services);
    }, { layoutVersion: get().layoutVersion + 1, fitVersion: get().fitVersion + 1 }),

    // Switches the three-tier view on or off. Switching it on lines the cards up by tier;
    // switching it off leaves them where they are and only removes the frames.
    setTiers(on) {
      if (on) {
        mutate((stack) => {
          stack.layout = 'tiers';
          tierLayout(stack.services);
        }, { layoutVersion: get().layoutVersion + 1, fitVersion: get().fitVersion + 1 });
        notify(`Arranged as presentation, application and data tiers${get().stack.services.some(isSimulator) ? ', with the simulators below' : ''}. To move a service to another tier, right-click it.`);
      } else {
        mutate((stack) => { stack.layout = 'free'; });
        notify('Tier frames are off. The cards stay where they are.');
      }
    },

    // Puts a service in a tier by hand; an empty value goes back to the tier its kind suggests.
    setTier(id, tier) {
      const tiersOn = get().stack.layout === 'tiers';
      mutate((stack) => {
        const svc = stack.services.find((s) => s.id === id);
        if (!svc) return;
        if (tier) svc.tier = tier;
        else delete svc.tier;
        if (tiersOn) {
          // Park it under its new tier, then tidy that view.
          svc.position = { x: svc.position.x, y: 1e6 };
          tierLayout(stack.services);
        }
      }, tiersOn ? { layoutVersion: get().layoutVersion + 1 } : {});
    },

    replaceStack(stack) {
      remember();
      set((s) => ({
        stack,
        selectedId: null,
        isStarter: false,
        saveState: 'saving',
        matched: matchContainers(stack, s.runtime.containers),
        statuses: {},
        statusesReady: false,
        layoutVersion: s.layoutVersion + 1,
        fitVersion: s.fitVersion + 1,
        canUndo: true,
        canRedo: false,
      }));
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
      mutate((stack) => { stack.services.push(...incoming); }, { layoutVersion: get().layoutVersion + 1, fitVersion: get().fitVersion + 1 });
    },

    async act(serviceId, action) {
      const container = get().matched[serviceId];
      if (!container) return;
      set((s) => ({ pending: { ...s.pending, [serviceId]: action } }));
      try {
        await api.action(container.id, action);
        await get().poll();
      } catch (err) {
        // A container whose mount Docker cannot find fails the same way on every start:
        // the mount is part of the container. Only a deploy, which recreates it, helps.
        if (staleMount(err.message)) {
          notify(`${serviceId} cannot start: its container mounts a file that Docker cannot find, and starting it again will not change that. Deploy it to recreate the container.`, 'bad');
          set({ dialog: { type: 'deploy', services: [serviceId] } });
        } else notify(`${serviceId}: ${err.message}`, 'bad');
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
