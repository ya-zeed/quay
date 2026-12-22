import { useEffect, useMemo, useRef, useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import { Bookmark, HardDrive, Search, X } from 'lucide-react';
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
  const templates = useStore((s) => s.templates);
  const loadTemplates = useStore((s) => s.loadTemplates);
  const addFromTemplate = useStore((s) => s.addFromTemplate);
  const removeTemplate = useStore((s) => s.removeTemplate);
  const flow = useReactFlow();
  const [armed, setArmed] = useState('');
  useEffect(() => { loadTemplates(); }, [loadTemplates]);
  const [query, setQuery] = useState('');
  const search = useRef(null);
  useEffect(() => { search.current?.focus(); }, []);

  const groups = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const hit = (kind, def) => words.every((w) => `${nameOf(kind)} ${def.hint} ${def.group} ${kind}`.toLowerCase().includes(w));
    // Kinds that only exist to recognise imported containers are not offered here.
    return GROUPS.map((group) => ({ group, kinds: Object.entries(KINDS).filter(([kind, def]) => !def.hidden && def.group === group && hit(kind, def)) })).filter((g) => g.kinds.length);
  }, [query]);
  const mine = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return templates.filter((t) => words.every((w) => `${t.name} ${t.hint} ${t.service.source?.image || ''} template mine`.toLowerCase().includes(w)));
  }, [templates, query]);
  // With a search, Enter adds the first ready-made match; the user's own templates are clicked.
  const first = groups[0]?.kinds[0]?.[0];

  const addMine = (template) => {
    addFromTemplate(template, placeAt(flow, point));
    closeDialog();
  };
  const dropMine = (template) => {
    if (armed !== template.id) { setArmed(template.id); return; }
    setArmed('');
    removeTemplate(template.id);
  };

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
      {mine.length ? (
        <section className="add-group">
          <h3>My templates</h3>
          <div className="add-grid">
            {mine.map((t) => (
              <div key={t.id} className="add-mine">
                <button type="button" className="add-tile" onClick={() => addMine(t)}>
                  <span className="node-icon"><KindIcon kind={t.service.kind} size={19} /></span>
                  <span className="add-text">
                    <strong>{t.name}</strong>
                    <span>{t.hint || t.service.source?.image || 'Built from source'}</span>
                  </span>
                </button>
                <button type="button" className={`icon-btn add-mine-drop${armed === t.id ? ' is-armed' : ''}`} title={armed === t.id ? 'Click again to delete this template' : 'Delete this template'} aria-label={armed === t.id ? `Click again to delete the template ${t.name}` : `Delete the template ${t.name}`} onClick={() => dropMine(t)} onBlur={() => setArmed('')}>
                  {armed === t.id ? <Bookmark size={14} /> : <X size={14} />}
                </button>
              </div>
            ))}
          </div>
        </section>
      ) : null}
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
      )) : mine.length ? null : (
        <p className="empty">Nothing ready-made matches “{query}”. Add “Any Docker image” and set the image yourself, or pick one from this machine.</p>
      )}
    </Dialog>
  );
}
