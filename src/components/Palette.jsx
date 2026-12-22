import { useEffect, useMemo, useRef, useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import { CornerDownLeft, Search } from 'lucide-react';
import { KINDS } from '../../shared/templates.js';
import { STATUS_TEXT, isUp, statusOf } from '../../shared/runtime.js';
import { useStore } from '../store.js';
import { placeAt } from '../place.js';
import { canManage } from '../../shared/manage.js';
import KindIcon from './KindIcon.jsx';

// Every action in one searchable list, so nothing needs hunting for.
function buildCommands(s, flow) {
  const connected = s.runtime.docker.connected;
  const out = [];
  for (const svc of s.stack.services) {
    const c = s.matched[svc.id];
    const status = statusOf(c, s.checks.probes[svc.id]);
    const up = isUp(status);
    const state = connected ? STATUS_TEXT[status] : '';
    out.push({ group: 'Services', kind: svc.kind, label: svc.id, note: state, words: `open ${svc.kind}`, run: () => s.select(svc.id, 'overview') });
    out.push({ group: 'Service actions', kind: svc.kind, label: `${svc.id}: logs`, deep: true, run: () => s.select(svc.id, 'logs') });
    out.push({ group: 'Service actions', kind: svc.kind, label: `${svc.id}: variables`, deep: true, words: 'env', run: () => s.select(svc.id, 'variables') });
    if (canManage(svc.kind)) out.push({ group: 'Service actions', kind: svc.kind, label: `${svc.id}: manage`, deep: true, words: 'users passwords databases login connect monitoring', run: () => s.select(svc.id, 'manage') });
    out.push({ group: 'Service actions', kind: svc.kind, label: `${svc.id}: settings`, deep: true, words: 'ports image', run: () => s.select(svc.id, 'settings') });
    if (c && up) out.push({ group: 'Service actions', kind: svc.kind, label: `${svc.id}: terminal`, deep: true, words: 'shell exec', run: () => s.select(svc.id, 'terminal') });
    if (connected && c) {
      out.push({ group: 'Service actions', kind: svc.kind, label: up ? `Stop ${svc.id}` : `Start ${svc.id}`, deep: true, run: () => s.act(svc.id, up ? 'stop' : 'start') });
      out.push({ group: 'Service actions', kind: svc.kind, label: `Restart ${svc.id}`, deep: true, run: () => s.act(svc.id, 'restart') });
    }
    if (connected) out.push({ group: 'Service actions', kind: svc.kind, label: `${c ? 'Redeploy' : 'Deploy'} ${svc.id}…`, deep: true, run: () => s.openDialog({ type: 'deploy', services: [svc.id] }) });
    out.push({ group: 'Service actions', kind: svc.kind, label: `Duplicate ${svc.id}`, deep: true, words: 'copy clone', run: () => s.duplicateService(svc.id) });
  }
  const act = (label, run, words = '', disabled = false) => { if (!disabled) out.push({ group: 'Actions', label, words, run }); };
  act('Add a service…', () => s.openDialog({ type: 'add' }), 'new create');
  act('Deploy the stack…', () => s.openDialog({ type: 'deploy' }), 'up start', !connected);
  act('Export compose…', () => s.openDialog({ type: 'export' }), 'yaml yml production download');
  act('Import services…', () => s.openDialog({ type: 'import' }), 'compose containers');
  act('Add from an image on this machine…', () => s.openDialog({ type: 'images' }), 'images local docker', !connected);
  act('Tidy up the canvas', () => s.arrange(), 'layout arrange');
  act(s.stack.layout === 'tiers' ? 'Turn off the three-tier view' : 'Arrange as three tiers', () => s.setTiers(s.stack.layout !== 'tiers'), 'tier 3 presentation application data architecture layers');
  act('Fit everything on screen', () => s.fit(), 'zoom');
  act('Start every stopped service', () => s.actAll('start'), '', !connected);
  act('Stop every running service', () => s.actAll('stop'), '', !connected);
  act('Undo', () => s.undo(), '', !s.canUndo);
  act('Redo', () => s.redo(), '', !s.canRedo);
  act("Remove the stack's containers…", () => s.openDialog({ type: 'deploy', mode: 'down' }), 'down delete tear', !connected);
  for (const other of s.stacks) {
    if (other.id !== s.stackId) out.push({ group: 'Stacks', label: `Switch to ${other.name}`, note: `${other.services} service${other.services === 1 ? '' : 's'}`, words: 'stack open project', run: () => s.switchStack(other.id) });
  }
  out.push({ group: 'Stacks', label: 'Restore from a backup…', words: 'import load recover', deep: true, run: () => s.openDialog({ type: 'restore' }) });
  for (const [tab, label, words] of [['overview', 'Docker on this machine: disk use and cleanup', 'engine host prune space free'], ['containers', 'Every container on this machine', 'engine all list'], ['images', 'Images: remove and check for updates', 'engine update newer pull'], ['volumes', 'Volumes on this machine', 'engine data storage unused'], ['networks', 'Networks on this machine', 'engine subnet']]) {
    out.push({ group: 'Docker', label, words, deep: tab !== 'overview', run: () => s.openDialog({ type: 'engine', tab }) });
  }
  out.push({ group: 'Stacks', label: 'New stack…', words: 'create project canvas', deep: s.stacks.length > 1, run: () => s.openDialog({ type: 'stack-new' }) });
  for (const [kind, def] of Object.entries(KINDS)) {
    if (def.hidden) continue;
    const name = kind === 'custom' ? 'a service from any Docker image' : def.label;
    if (def.guide) {
      out.push({ group: 'Add', kind, label: `Add ${name}…`, deep: true, words: `new create ${def.hint} ${def.group}`, run: () => s.openDialog({ type: 'guide', guide: def.guide }) });
      continue;
    }
    // Listed only while searching: there are too many to show up front.
    out.push({ group: 'Add', kind, label: `Add ${name}`, deep: true, words: `new create ${def.hint} ${def.group}`, run: () => s.addService(kind, placeAt(flow)) });
  }
  return out;
}

function PaletteBody() {
  const close = useStore((s) => s.setPalette);
  const flow = useReactFlow();
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const list = useRef(null);
  // Read the state once: the list should not reshuffle under the pointer every poll.
  const commands = useMemo(() => buildCommands(useStore.getState(), flow), [flow]);

  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return commands.filter((c) => !c.deep);
    return commands.filter((c) => {
      const hay = `${c.label} ${c.words || ''} ${c.note || ''}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    }).slice(0, 60);
  }, [commands, query]);

  useEffect(() => setAt(0), [query]);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [at, shown]);

  const run = (cmd) => {
    close(false);
    cmd.run();
  };
  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setAt((i) => (shown.length ? (i + 1) % shown.length : 0)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => (shown.length ? (i - 1 + shown.length) % shown.length : 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); if (shown[at]) run(shown[at]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(false); }
  };

  let lastGroup = null;
  return (
    <div className="palette-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) close(false); }}>
      <div className="palette" role="dialog" aria-label="Search services and actions" onKeyDown={onKeyDown}>
        <label className="palette-input">
          <Search size={17} />
          <span className="sr-only">Search services and actions</span>
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search a service or an action"
            spellCheck={false}
            autoComplete="off"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={shown[at] ? `palette-${at}` : undefined}
          />
          <kbd>Esc</kbd>
        </label>
        <div className="palette-list" id="palette-list" role="listbox" ref={list}>
          {shown.length ? shown.map((cmd, i) => {
            const heading = cmd.group !== lastGroup ? cmd.group : null;
            lastGroup = cmd.group;
            return (
              <div key={`${cmd.group}:${cmd.label}`}>
                {heading ? <div className="palette-group">{heading}</div> : null}
                <div
                  id={`palette-${i}`}
                  role="option"
                  aria-selected={i === at}
                  className={`palette-item${i === at ? ' is-on' : ''}`}
                  onMouseMove={() => setAt(i)}
                  onClick={() => run(cmd)}
                >
                  {cmd.kind ? <KindIcon kind={cmd.kind} size={16} /> : <span className="palette-dot" />}
                  <span className="palette-label">{cmd.label}</span>
                  {cmd.note ? <span className="muted">{cmd.note}</span> : null}
                  {i === at ? <CornerDownLeft size={14} className="palette-enter" /> : null}
                </div>
              </div>
            );
          }) : <p className="empty palette-empty">Nothing matches “{query}”.</p>}
        </div>
      </div>
    </div>
  );
}

export default function Palette() {
  const open = useStore((s) => s.paletteOpen);
  return open ? <PaletteBody /> : null;
}
