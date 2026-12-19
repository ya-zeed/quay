import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { RotateCw } from 'lucide-react';

const THEME = {
  background: '#0e1828',
  foreground: '#d6e0ee',
  cursor: '#f2c230',
  cursorAccent: '#0e1828',
  selectionBackground: '#33496d',
  black: '#1b2c47', red: '#f26b76', green: '#45d49a', yellow: '#f2c230', blue: '#5cc8e8', magenta: '#b46bd6', cyan: '#2fc1a6', white: '#d6e0ee',
  brightBlack: '#7389a8', brightRed: '#ff8690', brightGreen: '#6fe3b4', brightYellow: '#ffd24a', brightBlue: '#8fd3ee', brightMagenta: '#cf9be6', brightCyan: '#6cd9c5', brightWhite: '#ffffff',
};

export default function TerminalPanel({ serviceId, container }) {
  const holder = useRef(null);
  const [state, setState] = useState('connecting'); // connecting | open | closed | failed
  const [message, setMessage] = useState('');
  const [session, setSession] = useState(0);
  const running = container?.state === 'running';
  const containerId = container?.id;

  useEffect(() => {
    if (!containerId || !running || !holder.current) return undefined;
    setState('connecting');
    setMessage('');
    const term = new Terminal({ fontFamily: "'Red Hat Mono Variable', ui-monospace, Menlo, monospace", fontSize: 13, lineHeight: 1.25, cursorBlink: true, scrollback: 5000, theme: THEME });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(holder.current);
    const refit = () => {
      try {
        fit.fit();
      } catch {
        /* the panel may be hidden */
      }
    };
    refit();

    const ws = new WebSocket(`${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/api/containers/${containerId}/exec`);
    ws.binaryType = 'arraybuffer';
    const encoder = new TextEncoder();
    const sendSize = () => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
    let ended = false;
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') {
        term.write(new Uint8Array(e.data));
        return;
      }
      const msg = JSON.parse(e.data);
      if (msg.type === 'ready') {
        setState('open');
        sendSize();
        term.focus();
      } else if (msg.type === 'exit') {
        ended = true;
        setState('closed');
        setMessage(msg.code ? `The shell ended with code ${msg.code}.` : 'The shell ended.');
      } else if (msg.type === 'error') {
        ended = true;
        setState('failed');
        setMessage(msg.message);
      }
    };
    ws.onclose = () => {
      if (!ended) {
        setState('closed');
        setMessage('The connection to the container closed.');
      }
    };
    const onData = term.onData((d) => ws.readyState === WebSocket.OPEN && ws.send(encoder.encode(d)));
    const onResize = term.onResize(sendSize);
    const observer = new ResizeObserver(refit);
    observer.observe(holder.current);
    return () => {
      ended = true;
      observer.disconnect();
      onData.dispose();
      onResize.dispose();
      ws.close();
      term.dispose();
    };
  }, [containerId, running, session]);

  if (!container) return <div className="pane"><p className="empty">{serviceId} has no container yet, so there is nothing to open a terminal in.</p></div>;
  if (!running) return <div className="pane"><p className="empty">{serviceId} is not running. Start it to open a terminal.</p></div>;

  return (
    <div className="terminal">
      <div className="terminal-bar">
        <span className={`logs-state logs-${state === 'open' ? 'live' : state === 'failed' ? 'failed' : 'connecting'}`}>
          {state === 'open' ? `Shell in ${container.name}` : state === 'connecting' ? 'Opening a shell…' : state === 'failed' ? 'No terminal for this container' : message}
        </span>
        <span className="spacer" />
        {state === 'closed' ? (
          <button type="button" className="btn" onClick={() => setSession((n) => n + 1)}><RotateCw size={14} />Open a new shell</button>
        ) : null}
      </div>
      <div className={`terminal-box${state === 'failed' ? ' is-hidden' : ''}`} ref={holder} />
      {state === 'failed' ? <p className="empty terminal-note">{message}</p> : null}
    </div>
  );
}
