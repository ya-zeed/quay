import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import YAML from 'yaml';
import { ClipboardPaste, Eye, EyeOff, HardDrive, Link2, Lock, LockOpen, Maximize2, Minimize2, Play, Plus, Rocket, RotateCw, Square, Trash2, X } from 'lucide-react';
import { KINDS } from '../../shared/templates.js';
import { TIERS, defaultTier, laneLabel } from '../../shared/tiers.js';
import { looksSecret } from '../../shared/compose.js';
import { STATUS_TEXT, STATUS_TONE, activityFor, certLevel, certTimeLeft, findPortConflicts, findProblems, healthCommand, isUp, probeName, statusOf } from '../../shared/runtime.js';
import { useStore } from '../store.js';
import { bytes, clockTime, percent, since } from '../format.js';
import KindIcon from './KindIcon.jsx';
import LogsPanel from './LogsPanel.jsx';
import MetricsCharts from './MetricsCharts.jsx';
import ErrorBoundary from './ErrorBoundary.jsx';
import ManagePanel from './ManagePanel.jsx';
import SimulatorPanel from './SimulatorPanel.jsx';
import TrafficPanel from './TrafficPanel.jsx';
import { hasTraffic } from '../../shared/traffic.js';
import { isSimulator } from '../../shared/simulators.js';
import { canManage } from '../../shared/manage.js';
import { ONCE_NAME, onceServiceName } from '../../shared/once.js';

// A multi-line field that saves when it loses focus, like the one-line fields do.
function CommitArea({ value, onCommit, ...rest }) {
  const [draft, setDraft] = useState(value ?? '');
  useEffect(() => setDraft(value ?? ''), [value]);
  return (
    <textarea
      {...rest}
      className="input mono"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => draft !== (value ?? '') && onCommit(draft)}
      spellCheck={false}
      autoComplete="off"
    />
  );
}

/** Commands a service needs exactly once on a server: seeding, first-time setup. */
function RunOnce({ svc }) {
  const updateService = useStore((s) => s.updateService);
  const stack = useStore((s) => s.stack);
  const containers = useStore((s) => s.runtime.containers);
  const update = (fn) => updateService(svc.id, fn);
  const tasks = svc.once || [];
  const stateOf = (task) => {
    if (!ONCE_NAME.test(task.name || '')) return null;
    const c = containers.find((x) => x.project === stack.name && x.service === onceServiceName(stack, svc, task));
    if (!c) return { tone: 'idle', text: 'Has not run here yet. It runs at the next deploy.' };
    if (c.state === 'running') return { tone: 'wait', text: 'Running now.' };
    if (c.state === 'exited' && c.exitCode === 0) return { tone: 'ok', text: 'Done on this machine. It will not run again.' };
    if (c.state === 'exited') return { tone: 'bad', text: `Failed with exit code ${c.exitCode}. It runs again at the next deploy; its logs say why.` };
    return { tone: 'idle', text: 'Waiting for the services it depends on.' };
  };
  return (
    <section>
      <h3>Run once</h3>
      {tasks.map((t, i) => {
        const state = stateOf(t);
        const badName = Boolean(t.name) && !ONCE_NAME.test(t.name);
        return (
          <div className="once-task" key={i}>
            <div className="once-row">
              <Commit mono value={t.name} placeholder="name, e.g. seed" aria-label="Name of the task" onCommit={(v) => update((s) => { s.once[i].name = v.trim().toLowerCase(); })} />
              <select className="input" aria-label="When it runs" value={t.when === 'after' ? 'after' : 'before'} onChange={(e) => update((s) => { s.once[i].when = e.target.value; })}>
                <option value="before">Before {svc.id} starts</option>
                <option value="after">After {svc.id} is up</option>
              </select>
              <button type="button" className="icon-btn" title="Remove this task" onClick={() => update((s) => { s.once.splice(i, 1); })}><Trash2 size={14} /></button>
            </div>
            <CommitArea rows={2} value={t.command} placeholder="npm run seed" aria-label="Command to run" onCommit={(v) => update((s) => { s.once[i].command = v; })} />
            {badName ? <p className="field-hint once-bad">Use lowercase letters, digits and dashes for the name.</p> : null}
            {state ? <p className={`field-hint once-state tone-${state.tone}`}><i className="lamp" />{state.text}</p> : null}
          </div>
        );
      })}
      <button type="button" className="btn" onClick={() => update((s) => { s.once = [...(s.once || []), { name: '', command: '', when: 'before' }]; })}><Plus size={14} />Add a task</button>
      <p className="field-hint">
        For work that must happen exactly once per server, such as seeding a database or first-time setup of a certificate authority. The command runs in a container of its own
        with this service's image, variables and storage. When it succeeds it leaves a marker, so later deploys and the production installer skip it. "Before" makes {svc.id} wait for it.
        To run a task again, give it a new name. The image needs a shell.
      </p>
    </section>
  );
}

// The terminal emulator is large, so it loads only when the tab is opened.
const TerminalPanel = lazy(() => import('./TerminalPanel.jsx'));

// Manage appears only for the kinds Quay knows how to administer.
const tabsFor = (svc) => [
  ...(isSimulator(svc) ? [['simulator', 'Simulator']] : []),
  ['overview', 'Overview'],
  ['variables', 'Variables'],
  ...(canManage(svc.kind) ? [['manage', 'Manage']] : []),
  ...(hasTraffic(svc.kind) ? [['traffic', 'Traffic']] : []),
  ['settings', 'Settings'],
  ['logs', 'Logs'],
  ['terminal', 'Terminal'],
];

function Field({ label, hint, children, wide }) {
  return (
    <label className={`field${wide ? ' field-wide' : ''}`}>
      <span className="field-label">{label}</span>
      {children}
      {hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  );
}

// A text input that commits on blur or Enter, so half-typed values never reach the stack.
function Commit({ value, onCommit, mono, ...rest }) {
  const [draft, setDraft] = useState(value ?? '');
  useEffect(() => setDraft(value ?? ''), [value]);
  return (
    <input
      {...rest}
      className={`input${mono ? ' mono' : ''}`}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => draft !== (value ?? '') && onCommit(draft)}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
      spellCheck={false}
      autoComplete="off"
    />
  );
}

function Overview({ svc }) {
  const stack = useStore((s) => s.stack);
  const matched = useStore((s) => s.matched);
  const docker = useStore((s) => s.runtime.docker);
  const pending = useStore((s) => s.pending[svc.id]);
  const act = useStore((s) => s.act);
  const select = useStore((s) => s.select);
  const openDialog = useStore((s) => s.openDialog);
  const c = matched[svc.id];
  const checks = useStore((s) => s.checks);
  const removeContainer = useStore((s) => s.removeContainer);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const probes = checks.probes[svc.id] || [];
  const drift = c ? checks.drift[svc.id] || [] : [];
  const status = statusOf(c, probes);
  const up = isUp(status);
  // Drift gets its own block with a redeploy button, so leave it out of the plain list.
  const problems = useMemo(
    () => findProblems(stack, matched, { probes: checks.probes }).filter((p) => p.service === svc.id),
    [stack, matched, checks.probes, svc.id],
  );
  useEffect(() => setConfirmRemove(false), [svc.id, c?.id]);
  const usedBy = stack.services.filter((s) => s.dependsOn.some((d) => d.service === svc.id));
  const containers = useStore((s) => s.runtime.containers);
  const events = useStore((s) => s.runtime.events);
  const conflicts = useMemo(() => (up ? [] : findPortConflicts(stack, containers, matched).filter((x) => x.service === svc.id)), [up, stack, containers, matched, svc.id]);
  const activity = useMemo(() => activityFor(stack, matched, events, svc.id).slice(0, 12), [stack, matched, events, svc.id]);

  return (
    <div className="pane">
      <section className={`status-card tone-${docker.connected ? STATUS_TONE[status] : 'off'}`}>
        <div className="status-main">
          <i className="lamp lamp-lg" />
          <div>
            <strong>{docker.connected ? STATUS_TEXT[status] : 'Docker offline'}</strong>
            <span>
              {!docker.connected
                ? 'Start Docker to see this service.'
                : up
                  ? status === 'starting' && c.health === 'starting'
                    ? `Up for ${since(c.startedAt)}, waiting for its health check to pass`
                    : `Up for ${since(c.startedAt)}`
                  : c
                    ? `Stopped ${since(c.finishedAt)} ago, exit code ${c.exitCode}`
                    : 'No container exists for this service yet.'}
            </span>
          </div>
        </div>
        {docker.connected ? (
          <div className="btn-row">
            {c ? (
              <>
                {up ? (
                  <button type="button" className="btn" disabled={Boolean(pending)} onClick={() => act(svc.id, 'stop')}><Square size={14} />Stop</button>
                ) : (
                  <button type="button" className="btn" disabled={Boolean(pending)} onClick={() => act(svc.id, 'start')}><Play size={14} />Start</button>
                )}
                <button type="button" className="btn" disabled={Boolean(pending)} onClick={() => act(svc.id, 'restart')}><RotateCw size={14} />Restart</button>
              </>
            ) : null}
            <button type="button" className="btn" onClick={() => openDialog({ type: 'deploy', services: [svc.id] })}>
              <Rocket size={14} />{c ? 'Redeploy' : 'Deploy'}
            </button>
            {c && !confirmRemove ? (
              <button type="button" className="btn btn-quiet" disabled={Boolean(pending)} onClick={() => setConfirmRemove(true)}><Trash2 size={14} />Remove container</button>
            ) : null}
          </div>
        ) : null}
        {c && confirmRemove ? (
          <div className="btn-row confirm-row">
            <span>Stop and delete this container? Named volumes keep their data.</span>
            <button type="button" className="btn btn-danger" onClick={() => { setConfirmRemove(false); removeContainer(svc.id); }}>Remove container</button>
            <button type="button" className="btn" onClick={() => setConfirmRemove(false)}>Keep it</button>
          </div>
        ) : null}
      </section>

      {drift.length ? (
        <section className="drift">
          <strong>The canvas and the running container differ</strong>
          <ul>
            {drift.map((d, i) => <li key={i}>{d.detail}</li>)}
          </ul>
          <div className="btn-row">
            <button type="button" className="btn btn-primary" onClick={() => openDialog({ type: 'deploy', services: [svc.id] })}><Rocket size={14} />Redeploy to apply</button>
          </div>
        </section>
      ) : null}

      {problems.length || conflicts.length ? (
        <section className="findings">
          {problems.map((p, i) => (
            <p key={i} className={`finding finding-${p.level}`}>{p.message}</p>
          ))}
          {conflicts.map((x, i) => (
            <p key={`c${i}`} className="finding finding-warn">
              Host port {x.port} is held by <span className="mono">{x.container}</span>. This service cannot start until that container stops or you change the port in Settings.
            </p>
          ))}
        </section>
      ) : null}

      {probes.length ? (
        <section>
          <h3>Checks from outside</h3>
          <ul className="probes">
            {probes.map((p, i) => (
              <li key={i} className={`tone-${p.ok ? 'ok' : p.ok === false ? 'bad' : 'off'}`}>
                <i className="lamp" />
                <div>
                  <span className="mono">{probeName(p)}</span>
                  <span className="muted">{p.ok ? `${p.detail} in ${p.ms} ms` : p.ok === false ? p.detail : `Not checked: ${p.detail}.`}</span>
                  {(p.certs || []).map((cert, j) => (
                    <span key={j} className={certLevel(cert) === 'error' ? 'cert cert-bad' : certLevel(cert) === 'warn' ? 'cert cert-warn' : 'cert'}>
                      {cert.role === 'leaf' ? 'Certificate' : cert.role === 'root' ? 'Root certificate' : 'Intermediate certificate'} “{cert.name}” {cert.hoursLeft < 0 ? 'expired' : 'expires'} {certTimeLeft(cert)} ({cert.expires.slice(0, 10)})
                      {cert.lifetimeDays <= 60 && certLevel(cert) === null ? ', renews on its own' : ''}
                    </span>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {c && up ? (
        <section>
          <h3>Last hour</h3>
          <MetricsCharts containerId={c.id} />
        </section>
      ) : null}

      {c ? (
        <section>
          <h3>Container</h3>
          <dl className="facts">
            <dt>Name</dt><dd className="mono">{c.name}</dd>
            <dt>Image</dt><dd className="mono">{c.image}</dd>
            {up ? (<><dt>CPU</dt><dd>{percent(c.cpu)}</dd></>) : null}
            {up ? (<><dt>Memory</dt><dd>{bytes(c.mem)}{c.memLimit ? ` of ${bytes(c.memLimit)}` : ''}</dd></>) : null}
            <dt>Restarts</dt><dd>{c.restartCount}</dd>
            {up && c.health ? (<><dt>Health check</dt><dd>{c.health}</dd></>) : null}
            {c.project ? (<><dt>Compose project</dt><dd className="mono">{c.project}</dd></>) : null}
          </dl>
        </section>
      ) : null}

      {activity.length ? (
        <section>
          <h3>Recent activity</h3>
          <ol className="activity">
            {activity.map((a, i) => (
              <li key={i} className={`tone-${a.tone}`}>
                <i className="lamp" />
                <span>{a.text}</span>
                <time>{clockTime(a.at)}</time>
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      <section>
        <h3>Addresses</h3>
        {svc.ports.length ? (
          <ul className="addresses">
            {svc.ports.map((p, i) => (
              <li key={i}>
                {p.access !== 'internal' && p.host ? (
                  <a href={`http://localhost:${p.host}`} target="_blank" rel="noreferrer" className="mono">localhost:{p.host}</a>
                ) : (
                  <span className="mono muted">not published</span>
                )}
                <span className="mono muted">{svc.id}:{p.container}</span>
                <span className="tag">{p.access === 'public' ? 'Public' : p.access === 'dev' ? 'Local only' : 'Internal'}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">This service publishes no ports. Other services reach it by its name, <span className="mono">{svc.id}</span>.</p>
        )}
      </section>

      <section>
        <h3>Links</h3>
        <div className="links">
          <span className="muted">Depends on</span>
          <div>
            {svc.dependsOn.length ? svc.dependsOn.map((d) => (
              <button type="button" key={d.service} className="chip chip-btn" onClick={() => select(d.service)}>{d.service}</button>
            )) : <span className="muted">nothing</span>}
          </div>
          <span className="muted">Used by</span>
          <div>
            {usedBy.length ? usedBy.map((s) => (
              <button type="button" key={s.id} className="chip chip-btn" onClick={() => select(s.id)}>{s.id}</button>
            )) : <span className="muted">nothing</span>}
          </div>
        </div>
        <p className="field-hint">Drag from the right edge of a service to the one it depends on. Select a line and press Delete to remove it.</p>
      </section>
    </div>
  );
}

function Variables({ svc }) {
  const stack = useStore((s) => s.stack);
  const updateService = useStore((s) => s.updateService);
  const [revealed, setRevealed] = useState({});
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [refOpen, setRefOpen] = useState(false);
  const update = (fn) => updateService(svc.id, fn);
  const others = stack.services.filter((s) => s.id !== svc.id && s.env.some((e) => e.key));

  const applyPaste = () => {
    const rows = [];
    for (const line of pasteText.split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i < 1) continue;
      const key = t.slice(0, i).replace(/^export\s+/, '').trim();
      let value = t.slice(i + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      rows.push({ key, value: value.replace(/\$(?!\{)/g, '$$$$'), secret: looksSecret(key, value) });
    }
    update((s) => {
      for (const r of rows) {
        const existing = s.env.find((e) => e.key === r.key);
        if (existing) Object.assign(existing, r);
        else s.env.push(r);
      }
    });
    setPasteText('');
    setPasteOpen(false);
  };

  return (
    <div className="pane">
      {svc.env.length ? (
        <div className="env-table">
          {svc.env.map((e, i) => (
            <div className="env-row" key={i}>
              <Commit mono value={e.key} placeholder="NAME" aria-label="Variable name" onCommit={(v) => update((s) => { s.env[i].key = v.trim(); })} />
              <Commit
                mono
                value={e.value}
                placeholder="value"
                aria-label={`Value of ${e.key || 'variable'}`}
                type={e.secret && !revealed[i] ? 'password' : 'text'}
                onCommit={(v) => update((s) => { s.env[i].value = v; })}
              />
              {e.secret ? (
                <button type="button" className="icon-btn" title={revealed[i] ? 'Hide value' : 'Show value'} onClick={() => setRevealed((r) => ({ ...r, [i]: !r[i] }))}>
                  {revealed[i] ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              ) : <span className="icon-gap" />}
              <button
                type="button"
                className={`icon-btn${e.secret ? ' is-on' : ''}`}
                title={e.secret ? 'Secret: kept out of the production file. Click to make it a plain value.' : 'Plain value. Click to mark it as a secret.'}
                aria-pressed={e.secret}
                onClick={() => update((s) => { s.env[i].secret = !s.env[i].secret; })}
              >
                {e.secret ? <Lock size={14} /> : <LockOpen size={14} />}
              </button>
              <button type="button" className="icon-btn" title="Remove variable" onClick={() => update((s) => { s.env.splice(i, 1); })}><Trash2 size={14} /></button>
            </div>
          ))}
        </div>
      ) : (
        <p className="empty">No variables yet. Add one, or paste the contents of a .env file.</p>
      )}

      <div className="btn-row">
        <button type="button" className="btn" onClick={() => update((s) => { s.env.push({ key: '', value: '', secret: false }); })}><Plus size={14} />Add variable</button>
        <button type="button" className="btn" onClick={() => setPasteOpen((v) => !v)}><ClipboardPaste size={14} />Paste .env</button>
        {others.length ? <button type="button" className="btn" onClick={() => setRefOpen((v) => !v)}><Link2 size={14} />Use a value from another service</button> : null}
      </div>

      {pasteOpen ? (
        <div className="subpanel">
          <textarea className="input mono" rows={6} placeholder={'DATABASE_URL=postgres://…\nJWT_SECRET=…'} value={pasteText} onChange={(e) => setPasteText(e.target.value)} spellCheck={false} />
          <div className="btn-row">
            <button type="button" className="btn btn-primary" onClick={applyPaste} disabled={!pasteText.trim()}>Add variables</button>
            <button type="button" className="btn" onClick={() => setPasteOpen(false)}>Cancel</button>
          </div>
        </div>
      ) : null}

      {refOpen ? (
        <div className="subpanel">
          {others.map((o) => (
            <div key={o.id} className="ref-group">
              <span className="muted">{o.id}</span>
              <div>
                {o.env.filter((e) => e.key).map((e) => (
                  <button
                    type="button"
                    key={e.key}
                    className="chip chip-btn mono"
                    onClick={() => {
                      update((s) => { s.env.push({ key: e.key, value: `\${{${o.id}.${e.key}}}`, secret: e.secret }); });
                      setRefOpen(false);
                    }}
                  >
                    {e.key}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <p className="field-hint">
        Write <span className="mono">{'${{postgres.POSTGRES_PASSWORD}}'}</span> inside a value to reuse another service's variable. Values marked as secret
        are written to <span className="mono">.env</span> instead of the production compose file.
      </p>
    </div>
  );
}

function Routes({ svc }) {
  const stack = useStore((s) => s.stack);
  const updateService = useStore((s) => s.updateService);
  const update = (fn) => updateService(svc.id, fn);
  const others = stack.services.filter((s) => s.id !== svc.id);
  const defaultPort = (id) => String(stack.services.find((s) => s.id === id)?.ports[0]?.container || '');
  const nginx = svc.kind === 'nginx';
  const portsOf = (id) => [...new Set((stack.services.find((s) => s.id === id)?.ports || []).map((p) => String(p.container)).filter(Boolean))];
  const routes = svc.routes || [];
  // Services this one is linked to on the canvas that no route sends anything to yet.
  const waiting = svc.dependsOn.map((d) => stack.services.find((s) => s.id === d.service)).filter((s) => s && !routes.some((r) => r.service === s.id));
  const [picks, setPicks] = useState({});
  const pick = (id) => ({ port: portsOf(id)[0] || '', path: routes.some((r) => !r.host && (!r.path || r.path === '/')) || waiting[0]?.id !== id ? `/${id}` : '', listen: '80', ...(picks[id] || {}) });
  const setPick = (id, change) => setPicks((all) => ({ ...all, [id]: { ...pick(id), ...change } }));
  // A port nginx listens on has to be published too, or nothing outside can reach it.
  const publish = (s, listen) => {
    if (!/^\d{1,5}$/.test(listen) || s.ports.some((p) => String(p.container) === listen)) return;
    const taken = stack.services.flatMap((x) => x.ports.map((p) => String(p.host)));
    let host = Number(listen) < 1024 ? Number(listen) + 8000 : Number(listen);
    while (taken.includes(String(host))) host += 1;
    s.ports.push({ host: String(host), container: listen, protocol: 'tcp', hostIp: '', access: 'public' });
  };
  const addRoute = (id) => {
    const p = pick(id);
    update((s) => {
      s.routes = [...(s.routes || []), { host: '', path: p.path.trim(), service: id, port: String(p.port).trim(), ...(nginx && p.listen !== '80' ? { listen: p.listen } : {}) }];
      if (nginx) publish(s, p.listen);
    });
  };

  return (
    <section>
      <h3>Routes</h3>
      {waiting.length ? (
        <div className="linked">
          <p className="muted">Linked on the canvas, with no route yet:</p>
          {waiting.map((s) => {
            const p = pick(s.id);
            const ports = portsOf(s.id);
            return (
              <div className={`linked-row${nginx ? '' : ' linked-row-proxy'}`} key={s.id}>
                <span className="mono linked-name" title={s.id}>{s.id}</span>
                {ports.length > 1 ? (
                  <select className="input" aria-label={`Port on ${s.id}`} value={p.port} onChange={(e) => setPick(s.id, { port: e.target.value })}>
                    {ports.map((port) => <option key={port} value={port}>port {port}</option>)}
                  </select>
                ) : (
                  <input className="input mono" aria-label={`Port on ${s.id}`} value={p.port} placeholder="port" inputMode="numeric" onChange={(e) => setPick(s.id, { port: e.target.value })} />
                )}
                {nginx ? (
                  <>
                    <input className="input mono" aria-label={`Path sent to ${s.id}`} value={p.path} placeholder="/ (everything)" onChange={(e) => setPick(s.id, { path: e.target.value })} />
                    <input className="input mono" aria-label="Port nginx listens on" title="The port nginx listens on for this route" value={p.listen} inputMode="numeric" onChange={(e) => setPick(s.id, { listen: e.target.value.trim() })} />
                    <button type="button" className="btn" disabled={!String(p.port).trim()} onClick={() => addRoute(s.id)}><Plus size={14} />Add route</button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => update((x) => { x.routes = [...(x.routes || []), { host: '', path: '', service: s.id, port: String(p.port).trim() }]; })}
                  >
                    <Plus size={14} />Add route
                  </button>
                )}
              </div>
            );
          })}
          {nginx ? <p className="field-hint">Columns: the service's port, the path that goes to it, and the port nginx listens on.</p> : <p className="field-hint">Adds a row below; give it the domain.</p>}
        </div>
      ) : null}
      {routes.length ? (
        <div className={`route-row route-head${nginx ? ' route-row-nginx' : ''}`} aria-hidden="true">
          <span>Domain</span><span>Path</span><span>Service</span><span>Its port</span>{nginx ? <span>nginx port</span> : null}<span />
        </div>
      ) : null}
      {routes.map((r, i) => (
        <div className={`route-row${nginx ? ' route-row-nginx' : ''}`} key={i}>
          <Commit mono value={r.host} placeholder={nginx ? 'any domain' : 'app.example.com'} aria-label="Domain" onCommit={(v) => update((s) => { s.routes[i].host = v.trim().toLowerCase(); })} />
          <Commit mono value={r.path} placeholder="/ (everything)" aria-label="Path prefix" onCommit={(v) => update((s) => { s.routes[i].path = v.trim(); })} />
          <select
            className="input"
            aria-label="Service that receives the requests"
            value={r.service}
            onChange={(e) => update((s) => {
              s.routes[i].service = e.target.value;
              s.routes[i].port = defaultPort(e.target.value);
              // Draw the link too, so the canvas shows what the proxy fronts.
              if (e.target.value && !s.dependsOn.some((d) => d.service === e.target.value)) s.dependsOn.push({ service: e.target.value, condition: 'auto' });
            })}
          >
            <option value="">Choose a service</option>
            {others.map((o) => <option key={o.id} value={o.id}>{o.id}</option>)}
          </select>
          <Commit mono value={r.port} placeholder="port" aria-label="Port on that service" inputMode="numeric" list={`ports-${svc.id}-${i}`} onCommit={(v) => update((s) => { s.routes[i].port = v.trim(); })} />
          <datalist id={`ports-${svc.id}-${i}`}>{portsOf(r.service).map((port) => <option key={port} value={port} />)}</datalist>
          {nginx ? (
            <Commit
              mono
              value={r.listen || '80'}
              placeholder="80"
              aria-label="Port nginx listens on"
              title="The port nginx listens on for this route"
              inputMode="numeric"
              onCommit={(v) => update((s) => {
                const listen = v.trim() || '80';
                if (listen === '80') delete s.routes[i].listen;
                else s.routes[i].listen = listen;
                publish(s, listen);
              })}
            />
          ) : null}
          <button type="button" className="icon-btn" title="Remove route" onClick={() => update((s) => { s.routes.splice(i, 1); })}><Trash2 size={14} /></button>
        </div>
      ))}
      <button type="button" className="btn" onClick={() => update((s) => { s.routes = [...(s.routes || []), { host: '', path: '', service: '', port: '' }]; })}><Plus size={14} />Add route</button>
      {nginx ? (
        <p className="field-hint">
          Each route sends a path such as <span className="mono">/api</span> to a service; leave the path empty to send everything. The domain is optional. To give a service
          a port of its own instead of a path, set the nginx port (8080, for example): Quay makes nginx listen on it and publishes it. Addresses with no
          route are served from the files in <span className="mono">/usr/share/nginx/html</span>, so mount your built site there under Storage. WebSockets pass through. Quay
          writes <span className="mono">nginx.conf</span> for you; it listens on plain HTTP, so for HTTPS put the HTTPS proxy in front. To use your own configuration instead,
          replace the generated file under Storage with your own.
        </p>
      ) : (
        <p className="field-hint">
          Each route sends a domain (and optionally a path such as <span className="mono">/api</span>) to a service. The proxy gets HTTPS certificates on its own once the domain's
          DNS points at the server and ports 80 and 443 are open. In the production export, services behind the proxy stop publishing their own port. Quay writes the
          <span className="mono"> Caddyfile</span> for you.
        </p>
      )}
    </section>
  );
}

function Settings({ svc }) {
  const updateService = useStore((s) => s.updateService);
  const renameService = useStore((s) => s.renameService);
  const removeService = useStore((s) => s.removeService);
  const notify = useStore((s) => s.notify);
  const openDialog = useStore((s) => s.openDialog);
  const connected = useStore((s) => s.runtime.docker.connected);
  const setTier = useStore((s) => s.setTier);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [extraText, setExtraText] = useState('');
  const [extraError, setExtraError] = useState('');
  const update = (fn) => updateService(svc.id, fn);
  const src = svc.source;
  const h = svc.healthcheck;

  useEffect(() => {
    setExtraText(Object.keys(svc.extra || {}).length ? YAML.stringify(svc.extra, { lineWidth: 0 }).trimEnd() : '');
    setExtraError('');
    setConfirmRemove(false);
  }, [svc.id, svc.extra]);

  const commitExtra = () => {
    try {
      const parsed = extraText.trim() ? YAML.parse(extraText) : {};
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Write compose keys, for example "networks: [backend]".');
      setExtraError('');
      update((s) => { s.extra = parsed; });
    } catch (err) {
      setExtraError(err.message.split('\n')[0]);
    }
  };

  return (
    <div className="pane">
      <section className="grid2">
        <Field label="Name" hint="Other services reach this one at this hostname.">
          <Commit mono value={svc.id} onCommit={(v) => { const err = renameService(svc.id, v); if (err) notify(err, 'bad'); }} />
        </Field>
        <Field label="Type">
          <select className="input" value={svc.kind} onChange={(e) => update((s) => { s.kind = e.target.value; })}>
            {Object.entries(KINDS).map(([k, def]) => <option key={k} value={k}>{def.label}</option>)}
          </select>
        </Field>
      </section>

      <section>
        <Field label="Tier" hint="Where this service sits in the three-tier view. Switch that view on with Tiers in the top bar.">
          <select className="input" value={svc.tier || ''} onChange={(e) => setTier(svc.id, e.target.value)}>
            <option value="">Automatic ({laneLabel(defaultTier(svc.kind))})</option>
            {TIERS.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </Field>
      </section>

      <section>
        <h3>Source</h3>
        <div className="segmented" role="radiogroup" aria-label="Source">
          <button type="button" role="radio" aria-checked={src.type !== 'build'} className={src.type !== 'build' ? 'is-on' : ''} onClick={() => update((s) => { s.source.type = 'image'; })}>Docker image</button>
          <button type="button" role="radio" aria-checked={src.type === 'build'} className={src.type === 'build' ? 'is-on' : ''} onClick={() => update((s) => { s.source.type = 'build'; })}>Build from a Dockerfile</button>
        </div>
        {src.type === 'build' ? (
          <div className="grid2">
            <Field label="Folder" hint="Relative to the project folder.">
              <Commit mono value={src.context} placeholder="./backend" onCommit={(v) => update((s) => { s.source.context = v; })} />
            </Field>
            <Field label="Dockerfile">
              <Commit mono value={src.dockerfile} placeholder="Dockerfile" onCommit={(v) => update((s) => { s.source.dockerfile = v; })} />
            </Field>
            <Field label="Build stage">
              <Commit mono value={src.target} placeholder="optional" onCommit={(v) => update((s) => { s.source.target = v; })} />
            </Field>
            <Field label="Registry image" hint="What production pulls instead of building.">
              <Commit mono value={src.image} placeholder="registry.example.com/api:1.0.0" onCommit={(v) => update((s) => { s.source.image = v.trim(); })} />
            </Field>
          </div>
        ) : (
          <div className="image-pick">
            <Field label="Image" wide>
              <Commit mono value={src.image} placeholder="postgres:16-alpine" onCommit={(v) => update((s) => { s.source.image = v.trim(); })} />
            </Field>
            <button type="button" className="btn" disabled={!connected} title={connected ? 'Pick one of the images already on this machine' : 'Start Docker to list its images'} onClick={() => openDialog({ type: 'images', pickFor: svc.id })}>
              <HardDrive size={14} />Choose…
            </button>
          </div>
        )}
      </section>

      <section className="grid2">
        <Field label="Start command" hint="Leave empty to use the image's own.">
          <Commit mono value={svc.command} placeholder="node dist/main.js" onCommit={(v) => update((s) => { s.command = v; })} />
        </Field>
        <Field label="After a crash or reboot">
          <select className="input" value={svc.restart || 'no'} onChange={(e) => update((s) => { s.restart = e.target.value === 'no' ? '' : e.target.value; })}>
            <option value="unless-stopped">Restart unless I stopped it</option>
            <option value="always">Always restart</option>
            <option value="on-failure">Restart only after a crash</option>
            <option value="no">Stay down</option>
          </select>
        </Field>
      </section>

      <section>
        <h3>Ports</h3>
        {svc.ports.map((p, i) => (
          <div className="port-row" key={i}>
            <Commit mono value={p.host} placeholder="host" aria-label="Host port" inputMode="numeric" onCommit={(v) => update((s) => { s.ports[i].host = v.trim(); if (v.trim() === '') s.ports[i].access = 'internal'; })} />
            <span className="muted">→</span>
            <Commit mono value={p.container} placeholder="container" aria-label="Container port" inputMode="numeric" onCommit={(v) => update((s) => { s.ports[i].container = v.trim(); })} />
            <select className="input" aria-label="Protocol" value={p.protocol || 'tcp'} onChange={(e) => update((s) => { s.ports[i].protocol = e.target.value; })}>
              <option value="tcp">TCP</option>
              <option value="udp">UDP</option>
            </select>
            <select className="input" aria-label="Who can reach this port" value={p.access} onChange={(e) => update((s) => { s.ports[i].access = e.target.value; })}>
              <option value="public">Public</option>
              <option value="dev">Local only</option>
              <option value="internal">Internal</option>
            </select>
            <button type="button" className="icon-btn" title="Remove port" onClick={() => update((s) => { s.ports.splice(i, 1); })}><Trash2 size={14} /></button>
          </div>
        ))}
        <button type="button" className="btn" onClick={() => update((s) => { s.ports.push({ host: '', container: '', protocol: 'tcp', hostIp: '', access: 'public' }); })}><Plus size={14} />Add port</button>
        <p className="field-hint">Public ports are published everywhere. Local only ports are published on this machine but not in the production file. Internal ports are reachable only by other services.</p>
      </section>

      <section>
        <h3>Storage</h3>
        {svc.volumes.map((v, i) => v.raw ? (
          <div className="vol-row" key={i}>
            <span className="mono muted vol-raw">{typeof v.raw === 'string' ? v.raw : JSON.stringify(v.raw)}</span>
            <button type="button" className="icon-btn" title="Remove" onClick={() => update((s) => { s.volumes.splice(i, 1); })}><Trash2 size={14} /></button>
          </div>
        ) : (
          <div className="vol-row" key={i}>
            <select className="input" aria-label="Storage type" value={v.type} onChange={(e) => update((s) => { s.volumes[i].type = e.target.value; })}>
              <option value="volume">Volume</option>
              <option value="bind">Host folder</option>
            </select>
            <Commit mono value={v.source} placeholder={v.type === 'bind' ? './config' : 'volume-name'} aria-label="Source" onCommit={(val) => update((s) => { s.volumes[i].source = val.trim(); })} />
            <Commit mono value={v.target} placeholder="/path/in/container" aria-label="Path in the container" onCommit={(val) => update((s) => { s.volumes[i].target = val.trim(); })} />
            <label className="check" title="Read-only"><input type="checkbox" checked={Boolean(v.readOnly)} onChange={(e) => update((s) => { s.volumes[i].readOnly = e.target.checked; })} />RO</label>
            <button type="button" className="icon-btn" title="Remove" onClick={() => update((s) => { s.volumes.splice(i, 1); })}><Trash2 size={14} /></button>
          </div>
        ))}
        <button type="button" className="btn" onClick={() => update((s) => { s.volumes.push({ type: 'volume', source: '', target: '', readOnly: false }); })}><Plus size={14} />Add storage</button>
      </section>

      <section>
        <h3>Health check</h3>
        <label className="check">
          <input
            type="checkbox"
            checked={Boolean(h && !h.disable)}
            onChange={(e) => update((s) => { s.healthcheck = e.target.checked ? { test: '', interval: '10s', timeout: '5s', retries: 5, startPeriod: '' } : null; })}
          />
          Run a command inside the container to check it is working
        </label>
        {h && !h.disable ? (
          <>
            <Field label="Command" hint="Healthy when it exits with 0." wide>
              <Commit mono value={Array.isArray(h.test) ? h.test.slice(1).join(' ') : h.test} placeholder="wget -qO- http://127.0.0.1:3000/health || exit 1" onCommit={(v) => update((s) => { s.healthcheck.test = v; })} />
            </Field>
            <div className="btn-row preset-row">
              <span className="muted">Write it for me:</span>
              <button type="button" className="btn" title="Passes as soon as the port accepts connections. Works for HTTP and HTTPS, whatever the routes are." onClick={() => update((s) => { s.healthcheck.test = healthCommand(s, 'port'); })}>Port answers</button>
              <button type="button" className="btn" title="Passes when the server answers a plain HTTP request" onClick={() => update((s) => { s.healthcheck.test = healthCommand(s, 'http'); })}>HTTP answers</button>
              <button type="button" className="btn" title="Passes when the server answers an HTTPS request. The certificate is not checked." onClick={() => update((s) => { s.healthcheck.test = healthCommand(s, 'https'); })}>HTTPS answers</button>
            </div>
            <p className="field-hint">
              These use the first port under Ports. Node apps are checked with node itself; other images with wget or nc, which Alpine images include.
              A service stays on “Starting” until this command passes, so it must call the port the app really listens on.
            </p>
            <div className="grid4">
              <Field label="Every"><Commit mono value={h.interval} placeholder="10s" onCommit={(v) => update((s) => { s.healthcheck.interval = v.trim(); })} /></Field>
              <Field label="Timeout"><Commit mono value={h.timeout} placeholder="5s" onCommit={(v) => update((s) => { s.healthcheck.timeout = v.trim(); })} /></Field>
              <Field label="Retries"><Commit mono value={String(h.retries ?? '')} placeholder="5" onCommit={(v) => update((s) => { s.healthcheck.retries = v.trim() === '' ? '' : Number(v) || 0; })} /></Field>
              <Field label="Grace period"><Commit mono value={h.startPeriod} placeholder="20s" onCommit={(v) => update((s) => { s.healthcheck.startPeriod = v.trim(); })} /></Field>
            </div>
          </>
        ) : null}
      </section>

      <section>
        <h3>Checks from outside</h3>
        {(svc.probes || []).map((p, i) => (
          <div className="probe-row" key={i}>
            <select className="input" aria-label="Kind of check" value={p.type} onChange={(e) => update((s) => { s.probes[i].type = e.target.value; })}>
              <option value="http">HTTP</option>
              <option value="https">HTTPS</option>
              <option value="tcp">TCP port</option>
              <option value="tls">TLS certificate</option>
            </select>
            <Commit mono value={p.port} placeholder="port" aria-label="Container port" inputMode="numeric" onCommit={(v) => update((s) => { s.probes[i].port = v.trim(); })} />
            {p.type === 'http' || p.type === 'https' ? (
              <Commit mono value={p.path} placeholder="/health" aria-label="Path" onCommit={(v) => update((s) => { s.probes[i].path = v.trim(); })} />
            ) : <span />}
            {p.type !== 'tcp' ? (
              <Commit mono value={p.host} placeholder="host name (optional)" aria-label="Host name to ask for" title="The domain to request, when the service answers differently per domain (a proxy, for example)" onCommit={(v) => update((s) => { s.probes[i].host = v.trim(); })} />
            ) : <span />}
            <button type="button" className="icon-btn" title="Remove check" onClick={() => update((s) => { s.probes.splice(i, 1); })}><Trash2 size={14} /></button>
          </div>
        ))}
        <button type="button" className="btn" onClick={() => update((s) => { s.probes = [...(s.probes || []), { type: 'http', port: String(s.ports[0]?.container || ''), path: '/' }]; })}><Plus size={14} />Add check</button>
        <p className="field-hint">
          Quay calls the container's port itself every few seconds, so it notices a service that is running but not answering. This works for images with no shell, where
          Docker's health check cannot run. HTTPS and TLS checks also warn before a certificate expires. The port must be published (Public or Local only) to be reachable.
        </p>
      </section>

      {svc.kind === 'proxy' || svc.kind === 'nginx' ? <Routes svc={svc} /> : null}

      <RunOnce svc={svc} />

      <section>
        <h3>Limits</h3>
        <div className="grid2">
          <Field label="CPUs"><Commit mono value={svc.resources?.cpus} placeholder="no limit" onCommit={(v) => update((s) => { s.resources = { ...s.resources, cpus: v.trim() }; })} /></Field>
          <Field label="Memory"><Commit mono value={svc.resources?.memory} placeholder="512M" onCommit={(v) => update((s) => { s.resources = { ...s.resources, memory: v.trim() }; })} /></Field>
        </div>
      </section>

      <section>
        <h3>More compose settings</h3>
        <Field label="Container name" hint="Leave empty to let compose name it. Set it to match a container that already exists." wide>
          <Commit mono value={svc.containerName} placeholder="optional" onCommit={(v) => update((s) => { s.containerName = v.trim(); })} />
        </Field>
        <Field label="Extra keys, as YAML" hint={extraError ? undefined : 'Anything else compose supports: networks, labels, user, cap_add, entrypoint.'} wide>
          <textarea className={`input mono${extraError ? ' has-error' : ''}`} rows={4} value={extraText} placeholder={'networks:\n  - backend'} onChange={(e) => setExtraText(e.target.value)} onBlur={commitExtra} spellCheck={false} />
          {extraError ? <span className="field-error">{extraError}</span> : null}
        </Field>
      </section>

      <section className="danger">
        {confirmRemove ? (
          <div className="btn-row">
            <span>Remove {svc.id} from the canvas? Its container keeps running.</span>
            <button type="button" className="btn btn-danger" onClick={() => removeService(svc.id)}>Remove service</button>
            <button type="button" className="btn" onClick={() => setConfirmRemove(false)}>Keep it</button>
          </div>
        ) : (
          <button type="button" className="btn btn-danger-quiet" onClick={() => setConfirmRemove(true)}><Trash2 size={14} />Remove service</button>
        )}
      </section>
    </div>
  );
}

export default function Inspector() {
  const svc = useStore((s) => s.stack.services.find((x) => x.id === s.selectedId));
  const tab = useStore((s) => s.tab);
  const setTab = useStore((s) => s.setTab);
  const select = useStore((s) => s.select);
  const container = useStore((s) => (svc ? s.matched[svc.id] : null));
  const [wide, setWide] = useState(false);
  if (!svc) return null;
  const tabs = tabsFor(svc);
  // A tab the selected service does not have falls back to the overview.
  const shown = tabs.some(([key]) => key === tab) ? tab : 'overview';

  return (
    <aside className={`inspector${wide ? ' is-wide' : ''}`} aria-label={`${svc.id} details`}>
      <header className="inspector-head">
        <span className="node-icon"><KindIcon kind={svc.kind} size={22} /></span>
        <div className="inspector-title">
          <h2>{svc.id}</h2>
          <span>{(KINDS[svc.kind] || KINDS.custom).label}</span>
        </div>
        <button type="button" className="icon-btn" title={wide ? 'Make the panel narrower' : 'Make the panel wider'} onClick={() => setWide((w) => !w)}>
          {wide ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>
        <button type="button" className="icon-btn" title="Close" onClick={() => select(null)}><X size={16} /></button>
      </header>
      <nav className="tabs" role="tablist">
        {tabs.map(([key, label]) => (
          <button type="button" key={key} role="tab" aria-selected={shown === key} className={shown === key ? 'is-on' : ''} onClick={() => setTab(key)}>
            {label}
            {key === 'variables' && svc.env.length ? <em>{svc.env.length}</em> : null}
          </button>
        ))}
      </nav>
      <ErrorBoundary area="This panel" compact resetKey={`${svc.id}:${shown}`}>
        {shown === 'simulator' ? <SimulatorPanel key={`${svc.id}:${container?.id || 'none'}`} svc={svc} container={container} /> : null}
        {shown === 'overview' ? <Overview svc={svc} /> : null}
        {shown === 'variables' ? <Variables svc={svc} /> : null}
        {shown === 'manage' ? <ManagePanel key={`${svc.id}:${container?.id || 'none'}`} svc={svc} container={container} /> : null}
        {shown === 'settings' ? <Settings svc={svc} /> : null}
        {shown === 'traffic' ? <TrafficPanel key={`${svc.id}:${container?.id || 'none'}`} svc={svc} container={container} /> : null}
        {shown === 'logs' ? <LogsPanel key={container?.id || 'none'} serviceId={svc.id} container={container} /> : null}
        {shown === 'terminal' ? (
          <Suspense fallback={<div className="pane"><p className="empty">Loading the terminal…</p></div>}>
            <TerminalPanel key={container?.id || 'none'} serviceId={svc.id} container={container} />
          </Suspense>
        ) : null}
      </ErrorBoundary>
    </aside>
  );
}
