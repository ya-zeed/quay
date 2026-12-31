import { useEffect, useMemo, useRef, useState } from 'react';
import { strToU8, zipSync } from 'fflate';
import { ArrowLeft, Check, CircleAlert, Copy, Download, FileTerminal, HardDriveDownload, Info, Package, Pencil, RotateCcw, TriangleAlert } from 'lucide-react';
import { buildCompose } from '../../shared/compose.js';
import { buildHandoff } from '../../shared/handoff.js';
import { clearProductionEnv, editRootEnv, editServiceEnv } from '../../shared/envedit.js';
import { productionEnv } from '../../shared/prodenv.js';
import { withoutSimulators } from '../../shared/simulators.js';
import { buildScript } from '../../shared/script.js';
import { TAG_HINT, TAG_OK, buildRelease, defaultTag, releaseImage, stackFiles } from '../../shared/release.js';
import { api } from '../api.js';
import { useStore } from '../store.js';
import { bytes, copyText, download } from '../format.js';
import Dialog from './Dialog.jsx';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function highlight(text, kind) {
  return text
    .split('\n')
    .map((line) => {
      const safe = esc(line);
      if (/^\s*#/.test(line)) return `<span class="y-c">${safe}</span>`;
      const vars = (s) => s.replace(/\$\{[A-Za-z0-9_]+\}/g, (m) => `<span class="y-v">${m}</span>`);
      if (kind === 'env') {
        const i = safe.indexOf('=');
        return i > 0 ? `<span class="y-k">${safe.slice(0, i)}</span>=${vars(safe.slice(i + 1))}` : safe;
      }
      const m = safe.match(/^(\s*(?:- )?)([^\s:#][^:]*)(:)(\s.*|$)/);
      if (m && !/^\s*- ["']/.test(line)) return `${m[1]}<span class="y-k">${m[2]}</span>${m[3]}${vars(m[4])}`;
      return vars(safe);
    })
    .join('\n');
}

const ICON = { error: CircleAlert, warn: TriangleAlert, info: Info };

/** Building a release: the tag, what goes in, the progress, then the download. */
function ReleasePanel({ stack, options, onBack }) {
  const matched = useStore((s) => s.matched);
  const connected = useStore((s) => s.runtime.docker.connected);
  const [tag, setTag] = useState(defaultTag());
  const [includeSecrets, setIncludeSecrets] = useState(true);
  const [phase, setPhase] = useState('ready'); // ready | building | done | failed
  const [output, setOutput] = useState('');
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const pre = useRef(null);
  const tagOk = TAG_OK.test(tag);
  const nameOk = /^[a-z0-9][a-z0-9_-]*$/.test(stack.name || '');
  const shared = { logRotation: options.logRotation, proxyOnly: options.proxyOnly };
  const draft = useMemo(() => buildRelease(stack, { tag: tagOk ? tag : 'tag', includeSecrets, options: shared }), [stack, tag, tagOk, includeSecrets, options.logRotation, options.proxyOnly]);
  const errors = draft.built.issues.filter((i) => i.level === 'error');
  const rows = withoutSimulators(stack).services.map((svc) => {
    const built = svc.source?.type === 'build';
    const c = matched[svc.id];
    return {
      id: svc.id,
      image: releaseImage(stack, svc.id, tagOk ? tag : 'tag'),
      from: c ? 'the image its container runs now' : built ? 'not built on this machine yet' : `${svc.source?.image || 'no image set'}, pulled if it is not here`,
      blocked: !c && built,
    };
  });
  const blocked = rows.filter((r) => r.blocked);
  const secretCount = draft.built.envFiles.reduce((n, f) => n + f.secrets, 0) + (draft.built.secrets?.length || 0);

  useEffect(() => {
    if (pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [output]);

  const build = async () => {
    setPhase('building');
    setOutput('');
    setError('');
    setResult(null);
    try {
      const made = await api.release({ stack, tag, includeSecrets, options: shared }, (text) => setOutput((o) => o + text.replace(/\[(release|failed|exit)[^\n]*\]\s*$/, '')));
      if (made) {
        setResult(made);
        setPhase('done');
      } else setPhase('failed');
    } catch (err) {
      setError(err.message);
      setPhase('failed');
    }
  };

  return (
    <div className="release">
      <div className="release-head">
        <button type="button" className="btn" onClick={onBack} disabled={phase === 'building'}><ArrowLeft size={14} />Back to the files</button>
        <h3>Release for a server without internet</h3>
      </div>
      <p className="muted">
        One <span className="mono">.tar</span> file for the USB drive: every image saved under your tag, the compose file, an env file per service,
        the generated configuration and <span className="mono">install.sh</span>. On the server it is unpacked and started with one command.
      </p>

      {phase === 'ready' || phase === 'failed' ? (
        <>
          <div className="release-form">
            <label className="field">
              <span className="field-label">Tag for this release</span>
              <input className={`input mono${tagOk ? '' : ' has-error'}`} value={tag} onChange={(e) => setTag(e.target.value.trim())} spellCheck={false} autoComplete="off" aria-invalid={!tagOk} />
              <span className="field-hint">{tagOk ? 'Every image is saved under this tag. A version such as 1.4.0 or a date both work.' : TAG_HINT}</span>
            </label>
            <label className="check">
              <input type="checkbox" checked={includeSecrets} onChange={(e) => setIncludeSecrets(e.target.checked)} />
              <span>
                Include the real passwords and keys
                <small>
                  {includeSecrets
                    ? `The release installs with no editing. The drive then carries ${secretCount} secret value${secretCount === 1 ? '' : 's'} in plain text, so hand it over in person.`
                    : `${secretCount} secret value${secretCount === 1 ? ' is' : 's are'} written as __FILL_IN__. The install script stops until they are filled in on the server.`}
                </small>
              </span>
            </label>
          </div>

          <table className="release-table">
            <thead><tr><th>Service</th><th>Saved as</th><th>Taken from</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className={r.blocked ? 'is-blocked' : ''}>
                  <td className="mono">{r.id}</td>
                  <td className="mono">{r.image}</td>
                  <td>{r.from}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {draft.built.once.length ? (
            <p className="field-hint">
              Runs once on the server, by itself: {draft.built.once.map((o) => `${o.task} (${o.when === 'after' ? 'after' : 'before'} ${o.service})`).join(', ')}.
            </p>
          ) : null}

          {!connected ? <p className="finding finding-error">Docker is not running, so the images cannot be saved.</p> : null}
          {!nameOk ? <p className="finding finding-error">Give the stack a name made of lowercase letters, digits, dashes or underscores. It becomes part of every image name.</p> : null}
          {blocked.length ? (
            <p className="finding finding-error">
              {blocked.map((r) => r.id).join(', ')} {blocked.length === 1 ? 'is' : 'are'} built from source and {blocked.length === 1 ? 'has' : 'have'} no container here. Deploy {blocked.length === 1 ? 'it' : 'them'} once, so there is a tested image to ship.
            </p>
          ) : null}
          {errors.map((e, i) => <p key={i} className="finding finding-error"><span className="mono">{e.service}</span> {e.message}</p>)}
          {error ? <p className="finding finding-error">{error}</p> : null}
          {phase === 'failed' && !error ? <p className="finding finding-error">The release was not built. The last lines below say why.</p> : null}
          {phase === 'failed' && output ? <pre className="code release-output" ref={pre} tabIndex={0}>{output}</pre> : null}

          <div className="btn-row release-go">
            <button type="button" className="btn btn-primary" disabled={!connected || !tagOk || !nameOk || blocked.length > 0 || errors.length > 0} onClick={build}>
              <HardDriveDownload size={15} />{phase === 'failed' ? 'Build the release again' : 'Build the release'}
            </button>
            <span className="muted">Saving the images takes a few minutes for a large stack.</span>
          </div>
        </>
      ) : null}

      {phase === 'building' ? (
        <>
          <p className="finding finding-info">Building {stack.name}-{tag}. Keep this window open.</p>
          <pre className="code release-output" ref={pre} tabIndex={0}>{output || 'Starting…'}</pre>
        </>
      ) : null}

      {phase === 'done' && result ? (
        <>
          <p className="finding finding-ok">The release is built: {result.images.length} image{result.images.length === 1 ? '' : 's'} saved under the tag {tag}.</p>
          <div className="release-download">
            <a className="btn btn-primary" href={`/api/release/${result.id}`} download={result.file}><Download size={15} />Download {result.file} ({bytes(result.bytes)})</a>
            <button type="button" className="btn" onClick={() => setPhase('ready')}>Build another</button>
          </div>
          <div className="release-steps">
            <h4>For the IS team</h4>
            <ol>
              <li>Copy <span className="mono">{result.file}</span> to the USB drive, then onto the server.</li>
              <li>Unpack it and start the stack:
                <pre className="code release-cmd">{`tar -xf ${result.file}\ncd ${result.file.replace(/\.tar$/, '')}\nsh install.sh`}</pre>
              </li>
              <li><span className="mono">DEPLOY.md</span> in the folder lists the ports, the data to back up and how to update.</li>
            </ol>
            <p className="field-hint">Quay keeps the file for two hours, or until another release is built. The server needs Docker with the compose plugin and the same processor type as this machine.</p>
          </div>
          <details className="release-log">
            <summary>What was done</summary>
            <pre className="code release-output" tabIndex={0}>{output}</pre>
          </details>
        </>
      ) : null}
    </div>
  );
}

/** One script that does everything on a server which can pull the images. */
function ScriptPanel({ stack, options, onBack }) {
  const notify = useStore((s) => s.notify);
  const [includeSecrets, setIncludeSecrets] = useState(true);
  const { name, text, built } = useMemo(() => buildScript(stack, options, { includeSecrets }), [stack, options, includeSecrets]);
  const errors = built.issues.filter((i) => i.level === 'error');
  const secrets = built.envFiles.reduce((n, f) => n + f.secrets, 0) + (built.secrets?.length || 0);
  const command = `sh ${name}`;
  return (
    <div className="release">
      <div className="release-head">
        <button type="button" className="btn" onClick={onBack}><ArrowLeft size={14} />Back to the files</button>
        <h3>One script that runs everything</h3>
      </div>
      <p className="muted">
        It holds the compose file, the env files and the configuration. On the server it writes them, pulls the images, starts the stack{built.once.length ? ', runs the run-once steps' : ''}, waits
        until everything is up, and says what went wrong if something is not. Run it again to update.
      </p>
      <label className="check">
        <input type="checkbox" checked={includeSecrets} onChange={(e) => setIncludeSecrets(e.target.checked)} />
        <span>
          Include the real passwords and keys
          <small>
            {includeSecrets
              ? `It runs with no editing. The script then holds ${secrets} secret value${secrets === 1 ? '' : 's'} in plain text: keep it out of Git and chats.`
              : 'The first run stops and names the files to fill in. The next runs keep what was filled in.'}
          </small>
        </span>
      </label>
      {built.once.length ? <p className="field-hint">Runs once on the server, by itself: {built.once.map((o) => `${o.task} (${o.when === 'after' ? 'after' : 'before'} ${o.service})`).join(', ')}.</p> : null}
      {errors.map((e, i) => <p key={i} className="finding finding-error"><span className="mono">{e.service}</span> {e.message}</p>)}
      <div className="release-download">
        <button type="button" className="btn btn-primary" disabled={errors.length > 0} onClick={() => download(name, text, 'text/x-shellscript')}><Download size={15} />Download {name}</button>
      </div>
      <div className="release-steps">
        <h4>On the server</h4>
        <ol>
          <li>Copy <span className="mono">{name}</span> to it.</li>
          <li>Run it:
            <pre className="code release-cmd">{command}</pre>
            <button type="button" className="btn btn-small" onClick={async () => { if (await copyText(command)) notify('Copied the command.'); }}><Copy size={13} />Copy the command</button>
          </li>
        </ol>
        <p className="field-hint">The server needs Docker with the compose plugin, and a login to the registry when your images are private (<span className="mono">docker login</span>).</p>
      </div>
      <details className="release-log">
        <summary>Read the script</summary>
        <pre className="code release-output" tabIndex={0}>{text}</pre>
      </details>
    </div>
  );
}

export default function ExportDialog() {
  const stack = useStore((s) => s.stack);
  const closeDialog = useStore((s) => s.closeDialog);
  const select = useStore((s) => s.select);
  const setStackField = useStore((s) => s.setStackField);
  const [options, setOptions] = useState({ mode: 'production', externalizeSecrets: true, registryImages: true, logRotation: true, proxyOnly: true, envFiles: true });
  const [file, setFile] = useState('compose');
  const [view, setView] = useState('files'); // files | release | script
  const [copied, setCopied] = useState(false);
  const [draft, setDraft] = useState(null); // the text being edited, or null
  const [editErrors, setEditErrors] = useState([]);
  const production = options.mode === 'production';

  // Written for people in both modes. What Quay itself deploys is built apart from this.
  const built = useMemo(() => buildCompose(stack, { ...options, clean: true }), [stack, options]);
  const plain = useMemo(() => stackFiles(production ? withoutSimulators(stack) : stack, built, true), [stack, built, production]);
  const blank = useMemo(() => stackFiles(production ? withoutSimulators(stack) : stack, built, false), [stack, built, production]);
  const notes = useMemo(() => buildHandoff(stack, options, built, { files: blank }), [stack, options, built, blank]);
  const groups = [
    {
      label: 'Stack',
      files: [
        { key: 'compose', name: 'docker-compose.yml', text: built.yaml, kind: 'yaml' },
        ...(built.env ? [
          { key: 'env', name: '.env', text: built.env, kind: 'env', edit: production ? { root: true } : null, note: 'Passwords the compose file itself reads. The zip carries it with the values blanked.' },
        ] : []),
        { key: 'start', name: 'start.sh', text: plain.find((f) => f.name === 'start.sh').text, kind: 'text', note: 'The one command that starts or updates the stack. It checks the server, runs what has to happen once, and waits until everything is up.' },
      ],
    },
    {
      label: 'Variables, one file per service',
      files: built.envFiles.map((f) => ({
        key: f.name,
        name: f.name,
        text: f.text,
        kind: 'env',
        edit: production ? { service: f.service } : null,
        changed: Object.keys(productionEnv(stack, f.service)),
        note: f.secrets
          ? `Read by ${f.service} when it starts. Holds ${f.secrets} secret value${f.secrets === 1 ? '' : 's'}: the zip bundle carries this file with them blanked, the USB release can carry it as shown.`
          : `Read by ${f.service} when it starts. It holds no secret values.`,
      })),
    },
    {
      label: 'First-time setup',
      files: plain.filter((f) => f.name.startsWith('setup/')).map((f) => ({ key: f.name, name: f.name, text: f.text, kind: 'text', note: `Run once on each server by start.sh, inside a container of ${f.service}. Change it under Run once in the settings of ${f.service}.` })),
    },
    {
      label: 'Configuration',
      files: built.extraFiles.map((f) => ({ key: f.name, name: f.name, text: f.text, kind: 'text', note: `Written by Quay for ${f.service}. Keep it in the same folder.` })),
    },
    {
      label: 'Notes',
      files: [{ key: 'notes', name: 'DEPLOY.md', text: notes, kind: 'text', note: 'One page for whoever runs it: the services and ports, what to prepare, and the everyday commands.' }],
    },
  ].filter((g) => g.files.length);
  const files = groups.flatMap((g) => g.files);
  const hasRoutes = stack.services.some((s) => (s.routes || []).some((r) => r.host && r.service && r.port));

  // Ask Docker Compose itself whether it accepts the file, a moment after the last change.
  const [check, setCheck] = useState({ state: 'checking' });
  useEffect(() => {
    let stale = false;
    setCheck({ state: 'checking' });
    const timer = setTimeout(() => {
      api.validate(built.yaml, built.env, built.envFiles.map((f) => ({ name: f.name, text: f.text })))
        .then((r) => { if (!stale) setCheck(!r.available ? { state: 'unavailable' } : { state: r.ok ? 'ok' : 'bad', output: r.output }); })
        .catch(() => { if (!stale) setCheck({ state: 'unavailable' }); });
    }, 500);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [built.yaml, built.env, built.envFiles]);

  const downloadBundle = () => {
    const entries = {};
    // Scripts keep their right to run; 3 says the archive was made on Unix, where that means something.
    for (const f of [...blank, { name: 'DEPLOY.md', text: notes, mode: 0o644 }]) entries[f.name] = [strToU8(f.text), { os: 3, attrs: (0o100000 | f.mode) << 16 }];
    const folder = `${stack.name || 'stack'}-${options.mode}`;
    download(`${folder}.zip`, zipSync(Object.fromEntries(Object.entries(entries).map(([n, v]) => [`${folder}/${n}`, v]))), 'application/zip');
  };
  const current = files.find((f) => f.key === file) || files[0];
  const editing = draft !== null && Boolean(current.edit);
  const stopEditing = () => { setDraft(null); setEditErrors([]); };
  const saveEdit = () => {
    const result = current.edit.root ? editRootEnv(stack, draft, options) : editServiceEnv(stack, current.edit.service, draft, options);
    if (result.errors) { setEditErrors(result.errors); return; }
    setStackField('production', result.production);
    stopEditing();
  };
  const html = useMemo(() => (current.kind === 'text' ? esc(current.text) : highlight(current.text, current.kind)), [current.text, current.kind]);
  const counts = { error: 0, warn: 0, info: 0 };
  built.issues.forEach((i) => { counts[i.level] += 1; });
  const set = (patch) => setOptions((o) => ({ ...o, ...patch }));

  const onCopy = async () => {
    if (await copyText(current.text)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <Dialog title="Export and release" size="xl" onClose={closeDialog}>
      <div className="export">
        <div className="export-side">
          <div className="segmented" role="radiogroup" aria-label="Which file to generate">
            <button type="button" role="radio" aria-checked={production} className={production ? 'is-on' : ''} onClick={() => set({ mode: 'production', envFiles: true })}>For production</button>
            <button type="button" role="radio" aria-checked={!production} className={!production ? 'is-on' : ''} onClick={() => { set({ mode: 'local', externalizeSecrets: false, envFiles: false }); setView('files'); }}>For this machine</button>
          </div>
          <p className="muted export-lede">
            {production
              ? 'Local-only ports are left out, containers restart on their own, and services wait for their dependencies to be healthy.'
              : 'Everything exactly as it runs here: builds from source, every port published, values written inline.'}
          </p>

          <div className="options">
            <label className="check">
              <input type="checkbox" checked={options.envFiles} onChange={(e) => set({ envFiles: e.target.checked })} />
              <span>One env file per service<small>Each service reads its variables from env/&lt;service&gt;.env. The compose file holds no values.</small></span>
            </label>
            <label className="check">
              <input type="checkbox" checked={options.externalizeSecrets} onChange={(e) => set({ externalizeSecrets: e.target.checked })} />
              <span>Keep secrets out of the compose file<small>{options.envFiles ? 'A secret used in a start command or health check is read from .env, never written in the file.' : 'Secret values move to .env; the compose file only names them.'}</small></span>
            </label>
            <label className={`check${production ? '' : ' is-disabled'}`}>
              <input type="checkbox" disabled={!production} checked={production && options.registryImages} onChange={(e) => set({ registryImages: e.target.checked })} />
              <span>Pull registry images instead of building<small>Uses each service's registry image, so production needs no source code. A USB release ships the images instead.</small></span>
            </label>
            <label className={`check${production ? '' : ' is-disabled'}`}>
              <input type="checkbox" disabled={!production} checked={production && options.logRotation} onChange={(e) => set({ logRotation: e.target.checked })} />
              <span>Cap log size<small>Keeps three 10 MB log files per container so the disk does not fill up.</small></span>
            </label>
            {hasRoutes ? (
              <label className={`check${production ? '' : ' is-disabled'}`}>
                <input type="checkbox" disabled={!production} checked={production && options.proxyOnly} onChange={(e) => set({ proxyOnly: e.target.checked })} />
                <span>Reach web services only through the HTTPS proxy<small>Services with a route stop publishing their own port, so everything goes through ports 80 and 443.</small></span>
              </label>
            ) : null}
          </div>

          <h3>
            Checks
            <span className="counts">
              {counts.error ? <b className="c-error">{counts.error} to fix</b> : null}
              {counts.warn ? <b className="c-warn">{counts.warn} to review</b> : null}
              {!counts.error && !counts.warn ? <b className="c-ok">nothing to fix</b> : null}
            </span>
          </h3>
          <ul className="issues">
            <li className={`issue issue-${check.state === 'ok' ? 'ok' : check.state === 'bad' ? 'error' : 'info'}`}>
              {check.state === 'ok' ? <Check size={15} /> : check.state === 'bad' ? <CircleAlert size={15} /> : <Info size={15} />}
              <div>
                <span>
                  {check.state === 'checking' ? 'Asking Docker Compose to read the file…' : null}
                  {check.state === 'ok' ? 'Docker Compose reads this file without errors.' : null}
                  {check.state === 'bad' ? 'Docker Compose rejects this file:' : null}
                  {check.state === 'unavailable' ? 'Could not run docker compose on this machine, so the file was not checked by Docker.' : null}
                </span>
                {check.output ? <pre className="check-output">{check.output}</pre> : null}
              </div>
            </li>
            {built.issues.map((issue, i) => {
              const Icon = ICON[issue.level];
              return (
                <li key={i} className={`issue issue-${issue.level}`}>
                  <Icon size={15} />
                  <div>
                    <button type="button" className="issue-svc mono" onClick={() => { select(issue.service, 'settings'); closeDialog(); }}>{issue.service}</button>
                    <span>{issue.message}</span>
                  </div>
                </li>
              );
            })}
            {!built.issues.length ? <li className="issue issue-ok"><Check size={15} /><div><span>Nothing else to fix.</span></div></li> : null}
          </ul>
        </div>

        <div className="export-main">
          {view === 'release' ? (
            <ReleasePanel stack={stack} options={options} onBack={() => setView('files')} />
          ) : view === 'script' ? (
            <ScriptPanel stack={stack} options={options} onBack={() => setView('files')} />
          ) : (
            <>
              <div className="export-view">
                <nav className="file-list" aria-label="Files in the export">
                  {groups.map((g) => (
                    <div key={g.label} className="file-group">
                      <span className="file-group-label">{g.label}</span>
                      {g.files.map((f) => (
                        <button type="button" key={f.key} aria-current={current.key === f.key ? 'true' : undefined} className={`mono${current.key === f.key ? ' is-on' : ''}`} onClick={() => { setFile(f.key); stopEditing(); }} title={f.changed?.length ? `${f.name}: edited for production` : f.name}>
                          <span>{f.name}</span>
                          {f.changed?.length ? <i className="file-edited" aria-label="edited for production" /> : null}
                        </button>
                      ))}
                    </div>
                  ))}
                </nav>
                <div className="file-pane">
                  <div className="file-pane-head">
                    <span className="mono file-pane-name">{current.name}</span>
                    {editing ? (
                      <>
                        <button type="button" className="btn btn-small" onClick={stopEditing}>Cancel</button>
                        <button type="button" className="btn btn-small btn-primary" onClick={saveEdit}><Check size={14} />Save</button>
                      </>
                    ) : (
                      <>
                        {current.edit ? <button type="button" className="btn btn-small" onClick={() => { setDraft(current.text); setEditErrors([]); }}><Pencil size={14} />Edit</button> : null}
                        <button type="button" className="btn btn-small" onClick={onCopy}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? 'Copied' : 'Copy'}</button>
                        <button type="button" className="btn btn-small" onClick={() => download(current.name.split('/').pop(), current.text)}><Download size={14} />Download</button>
                      </>
                    )}
                  </div>
                  {editing ? (
                    <p className="file-note">
                      One <span className="mono">NAME=value</span> per line. What you change here is used for production only: the downloads, the zip and the USB release.
                      The canvas and this machine keep their own values.{current.edit.service ? ' A service that refers to a value you change gets the new one too.' : ''}
                    </p>
                  ) : current.changed?.length ? (
                    <p className="file-note file-note-edited">
                      <span>
                        Edited for production: <span className="mono">{current.changed.join(', ')}</span>. The canvas and this machine keep their own values.
                      </span>
                      <button type="button" className="btn btn-small" onClick={() => setStackField('production', clearProductionEnv(stack, current.edit.service))}><RotateCcw size={13} />Use the canvas values</button>
                    </p>
                  ) : current.note ? <p className="file-note">{current.note}</p> : null}
                  {editErrors.map((e, i) => <p key={i} className="finding finding-error">{e.message}</p>)}
                  {editing ? (
                    <textarea className="code file-editor" value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} autoCapitalize="off" autoCorrect="off" aria-label={`Contents of ${current.name}`} autoFocus />
                  ) : (
                    <pre className="code" tabIndex={0}><code dangerouslySetInnerHTML={{ __html: html }} /></pre>
                  )}
                </div>
              </div>
              <div className="export-actions">
                <div className="export-action">
                  <button type="button" className="btn btn-primary" disabled={!production} onClick={() => setView('script')}><FileTerminal size={15} />One script (.sh)…</button>
                  <span className="muted">Runs everything with one command. For a server that can pull images.</span>
                </div>
                <div className="export-action">
                  <button type="button" className="btn" onClick={downloadBundle}><Package size={15} />Download the files (.zip)</button>
                  <span className="muted">The same files, to start by hand. Secret values are blanked.</span>
                </div>
                <div className="export-action">
                  <button type="button" className="btn" disabled={!production} onClick={() => setView('release')}><HardDriveDownload size={15} />Build a USB release…</button>
                  <span className="muted">Everything in one file, images included. For a server without internet.</span>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}
