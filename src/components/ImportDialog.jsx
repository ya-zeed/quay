import { useEffect, useMemo, useRef, useState } from 'react';
import { FileUp } from 'lucide-react';
import { autoLayout, parseCompose } from '../../shared/compose.js';
import { api } from '../api.js';
import { useStore } from '../store.js';
import Dialog from './Dialog.jsx';
import KindIcon from './KindIcon.jsx';

export default function ImportDialog({ initial = 'docker', add = false }) {
  const stack = useStore((s) => s.stack);
  const connected = useStore((s) => s.runtime.docker.connected);
  const dockerError = useStore((s) => s.runtime.docker.error);
  const closeDialog = useStore((s) => s.closeDialog);
  const replaceStack = useStore((s) => s.replaceStack);
  const mergeServices = useStore((s) => s.mergeServices);
  const notify = useStore((s) => s.notify);
  const [source, setSource] = useState(initial === 'docker' && !connected ? 'compose' : initial);
  const [found, setFound] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [picked, setPicked] = useState(new Set());
  const [text, setText] = useState('');
  const [parseError, setParseError] = useState('');
  const [replace, setReplace] = useState(!add);
  const [folder, setFolder] = useState('');
  const fileInput = useRef(null);

  useEffect(() => {
    if (source !== 'docker' || !connected || found) return;
    api.importDocker()
      .then(({ containers }) => {
        setFound(containers);
        // Preselect the compose project with the most containers.
        const byProject = new Map();
        containers.forEach((c) => byProject.set(c.project, (byProject.get(c.project) || 0) + 1));
        const top = [...byProject.entries()].filter(([p]) => p).sort((a, b) => b[1] - a[1])[0]?.[0];
        setPicked(new Set(containers.filter((c) => (top ? c.project === top : true)).map((c) => c.containerId)));
      })
      .catch((err) => setLoadError(err.message));
  }, [source, connected, found]);

  const groups = useMemo(() => {
    const map = new Map();
    (found || []).forEach((c) => {
      const key = c.project || '';
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(c);
    });
    return [...map.entries()].sort((a, b) => (a[0] === '' ? 1 : b[0] === '' ? -1 : a[0].localeCompare(b[0])));
  }, [found]);

  const toggle = (ids, on) => setPicked((prev) => {
    const next = new Set(prev);
    ids.forEach((id) => (on ? next.add(id) : next.delete(id)));
    return next;
  });

  const finish = (services, name, projectDir) => {
    if (replace) {
      replaceStack({ ...stack, name: name || stack.name, projectDir: projectDir || '', services, extraTop: {} });
      notify(`Canvas replaced with ${services.length} service${services.length === 1 ? '' : 's'}.`);
    } else {
      mergeServices(services);
      notify(`Added ${services.length} service${services.length === 1 ? '' : 's'} to the canvas.`);
    }
    closeDialog();
  };

  const importDocker = () => {
    const chosen = found.filter((c) => picked.has(c.containerId));
    const ids = new Set();
    const services = chosen.map((c) => {
      const svc = structuredClone(c.service);
      let id = svc.id;
      let n = 2;
      while (ids.has(id)) id = `${svc.id}-${n++}`;
      ids.add(id);
      return { ...svc, id };
    });
    services.forEach((s) => { s.dependsOn = s.dependsOn.filter((d) => ids.has(d.service)); });
    autoLayout(services);
    const projects = [...new Set(chosen.map((c) => c.project).filter(Boolean))];
    const single = projects.length === 1 ? chosen.find((c) => c.project === projects[0]) : null;
    finish(services, single?.project, single?.workingDir);
  };

  const importCompose = () => {
    try {
      const parsed = parseCompose(text);
      const dir = folder.trim().replace(/[\\/]+$/, '');
      if (replace) {
        replaceStack({ ...parsed, name: parsed.name || stack.name, projectDir: dir || parsed.projectDir || '' });
        notify(`Canvas replaced with ${parsed.services.length} services.`);
        closeDialog();
      } else {
        // The canvas keeps its own project folder, so files this compose file mounts by a
        // relative path are pinned to the folder the file came from.
        if (dir) {
          for (const svc of parsed.services) {
            for (const v of svc.volumes) {
              if (!v.raw && v.type === 'bind' && /^\.{1,2}(\/|$)/.test(v.source || '')) v.source = `${dir}/${v.source.replace(/^\.\//, '')}`;
            }
          }
        }
        // Networks and named volumes the file declares come along with its services.
        const top = parsed.extraTop || {};
        if (Object.keys(top).length) {
          const merged = { ...(stack.extraTop || {}) };
          for (const [key, value] of Object.entries(top)) merged[key] = value && typeof value === 'object' && !Array.isArray(value) ? { ...(merged[key] || {}), ...value } : value;
          useStore.getState().setStackField('extraTop', merged);
        }
        finish(parsed.services);
      }
    } catch (err) {
      setParseError(err.message);
    }
  };

  const readFile = (file) => {
    if (!file) return;
    file.text().then((t) => {
      setText(t);
      setParseError('');
    });
  };

  const canImport = source === 'docker' ? picked.size > 0 : text.trim().length > 0;

  return (
    <Dialog
      title="Import services"
      size="lg"
      onClose={closeDialog}
      footer={(
        <>
          <div className="segmented segmented-sm" role="radiogroup" aria-label="What to do with the current canvas">
            <button type="button" role="radio" aria-checked={replace} className={replace ? 'is-on' : ''} onClick={() => setReplace(true)}>Replace the canvas</button>
            <button type="button" role="radio" aria-checked={!replace} className={!replace ? 'is-on' : ''} onClick={() => setReplace(false)}>Add to the canvas</button>
          </div>
          <span className="spacer" />
          <button type="button" className="btn" onClick={closeDialog}>Cancel</button>
          <button type="button" className="btn btn-primary" disabled={!canImport} onClick={source === 'docker' ? importDocker : importCompose}>
            {source === 'docker' ? `Import ${picked.size || ''} container${picked.size === 1 ? '' : 's'}` : 'Import compose file'}
          </button>
        </>
      )}
    >
      <div className="segmented" role="radiogroup" aria-label="Import from">
        <button type="button" role="radio" aria-checked={source === 'docker'} className={source === 'docker' ? 'is-on' : ''} onClick={() => setSource('docker')}>Containers on this machine</button>
        <button type="button" role="radio" aria-checked={source === 'compose'} className={source === 'compose' ? 'is-on' : ''} onClick={() => setSource('compose')}>A docker-compose file</button>
      </div>

      {source === 'docker' ? (
        <div className="import-list">
          {!connected ? <p className="empty">{dockerError || 'Docker is not running.'}</p> : null}
          {connected && loadError ? <p className="empty">{loadError}</p> : null}
          {connected && !found && !loadError ? <p className="empty">Reading containers…</p> : null}
          {found && !found.length ? <p className="empty">Docker is running but has no containers. Import a compose file instead, or deploy the canvas.</p> : null}
          {groups.map(([project, items]) => {
            const ids = items.map((c) => c.containerId);
            const all = ids.every((id) => picked.has(id));
            return (
              <section key={project || 'none'} className="import-group">
                <label className="check import-group-head">
                  <input type="checkbox" checked={all} onChange={(e) => toggle(ids, e.target.checked)} />
                  <strong>{project || 'Started without compose'}</strong>
                  <span className="muted">{items.length} container{items.length === 1 ? '' : 's'}</span>
                </label>
                {items.map((c) => (
                  <label key={c.containerId} className="check import-item">
                    <input type="checkbox" checked={picked.has(c.containerId)} onChange={(e) => toggle([c.containerId], e.target.checked)} />
                    <KindIcon kind={c.service.kind} size={16} />
                    <span className="mono">{c.service.id}</span>
                    <span className="mono muted import-image">{c.service.source.image}</span>
                    <span className={`tag tag-${c.state === 'running' ? 'ok' : 'off'}`}>{c.state}</span>
                  </label>
                ))}
              </section>
            );
          })}
          {found?.length ? <p className="field-hint">Images, variables, ports, storage, health checks and dependencies are read from each container. Check the result before exporting: values come out exactly as the container has them.</p> : null}
        </div>
      ) : (
        <div
          className="import-compose"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); readFile(e.dataTransfer.files[0]); }}
        >
          <textarea
            className={`input mono${parseError ? ' has-error' : ''}`}
            rows={16}
            value={text}
            onChange={(e) => { setText(e.target.value); setParseError(''); }}
            placeholder={'Paste a docker-compose.yml here, or drop the file.\n\nservices:\n  api:\n    build: ./api\n    ports:\n      - "3000:3000"'}
            spellCheck={false}
          />
          {parseError ? <p className="field-error">{parseError}</p> : null}
          <label className="field">
            <span className="field-label">Folder this file is in (optional)</span>
            <input className="input mono" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="/home/you/signoz/pours/deployment" spellCheck={false} autoComplete="off" />
            <span className="field-hint">Needed when the file mounts configuration files by a relative path such as ./config.yaml, so Quay can find them when it deploys.</span>
          </label>
          <input ref={fileInput} type="file" accept=".yml,.yaml,text/yaml,text/plain" hidden onChange={(e) => readFile(e.target.files[0])} />
          <button type="button" className="btn" onClick={() => fileInput.current?.click()}><FileUp size={14} />Choose a file</button>
        </div>
      )}
    </Dialog>
  );
}
