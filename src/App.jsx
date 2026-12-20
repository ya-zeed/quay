import { useEffect, useMemo, useRef, useState } from 'react';
import { ReactFlowProvider, useReactFlow } from '@xyflow/react';
import { Bell, BellOff, CircleAlert, Ellipsis, HardDrive, History, LogOut, Search, Trash2, Download, FileDown, LayoutGrid, Play, Plus, Redo2, Rocket, Square, TriangleAlert, Undo2 } from 'lucide-react';
import { KINDS } from '../shared/templates.js';
import { activityFor, findProblems, isUp, statusOf } from '../shared/runtime.js';
import { useStore } from './store.js';
import { clockTime } from './format.js';
import Canvas from './components/Canvas.jsx';
import Inspector from './components/Inspector.jsx';
import ExportDialog from './components/ExportDialog.jsx';
import ImportDialog from './components/ImportDialog.jsx';
import DeployDialog from './components/DeployDialog.jsx';
import KindIcon from './components/KindIcon.jsx';
import Login from './components/Login.jsx';
import ContextMenu from './components/ContextMenu.jsx';
import ImagesDialog from './components/ImagesDialog.jsx';
import Palette from './components/Palette.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import { modKey, placeAt } from './place.js';

function useOutsideClose(open, onClose) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => { if (ref.current && !ref.current.contains(e.target)) onClose(); };
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);
  return ref;
}

function AddMenu() {
  const [open, setOpen] = useState(false);
  const addService = useStore((s) => s.addService);
  const openDialog = useStore((s) => s.openDialog);
  const connected = useStore((s) => s.runtime.docker.connected);
  const flow = useReactFlow();
  const ref = useOutsideClose(open, () => setOpen(false));
  const add = (kind) => {
    addService(kind, placeAt(flow));
    setOpen(false);
  };
  return (
    <div className="menu-wrap" ref={ref}>
      <button type="button" className="btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}><Plus size={15} />Add service</button>
      {open ? (
        <div className="menu" role="menu">
          <button type="button" role="menuitem" disabled={!connected} title={connected ? undefined : 'Start Docker to list its images'} onClick={() => { setOpen(false); openDialog({ type: 'images' }); }}>
            <HardDrive size={16} />
            <span>From an image on this machine…</span>
          </button>
          <hr />
          {Object.entries(KINDS).map(([kind, def]) => (
            <button type="button" key={kind} role="menuitem" onClick={() => add(kind)}>
              <KindIcon kind={kind} size={17} />
              <span>{kind === 'custom' ? 'Any Docker image' : def.label}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function MoreMenu() {
  const [open, setOpen] = useState(false);
  const openDialog = useStore((s) => s.openDialog);
  const logout = useStore((s) => s.logout);
  const connected = useStore((s) => s.runtime.docker.connected);
  const login = useStore((s) => Boolean(s.runtime.host?.login));
  const ref = useOutsideClose(open, () => setOpen(false));
  return (
    <div className="menu-wrap" ref={ref}>
      <button type="button" className="btn btn-icon" aria-haspopup="menu" aria-expanded={open} aria-label="More actions" title="More actions" onClick={() => setOpen((o) => !o)}><Ellipsis size={16} /></button>
      {open ? (
        <div className="menu menu-right" role="menu">
          <button type="button" role="menuitem" disabled={!connected} onClick={() => { setOpen(false); openDialog({ type: 'deploy', mode: 'down' }); }}>
            <Trash2 size={16} /><span>Remove the stack's containers…</span>
          </button>
          {login ? (
            <button type="button" role="menuitem" onClick={() => { setOpen(false); logout(); }}>
              <LogOut size={16} /><span>Sign out</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function TopBar() {
  const name = useStore((s) => s.stack.name);
  const saveState = useStore((s) => s.saveState);
  const docker = useStore((s) => s.runtime.docker);
  const runtimeLoaded = useStore((s) => s.runtimeLoaded);
  const setStackField = useStore((s) => s.setStackField);
  const openDialog = useStore((s) => s.openDialog);
  const arrange = useStore((s) => s.arrange);
  const actAll = useStore((s) => s.actAll);
  const undo = useStore((s) => s.undo);
  const redo = useStore((s) => s.redo);
  const canUndo = useStore((s) => s.canUndo);
  const canRedo = useStore((s) => s.canRedo);
  const desktopAlerts = useStore((s) => s.desktopAlerts);
  const toggleDesktopAlerts = useStore((s) => s.toggleDesktopAlerts);
  const setPalette = useStore((s) => s.setPalette);
  const [draft, setDraft] = useState(name);
  useEffect(() => setDraft(name), [name]);
  const commitName = () => {
    const clean = draft.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+/, '');
    setDraft(clean || name);
    if (clean && clean !== name) setStackField('name', clean);
  };

  return (
    <header className="topbar">
      <div className="brand" aria-label="Quay">
        <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true">
          <rect x="4" y="8" width="24" height="16" rx="2.5" fill="none" stroke="currentColor" strokeWidth="2.6" />
          <path d="M11 8v16M16 8v16M21 8v16" stroke="currentColor" strokeWidth="2.2" />
        </svg>
        <span>Quay</span>
      </div>
      <label className="stack-name">
        <span className="sr-only">Stack name</span>
        <input value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commitName} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} spellCheck={false} size={Math.max(8, draft.length + 1)} />
      </label>
      <span className={`save save-${saveState}`}>{saveState === 'saving' ? 'Saving…' : saveState === 'failed' ? 'Not saved' : 'Saved'}</span>

      <div className="topbar-tools">
        <AddMenu />
        <button type="button" className="btn" onClick={() => openDialog({ type: 'import' })}><FileDown size={15} />Import</button>
        <button type="button" className="btn btn-quiet" title="Line the services up by what depends on what" onClick={arrange}><LayoutGrid size={15} /><span className="hide-narrow">Tidy up</span></button>
        <div className="btn-group">
          <button type="button" className="btn btn-icon" disabled={!canUndo} onClick={undo} title="Undo the last change" aria-label="Undo the last change"><Undo2 size={15} /></button>
          <button type="button" className="btn btn-icon" disabled={!canRedo} onClick={redo} title="Redo" aria-label="Redo"><Redo2 size={15} /></button>
        </div>
      </div>

      <span className="spacer" />

      <button type="button" className="btn btn-quiet search-btn" onClick={() => setPalette(true)} title="Search services and actions">
        <Search size={15} /><span className="hide-narrow">Search</span><kbd>{modKey()}K</kbd>
      </button>
      <span className={`docker-pill ${docker.connected ? 'is-on' : 'is-off'}`} title={docker.connected ? `Connected through ${docker.socket}` : docker.error}>
        <i className="lamp" />
        {!runtimeLoaded ? 'Looking for Docker…' : docker.connected ? `Docker ${docker.version}` : 'Docker is not running'}
      </span>
      <button
        type="button"
        className={`btn btn-icon${desktopAlerts ? ' is-on' : ''}`}
        aria-pressed={desktopAlerts}
        onClick={toggleDesktopAlerts}
        title={desktopAlerts ? 'Desktop alerts are on. Click to turn them off.' : 'Get a desktop notification when a service crashes'}
        aria-label="Desktop alerts for crashes"
      >
        {desktopAlerts ? <Bell size={15} /> : <BellOff size={15} />}
      </button>
      <div className="btn-group">
        <button type="button" className="btn btn-icon" disabled={!docker.connected} onClick={() => actAll('start')} title="Start every stopped service" aria-label="Start every stopped service"><Play size={14} /></button>
        <button type="button" className="btn btn-icon" disabled={!docker.connected} onClick={() => actAll('stop')} title="Stop every running service" aria-label="Stop every running service"><Square size={14} /></button>
      </div>
      <button type="button" className="btn" disabled={!docker.connected} onClick={() => openDialog({ type: 'deploy' })}><Rocket size={15} />Deploy</button>
      <button type="button" className="btn btn-primary" onClick={() => openDialog({ type: 'export' })}><Download size={15} />Export compose</button>
      <MoreMenu />
    </header>
  );
}

function StatusBar() {
  const stack = useStore((s) => s.stack);
  const matched = useStore((s) => s.matched);
  const docker = useStore((s) => s.runtime.docker);
  const select = useStore((s) => s.select);
  const events = useStore((s) => s.runtime.events);
  const [open, setOpen] = useState(false); // false | 'problems' | 'activity'
  const ref = useOutsideClose(Boolean(open), () => setOpen(false));
  const checks = useStore((s) => s.checks);
  const problems = useMemo(() => findProblems(stack, matched, checks), [stack, matched, checks]);
  const activity = useMemo(() => activityFor(stack, matched, events).slice(0, 60), [stack, matched, events]);
  const total = stack.services.length;
  const up = stack.services.filter((s) => isUp(statusOf(matched[s.id], checks.probes[s.id]))).length;
  const answering = stack.services.filter((s) => ['healthy', 'running'].includes(statusOf(matched[s.id], checks.probes[s.id]))).length;
  const deployed = stack.services.filter((s) => matched[s.id]).length;
  const errors = problems.filter((p) => p.level === 'error').length;
  const tone = !docker.connected ? 'off' : errors ? 'bad' : problems.length ? 'wait' : up === total && total ? 'ok' : 'off';

  let summary;
  if (!docker.connected) summary = 'Docker is not running, so live status is paused. You can still design the stack and export it.';
  else if (!total) summary = 'The canvas is empty.';
  else if (!deployed) summary = `None of the ${total} services has a container yet. Deploy the stack, or import your running containers.`;
  else if (answering === total && !errors) summary = `All ${total} services are running.`;
  else summary = `${up} of ${total} services running${deployed < total ? `, ${total - deployed} not deployed` : ''}.`;

  return (
    <footer className={`statusbar tone-${tone}`} ref={ref}>
      <i className="lamp" />
      <span className="statusbar-text">{summary}</span>
      {docker.connected ? (
        <button type="button" className="activity-btn" aria-expanded={open === 'activity'} onClick={() => setOpen((o) => (o === 'activity' ? false : 'activity'))}>
          <History size={14} />Activity
        </button>
      ) : null}
      {problems.length ? (
        <button type="button" className="problems-btn" aria-expanded={open === 'problems'} onClick={() => setOpen((o) => (o === 'problems' ? false : 'problems'))}>
          {errors ? <CircleAlert size={14} /> : <TriangleAlert size={14} />}
          {problems.length} problem{problems.length === 1 ? '' : 's'}
        </button>
      ) : null}
      {open === 'activity' ? (
        <div className="problems" role="dialog" aria-label="Activity in the last hour">
          {activity.length ? activity.map((a, i) => (
            <button type="button" key={i} className={`problem tone-${a.tone}`} onClick={() => { select(a.service, 'overview'); setOpen(false); }}>
              <i className="lamp" />
              <span><b className="mono">{a.service}</b>{a.text}</span>
              <time>{clockTime(a.at)}</time>
            </button>
          )) : <p className="empty problems-empty">Nothing has started, stopped or changed health in the last hour.</p>}
        </div>
      ) : null}
      {open === 'problems' && problems.length ? (
        <div className="problems" role="dialog" aria-label="Problems">
          {problems.map((p, i) => (
            <button type="button" key={i} className={`problem problem-${p.level}`} onClick={() => { select(p.service, /Crashed|restarting|Killed/.test(p.message) ? 'logs' : 'overview'); setOpen(false); }}>
              {p.level === 'error' ? <CircleAlert size={15} /> : <TriangleAlert size={15} />}
              <span><b className="mono">{p.service}</b>{p.message}</span>
            </button>
          ))}
        </div>
      ) : null}
    </footer>
  );
}

function Notices() {
  const isStarter = useStore((s) => s.isStarter);
  const docker = useStore((s) => s.runtime.docker);
  const containers = useStore((s) => s.runtime.containers.length);
  const openDialog = useStore((s) => s.openDialog);
  const empty = useStore((s) => s.stack.services.length === 0);
  const [dismissed, setDismissed] = useState(false);

  if (empty) {
    return (
      <div className="canvas-empty">
        <h2>Nothing on the canvas</h2>
        <p>Add a service from the bar above, or bring in what you already run.</p>
        <button type="button" className="btn btn-primary" onClick={() => openDialog({ type: 'import' })}><FileDown size={15} />Import services</button>
      </div>
    );
  }
  if (!isStarter || dismissed) return null;
  return (
    <div className="notice" role="status">
      <div>
        <strong>This is a starting layout for your stack, not your real settings.</strong>
        <span>
          {docker.connected && containers
            ? `Docker has ${containers} container${containers === 1 ? '' : 's'} on this machine. Import them to replace these placeholders with what actually runs.`
            : 'Import your existing docker-compose file to replace the placeholders, or start Docker and import your running containers.'}
        </span>
      </div>
      <button type="button" className="btn btn-primary" onClick={() => openDialog({ type: 'import', initial: docker.connected && containers ? 'docker' : 'compose' })}>Import mine</button>
      <button type="button" className="btn btn-quiet" onClick={() => setDismissed(true)}>Keep this layout</button>
    </div>
  );
}

function Shell() {
  const dialog = useStore((s) => s.dialog);
  const toast = useStore((s) => s.toast);
  const selected = useStore((s) => Boolean(s.selectedId));
  return (
    <div className="app">
      <TopBar />
      <main className={`workspace${selected ? ' has-inspector' : ''}`}>
        <div className="canvas">
          <Notices />
          <div className="canvas-flow">
            <ErrorBoundary area="The canvas"><Canvas /></ErrorBoundary>
          </div>
        </div>
        <Inspector />
      </main>
      <StatusBar />
      {dialog?.type === 'export' ? <ExportDialog /> : null}
      {dialog?.type === 'import' ? <ImportDialog initial={dialog.initial} /> : null}
      {dialog?.type === 'deploy' ? <DeployDialog key={dialog.mode || 'deploy'} services={dialog.services} mode={dialog.mode} /> : null}
      {dialog?.type === 'images' ? <ImagesDialog pickFor={dialog.pickFor} point={dialog.point} /> : null}
      <ContextMenu />
      <Palette />
      {toast ? <div className={`toast toast-${toast.tone}`} role="status" key={toast.at}>{toast.message}</div> : null}
    </div>
  );
}

export default function App() {
  const ready = useStore((s) => Boolean(s.stack));
  const loadError = useStore((s) => s.loadError);
  const auth = useStore((s) => s.auth);
  const load = useStore((s) => s.load);
  const poll = useStore((s) => s.poll);
  const pollChecks = useStore((s) => s.pollChecks);
  const checkAuth = useStore((s) => s.checkAuth);
  const [booted, setBooted] = useState(false);

  const start = async () => {
    const status = await checkAuth();
    setBooted(true);
    if (status && (!status.required || status.authenticated)) load();
  };

  useEffect(() => {
    start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const signedIn = !auth.required || auth.authenticated;
  useEffect(() => {
    if (!ready || !signedIn) return undefined;
    const watching = () => !document.hidden || useStore.getState().desktopAlerts;
    poll();
    pollChecks();
    // Stats refresh on a timer; state changes arrive at once through the event stream.
    const timer = setInterval(() => watching() && poll(), 2500);
    const checksTimer = setInterval(() => watching() && pollChecks(), 10000);
    let afterEvent = null;
    const stream = new EventSource('/api/stream');
    stream.onmessage = () => {
      poll();
      clearTimeout(afterEvent);
      afterEvent = setTimeout(pollChecks, 1500);
    };
    return () => {
      clearInterval(timer);
      clearInterval(checksTimer);
      clearTimeout(afterEvent);
      stream.close();
    };
  }, [ready, signedIn, poll, pollChecks]);

  useEffect(() => {
    const onKey = (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      const state = useStore.getState();
      if (!state.stack) return;
      // Search opens from anywhere, even while typing in a field.
      if (key === 'k') {
        if (document.querySelector('dialog[open]')) return;
        e.preventDefault();
        state.setPalette(!state.paletteOpen);
        return;
      }
      if (key !== 'z' && key !== 'd') return;
      const el = e.target;
      if (el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      if (document.querySelector('dialog[open]') || state.paletteOpen) return;
      if (key === 'd') {
        if (!state.selectedId) return;
        e.preventDefault();
        state.duplicateService(state.selectedId);
        return;
      }
      e.preventDefault();
      if (e.shiftKey) state.redo();
      else state.undo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (loadError) {
    return (
      <div className="boot">
        <h1>Quay cannot reach its server</h1>
        <p>{loadError}</p>
        <button type="button" className="btn btn-primary" onClick={() => { useStore.setState({ loadError: null }); start(); }}>Try again</button>
      </div>
    );
  }
  if (booted && !signedIn) return <Login />;
  if (!ready) return <div className="boot"><p>Loading the canvas…</p></div>;
  return (
    <ErrorBoundary area="Quay">
      <ReactFlowProvider>
        <Shell />
      </ReactFlowProvider>
    </ErrorBoundary>
  );
}
