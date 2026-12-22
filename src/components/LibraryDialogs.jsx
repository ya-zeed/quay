import { useMemo, useRef, useState } from 'react';
import { BookmarkPlus, FileUp, Upload } from 'lucide-react';
import { useStore } from '../store.js';
import Dialog from './Dialog.jsx';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Saves a service of the open stack as one of the user's own templates. */
export function SaveTemplateDialog({ serviceId }) {
  const svc = useStore((s) => s.stack.services.find((x) => x.id === serviceId));
  const templates = useStore((s) => s.templates);
  const saveTemplate = useStore((s) => s.saveTemplate);
  const closeDialog = useStore((s) => s.closeDialog);
  const [name, setName] = useState(serviceId);
  const [hint, setHint] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const replaces = templates.find((t) => t.name.toLowerCase() === name.trim().toLowerCase());
  const secrets = svc ? svc.env.filter((e) => e.secret && e.value).length : 0;

  const save = async () => {
    setBusy(true);
    setError('');
    const failed = await saveTemplate(serviceId, name, hint);
    if (failed) { setError(failed); setBusy(false); } else closeDialog();
  };

  return (
    <Dialog
      title={`Save ${serviceId} as a template`}
      onClose={closeDialog}
      footer={(
        <>
          <span className="spacer" />
          <button type="button" className="btn" onClick={closeDialog}>Cancel</button>
          <button type="button" className="btn btn-primary" disabled={!name.trim() || busy || !svc} onClick={save}><BookmarkPlus size={15} />{busy ? 'Saving…' : replaces ? 'Replace the template' : 'Save the template'}</button>
        </>
      )}
    >
      <form className="stack-form" onSubmit={(e) => { e.preventDefault(); if (name.trim() && !busy && svc) save(); }}>
        <p className="muted">A template keeps this service exactly as it is set up now: image, variables, ports, volumes, health check and the rest. Add it to any stack from Add service, under My templates.</p>
        <label className="field">
          <span className="field-label">Name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} autoFocus spellCheck={false} autoComplete="off" />
          {replaces ? <span className="field-hint">A template with this name exists and will be replaced.</span> : null}
        </label>
        <label className="field">
          <span className="field-label">What it is for (optional)</span>
          <input className="input" value={hint} onChange={(e) => setHint(e.target.value)} maxLength={120} placeholder="for example: our API with tracing on" autoComplete="off" />
        </label>
        {secrets ? <p className="finding finding-warn">{plural(secrets, 'secret value')} of this service {secrets === 1 ? 'is' : 'are'} saved with the template, the same way the canvas keeps {secrets === 1 ? 'it' : 'them'}. Change {secrets === 1 ? 'it' : 'them'} after adding the template to another stack.</p> : null}
        {error ? <p className="finding finding-error">{error}</p> : null}
      </form>
    </Dialog>
  );
}

/** Puts stacks back from a backup file made by "Back up every stack". */
export function RestoreDialog() {
  const stacks = useStore((s) => s.stacks);
  const restoreBackup = useStore((s) => s.restoreBackup);
  const closeDialog = useStore((s) => s.closeDialog);
  const notify = useStore((s) => s.notify);
  const input = useRef(null);
  const [backup, setBackup] = useState(null);
  const [fileName, setFileName] = useState('');
  const [picked, setPicked] = useState(() => new Set());
  const [withTemplates, setWithTemplates] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const entries = useMemo(
    () => (backup?.stacks || []).filter((e) => e?.stack?.name && Array.isArray(e.stack.services)).map((e) => ({ name: e.stack.name, services: e.stack.services.length, replaces: stacks.some((s) => s.name === e.stack.name) })),
    [backup, stacks],
  );
  const templateCount = backup?.templates?.length || 0;

  const read = async (file) => {
    setError('');
    setBackup(null);
    if (!file) return;
    setFileName(file.name);
    try {
      const data = JSON.parse(await file.text());
      if (data?.kind !== 'quay-backup' || !Array.isArray(data.stacks)) throw new Error('not a backup');
      setBackup(data);
      // Stacks that are new here are ticked; one that would replace a canvas is left to the user.
      setPicked(new Set(data.stacks.filter((e) => e?.stack?.name && !stacks.some((s) => s.name === e.stack.name)).map((e) => e.stack.name)));
    } catch {
      setError('This file is not a Quay backup. Pick a file made with “Back up every stack”.');
    }
  };
  const toggle = (name) => setPicked((p) => { const next = new Set(p); if (next.has(name)) next.delete(name); else next.add(name); return next; });
  const replacing = entries.filter((e) => e.replaces && picked.has(e.name));

  const restore = async () => {
    setBusy(true);
    setError('');
    try {
      const done = await restoreBackup(backup, [...picked], withTemplates);
      const parts = [plural(done.stacks.length, 'stack')];
      if (done.templates) parts.push(plural(done.templates, 'template'));
      notify(`Restored ${parts.join(' and ')}. Containers were not touched: deploy a restored stack to run it.`, 'ok');
      closeDialog();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="Restore from a backup"
      onClose={closeDialog}
      footer={(
        <>
          <span className="spacer" />
          <button type="button" className="btn" onClick={closeDialog}>Cancel</button>
          <button type="button" className="btn btn-primary" disabled={!backup || busy || (!picked.size && !(withTemplates && templateCount))} onClick={restore}><Upload size={15} />{busy ? 'Restoring…' : picked.size ? `Restore ${plural(picked.size, 'stack')}` : 'Restore the templates'}</button>
        </>
      )}
    >
      <div className="stack-form">
        <p className="muted">Pick a file made with “Back up every stack”, on this machine or another one. Only the canvases come back: containers, images and the data in volumes are not part of a backup.</p>
        <input ref={input} type="file" accept="application/json,.json" hidden onChange={(e) => read(e.target.files?.[0])} />
        <div className="restore-file">
          <button type="button" className="btn" onClick={() => input.current?.click()}><FileUp size={15} />{backup ? 'Pick another file' : 'Pick the backup file'}</button>
          {fileName ? <span className="mono muted">{fileName}</span> : null}
        </div>
        {backup ? (
          <>
            {backup.madeAt ? <p className="field-hint">Made on {new Date(backup.madeAt).toLocaleString()}.</p> : null}
            {entries.length ? (
              <ul className="restore-list">
                {entries.map((e) => (
                  <li key={e.name}>
                    <label className="check">
                      <input type="checkbox" checked={picked.has(e.name)} onChange={() => toggle(e.name)} />
                      <span><span className="mono">{e.name}</span><small>{plural(e.services, 'service')}. {e.replaces ? 'Replaces the stack with this name here.' : 'New here.'}</small></span>
                    </label>
                  </li>
                ))}
              </ul>
            ) : <p className="empty">This backup holds no stacks.</p>}
            {templateCount ? (
              <label className="check"><input type="checkbox" checked={withTemplates} onChange={() => setWithTemplates((v) => !v)} /><span>Also restore {plural(templateCount, 'template')}<small>A template with the same name here is replaced.</small></span></label>
            ) : null}
            {replacing.length ? <p className="finding finding-warn">{replacing.map((e) => e.name).join(', ')}: the canvas here is overwritten with the one from the file, and this cannot be undone. Back up first if you may want it back.</p> : null}
          </>
        ) : null}
        {error ? <p className="finding finding-error">{error}</p> : null}
      </div>
    </Dialog>
  );
}
