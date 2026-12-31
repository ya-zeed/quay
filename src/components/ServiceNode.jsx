import { memo } from 'react';
import { Handle, Position } from '@xyflow/react';
import { Play, RotateCw, ScrollText, Square } from 'lucide-react';
import { KINDS } from '../../shared/templates.js';
import { STATUS_TEXT, STATUS_TONE, isUp, statusOf } from '../../shared/runtime.js';
import { isSimulator } from '../../shared/simulators.js';
import { useStore } from '../store.js';
import { bytes, percent, since } from '../format.js';
import KindIcon from './KindIcon.jsx';

function Sparkline({ values }) {
  if (!values || values.length < 2) return <svg className="spark" viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true" />;
  const max = Math.max(5, ...values);
  const step = 100 / (values.length - 1);
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${(23 - (v / max) * 21).toFixed(1)}`);
  return (
    <svg className="spark" viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true">
      <polygon points={`0,24 ${pts.join(' ')} 100,24`} className="spark-fill" />
      <polyline points={pts.join(' ')} className="spark-line" />
    </svg>
  );
}

function sourceLine(svc) {
  const src = svc.source || {};
  if (src.type === 'build') return `build ${src.context || '.'}`;
  return src.image || 'no image set';
}

const SHORT = { enrolled: 'enrolled', push: 'push', settings: 'settings', answers: 'answers', agent: 'agent', delivered: 'phone' };

/** The simulator's own questions, answered in one row of lights. */
function SimLights({ checks }) {
  return (
    <div className="sim-lights">
      {checks.map((c) => <span key={c.id} className={`tone-${c.state}`} title={`${c.title}: ${c.detail}`}><i className="lamp" />{SHORT[c.id] || c.title}</span>)}
    </div>
  );
}

function ServiceNode({ id }) {
  const svc = useStore((s) => s.stack?.services.find((x) => x.id === id));
  const container = useStore((s) => s.matched[id]);
  const connected = useStore((s) => s.runtime.docker.connected);
  const loaded = useStore((s) => s.runtimeLoaded);
  const selected = useStore((s) => s.selectedId === id);
  const pending = useStore((s) => s.pending[id]);
  const history = useStore((s) => s.cpuHistory[id]);
  const act = useStore((s) => s.act);
  const select = useStore((s) => s.select);
  const probes = useStore((s) => s.checks.probes[id]);
  const drifted = useStore((s) => Boolean(s.checks.drift[id]?.length));
  const sim = useStore((s) => s.checks.sims?.[id]);
  const menuOpen = useStore((s) => s.menu?.kind === 'node' && s.menu.id === id);
  // A removed or renamed service can render once more before the canvas drops its card.
  // Every hook above must run first, or React tears the whole page down.
  if (!svc) return null;

  const status = statusOf(container, probes);
  const tone = connected ? STATUS_TONE[status] : 'off';
  const up = isUp(status);
  const label = pending ? `${pending === 'stop' ? 'Stopping' : pending === 'start' ? 'Starting' : pending === 'remove' ? 'Removing' : 'Restarting'}…` : !loaded ? 'Checking…' : connected ? STATUS_TEXT[status] : 'Docker offline';
  const published = svc.ports.filter((p) => p.access !== 'internal' && p.host !== '' && p.host != null);
  const stop = (fn) => (e) => {
    e.stopPropagation();
    fn();
  };

  return (
    <div className={`node tone-${pending ? 'wait' : tone}${selected ? ' is-selected' : ''}${menuOpen ? ' is-menu' : ''}`}>
      <Handle type="target" position={Position.Left} title="Other services link here when they depend on this one" />
      <div className="node-spine" />
      <div className="node-head">
        <span className="node-icon"><KindIcon kind={svc.kind} size={20} /></span>
        <div className="node-title">
          <strong>{svc.id}</strong>
          <span>{(KINDS[svc.kind] || KINDS.custom).label}</span>
        </div>
        <span className="lamp-label"><i className="lamp" />{label}</span>
      </div>
      <div className="node-body">
        {isSimulator(svc)
          ? sim && up ? <SimLights checks={sim} /> : <div className="node-source node-source-plain">{KINDS[svc.kind].hint}</div>
          : <div className="node-source" title={sourceLine(svc)}>{sourceLine(svc)}</div>}
        <div className="node-row">
          <div className="node-ports">
            {published.length ? published.slice(0, 3).map((p, i) => <span key={i} className="chip">:{p.host}</span>) : <span className="chip chip-quiet">internal</span>}
            {drifted && container ? <span className="chip chip-warn" title="Settings changed since this container was created. Redeploy to apply them.">changed</span> : null}
          </div>
          {up && container ? (
            <div className="node-stats">
              <span>{percent(container.cpu)}</span>
              <span>{bytes(container.mem)}</span>
            </div>
          ) : (
            <div className="node-stats node-stats-quiet">
              {container && status !== 'missing' && container.finishedAt && !up ? <span>{since(container.finishedAt)} ago</span> : null}
            </div>
          )}
        </div>
        {up ? <Sparkline values={history} /> : null}
      </div>
      {container && connected ? (
        <div className="node-actions nodrag">
          {up ? (
            <button type="button" onClick={stop(() => act(id, 'stop'))} disabled={Boolean(pending)} title="Stop"><Square size={13} /></button>
          ) : (
            <button type="button" onClick={stop(() => act(id, 'start'))} disabled={Boolean(pending)} title="Start"><Play size={13} /></button>
          )}
          <button type="button" onClick={stop(() => act(id, 'restart'))} disabled={Boolean(pending)} title="Restart"><RotateCw size={13} /></button>
          <button type="button" onClick={stop(() => select(id, 'logs'))} title="Show logs"><ScrollText size={13} /></button>
        </div>
      ) : null}
      <Handle type="source" position={Position.Right} title="Drag to a service this one depends on" />
    </div>
  );
}

export default memo(ServiceNode);
