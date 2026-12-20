import { useEffect, useMemo, useState } from 'react';
import { strToU8, zipSync } from 'fflate';
import { Check, CircleAlert, Copy, Download, Info, Package, TriangleAlert } from 'lucide-react';
import { buildCompose } from '../../shared/compose.js';
import { buildHandoff } from '../../shared/handoff.js';
import { api } from '../api.js';
import { useStore } from '../store.js';
import { copyText, download } from '../format.js';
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

export default function ExportDialog() {
  const stack = useStore((s) => s.stack);
  const closeDialog = useStore((s) => s.closeDialog);
  const select = useStore((s) => s.select);
  const [options, setOptions] = useState({ mode: 'production', externalizeSecrets: true, registryImages: true, logRotation: true, proxyOnly: true });
  const [file, setFile] = useState('compose');
  const [copied, setCopied] = useState(false);
  const production = options.mode === 'production';

  const built = useMemo(() => buildCompose(stack, options), [stack, options]);
  const notes = useMemo(() => buildHandoff(stack, options, built), [stack, options, built]);
  const files = [
    { key: 'compose', name: 'docker-compose.yml', text: built.yaml, kind: 'yaml' },
    ...(built.env ? [
      { key: 'example', name: '.env.example', text: built.envExample, kind: 'env' },
      { key: 'env', name: '.env', text: built.env, kind: 'env' },
    ] : []),
    ...built.extraFiles.map((f) => ({ key: f.name, name: f.name, text: f.text, kind: 'text', generated: true })),
    { key: 'notes', name: 'DEPLOY.md', text: notes, kind: 'text' },
  ];
  const hasRoutes = stack.services.some((s) => (s.routes || []).some((r) => r.host && r.service && r.port));

  // Ask Docker Compose itself whether it accepts the file, a moment after the last change.
  const [check, setCheck] = useState({ state: 'checking' });
  useEffect(() => {
    let stale = false;
    setCheck({ state: 'checking' });
    const timer = setTimeout(() => {
      api.validate(built.yaml, built.env)
        .then((r) => { if (!stale) setCheck(!r.available ? { state: 'unavailable' } : { state: r.ok ? 'ok' : 'bad', output: r.output }); })
        .catch(() => { if (!stale) setCheck({ state: 'unavailable' }); });
    }, 500);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [built.yaml, built.env]);

  const downloadBundle = () => {
    const entries = { 'docker-compose.yml': strToU8(built.yaml), 'DEPLOY.md': strToU8(notes) };
    if (built.envExample) entries['.env.example'] = strToU8(built.envExample);
    for (const f of built.extraFiles) entries[f.name] = strToU8(f.text);
    const folder = `${stack.name || 'stack'}-${options.mode}`;
    download(`${folder}.zip`, zipSync({ [folder]: entries }), 'application/zip');
  };
  const current = files.find((f) => f.key === file) || files[0];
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
    <Dialog title="Export docker-compose.yml" size="xl" onClose={closeDialog}>
      <div className="export">
        <div className="export-side">
          <div className="segmented" role="radiogroup" aria-label="Which file to generate">
            <button type="button" role="radio" aria-checked={production} className={production ? 'is-on' : ''} onClick={() => set({ mode: 'production' })}>For production</button>
            <button type="button" role="radio" aria-checked={!production} className={!production ? 'is-on' : ''} onClick={() => set({ mode: 'local', externalizeSecrets: false })}>For this machine</button>
          </div>
          <p className="muted export-lede">
            {production
              ? 'Local-only ports are left out, containers restart on their own, and services wait for their dependencies to be healthy.'
              : 'Everything exactly as it runs here: builds from source, every port published, values written inline.'}
          </p>

          <div className="options">
            <label className="check">
              <input type="checkbox" checked={options.externalizeSecrets} onChange={(e) => set({ externalizeSecrets: e.target.checked })} />
              <span>Keep secrets out of the file<small>Secret values move to .env; the compose file only names them.</small></span>
            </label>
            <label className={`check${production ? '' : ' is-disabled'}`}>
              <input type="checkbox" disabled={!production} checked={production && options.registryImages} onChange={(e) => set({ registryImages: e.target.checked })} />
              <span>Pull registry images instead of building<small>Uses each service's registry image, so production needs no source code.</small></span>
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
          <div className="file-bar">
            <div className="file-tabs" role="tablist">
              {files.map((f) => (
                <button type="button" key={f.key} role="tab" aria-selected={current.key === f.key} className={`mono${current.key === f.key ? ' is-on' : ''}`} onClick={() => setFile(f.key)}>{f.name}</button>
              ))}
            </div>
            <button type="button" className="btn" onClick={onCopy}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? 'Copied' : 'Copy'}</button>
            <button type="button" className="btn" onClick={() => download(current.name, current.text)}><Download size={14} />Download file</button>
            <button type="button" className="btn btn-primary" onClick={downloadBundle} title="A zip with docker-compose.yml, .env.example, DEPLOY.md and any generated files. The .env with real secrets is left out."><Package size={14} />Download handoff bundle</button>
          </div>
          {current.key === 'env' ? <p className="file-note">Contains the real secret values from this canvas. Send it to production through a private channel, never in the repository.</p> : null}
          {current.generated ? <p className="file-note">Written by Quay from the service's routes. Keep it next to docker-compose.yml; it is included in the handoff bundle.</p> : null}
          {current.key === 'notes' ? <p className="file-note">Step-by-step notes for whoever deploys this: what to prepare, how to start it, how to check it. Included in the handoff bundle.</p> : null}
          {current.key === 'example' ? <p className="file-note">Lists every secret the stack needs, with the values left blank. Safe to commit.</p> : null}
          <pre className="code" tabIndex={0}><code dangerouslySetInnerHTML={{ __html: html }} /></pre>
        </div>
      </div>
    </Dialog>
  );
}
