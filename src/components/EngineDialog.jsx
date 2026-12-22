import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Braces, Copy, Play, RefreshCw, RotateCw, ScrollText, Search, Square, Trash2 } from 'lucide-react';
import { api } from '../api.js';
import { useStore } from '../store.js';
import { bytes, copyText, percent, since } from '../format.js';
import Dialog from './Dialog.jsx';
import LogsPanel from './LogsPanel.jsx';

const TABS = [
  ['overview', 'Overview'],
  ['containers', 'Containers'],
  ['images', 'Images'],
  ['volumes', 'Volumes'],
  ['networks', 'Networks'],
];

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Loads something from the server and can load it again. */
function useLoad(fn) {
  const [state, setState] = useState({ data: null, error: '', loading: true });
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const reload = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: '' }));
    try {
      const data = await fn();
      if (alive.current) setState({ data, error: '', loading: false });
    } catch (err) {
      if (alive.current) setState({ data: null, error: err.message, loading: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { reload(); }, [reload]);
  return { ...state, reload };
}

/** A button that only acts on the second click, so nothing is removed by a slip. */
function ConfirmButton({ label, confirm = 'Click again to remove', onConfirm, disabled, title, icon: Icon = Trash2, className = 'btn btn-danger-quiet' }) {
  const [armed, setArmed] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const click = () => {
    if (!armed) {
      setArmed(true);
      timer.current = setTimeout(() => setArmed(false), 4000);
      return;
    }
    clearTimeout(timer.current);
    setArmed(false);
    onConfirm();
  };
  return (
    <button type="button" className={`${className}${armed ? ' is-armed' : ''}`} disabled={disabled} title={disabled ? title : undefined} onClick={click}>
      <Icon size={14} />{armed ? confirm : label}
    </button>
  );
}

function Filter({ value, onChange, placeholder }) {
  return (
    <label className="search-field">
      <Search size={15} />
      <span className="sr-only">{placeholder}</span>
      <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} spellCheck={false} autoComplete="off" />
    </label>
  );
}

const matches = (query, ...texts) => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = texts.join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
};

// ---- overview -------------------------------------------------------------------------------

const DISK_ROWS = [
  ['images', 'Images', 'image'],
  ['containers', 'Containers', 'container'],
  ['volumes', 'Volumes', 'volume'],
  ['buildCache', 'Build cache', 'entry'],
];

function Disk({ disk }) {
  const max = Math.max(1, ...DISK_ROWS.map(([key]) => disk[key].size));
  const total = DISK_ROWS.reduce((sum, [key]) => sum + disk[key].size, 0);
  const free = DISK_ROWS.reduce((sum, [key]) => sum + disk[key].reclaimable, 0);
  return (
    <section className="engine-section">
      <h3>Disk used by Docker</h3>
      <table className="disk-table">
        <thead>
          <tr><th scope="col">What</th><th scope="col" className="num">Count</th><th scope="col"><span className="sr-only">Share</span></th><th scope="col" className="num">Size</th><th scope="col" className="num">Can be freed</th></tr>
        </thead>
        <tbody>
          {DISK_ROWS.map(([key, label]) => {
            const row = disk[key];
            const used = Math.max(0, row.size - row.reclaimable);
            return (
              <tr key={key}>
                <th scope="row">{label}</th>
                <td className="num">{row.count}</td>
                <td className="disk-bar-cell">
                  <div className="disk-bar" style={{ width: `${Math.max(row.size ? 2 : 0, (row.size / max) * 100)}%` }} title={`${bytes(used)} in use, ${bytes(row.reclaimable)} can be freed`}>
                    {used > 0 ? <i className="disk-used" style={{ flexGrow: used }} /> : null}
                    {row.reclaimable > 0 ? <i className="disk-free" style={{ flexGrow: row.reclaimable }} /> : null}
                  </div>
                </td>
                <td className="num">{bytes(row.size)}</td>
                <td className="num">{row.reclaimable ? bytes(row.reclaimable) : '–'}</td>
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr><th scope="row">Together</th><td /><td className="disk-legend"><span><i className="disk-used" />In use</span><span><i className="disk-free" />Can be freed</span></td><td className="num">{bytes(total)}</td><td className="num">{free ? bytes(free) : '–'}</td></tr>
        </tfoot>
      </table>
      <p className="field-hint">The figure for volumes counts every volume no container mounts. Their data is only removed when you remove a volume yourself, under Volumes.</p>
    </section>
  );
}

function CleanOption({ id, title, note, empty, pick, toggle, locked, children }) {
  return (
    <li className={empty ? 'is-empty' : ''}>
      <label className={`check${empty ? ' is-disabled' : ''}`}>
        <input type="checkbox" checked={pick[id]} disabled={empty || locked} onChange={() => toggle(id)} />
        <span>{title}<small>{note}</small></span>
      </label>
      {children}
    </li>
  );
}

const CLEAN_NONE = { containers: false, dangling: false, unusedImages: false, networks: false, buildCache: false };

function Cleanup({ onDone }) {
  const [plan, setPlan] = useState(null);
  const [pick, setPick] = useState(CLEAN_NONE);
  const [phase, setPhase] = useState('idle'); // idle | loading | ready | running
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  const preview = async () => {
    setPhase('loading');
    setError('');
    try {
      setPlan(await api.cleanupPreview());
      setPick(CLEAN_NONE);
      setPhase('ready');
    } catch (err) {
      setError(err.message);
      setPhase('idle');
    }
  };
  const run = async () => {
    setPhase('running');
    setError('');
    try {
      const done = await api.cleanup(pick);
      setResult(done);
      setPlan(await api.cleanupPreview());
      setPick(CLEAN_NONE);
      onDone();
    } catch (err) {
      setError(err.message);
    }
    setPhase('ready');
  };
  const toggle = (key) => setPick((p) => {
    const next = { ...p, [key]: !p[key] };
    // Removing every unused image includes the unnamed leftovers.
    if (key === 'unusedImages' && next.unusedImages && plan.dangling.count) next.dangling = true;
    // Without the stopped containers, a line that only they made possible is empty again.
    if (key === 'containers' && !next.containers && !plan.unusedImages.items.length) next.unusedImages = false;
    return next;
  });
  const any = Object.values(pick).some(Boolean);

  const summary = (r) => {
    const parts = [];
    if (r.containers) parts.push(plural(r.containers.removed, 'container'));
    if (r.images) parts.push(plural(r.images.removed, 'image'));
    if (r.networks) parts.push(plural(r.networks.removed, 'network'));
    if (r.buildCache) parts.push('the build cache');
    const freed = (r.containers?.freed || 0) + (r.images?.freed || 0) + (r.buildCache?.freed || 0);
    const what = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] || 'nothing';
    return `Removed ${what}. Freed ${bytes(freed)}.`;
  };
  // Ticking the stopped containers also frees the images and networks only they were using.
  const freeImages = plan ? [...plan.unusedImages.items, ...(pick.containers ? plan.unusedImages.withContainers : [])] : [];
  const freeImagesSize = freeImages.reduce((sum, img) => sum + img.size, 0);
  const freeNetworks = plan ? plan.networks.items : [];

  return (
    <section className="engine-section">
      <h3>Clean up</h3>
      {phase === 'idle' || phase === 'loading' ? (
        <div className="cleanup-start">
          <p className="muted">See what Docker keeps that nothing uses, then choose what to remove. Nothing is removed until you confirm.</p>
          <button type="button" className="btn" disabled={phase === 'loading'} onClick={preview}>{phase === 'loading' ? 'Looking…' : 'See what can be cleaned up'}</button>
        </div>
      ) : (
        <>
          <ul className="cleanup-list">
            <CleanOption pick={pick} toggle={toggle} locked={phase === 'running'} id="containers" title={`Stopped containers (${plan.containers.items.length})`} note="Their settings stay on the canvas; deploy creates them again. Data in volumes is kept." empty={!plan.containers.items.length}>
              {plan.containers.items.length ? (
                <details><summary>Show them</summary><ul className="cleanup-names">{plan.containers.items.map((c) => <li key={c.id}><span className="mono">{c.name}</span><span className="muted">{c.image}{c.project ? `, stack ${c.project}` : ''}, {c.status}</span></li>)}</ul></details>
              ) : null}
            </CleanOption>
            <CleanOption pick={pick} toggle={toggle} locked={phase === 'running'} id="dangling" title={`Unnamed image leftovers (${plan.dangling.count})`} note={plan.dangling.count ? `${bytes(plan.dangling.size)}. Old layers left behind by builds and pulls.` : 'None.'} empty={!plan.dangling.count} />
            <CleanOption pick={pick} toggle={toggle} locked={phase === 'running'} id="unusedImages" title={`Images no container uses (${freeImages.length})`} note={freeImages.length ? `${bytes(freeImagesSize)}. They are downloaded or built again when needed, which a server without internet cannot do.` : 'None.'} empty={!freeImages.length}>
              {freeImages.length ? (
                <details><summary>Show them</summary><ul className="cleanup-names">{freeImages.map((img) => <li key={img.id}><span className="mono">{img.refs.join(', ')}</span><span className="muted">{bytes(img.size)}</span></li>)}</ul></details>
              ) : null}
            </CleanOption>
            <CleanOption pick={pick} toggle={toggle} locked={phase === 'running'} id="networks" title={`Networks no running container is on (${freeNetworks.length})`} note="Compose makes a stack's network again on the next deploy. A stopped container that was on one cannot be started with Start until then." empty={!freeNetworks.length}>
              {freeNetworks.length ? (
                <details><summary>Show them</summary><ul className="cleanup-names">{freeNetworks.map((n) => <li key={n.id}><span className="mono">{n.name}</span>{n.stopped.length ? <span className="muted">stopped on it: {n.stopped.join(', ')}</span> : null}</li>)}</ul></details>
              ) : null}
            </CleanOption>
            <CleanOption pick={pick} toggle={toggle} locked={phase === 'running'} id="buildCache" title="Build cache" note={plan.buildCache.size ? `${bytes(plan.buildCache.size)}. The next build of each image starts from scratch and takes longer.` : 'Empty.'} empty={!plan.buildCache.size} />
          </ul>
          {pick.containers && plan.unusedImages.withContainers.length ? <p className="field-hint">With the stopped containers gone, the images only they were using count as unused too, so they are listed above.</p> : null}
          {error ? <p className="finding finding-error">{error}</p> : null}
          {result ? <p className="finding finding-ok">{summary(result)}</p> : null}
          <div className="cleanup-actions">
            <ConfirmButton label="Remove what is ticked" confirm="Click again to remove for good" disabled={!any || phase === 'running'} title="Tick at least one line" onConfirm={run} className="btn btn-danger" />
            <button type="button" className="btn btn-quiet" disabled={phase === 'running'} onClick={preview}><RefreshCw size={14} />Look again</button>
            {phase === 'running' ? <span className="muted">Removing…</span> : null}
          </div>
        </>
      )}
      {phase === 'idle' && error ? <p className="finding finding-error">{error}</p> : null}
    </section>
  );
}

function Overview() {
  const { data, error, loading, reload } = useLoad(api.engine);
  if (error) return <p className="empty">Docker could not be read: {error}</p>;
  if (!data) return <p className="empty">Measuring what Docker holds. This takes a few seconds on a machine with many images…</p>;
  const { host, counts, disk } = data;
  return (
    <div className={`engine-pane${loading ? ' is-loading' : ''}`}>
      <dl className="facts">
        <div><dt>Engine</dt><dd>Docker {host.version}</dd></div>
        <div><dt>System</dt><dd>{host.os}{host.arch ? `, ${host.arch}` : ''}</dd></div>
        <div><dt>Processors</dt><dd>{host.cpus}</dd></div>
        <div><dt>Memory</dt><dd>{bytes(host.memory)}</dd></div>
        <div><dt>Containers</dt><dd>{counts.running} running, {counts.stopped} stopped</dd></div>
        <div><dt>Storage</dt><dd>{host.storage}{host.root ? <span className="muted mono"> {host.root}</span> : null}</dd></div>
      </dl>
      <Disk disk={disk} />
      <Cleanup onDone={reload} />
    </div>
  );
}

// ---- containers -----------------------------------------------------------------------------

function toneOf(c) {
  if (c.state === 'running') return c.health === 'unhealthy' ? 'bad' : c.health === 'starting' ? 'wait' : 'ok';
  if (c.state === 'restarting' || c.state === 'paused') return 'wait';
  if (c.state === 'exited' && c.exitCode) return 'bad';
  return 'off';
}

function stateText(c) {
  if (c.state === 'running') return `${c.health === 'unhealthy' ? 'Unhealthy' : c.health === 'starting' ? 'Starting' : c.health === 'healthy' ? 'Healthy' : 'Running'}${since(c.startedAt) ? ` for ${since(c.startedAt)}` : ''}`;
  if (c.state === 'exited') return c.exitCode ? `Crashed with code ${c.exitCode}` : 'Stopped';
  if (c.state === 'created') return 'Created, never started';
  return c.state.charAt(0).toUpperCase() + c.state.slice(1);
}

function Details({ id }) {
  const { data, error } = useLoad(() => api.inspect(id));
  const notify = useStore((s) => s.notify);
  if (error) return <p className="empty">The details could not be read: {error}</p>;
  if (!data) return <p className="empty">Reading the details…</p>;
  const text = JSON.stringify(data, null, 2);
  return (
    <div className="engine-details">
      <div className="engine-details-bar">
        <span className="muted">Everything Docker knows about this container, as it reports it.</span>
        <button type="button" className="btn btn-quiet" onClick={async () => { if (await copyText(text)) notify('Copied the details.'); }}><Copy size={14} />Copy</button>
      </div>
      <pre className="code">{text}</pre>
    </div>
  );
}

function Containers({ close }) {
  const containers = useStore((s) => s.runtime.containers);
  const selfId = useStore((s) => s.runtime.host?.selfId || '');
  const stacks = useStore((s) => s.stacks);
  const stackId = useStore((s) => s.stackId);
  const stackName = useStore((s) => s.stack.name);
  const matched = useStore((s) => s.matched);
  const switchStack = useStore((s) => s.switchStack);
  const select = useStore((s) => s.select);
  const poll = useStore((s) => s.poll);
  const notify = useStore((s) => s.notify);
  const [query, setQuery] = useState('');
  const [show, setShow] = useState('all');
  const [picked, setPicked] = useState(() => new Set());
  const [busy, setBusy] = useState(() => new Set());
  const [open, setOpen] = useState(null); // { id, view: 'logs' | 'details' }

  const isSelf = (c) => Boolean(selfId) && c.id.startsWith(selfId);
  const rows = useMemo(() => {
    return containers
      .filter((c) => (show === 'all' ? true : show === 'running' ? c.state === 'running' : c.state !== 'running'))
      .filter((c) => matches(query, c.name, c.image, c.project))
      .sort((a, b) => (a.project || '~').localeCompare(b.project || '~') || a.name.localeCompare(b.name));
  }, [containers, query, show]);
  const alive = new Set(containers.map((c) => c.id));
  const chosen = [...picked].filter((id) => alive.has(id));

  const run = async (ids, action) => {
    setBusy((b) => new Set([...b, ...ids]));
    const failed = [];
    for (const id of ids) {
      const c = containers.find((x) => x.id === id);
      try {
        if (action === 'remove') await api.removeContainer(id);
        else await api.action(id, action);
      } catch (err) {
        failed.push(`${c?.name || id.slice(0, 12)}: ${err.message}`);
      }
    }
    setBusy((b) => { const next = new Set(b); for (const id of ids) next.delete(id); return next; });
    if (action === 'remove') setPicked((p) => { const next = new Set(p); for (const id of ids) next.delete(id); return next; });
    if (failed.length) notify(failed.join(' '), 'bad');
    poll();
  };

  const stackOf = (c) => {
    if (!c.project) return { label: 'On its own', quiet: true, title: 'Started with docker run, outside any Compose project' };
    if (c.project === stackName) {
      const service = Object.keys(matched).find((id) => matched[id]?.id === c.id);
      return { label: c.project, title: service ? `Open ${service} on the canvas` : 'The stack that is open', go: service ? () => { close(); select(service, 'overview'); } : null };
    }
    const other = stacks.find((s) => s.name === c.project && s.id !== stackId);
    if (other) return { label: c.project, title: `Open the stack ${c.project}`, go: () => { close(); switchStack(other.id); } };
    return { label: c.project, quiet: true, title: 'A Compose project that is not a stack in Quay. Import brings it onto a canvas.' };
  };

  const toggle = (id) => setPicked((p) => { const next = new Set(p); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const view = (id, kind) => setOpen((o) => (o?.id === id && o.view === kind ? null : { id, view: kind }));
  const pickable = rows.filter((c) => !isSelf(c));
  const allPicked = pickable.length > 0 && pickable.every((c) => picked.has(c.id));

  return (
    <div className="engine-pane">
      <div className="engine-tools">
        <Filter value={query} onChange={setQuery} placeholder="Filter by name, image or stack" />
        <div className="segmented" role="radiogroup" aria-label="Which containers to list">
          {[['all', 'All'], ['running', 'Running'], ['stopped', 'Stopped']].map(([key, label]) => (
            <button type="button" role="radio" aria-checked={show === key} key={key} className={show === key ? 'is-on' : ''} onClick={() => setShow(key)}>{label}</button>
          ))}
        </div>
      </div>
      {chosen.length ? (
        <div className="engine-bulk" role="toolbar" aria-label="Actions for the ticked containers">
          <strong>{plural(chosen.length, 'container')} ticked</strong>
          <button type="button" className="btn" onClick={() => run(chosen, 'start')}><Play size={14} />Start</button>
          <button type="button" className="btn" onClick={() => run(chosen, 'stop')}><Square size={14} />Stop</button>
          <button type="button" className="btn" onClick={() => run(chosen, 'restart')}><RotateCw size={14} />Restart</button>
          <ConfirmButton label="Remove" confirm={`Click again to remove ${chosen.length}`} onConfirm={() => run(chosen, 'remove')} />
          <span className="spacer" />
          <button type="button" className="btn btn-quiet" onClick={() => setPicked(new Set())}>Untick all</button>
        </div>
      ) : null}
      {!containers.length ? (
        <p className="empty">Docker has no containers on this machine. Deploy a stack and they appear here.</p>
      ) : !rows.length ? (
        <p className="empty">No container matches.</p>
      ) : (
        <ul className="engine-list">
          <li className="engine-head">
            <label className="engine-pick"><input type="checkbox" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(pickable.map((c) => c.id)))} /><span className="sr-only">Tick every container listed</span></label>
            <span>Container</span>
          </li>
          {rows.map((c) => {
            const self = isSelf(c);
            const up = c.state === 'running';
            const stack = stackOf(c);
            const working = busy.has(c.id);
            const ports = c.ports.filter((p) => p.host).map((p) => `${p.host}→${p.container}`);
            return (
              <li key={c.id} className={`engine-row tone-${toneOf(c)}${working ? ' is-busy' : ''}`}>
                <div className="engine-line">
                  <label className="engine-pick"><input type="checkbox" checked={picked.has(c.id)} disabled={self} onChange={() => toggle(c.id)} /><span className="sr-only">Tick {c.name}</span></label>
                  <i className="lamp" />
                  <div className="engine-main">
                    <span className="engine-name">
                      <span className="mono" title={c.name}>{c.name}</span>
                      {stack.go ? <button type="button" className="chip chip-btn" title={stack.title} onClick={stack.go}>{stack.label}</button> : <span className={`chip${stack.quiet ? ' chip-quiet' : ''}`} title={stack.title}>{stack.label}</span>}
                      {self ? <span className="chip chip-warn" title="Quay runs in this container, so it cannot stop or remove it">Quay itself</span> : null}
                    </span>
                    <span className="muted engine-meta">
                      {stateText(c)}, {c.image}
                      {ports.length ? `, ports ${ports.join(', ')}` : ''}
                      {up && c.cpu != null ? `, ${percent(c.cpu)} CPU, ${bytes(c.mem)}` : ''}
                    </span>
                  </div>
                  <div className="engine-actions">
                    {up
                      ? <button type="button" className="icon-btn" title={self ? 'Quay cannot stop itself' : `Stop ${c.name}`} aria-label={`Stop ${c.name}`} disabled={working || self} onClick={() => run([c.id], 'stop')}><Square size={14} /></button>
                      : <button type="button" className="icon-btn" title={`Start ${c.name}`} aria-label={`Start ${c.name}`} disabled={working} onClick={() => run([c.id], 'start')}><Play size={14} /></button>}
                    <button type="button" className="icon-btn" title={`Restart ${c.name}`} aria-label={`Restart ${c.name}`} disabled={working} onClick={() => run([c.id], 'restart')}><RotateCw size={14} /></button>
                    <button type="button" className={`icon-btn${open?.id === c.id && open.view === 'logs' ? ' is-on' : ''}`} title="Logs" aria-label={`Logs of ${c.name}`} aria-expanded={open?.id === c.id && open.view === 'logs'} onClick={() => view(c.id, 'logs')}><ScrollText size={14} /></button>
                    <button type="button" className={`icon-btn${open?.id === c.id && open.view === 'details' ? ' is-on' : ''}`} title="Details, as Docker reports them" aria-label={`Details of ${c.name}`} aria-expanded={open?.id === c.id && open.view === 'details'} onClick={() => view(c.id, 'details')}><Braces size={14} /></button>
                    <ConfirmButton label="Remove" disabled={working || self} title="Quay cannot remove itself" onConfirm={() => run([c.id], 'remove')} />
                  </div>
                </div>
                {open?.id === c.id ? (
                  <div className={`engine-open engine-open-${open.view}`}>
                    {open.view === 'logs' ? <LogsPanel serviceId={c.name} container={c} /> : <Details id={c.id} />}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// ---- images ---------------------------------------------------------------------------------

const UPDATE_CHIP = {
  current: ['Up to date', 'chip chip-ok'],
  newer: ['Newer in the registry', 'chip chip-warn'],
  local: ['Built here', 'chip chip-quiet'],
  unknown: ['Could not check', 'chip chip-quiet'],
  missing: ['Not on this machine', 'chip chip-quiet'],
};

function age(ms) {
  const days = Math.floor((Date.now() - ms) / 86400000);
  if (days < 1) return 'today';
  if (days < 2) return 'yesterday';
  if (days < 60) return `${days} days ago`;
  if (days < 730) return `${Math.round(days / 30)} months ago`;
  return `${Math.round(days / 365)} years ago`;
}

function Images() {
  const { data, error, reload } = useLoad(api.images);
  const services = useStore((s) => s.stack.services);
  const openDialog = useStore((s) => s.openDialog);
  const notify = useStore((s) => s.notify);
  const [query, setQuery] = useState('');
  const [updates, setUpdates] = useState(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState('');

  const rows = useMemo(() => (data?.images || []).flatMap((img) => img.tags.map((ref) => ({ ...img, ref }))).filter((r) => matches(query, r.ref)), [data, query]);
  const total = (data?.images || []).reduce((sum, img) => sum + img.size, 0);
  const onCanvas = (ref) => services.filter((s) => s.source?.type !== 'build' && s.source?.image === ref).map((s) => s.id);

  const check = async () => {
    setChecking(true);
    try {
      // Only the images listed are asked about, so a filter keeps the others to this machine.
      const { results } = await api.imageUpdates(rows.map((r) => r.ref));
      setUpdates((old) => ({ ...(old || {}), ...results }));
      const newer = Object.values(results).filter((r) => r.status === 'newer').length;
      notify(newer ? `${plural(newer, 'image')} can be updated.` : 'Every image that could be checked is up to date.', newer ? 'info' : 'ok');
    } catch (err) {
      notify(err.message, 'bad');
    }
    setChecking(false);
  };
  const remove = async (ref) => {
    setBusy(ref);
    try {
      await api.removeImage(ref);
      notify(`Removed ${ref}.`);
    } catch (err) {
      notify(err.message, 'bad');
    }
    setBusy('');
    reload();
  };

  if (error) return <p className="empty">The images could not be listed: {error}</p>;
  if (!data) return <p className="empty">Reading the images…</p>;
  if (!data.images.length) return <p className="empty">Docker has no images on this machine yet. Deploy a service and they appear here.</p>;
  return (
    <div className="engine-pane">
      <div className="engine-tools">
        <Filter value={query} onChange={setQuery} placeholder="Filter by name or tag" />
        <button type="button" className="btn" disabled={checking || !rows.length} onClick={check} title="Docker asks the registry of each image listed whether its tag now points at a newer image. Only the image names are sent."><RefreshCw size={14} />{checking ? 'Asking the registries…' : query.trim() ? `Check these ${rows.length} for updates` : 'Check for updates'}</button>
      </div>
      <p className="field-hint">
        {plural(data.images.length, 'image')}, {bytes(total)} on disk{data.untagged ? `, and ${plural(data.untagged, 'unnamed leftover')} (clean those up from Overview)` : ''}.
        {' '}Checking for updates sends the name of each image listed to its registry (Docker Hub when the name has none), also for images built here. Filter the list first to check only some. Nothing else in Quay contacts a registry on its own.
      </p>
      {rows.length ? (
        <ul className="engine-list">
          {rows.map((r) => {
            const here = onCanvas(r.ref);
            const update = updates?.[r.ref];
            const chip = update ? UPDATE_CHIP[update.status] : null;
            return (
              <li key={`${r.id}:${r.ref}`} className="engine-row">
                <div className="engine-line">
                  <div className="engine-main">
                    <span className="engine-name">
                      <span className="mono" title={r.ref}>{r.ref}</span>
                      {chip ? <span className={chip[1]} title={update.note}>{chip[0]}</span> : null}
                    </span>
                    <span className="muted engine-meta">
                      {bytes(r.size)}, built {age(r.created)}
                      {r.usedBy.length ? `, used by ${r.usedBy.slice(0, 3).join(', ')}${r.usedBy.length > 3 ? ` and ${r.usedBy.length - 3} more` : ''}` : ', not used by any container'}
                      {update?.status === 'unknown' ? `. ${update.note}` : ''}
                    </span>
                  </div>
                  <div className="engine-actions">
                    {update?.status === 'newer' && here.length ? (
                      <button type="button" className="btn" onClick={() => openDialog({ type: 'deploy', services: here, pull: true })}>Pull and redeploy {here.length === 1 ? here[0] : `${here.length} services`}</button>
                    ) : null}
                    <ConfirmButton label="Remove" disabled={Boolean(r.usedBy.length) || busy === r.ref} title={`Used by ${r.usedBy.join(', ')}. Remove that container first.`} onConfirm={() => remove(r.ref)} />
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      ) : <p className="empty">No image matches “{query}”.</p>}
    </div>
  );
}

// ---- volumes --------------------------------------------------------------------------------

function Volumes() {
  const { data, error, reload } = useLoad(api.volumes);
  const notify = useStore((s) => s.notify);
  const [query, setQuery] = useState('');
  const [onlyFree, setOnlyFree] = useState(false);
  const [busy, setBusy] = useState('');
  const rows = useMemo(() => (data?.volumes || []).filter((v) => (!onlyFree || !v.usedBy.length) && matches(query, v.name, v.project)), [data, query, onlyFree]);

  const remove = async (name) => {
    setBusy(name);
    try {
      await api.removeVolume(name);
      notify(`Removed the volume ${name.length > 40 ? `${name.slice(0, 12)}…` : name} and its data.`);
    } catch (err) {
      notify(err.message, 'bad');
    }
    setBusy('');
    reload();
  };

  if (error) return <p className="empty">The volumes could not be listed: {error}</p>;
  if (!data) return <p className="empty">Measuring the volumes…</p>;
  if (!data.volumes.length) return <p className="empty">Docker has no volumes on this machine.</p>;
  const free = data.volumes.filter((v) => !v.usedBy.length);
  return (
    <div className="engine-pane">
      <div className="engine-tools">
        <Filter value={query} onChange={setQuery} placeholder="Filter by name or stack" />
        <label className="check"><input type="checkbox" checked={onlyFree} onChange={() => setOnlyFree((v) => !v)} /><span>Only volumes nothing mounts ({free.length})</span></label>
      </div>
      <p className="field-hint">A volume holds a service's data: a database, uploaded files, certificate keys. Removing one deletes that data for good, so each is removed on its own.</p>
      {rows.length ? (
        <ul className="engine-list">
          {rows.map((v) => (
            <li key={v.name} className="engine-row">
              <div className="engine-line">
                <div className="engine-main">
                  <span className="engine-name">
                    <span className="mono" title={v.name}>{v.anonymous ? `${v.name.slice(0, 12)}…` : v.name}</span>
                    {v.anonymous ? <span className="chip chip-quiet" title="Made by Docker for an image that declares a volume, without a name">Unnamed</span> : null}
                    {v.project ? <span className="chip chip-quiet" title="The Compose project that made it">{v.project}</span> : null}
                    {!v.usedBy.length ? <span className="chip chip-warn">Nothing mounts it</span> : null}
                  </span>
                  <span className="muted engine-meta">
                    {v.size == null ? 'Size unknown' : bytes(v.size)}
                    {v.usedBy.length ? `, mounted by ${v.usedBy.join(', ')}` : ''}
                    {v.created ? `, made ${age(v.created)}` : ''}
                  </span>
                </div>
                <div className="engine-actions">
                  <ConfirmButton label="Remove" confirm="Click again: the data is deleted" disabled={Boolean(v.usedBy.length) || busy === v.name} title={`Mounted by ${v.usedBy.join(', ')}. Remove that container first.`} onConfirm={() => remove(v.name)} />
                </div>
              </div>
            </li>
          ))}
        </ul>
      ) : <p className="empty">No volume matches.</p>}
    </div>
  );
}

// ---- networks -------------------------------------------------------------------------------

function Networks() {
  const { data, error, reload } = useLoad(api.networks);
  const notify = useStore((s) => s.notify);
  const [busy, setBusy] = useState('');
  const remove = async (n) => {
    setBusy(n.id);
    try {
      await api.removeNetwork(n.id);
      notify(`Removed the network ${n.name}.`);
    } catch (err) {
      notify(err.message, 'bad');
    }
    setBusy('');
    reload();
  };
  if (error) return <p className="empty">The networks could not be listed: {error}</p>;
  if (!data) return <p className="empty">Reading the networks…</p>;
  return (
    <div className="engine-pane">
      <p className="field-hint">Each stack gets its own network, where services reach each other by name. A network with nothing attached is safe to remove: Compose makes it again on the next deploy.</p>
      <ul className="engine-list">
        {data.networks.map((n) => (
          <li key={n.id} className="engine-row">
            <div className="engine-line">
              <div className="engine-main">
                <span className="engine-name">
                  <span className="mono">{n.name}</span>
                  {n.builtin ? <span className="chip chip-quiet" title="One of the networks Docker always has">Docker's own</span> : null}
                  {n.project ? <span className="chip chip-quiet" title="The Compose project that made it">{n.project}</span> : null}
                  {n.internal ? <span className="chip chip-quiet" title="Containers on it cannot reach outside">Internal</span> : null}
                  {!n.builtin && !n.usedBy.length ? <span className="chip chip-warn">Nothing attached</span> : null}
                  {!n.builtin && n.usedBy.length && !n.running.length ? <span className="chip chip-quiet" title="Docker treats this network as unused, because none of its containers is running">Only stopped containers</span> : null}
                </span>
                <span className="muted engine-meta">
                  {n.driver}{n.subnet ? `, ${n.subnet}` : ''}
                  {n.usedBy.length ? `, ${n.usedBy.length <= 4 ? n.usedBy.join(', ') : `${n.usedBy.slice(0, 4).join(', ')} and ${n.usedBy.length - 4} more`}` : ''}
                </span>
              </div>
              <div className="engine-actions">
                {n.builtin ? null : <ConfirmButton label="Remove" disabled={Boolean(n.usedBy.length) || busy === n.id} title="Containers are attached to it. Remove them first." onConfirm={() => remove(n)} />}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---- the window -----------------------------------------------------------------------------

/** Everything Docker holds on this machine, whichever stack made it. */
export default function EngineDialog({ initial = 'overview' }) {
  const closeDialog = useStore((s) => s.closeDialog);
  const docker = useStore((s) => s.runtime.docker);
  const count = useStore((s) => s.runtime.containers.length);
  const [tab, setTab] = useState(initial);
  const [round, setRound] = useState(0);

  return (
    <Dialog
      title="Docker on this machine"
      size="wide"
      onClose={closeDialog}
      footer={(
        <>
          <span className="muted">{docker.connected ? `Docker ${docker.version}, through ${docker.socket}` : ''}</span>
          <span className="spacer" />
          {tab !== 'containers' ? <button type="button" className="btn" disabled={!docker.connected} onClick={() => setRound((r) => r + 1)}><RefreshCw size={14} />Refresh</button> : null}
          <button type="button" className="btn btn-primary" onClick={closeDialog}>Close</button>
        </>
      )}
    >
      <div className="segmented engine-tabs" role="tablist" aria-label="What to look at">
        {TABS.map(([key, label]) => (
          <button type="button" role="tab" aria-selected={tab === key} key={key} className={tab === key ? 'is-on' : ''} onClick={() => setTab(key)}>
            {label}{key === 'containers' && docker.connected ? ` (${count})` : ''}
          </button>
        ))}
      </div>
      {!docker.connected ? (
        <p className="empty">Docker is not running, so there is nothing to list. Start Docker and this window fills in on its own.</p>
      ) : tab === 'overview' ? <Overview key={round} />
        : tab === 'containers' ? <Containers close={closeDialog} />
        : tab === 'images' ? <Images key={round} />
        : tab === 'volumes' ? <Volumes key={round} />
        : <Networks key={round} />}
    </Dialog>
  );
}
