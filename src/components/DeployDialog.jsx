import { useEffect, useMemo, useRef, useState } from 'react';
import { Rocket } from 'lucide-react';
import { buildCompose } from '../../shared/compose.js';
import { findPortConflicts } from '../../shared/runtime.js';
import { api } from '../api.js';
import { useStore } from '../store.js';
import Dialog from './Dialog.jsx';

export default function DeployDialog({ services, mode = 'deploy', pull = false }) {
  const down = mode === 'down';
  const [options, setOptions] = useState({ pull: Boolean(pull), build: false, recreate: false });
  const [dropVolumes, setDropVolumes] = useState(false);
  const stack = useStore((s) => s.stack);
  const docker = useStore((s) => s.runtime.docker);
  const matched = useStore((s) => s.matched);
  const closeDialog = useStore((s) => s.closeDialog);
  const setStackField = useStore((s) => s.setStackField);
  const poll = useStore((s) => s.poll);
  const [phase, setPhase] = useState('ready'); // ready | running | done | failed
  const [output, setOutput] = useState('');
  const [error, setError] = useState('');
  const [dir, setDir] = useState(stack.projectDir || '');
  const pre = useRef(null);

  const targets = services?.length ? stack.services.filter((s) => services.includes(s.id)) : stack.services;
  const errors = useMemo(
    () => buildCompose(stack, { mode: 'local', externalizeSecrets: false }).issues.filter((i) => i.level === 'error'),
    [stack],
  );
  const needsFolder = targets.some((s) => s.source.type === 'build' || s.volumes.some((v) => v.type === 'bind' && !v.generated && /^\.{1,2}(\/|$)/.test(v.source || '')));
  const nameOk = /^[a-z0-9][a-z0-9_-]*$/.test(stack.name || '');
  const recreated = targets.filter((s) => matched[s.id]).length;
  const containers = useStore((s) => s.runtime.containers);
  const inDocker = useStore((s) => Boolean(s.runtime.host?.inDocker));
  const conflicts = useMemo(
    () => findPortConflicts(stack, containers, matched).filter((x) => targets.some((t) => t.id === x.service)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stack, containers, matched, services],
  );

  useEffect(() => {
    if (pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [output]);

  const run = async () => {
    setPhase('running');
    setOutput('');
    setError('');
    try {
      const onChunk = (chunk) => setOutput((o) => o + chunk);
      const code = down
        ? await api.down(stack.name, dropVolumes, onChunk)
        : await api.deploy({ ...stack, projectDir: dir.trim() }, services || null, options, onChunk);
      setPhase(code === 0 ? 'done' : 'failed');
    } catch (err) {
      setError(err.message);
      setPhase('failed');
    }
    poll();
  };

  const busy = phase === 'running';
  const builds = targets.some((s) => s.source.type === 'build');
  const ownContainers = stack.services.filter((s) => matched[s.id]?.project === stack.name).length;

  if (down) {
    return (
      <Dialog
        title="Remove the stack's containers"
        size="lg"
        onClose={() => !busy && closeDialog()}
        footer={(
          <>
            <span className="spacer" />
            <button type="button" className="btn" disabled={busy} onClick={closeDialog}>{phase === 'done' ? 'Close' : 'Cancel'}</button>
            {phase !== 'done' ? (
              <button type="button" className="btn btn-danger" disabled={busy || !docker.connected || !nameOk} onClick={run}>
                {busy ? 'Removing…' : dropVolumes ? 'Remove containers and data' : 'Remove containers'}
              </button>
            ) : null}
          </>
        )}
      >
        {phase === 'ready' ? (
          <div className="deploy-intro">
            <p>
              Runs <span className="mono">docker compose down</span> for the project <span className="mono">{stack.name || '(unnamed)'}</span>: its containers stop and are deleted, along with
              its network. The canvas stays as it is, so Deploy brings everything back.
            </p>
            {!ownContainers ? <p className="finding finding-warn">No container on the canvas belongs to the project {stack.name}. Containers imported from another project are not touched by this.</p> : null}
            <label className="check">
              <input type="checkbox" checked={dropVolumes} onChange={(e) => setDropVolumes(e.target.checked)} />
              <span>Also delete the data volumes<small>Databases and anything else stored in named volumes is erased. This cannot be undone.</small></span>
            </label>
            {!docker.connected ? <p className="finding finding-error">{docker.error || 'Docker is not running.'}</p> : null}
          </div>
        ) : (
          <>
            {error ? <p className="finding finding-error">{error}</p> : null}
            {phase === 'done' ? <p className="finding finding-ok">Removed. Deploy the stack to create the containers again.</p> : null}
            {phase === 'failed' && !error ? <p className="finding finding-error">Compose stopped with an error. The last lines below say why.</p> : null}
            <pre className="code deploy-output" ref={pre} tabIndex={0}>{output || 'Starting…'}</pre>
          </>
        )}
      </Dialog>
    );
  }

  return (
    <Dialog
      title={services?.length ? `Deploy ${services.join(', ')}` : 'Deploy the stack on this machine'}
      size="lg"
      onClose={() => !busy && closeDialog()}
      footer={(
        <>
          <span className="spacer" />
          <button type="button" className="btn" disabled={busy} onClick={closeDialog}>{phase === 'done' ? 'Close' : 'Cancel'}</button>
          {phase !== 'done' ? (
            <button type="button" className="btn btn-primary" disabled={busy || !docker.connected || errors.length > 0 || !nameOk} onClick={run}>
              <Rocket size={14} />{busy ? 'Deploying…' : phase === 'failed' ? 'Deploy again' : `Deploy ${targets.length} service${targets.length === 1 ? '' : 's'}`}
            </button>
          ) : null}
        </>
      )}
    >
      {phase === 'ready' ? (
        <div className="deploy-intro">
          <p>
            Runs <span className="mono">docker compose up -d</span> for {targets.length === stack.services.length ? 'every service' : targets.map((s) => s.id).join(', ')} in
            the project <span className="mono">{stack.name || '(unnamed)'}</span>. Images are pulled or built as needed.
          </p>
          {recreated ? <p className="finding finding-warn">{recreated} of these already {recreated === 1 ? 'has a container' : 'have containers'}. Compose recreates a container when its settings changed, which restarts it. Named volumes are kept.</p> : null}
          {conflicts.map((x, i) => (
            <p key={`p${i}`} className="finding finding-warn">
              <span className="mono">{x.service}</span> wants host port {x.port}, which <span className="mono">{x.container}</span> is using. Docker will refuse to start it. Stop that container or change the port first.
            </p>
          ))}
          {inDocker && needsFolder ? (
            <p className="finding finding-warn">
              Quay is running inside a container, so it only sees folders that are mounted into it. To build from source or mount relative folders, mount your project folder into the Quay container at the same path it has on the host.
            </p>
          ) : null}
          {!docker.connected ? <p className="finding finding-error">{docker.error || 'Docker is not running.'}</p> : null}
          {!nameOk ? <p className="finding finding-error">Give the stack a name made of lowercase letters, digits, dashes or underscores.</p> : null}
          {errors.map((e, i) => <p key={i} className="finding finding-error"><span className="mono">{e.service}</span> {e.message}</p>)}
          <div className="options">
            <label className="check">
              <input type="checkbox" checked={options.pull} onChange={(e) => setOptions((o) => ({ ...o, pull: e.target.checked }))} />
              <span>Pull newer images first<small>Checks the registry for a newer build of each image tag before starting.</small></span>
            </label>
            {builds ? (
              <label className="check">
                <input type="checkbox" checked={options.build} onChange={(e) => setOptions((o) => ({ ...o, build: e.target.checked }))} />
                <span>Rebuild from source<small>Builds the images again even if they already exist, to pick up code changes.</small></span>
              </label>
            ) : null}
            <label className="check">
              <input type="checkbox" checked={options.recreate} onChange={(e) => setOptions((o) => ({ ...o, recreate: e.target.checked }))} />
              <span>Recreate even if nothing changed<small>Replaces every container, which restarts them all.</small></span>
            </label>
          </div>
          <label className="field field-wide">
            <span className="field-label">Project folder</span>
            <input className="input mono" value={dir} onChange={(e) => setDir(e.target.value)} onBlur={() => setStackField('projectDir', dir.trim())} placeholder="/Users/you/projects/my-stack" spellCheck={false} />
            <span className="field-hint">
              {needsFolder
                ? 'Some services build from source or mount relative folders. Those paths are resolved from this folder, so point it at the folder that holds your code.'
                : 'Only needed when services build from source or mount relative folders.'}
            </span>
          </label>
        </div>
      ) : (
        <>
          {error ? <p className="finding finding-error">{error}</p> : null}
          {phase === 'done' ? <p className="finding finding-ok">Deployed. The canvas shows each service as it comes up.</p> : null}
          {phase === 'failed' && !error ? <p className="finding finding-error">Compose stopped with an error. The last lines below say why.</p> : null}
          <pre className="code deploy-output" ref={pre} tabIndex={0}>{output || 'Starting…'}</pre>
        </>
      )}
    </Dialog>
  );
}
