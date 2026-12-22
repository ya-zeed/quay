import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronsUpDown, Copy, Plus, Trash2, Download, Upload } from 'lucide-react';
import { useStore } from '../store.js';
import { useOutsideClose } from '../useOutsideClose.js';
import Dialog from './Dialog.jsx';

const NAME_OK = /^[a-z0-9][a-z0-9_-]*$/;
const cleanName = (raw) => raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+/, '');

/** How many containers each Compose project has, and how many of them run. */
function useProjectCounts() {
  const containers = useStore((s) => s.runtime.containers);
  return useMemo(() => {
    const counts = {};
    for (const c of containers) {
      if (!c.project) continue;
      const entry = (counts[c.project] = counts[c.project] || { all: 0, running: 0 });
      entry.all += 1;
      if (c.state === 'running') entry.running += 1;
    }
    return counts;
  }, [containers]);
}

/** The stack's name in the top bar: rename it in place, or open the list to switch. */
export default function StackSwitcher() {
  const name = useStore((s) => s.stack.name);
  const stackId = useStore((s) => s.stackId);
  const stacks = useStore((s) => s.stacks);
  const serviceCount = useStore((s) => s.stack.services.length);
  const setStackField = useStore((s) => s.setStackField);
  const switchStack = useStore((s) => s.switchStack);
  const openDialog = useStore((s) => s.openDialog);
  const notify = useStore((s) => s.notify);
  const counts = useProjectCounts();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(name);
  useEffect(() => setDraft(name), [name]);
  const ref = useOutsideClose(open, () => setOpen(false));
  const saved = stacks.some((s) => s.id === stackId);
  // The open stack is listed from what is on screen, so a rename or a first save shows at once.
  const rows = [...stacks.filter((s) => s.id !== stackId), { id: stackId, name, services: serviceCount }].sort((a, b) => a.name.localeCompare(b.name));

  const commitName = () => {
    const clean = cleanName(draft);
    if (!clean || clean === name) { setDraft(name); return; }
    if (stacks.some((s) => s.id !== stackId && s.name === clean)) {
      notify(`Another stack is already called ${clean}.`, 'bad');
      setDraft(name);
      return;
    }
    setDraft(clean);
    setStackField('name', clean);
  };
  const run = (fn) => { setOpen(false); fn(); };

  return (
    <div className="stack-switch menu-wrap" ref={ref}>
      <label className="stack-name">
        <span className="sr-only">Stack name</span>
        <input value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commitName} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} spellCheck={false} size={Math.max(8, draft.length + 1)} title="Rename this stack" />
      </label>
      <button type="button" className="btn btn-icon btn-quiet" aria-haspopup="menu" aria-expanded={open} aria-label="Switch stack" title="Switch stack, or make a new one" onClick={() => setOpen((o) => !o)}>
        <ChevronsUpDown size={15} />
      </button>
      {open ? (
        <div className="menu stack-menu" role="menu">
          <span className="menu-label">Stacks</span>
          {rows.map((s) => {
            const c = counts[s.name];
            const state = !c ? 'not deployed' : c.running === c.all ? `${c.running} running` : `${c.running} of ${c.all} running`;
            return (
              <button type="button" role="menuitemradio" aria-checked={s.id === stackId} key={s.id} className={`stack-row ${c ? (c.running === c.all ? 'tone-ok' : c.running ? 'tone-wait' : 'tone-off') : 'tone-off'}`} onClick={() => run(() => switchStack(s.id))}>
                <i className="lamp" />
                <span className="mono">{s.name || '(unnamed)'}</span>
                <small>{s.services} service{s.services === 1 ? '' : 's'}, {state}</small>
                {s.id === stackId ? <Check size={15} /> : <i className="stack-row-gap" />}
              </button>
            );
          })}
          <hr />
          <button type="button" role="menuitem" onClick={() => run(() => openDialog({ type: 'stack-new' }))}><Plus size={16} /><span>New stack…</span></button>
          <button type="button" role="menuitem" onClick={() => run(() => openDialog({ type: 'stack-new', copy: true }))}><Copy size={16} /><span>Duplicate this stack…</span></button>
          <hr />
          <a role="menuitem" className="menu-link" href="/api/backup" download onClick={() => setOpen(false)} title="One file with every stack and template, passwords included. Keep it somewhere safe."><Download size={16} /><span>Back up every stack</span></a>
          <button type="button" role="menuitem" onClick={() => run(() => openDialog({ type: 'restore' }))}><Upload size={16} /><span>Restore from a backup…</span></button>
          <hr />
          <button type="button" role="menuitem" className="is-danger" disabled={!saved} onClick={() => run(() => openDialog({ type: 'stack-delete' }))}><Trash2 size={16} /><span>Delete this stack…</span></button>
        </div>
      ) : null}
    </div>
  );
}

export function NewStackDialog({ copy = false }) {
  const current = useStore((s) => s.stack.name);
  const stacks = useStore((s) => s.stacks);
  const createStack = useStore((s) => s.createStack);
  const closeDialog = useStore((s) => s.closeDialog);
  const [name, setName] = useState(copy ? `${current || 'stack'}-copy` : '');
  const [asCopy, setAsCopy] = useState(copy);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const taken = stacks.some((s) => s.name === name) || name === current;
  const valid = NAME_OK.test(name);
  const problem = !name ? '' : !valid ? 'Use lowercase letters, digits, dashes or underscores, starting with a letter or digit.' : taken ? `Another stack is already called ${name}.` : '';

  const create = async () => {
    setBusy(true);
    setError('');
    const failed = await createStack(name, asCopy);
    if (failed) { setError(failed); setBusy(false); }
  };

  return (
    <Dialog
      title="New stack"
      onClose={closeDialog}
      footer={(
        <>
          <span className="spacer" />
          <button type="button" className="btn" onClick={closeDialog}>Cancel</button>
          <button type="button" className="btn btn-primary" disabled={!valid || taken || busy} onClick={create}><Plus size={15} />{busy ? 'Creating…' : 'Create the stack'}</button>
        </>
      )}
    >
      <form className="stack-form" onSubmit={(e) => { e.preventDefault(); if (valid && !taken && !busy) create(); }}>
        <p className="muted">A stack is one canvas with its own services, and its own Docker Compose project. Switch between stacks from the name in the top bar.</p>
        <label className="field">
          <span className="field-label">Name</span>
          <input className={`input mono${problem ? ' has-error' : ''}`} value={name} onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, '-'))} spellCheck={false} autoComplete="off" autoFocus placeholder="for example billing" aria-invalid={Boolean(problem)} />
          {problem ? <span className="field-error">{problem}</span> : <span className="field-hint">It becomes the Compose project name, so containers are called {name || 'name'}-service-1.</span>}
        </label>
        <div className="field">
          <span className="field-label">Start with</span>
          <div className="segmented" role="radiogroup" aria-label="What the new stack starts with">
            <button type="button" role="radio" aria-checked={!asCopy} className={!asCopy ? 'is-on' : ''} onClick={() => setAsCopy(false)}>An empty canvas</button>
            <button type="button" role="radio" aria-checked={asCopy} className={asCopy ? 'is-on' : ''} onClick={() => setAsCopy(true)}>A copy of {current || 'this stack'}</button>
          </div>
          <span className="field-hint">
            {asCopy
              ? `Every service and setting of ${current} is copied. The copy has no containers yet, and it publishes the same host ports, so change them before running both at once.`
              : 'Add services from the top bar, or use Import to bring in a compose file or containers that already run.'}
          </span>
        </div>
        {error ? <p className="finding finding-error">{error}</p> : null}
      </form>
    </Dialog>
  );
}

export function DeleteStackDialog() {
  const stack = useStore((s) => s.stack);
  const stackId = useStore((s) => s.stackId);
  const deleteStack = useStore((s) => s.deleteStack);
  const closeDialog = useStore((s) => s.closeDialog);
  const openDialog = useStore((s) => s.openDialog);
  const notify = useStore((s) => s.notify);
  const counts = useProjectCounts();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const own = counts[stack.name]?.all || 0;
  const n = stack.services.length;

  const remove = async () => {
    setBusy(true);
    const name = stack.name;
    const failed = await deleteStack(stackId);
    if (failed) { setError(failed); setBusy(false); } else notify(`The stack ${name} is deleted.`);
  };

  return (
    <Dialog
      title={`Delete the stack ${stack.name}?`}
      onClose={closeDialog}
      footer={(
        <>
          <span className="spacer" />
          <button type="button" className="btn" onClick={closeDialog}>Keep it</button>
          <button type="button" className="btn btn-danger" disabled={busy} onClick={remove}><Trash2 size={15} />{busy ? 'Deleting…' : 'Delete the stack'}</button>
        </>
      )}
    >
      <div className="stack-form">
        <p>This deletes the saved canvas of <span className="mono">{stack.name}</span>: its {n} service{n === 1 ? '' : 's'}, their settings and their production values. It cannot be undone.</p>
        {own ? (
          <p className="finding finding-warn">
            {own} container{own === 1 ? '' : 's'} of {stack.name} {own === 1 ? 'exists' : 'exist'} on this machine and will be left as {own === 1 ? 'it is' : 'they are'}, data included.
            To remove {own === 1 ? 'it' : 'them'} as well, do that first:{' '}
            <button type="button" className="link" onClick={() => openDialog({ type: 'deploy', mode: 'down' })}>Remove the stack's containers…</button>
          </p>
        ) : <p className="muted">No container belongs to this stack, so nothing is left behind in Docker.</p>}
        {error ? <p className="finding finding-error">{error}</p> : null}
      </div>
    </Dialog>
  );
}
