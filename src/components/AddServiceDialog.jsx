import { useEffect, useMemo, useRef, useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import { HardDrive, Search } from 'lucide-react';
import { GROUPS, KINDS } from '../../shared/templates.js';
import { useStore } from '../store.js';
import { placeAt } from '../place.js';
import Dialog from './Dialog.jsx';
import KindIcon from './KindIcon.jsx';

const nameOf = (kind) => (kind === 'custom' ? 'Any Docker image' : KINDS[kind].label);

// Every ready-made service, grouped and searchable. `point` is where the user right-clicked,
// so the new card lands there.
export default function AddServiceDialog({ point }) {
  const closeDialog = useStore((s) => s.closeDialog);
  const openDialog = useStore((s) => s.openDialog);
  const addService = useStore((s) => s.addService);
  const connected = useStore((s) => s.runtime.docker.connected);
  const flow = useReactFlow();
  const [query, setQuery] = useState('');
  const search = useRef(null);
  useEffect(() => { search.current?.focus(); }, []);

  const groups = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const hit = (kind, def) => words.every((w) => `${nameOf(kind)} ${def.hint} ${def.group} ${kind}`.toLowerCase().includes(w));
    // Kinds that only exist to recognise imported containers are not offered here.
    return GROUPS.map((group) => ({ group, kinds: Object.entries(KINDS).filter(([kind, def]) => !def.hidden && def.group === group && hit(kind, def)) })).filter((g) => g.kinds.length);
  }, [query]);
  const first = groups[0]?.kinds[0]?.[0];

  const add = (kind) => {
    // Some services are several containers and are added through a short guide.
    if (KINDS[kind].guide) {
      openDialog({ type: 'guide', guide: KINDS[kind].guide });
      return;
    }
    addService(kind, placeAt(flow, point));
    closeDialog();
  };

  return (
    <Dialog title="Add a service" size="lg" onClose={closeDialog}>
      <div className="add-top">
        <label className="search-field">
          <Search size={15} />
          <span className="sr-only">Find a service</span>
          <input
            ref={search}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && first) { e.preventDefault(); add(first); } }}
            placeholder="Find a service: mysql, queue, mail…"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <button type="button" className="btn" disabled={!connected} title={connected ? 'Pick one of the images Docker already has' : 'Start Docker to list its images'} onClick={() => openDialog({ type: 'images', point })}>
          <HardDrive size={15} />From an image on this machine…
        </button>
      </div>
      {groups.length ? groups.map(({ group, kinds }) => (
        <section key={group} className="add-group">
          <h3>{group}</h3>
          <div className="add-grid">
            {kinds.map(([kind, def]) => (
              <button type="button" key={kind} className={`add-tile${kind === first && query ? ' is-first' : ''}`} onClick={() => add(kind)}>
                <span className="node-icon"><KindIcon kind={kind} size={19} /></span>
                <span className="add-text">
                  <strong>{nameOf(kind)}</strong>
                  <span>{def.hint}</span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )) : (
        <p className="empty">Nothing ready-made matches “{query}”. Add “Any Docker image” and set the image yourself, or pick one from this machine.</p>
      )}
    </Dialog>
  );
}
