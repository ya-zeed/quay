import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownToLine, Download, Eraser, Search } from 'lucide-react';
import { useStore } from '../store.js';
import { download } from '../format.js';

const MAX_LINES = 3000;
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const STAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)\s/;
const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

function localTime(stamp) {
  // Docker stamps are UTC with nanoseconds; trim to milliseconds so Date can read them.
  const d = new Date(stamp.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(d.getTime()) ? '' : clock.format(d);
}

function level(text) {
  if (/\b(error|fatal|panic|exception|ERR)\b/i.test(text)) return 'err';
  if (/\b(warn|warning)\b/i.test(text)) return 'warn';
  return '';
}

export default function LogsPanel({ serviceId, container }) {
  const connected = useStore((s) => s.runtime.docker.connected);
  const [lines, setLines] = useState([]);
  const [state, setState] = useState('connecting'); // connecting | live | ended | failed
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [follow, setFollow] = useState(true);
  const box = useRef(null);
  const counter = useRef(0);
  const containerId = container?.id;
  const startedAt = container?.startedAt;

  useEffect(() => {
    if (!containerId || !connected) return undefined;
    setLines([]);
    setState('connecting');
    const source = new EventSource(`/api/containers/${containerId}/logs?tail=400`);
    let buffer = [];
    const flush = setInterval(() => {
      if (!buffer.length) return;
      const batch = buffer;
      buffer = [];
      setLines((prev) => {
        const next = prev.concat(batch);
        return next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next;
      });
    }, 120);
    source.onopen = () => setState('live');
    source.onmessage = (e) => {
      const { stream, text } = JSON.parse(e.data);
      const clean = text.replace(ANSI, '');
      const m = clean.match(STAMP);
      counter.current += 1;
      buffer.push({ n: counter.current, stream, time: m ? localTime(m[1]) : '', text: m ? clean.slice(m[0].length) : clean });
    };
    source.addEventListener('end', () => {
      setState('ended');
      source.close();
    });
    source.addEventListener('fail', (e) => {
      setError(JSON.parse(e.data).error || 'Could not read the logs.');
      setState('failed');
      source.close();
    });
    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) setState('ended');
    };
    return () => {
      clearInterval(flush);
      source.close();
    };
    // Reconnect when the container restarts so new output keeps flowing.
  }, [containerId, connected, startedAt]);

  const shown = useMemo(() => {
    if (!query.trim()) return lines;
    const q = query.toLowerCase();
    return lines.filter((l) => l.text.toLowerCase().includes(q));
  }, [lines, query]);

  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown, follow]);

  if (!connected) return <div className="pane"><p className="empty">Start Docker to read logs.</p></div>;
  if (!container) return <div className="pane"><p className="empty">{serviceId} has no container yet, so there are no logs. Deploy it from the Overview tab.</p></div>;

  return (
    <div className="logs">
      <div className="logs-bar">
        <label className="search">
          <Search size={14} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter lines" spellCheck={false} />
        </label>
        <span className={`logs-state logs-${state}`}>
          {state === 'live' ? 'Live' : state === 'connecting' ? 'Connecting…' : state === 'ended' ? 'Container stopped' : 'Failed'}
        </span>
        <button type="button" className={`icon-btn${follow ? ' is-on' : ''}`} aria-pressed={follow} title={follow ? 'Following new lines. Click to stop.' : 'Follow new lines'} onClick={() => setFollow((f) => !f)}>
          <ArrowDownToLine size={14} />
        </button>
        <button
          type="button"
          className="icon-btn"
          title="Download the lines shown"
          disabled={!shown.length}
          onClick={() => download(`${serviceId}.log`, shown.map((l) => `${l.time} ${l.text}`).join('\n'))}
        >
          <Download size={14} />
        </button>
        <button type="button" className="icon-btn" title="Clear the view" onClick={() => setLines([])}><Eraser size={14} /></button>
      </div>
      <div
        className="logs-box"
        ref={box}
        onWheel={(e) => { if (e.deltaY < 0) setFollow(false); }}
        tabIndex={0}
      >
        {state === 'failed' ? <p className="empty">{error}</p> : null}
        {state !== 'failed' && !shown.length ? (
          <p className="empty">{lines.length ? 'No lines match the filter.' : state === 'connecting' ? 'Waiting for output…' : 'This container has not written anything.'}</p>
        ) : null}
        {shown.map((l) => (
          <div key={l.n} className={`log-line ${l.stream === 'stderr' ? 'is-stderr' : ''} ${level(l.text)}`}>
            <time>{l.time}</time>
            <span>{l.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
