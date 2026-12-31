import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import {
  Activity, ArrowLeft, Check, ChevronRight, Columns3, Copy, CopyPlus, KeyRound, Download, ExternalLink, FileDown, HardDrive, LayoutGrid, Maximize, Play, Plus, Redo2, Rocket,
  RotateCw, ScrollText, Settings2, SlidersHorizontal, Square, SquareTerminal, Trash2, Undo2, Unlink, PanelRight, BookmarkPlus } from 'lucide-react';
import { KINDS } from '../../shared/templates.js';
import { isUp, statusOf } from '../../shared/runtime.js';
import { TIERS, tierOf } from '../../shared/tiers.js';
import { isSimulator } from '../../shared/simulators.js';
import { hasTraffic } from '../../shared/traffic.js';
import { canManage } from '../../shared/manage.js';
import { useStore } from '../store.js';
import { copyText } from '../format.js';
import { modKey, placeAt } from '../place.js';
import KindIcon from './KindIcon.jsx';

const SEP = { separator: true };

function useItems(menu, view, setView) {
  const s = useStore();
  const flow = useReactFlow();
  const connected = s.runtime.docker.connected;
  const point = { x: menu.x, y: menu.y };

  if (menu.kind === 'node') {
    const svc = s.stack.services.find((x) => x.id === menu.id);
    if (!svc) return [];
    const c = s.matched[svc.id];
    const up = isUp(statusOf(c, s.checks.probes[svc.id]));
    const busy = Boolean(s.pending[svc.id]);
    // Databases and brokers do not speak HTTP, so a browser link would only show an error.
    // Kinds with a known page (RabbitMQ's management page, Mailpit's inbox) open that port.
    const web = (KINDS[svc.kind] || KINDS.custom).web;
    const published = svc.ports.filter((p) => p.access !== 'internal' && p.host !== '' && p.host != null && (p.protocol || 'tcp') === 'tcp');
    const open = web === null ? null : web === undefined ? published[0] : published.find((p) => String(p.container) === String(web));
    return [
      { label: 'Open details', icon: PanelRight, onSelect: () => s.select(svc.id, 'overview') },
      ...(hasTraffic(svc.kind) ? [{ label: 'Traffic', icon: Activity, onSelect: () => s.select(svc.id, 'traffic') }] : []),
      { label: 'Logs', icon: ScrollText, onSelect: () => s.select(svc.id, 'logs') },
      { label: 'Terminal', icon: SquareTerminal, disabled: !c || !up, onSelect: () => s.select(svc.id, 'terminal') },
      { label: 'Variables', icon: SlidersHorizontal, onSelect: () => s.select(svc.id, 'variables') },
      ...(canManage(svc.kind) ? [{ label: svc.kind === 'nestjs' || svc.kind === 'node' ? 'Monitoring' : 'Users and passwords', icon: KeyRound, onSelect: () => s.select(svc.id, 'manage') }] : []),
      { label: 'Settings', icon: Settings2, onSelect: () => s.select(svc.id, 'settings') },
      SEP,
      c && up
        ? { label: 'Stop', icon: Square, disabled: !connected || busy, onSelect: () => s.act(svc.id, 'stop') }
        : { label: 'Start', icon: Play, disabled: !connected || busy || !c, onSelect: () => s.act(svc.id, 'start') },
      { label: 'Restart', icon: RotateCw, disabled: !connected || busy || !c, onSelect: () => s.act(svc.id, 'restart') },
      { label: c ? 'Redeploy…' : 'Deploy…', icon: Rocket, disabled: !connected, onSelect: () => s.openDialog({ type: 'deploy', services: [svc.id] }) },
      ...(open ? [{ label: `Open localhost:${open.host}`, icon: ExternalLink, disabled: !up, onSelect: () => window.open(`http://localhost:${open.host}`, '_blank', 'noreferrer') }] : []),
      SEP,
      { label: 'Duplicate', icon: CopyPlus, hint: `${modKey()}D`, onSelect: () => s.duplicateService(svc.id) },
      { label: 'Save as a template…', icon: BookmarkPlus, onSelect: () => s.openDialog({ type: 'template-save', service: svc.id }) },
      { label: 'Copy name', icon: Copy, onSelect: async () => { if (await copyText(svc.id)) s.notify(`Copied “${svc.id}”.`); } },
      // With the tier view on, a service can be sent to another tier from here.
      ...(s.stack.layout === 'tiers'
        ? [SEP, ...TIERS.filter((t) => t.id !== tierOf(svc)).map((t) => ({ label: `Move to the ${t.label.toLowerCase()} tier`, icon: Columns3, onSelect: () => s.setTier(svc.id, t.id) })), ...(isSimulator(svc) && svc.tier ? [{ label: 'Move back to the simulators', icon: Columns3, onSelect: () => s.setTier(svc.id, '') }] : [])]
        : []),
      SEP,
      ...(c ? [{ label: 'Remove container', confirm: 'Click again to remove the container', icon: Trash2, danger: true, disabled: !connected || busy, onSelect: () => s.removeContainer(svc.id) }] : []),
      { label: 'Remove from canvas', icon: Trash2, danger: true, onSelect: () => s.removeService(svc.id) },
    ];
  }

  if (menu.kind === 'nodes') {
    const ids = menu.ids.filter((id) => s.stack.services.some((x) => x.id === id));
    const deployed = ids.filter((id) => s.matched[id]);
    const running = deployed.filter((id) => isUp(statusOf(s.matched[id], s.checks.probes[id])));
    return [
      { label: 'Start', icon: Play, disabled: !connected || deployed.length === running.length, onSelect: () => s.actMany(ids, 'start') },
      { label: 'Stop', icon: Square, disabled: !connected || !running.length, onSelect: () => s.actMany(ids, 'stop') },
      { label: 'Restart', icon: RotateCw, disabled: !connected || !deployed.length, onSelect: () => s.actMany(ids, 'restart') },
      { label: 'Deploy these…', icon: Rocket, disabled: !connected, onSelect: () => s.openDialog({ type: 'deploy', services: ids }) },
      SEP,
      { label: 'Remove from canvas', icon: Trash2, danger: true, hint: 'Del', onSelect: () => s.removeServices(ids) },
    ];
  }

  if (menu.kind === 'edge') {
    const [consumer, dependency] = menu.id.split('\u2192');
    return [
      { label: `Open ${consumer}`, icon: PanelRight, onSelect: () => s.select(consumer, 'overview') },
      { label: `Open ${dependency}`, icon: PanelRight, onSelect: () => s.select(dependency, 'overview') },
      SEP,
      { label: 'Remove this link', icon: Unlink, danger: true, onSelect: () => s.disconnect(consumer, dependency) },
    ];
  }

  return [
    { label: 'Add service…', icon: Plus, onSelect: () => s.openDialog({ type: 'add', point }) },
    { label: 'Add from an image on this machine…', icon: HardDrive, disabled: !connected, onSelect: () => s.openDialog({ type: 'images', point }) },
    { label: 'Import…', icon: FileDown, onSelect: () => s.openDialog({ type: 'import' }) },
    { label: 'Docker on this machine…', icon: HardDrive, onSelect: () => s.openDialog({ type: 'engine' }) },
    SEP,
    { label: 'Tidy up', icon: LayoutGrid, onSelect: () => s.arrange() },
    { label: 'Three-tier view', icon: s.stack.layout === 'tiers' ? Check : Columns3, onSelect: () => s.setTiers(s.stack.layout !== 'tiers') },
    { label: 'Fit everything on screen', icon: Maximize, onSelect: () => s.fit() },
    SEP,
    { label: 'Undo', icon: Undo2, hint: `${modKey()}Z`, disabled: !s.canUndo, onSelect: () => s.undo() },
    { label: 'Redo', icon: Redo2, disabled: !s.canRedo, onSelect: () => s.redo() },
    SEP,
    { label: 'Deploy…', icon: Rocket, disabled: !connected, onSelect: () => s.openDialog({ type: 'deploy' }) },
    { label: 'Export compose…', icon: Download, onSelect: () => s.openDialog({ type: 'export' }) },
  ];
}

function MenuBody({ menu }) {
  const close = useStore((s) => s.closeMenu);
  const [view, setView] = useState('root');
  const [armed, setArmed] = useState(null); // label of a destructive item waiting for its second click
  const [pos, setPos] = useState({ left: menu.x, top: menu.y, ready: false });
  const ref = useRef(null);
  const items = useItems(menu, view, setView);

  // Keep the whole menu on screen.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPos({
      left: Math.max(8, Math.min(menu.x, window.innerWidth - width - 8)),
      top: Math.max(8, Math.min(menu.y, window.innerHeight - height - 8)),
      ready: true,
    });
  }, [menu.x, menu.y, view, items.length]);

  // Focus the first action once the menu is placed and visible, so the arrow keys work at once.
  useEffect(() => {
    if (pos.ready) ref.current?.querySelector('button:not(:disabled)')?.focus();
  }, [view, pos.ready]);
  useEffect(() => setArmed(null), [view]);

  useEffect(() => {
    const onDown = (e) => { if (!ref.current?.contains(e.target)) close(); };
    const shut = () => close();
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('blur', shut);
    window.addEventListener('resize', shut);
    document.addEventListener('wheel', shut, { passive: true });
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('blur', shut);
      window.removeEventListener('resize', shut);
      document.removeEventListener('wheel', shut);
    };
  }, [close]);

  const onKeyDown = (e) => {
    const buttons = [...(ref.current?.querySelectorAll('button:not(:disabled)') || [])];
    const at = buttons.indexOf(document.activeElement);
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      if (view !== 'root' && e.key === 'Escape') setView('root');
      else close();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      buttons[(at + 1) % buttons.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      buttons[(at - 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      buttons[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      buttons[buttons.length - 1]?.focus();
    } else if (e.key === 'ArrowLeft' && view !== 'root') {
      e.preventDefault();
      setView('root');
    }
  };

  const run = (item) => {
    if (item.confirm && armed !== item.label) {
      setArmed(item.label);
      return;
    }
    if (!item.keep) close();
    item.onSelect();
  };

  if (!items.length) return null;
  return (
    <div
      ref={ref}
      className="menu ctx"
      role="menu"
      aria-label={menu.kind === 'node' ? `Actions for ${menu.id}` : menu.kind === 'nodes' ? 'Actions for the selected services' : menu.kind === 'edge' ? 'Link actions' : 'Canvas actions'}
      style={{ left: pos.left, top: pos.top, visibility: pos.ready ? 'visible' : 'hidden' }}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.kind === 'node' && view === 'root' ? <div className="ctx-title mono">{menu.id}</div> : null}
      {menu.kind === 'nodes' ? <div className="ctx-title">{menu.ids.length} services selected</div> : null}
      {items.map((item, i) =>
        item.separator ? (
          <hr key={i} />
        ) : (
          <button type="button" key={item.label} role="menuitem" disabled={item.disabled} className={item.danger ? 'is-danger' : ''} onClick={() => run(item)}>
            {item.kindIcon ? <KindIcon kind={item.kindIcon} size={16} /> : <item.icon size={15} />}
            <span>{armed === item.label ? item.confirm : item.label}</span>
            {item.hint ? <kbd>{item.hint}</kbd> : null}
            {item.more ? <ChevronRight size={14} className="ctx-more" /> : null}
          </button>
        ),
      )}
    </div>
  );
}

export default function ContextMenu() {
  const menu = useStore((s) => s.menu);
  if (!menu) return null;
  return <MenuBody key={`${menu.kind}:${menu.id || menu.ids?.length || ''}:${menu.x}:${menu.y}`} menu={menu} />;
}
