import { useEffect, useMemo, useState } from 'react';
import { Copy, Eraser, Pause, Play, Search, Square } from 'lucide-react';
import { isUp, statusOf } from '../../shared/runtime.js';
import { mqttLogins, onlyTls, topicMatches } from '../../shared/traffic.js';
import { useStore } from '../store.js';
import { bytes, clockTime, copyText } from '../format.js';
import { recordingOf, useRecording } from '../traffic.js';

const SHOWN = 300; // rows drawn at once; the search looks through all that are kept
const small = (n) => (n < 1024 ? `${n} B` : bytes(n));

/** A long ID in a topic or path is shortened, so that the parts around it stay in sight. */
const shorten = (path, start = 6, end = 4) => path.split('/').map((p) => (p.length > start + end + 8 ? `${p.slice(0, start)}…${p.slice(-end)}` : p)).join('/');

/** JSON with line breaks where it is JSON, the text as it is otherwise. */
function pretty(text) {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}
const body = (e) => (e.hex !== undefined ? e.hex.replace(/(..)/g, '$1 ').trim() : e.text);
const preview = (e) => (e.hex !== undefined ? `binary, ${small(e.size)}` : e.text.slice(0, 200) || '(empty)');

function CopyButton({ text, what }) {
  const notify = useStore((s) => s.notify);
  return <button type="button" className="icon-btn" title={`Copy the ${what}`} onClick={async () => { if (await copyText(text)) notify(`Copied the ${what}.`); }}><Copy size={13} /></button>;
}

function Message({ e }) {
  return (
    <details className="traffic-row">
      <summary>
        <time>{clockTime(e.at)}</time>
        <span className="traffic-main"><strong className="mono" title={e.topic}>{shorten(e.topic)}</strong><em className="mono">{preview(e)}</em></span>
        <span className="traffic-tags">{e.retain ? <b title="Kept by the broker, and given to everyone who subscribes later">kept</b> : null}<i>{small(e.size)}</i></span>
      </summary>
      <div className="traffic-body">
        <p className="mono traffic-path">{e.topic} <CopyButton text={e.topic} what="topic" /></p>
        <pre>{pretty(body(e))}{e.cut ? '\n… cut here' : ''}</pre>
        <p className="muted">QoS {e.qos}{e.hex !== undefined ? ', shown in hexadecimal' : ''} <CopyButton text={body(e)} what="message" /></p>
      </div>
    </details>
  );
}

function Client({ e }) {
  const said = { connected: 'connected', disconnected: 'disconnected', refused: 'was refused' }[e.event];
  return (
    <div className={`traffic-row traffic-client tone-${e.event === 'refused' ? 'bad' : e.event === 'connected' ? 'ok' : 'off'}`}>
      <time>{clockTime(e.at)}</time>
      <span className="traffic-main"><span><i className="lamp" /> <strong className="mono">{e.client}</strong> {said}</span>{e.user || e.from ? <em>{[e.user && `as ${e.user}`, e.from && `from ${e.from}`].filter(Boolean).join(', ')}</em> : null}</span>
    </div>
  );
}

function Pairs({ title, of }) {
  const list = Object.entries(of || {});
  if (!list.length) return null;
  return <><h4>{title}</h4><dl>{list.map(([k, v]) => <div key={k}><dt>{k}</dt><dd className="mono">{v}</dd></div>)}</dl></>;
}

function Request({ e }) {
  const tone = e.status >= 400 ? 'bad' : 'ok';
  return (
    <details className="traffic-row">
      <summary>
        <time>{clockTime(e.at)}</time>
        <span className="traffic-main"><span><strong>{e.action || e.method}</strong> <span className="mono" title={e.object}>{shorten(e.object, 4, 20) || (e.bucket ? '' : '/')}</span></span><em>{[e.bucket, `from ${e.client || 'unknown'}`, e.error].filter(Boolean).join(' · ')}</em></span>
        <span className="traffic-tags"><b className={`tone-${tone}`}>{e.status}</b><i>{e.in >= e.out ? `${small(e.in)} in` : `${small(e.out)} out`}</i><i>{e.ms} ms</i></span>
      </summary>
      <div className="traffic-body">
        <p className="mono traffic-path">{e.method} /{e.bucket}{e.object ? `/${e.object}` : ''} <CopyButton text={`/${e.bucket}${e.object ? `/${e.object}` : ''}`} what="path" /></p>
        {e.error ? <p className="finding finding-warn">{e.error}: {e.message}</p> : null}
        <Pairs title="Query" of={e.query} />
        <Pairs title="Request" of={e.requestHeaders} />
        <Pairs title="Answer" of={e.responseHeaders} />
      </div>
    </details>
  );
}

/** Which login the monitor uses on a broker that asks for one. */
function Login({ logins, login, setLogin, onStart }) {
  const own = login.id === 'own';
  return (
    <div className="traffic-login">
      <label className="field">
        <span className="field-label">Sign in to the broker as</span>
        <select className="input" value={login.id} onChange={(e) => setLogin({ id: e.target.value, username: '', password: '' })}>
          {logins.map((l, i) => <option key={i} value={String(i)}>{l.username} (from {l.from})</option>)}
          <option value="none">Nobody (no login)</option>
          <option value="own">Another login…</option>
        </select>
      </label>
      {own ? (
        <form className="traffic-own" onSubmit={(e) => { e.preventDefault(); onStart(); }}>
          <input className="input" placeholder="User name" value={login.username} onChange={(e) => setLogin({ ...login, username: e.target.value })} autoComplete="off" />
          <input className="input" type="password" placeholder="Password" value={login.password} onChange={(e) => setLogin({ ...login, password: e.target.value })} autoComplete="new-password" />
          <button type="submit" className="btn">Use it</button>
        </form>
      ) : null}
    </div>
  );
}

export default function TrafficPanel({ svc, container }) {
  const stack = useStore((s) => s.stack);
  const connected = useStore((s) => s.runtime.docker.connected);
  const id = container?.id || 'none';
  const { state, error, events, groups, total, paused } = useRecording(id);
  const running = Boolean(connected && container && isUp(statusOf(container)));
  const broker = svc.kind === 'mqtt';
  const logins = useMemo(() => (broker ? mqttLogins(stack, svc) : []), [stack, svc, broker]);
  const [login, setLogin] = useState({ id: logins.length ? '0' : 'none', username: '', password: '' });
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState('');
  const [sort, setSort] = useState('recent');

  const start = (as = login) => {
    const picked = as.id === 'own' ? as : logins[Number(as.id)] || {};
    recordingOf(id).start(svc.kind, broker ? { username: picked.username || '', password: picked.password || '', tls: onlyTls(svc) } : {});
  };
  // Opening the tab starts it. One that was stopped or failed waits for the person.
  useEffect(() => {
    if (running && state === 'off' && !recordingOf(id).used) { recordingOf(id).used = true; start(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, id]);

  const list = useMemo(() => groups.slice().sort((a, b) => (sort === 'busy' ? b.count - a.count : sort === 'name' ? a.name.localeCompare(b.name) : b.at - a.at)), [groups, sort]);
  const filter = query.trim();
  const found = useMemo(() => events.filter((e) => {
    if (group && (e.kind === 'message' ? e.topic !== group : e.kind !== 'request' || (e.bucket || '(no bucket)') !== group)) return false;
    if (!filter) return true;
    if (e.kind === 'message') return topicMatches(filter, e.topic) || (!/[+#]/.test(filter) && (e.text || '').toLowerCase().includes(filter.toLowerCase()));
    const text = e.kind === 'client' ? `${e.client} ${e.user} ${e.from} ${e.event}` : `${e.action} ${e.method} ${e.bucket}/${e.object} ${e.status} ${e.client} ${e.error}`;
    return text.toLowerCase().includes(filter.toLowerCase());
  }), [events, filter, group]);

  if (!connected) return <div className="pane"><p className="empty">Start Docker to see the traffic.</p></div>;
  if (!running) return <div className="pane"><p className="empty">{container ? `${svc.id} is stopped. Start it to see its traffic.` : `${svc.id} has no container yet. Deploy it to see its traffic.`}</p></div>;

  const live = state === 'live' || state === 'connecting';
  const what = broker ? 'message' : 'request';
  return (
    <div className="pane traffic">
      <div className="traffic-bar">
        <span className={`lamp-label tone-${state === 'live' ? (paused ? 'wait' : 'ok') : state === 'failed' ? 'bad' : state === 'connecting' ? 'wait' : 'off'}`}><i className="lamp" />{{ live: paused ? 'Paused' : 'Recording', connecting: 'Connecting…', failed: 'Not connected', off: 'Stopped' }[state]}</span>
        <span className="muted">{total} {what}{total === 1 ? '' : 's'}</span>
        <span className="traffic-actions">
          {state === 'live' ? <button type="button" className="icon-btn" title={paused ? 'Go on' : 'Hold the list still (nothing is lost)'} onClick={() => recordingOf(id).pause(!paused)}>{paused ? <Play size={14} /> : <Pause size={14} />}</button> : null}
          {live ? <button type="button" className="icon-btn" title="Stop recording" onClick={() => recordingOf(id).stop()}><Square size={14} /></button> : <button type="button" className="btn btn-small" onClick={() => start()}><Play size={13} />Record</button>}
          <button type="button" className="icon-btn" title="Clear the list" onClick={() => { setGroup(''); recordingOf(id).clear(); }}><Eraser size={14} /></button>
        </span>
      </div>
      {error ? <p className="finding finding-warn">{error.charAt(0).toUpperCase() + error.slice(1)}{/[.!?]$/.test(error) ? '' : '.'}</p> : null}
      {broker && (logins.length || state === 'failed' || login.id === 'own') ? <Login logins={logins} login={login} setLogin={(l) => { setLogin(l); if (l.id !== 'own') start(l); }} onStart={() => start()} /> : null}

      <section>
        <div className="traffic-title">
          <h3>{broker ? 'Topics' : 'Buckets'}{groups.length ? <em>{groups.length}</em> : null}</h3>
          <select className="input" aria-label="Order" value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="recent">Latest first</option>
            <option value="busy">Busiest first</option>
            <option value="name">By name</option>
          </select>
        </div>
        {list.length ? (
          <ul className="traffic-groups">
            {list.slice(0, SHOWN).map((g) => (
              <li key={g.name}>
                <button type="button" className={group === g.name ? 'is-on' : ''} aria-pressed={group === g.name} onClick={() => setGroup(group === g.name ? '' : g.name)}>
                  <span className="traffic-main"><strong className="mono">{g.name}</strong><em className="mono">{broker ? preview(g.last) : `${small(g.in)} in, ${small(g.out)} out`}</em></span>
                  <span className="traffic-tags">{g.failed ? <b className="tone-bad">{g.failed} failed</b> : null}<i>{g.count}</i></span>
                </button>
              </li>
            ))}
          </ul>
        ) : <p className="muted">{live ? `None yet. ${broker ? 'Topics' : 'Buckets'} show up here with their first ${what}.` : 'Press Record to start.'}</p>}
      </section>

      <section>
        <div className="traffic-title">
          <h3>{broker ? 'Messages' : 'Requests'}{group ? <button type="button" className="link-btn" onClick={() => setGroup('')}>only {group}, show all</button> : null}</h3>
        </div>
        <label className="search traffic-search">
          <Search size={14} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={broker ? 'Search, or a topic filter such as mdm/+/+/cmd' : 'Search a file, an action, a status or a client'} spellCheck={false} />
        </label>
        <div className="traffic-list">
          {found.slice(0, SHOWN).map((e) => (e.kind === 'message' ? <Message key={e.n} e={e} /> : e.kind === 'client' ? <Client key={e.n} e={e} /> : <Request key={e.n} e={e} />))}
          {!found.length ? <p className="muted">{events.length ? 'Nothing fits this search.' : live ? 'Waiting. New ones show up at the top.' : 'Nothing was recorded.'}</p> : null}
          {found.length > SHOWN ? <p className="muted">The newest {SHOWN} of {found.length} are shown. Search to find the others.</p> : null}
        </div>
        <p className="field-hint">
          It goes on while you use other tabs, and ends when you stop it or close the page. Nothing is saved.{' '}
          {broker ? 'The broker shows only the topics this login may read, and does not say who sent a message.' : 'MinIO does not show what is in the files.'}
        </p>
      </section>
    </div>
  );
}
