import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowRight, Copy, Rocket, Unlink } from 'lucide-react';
import { nanoCa } from '../../shared/manage.js';
import { isUp, statusOf } from '../../shared/runtime.js';
import { SIM_HOSTS, SIM_SETTINGS, addressesFor, windowsServers, simulatorClients, withSimulators } from '../../shared/simulators.js';
import { api } from '../api.js';
import { useStore } from '../store.js';
import { clockTime, copyText, download, since } from '../format.js';
import NanoTables from './NanoTables.jsx';

const ABOUT = {
  'apple-server': 'Stands in for Apple’s push service, and for Apple Business Manager: device assignment (DEP) and Apps and Books (VPP). It checks what your server sends and answers in Apple’s format.',
  'google-server': 'Stands in for Google sign-in, the Android Management API and Firebase messages. It checks what your server sends and answers in Google’s format.',
  iphone: 'Enrols in your MDM server, waits for a push, takes the settings it is given and answers, the way an iPhone does. It shows what arrived; it does not run iOS.',
  windows: 'Enrols in your Windows MDM server from an enrolment link, checks in with its certificate, keeps the settings it is given and answers. It plays your MDM agent too, once the server installs it. It shows what arrived; it does not run Windows.',
  samsung: 'Enrols through Google, takes the policy it is given and reports back, the way a Samsung does. It shows what arrived; it does not run Android.',
};
const BUTTONS = {
  'apple-server': [['clear', 'Clear the conversation']],
  'google-server': [['clear', 'Clear the conversation']],
  iphone: [['checkin', 'Ask the server now'], ['enrol', 'Enrol again'], ['erase', 'Erase the phone']],
  samsung: [['enrol', 'Enrol again']],
  windows: [['checkin', 'Sync now'], ['erase', 'Reset the PC']],
};
const TONE = { ok: 'ok', bad: 'bad', wait: 'wait' };
const ANSWER = { ok: 'Yes', bad: 'No', wait: 'Not yet' };

const depends = (svc, id) => svc.dependsOn.some((d) => d.service === id);

/** Nested settings as rows: [["Wi-Fi", "SSID_STR"], "Office"]. */
function rowsOf(value, path = []) {
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length) return entries.flatMap(([k, v]) => rowsOf(v, [...path, Array.isArray(value) ? String(Number(k) + 1) : k]));
    return path.length ? [[path, 'empty']] : [];
  }
  return [[path, String(value)]];
}

function Received({ item }) {
  const rows = rowsOf(item.settings);
  return (
    <details className="sim-item">
      <summary>
        <span><strong>{item.name}</strong><em>{item.type}</em></span>
        <time title={new Date(item.at).toLocaleString()}>{since(item.at)} ago</time>
      </summary>
      {rows.length ? (
        <dl>
          {rows.map(([path, value], i) => (
            <div key={i}><dt>{path.join(' › ')}</dt><dd className="mono">{value}</dd></div>
          ))}
        </dl>
      ) : <p className="muted">It carries no settings of its own.</p>}
    </details>
  );
}

function Fact({ fact }) {
  const notify = useStore((s) => s.notify);
  return (
    <div className="sim-fact">
      <span>{fact.label}</span>
      <code className="mono">{fact.secret ? '••••••••••••' : fact.value}</code>
      <button type="button" className="icon-btn" title={`Copy the ${fact.label}`} onClick={async () => { if (await copyText(fact.value)) notify(`Copied: ${fact.label}.`); }}><Copy size={14} /></button>
      {fact.hint ? <p className="field-hint">{fact.hint}</p> : null}
    </div>
  );
}

function Setting({ svc, field }) {
  const updateService = useStore((s) => s.updateService);
  const saved = svc.env.find((e) => e.key === field.key)?.value || '';
  const [draft, setDraft] = useState(saved);
  useEffect(() => setDraft(saved), [saved]);
  const commit = () => {
    const value = draft.trim();
    if (value === saved) return;
    updateService(svc.id, (s) => {
      s.env = s.env.filter((e) => e.key !== field.key);
      if (value) s.env.push({ key: field.key, value, secret: /TOKEN/.test(field.key) });
    });
  };
  return (
    <label className="field field-wide">
      <span className="field-label">{field.label} <span className="mono muted">{field.key}</span></span>
      <input className="input mono" value={draft} placeholder={field.placeholder} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} spellCheck={false} autoComplete="off" />
      <span className="field-hint">{field.hint}</span>
    </label>
  );
}

const LEADS = {
  sim: ['ok', () => 'this simulator'],
  stack: ['ok', (a) => `${a.host}, on this canvas`],
  real: ['wait', (_a, who) => `the real ${who}: the simulator has no such address`],
  self: ['wait', () => 'its own container, not this machine'],
  outside: ['wait', () => 'a server outside this canvas, so the simulated phone does not see it'],
};

/** The addresses in a service's variables, and where each one leads during the test. */
function Addresses({ stack, svc, client, who }) {
  const list = addressesFor(stack, svc, client);
  if (!list.length) return null;
  return (
    <ul className="sim-addresses" aria-label={`Addresses in the variables of ${client.id}`}>
      {list.map((a) => (
        <li key={a.key} className={`tone-${LEADS[a.where][0]}`}>
          <i className="lamp" />
          <div><span className="mono">{a.key}</span><p><span className="mono">{a.host}</span> leads to {LEADS[a.where][1](a, who)}</p></div>
        </li>
      ))}
    </ul>
  );
}

/** Which of your services talk to a simulated server instead of the real one. */
function Clients({ svc, stack }) {
  const connect = useStore((s) => s.connect);
  const disconnect = useStore((s) => s.disconnect);
  const clients = simulatorClients(stack, svc);
  const who = svc.kind === 'apple-server' ? 'Apple' : 'Google';
  return (
    <section>
      <h3>Services sent to this simulator</h3>
      {clients.length ? (
        <ul className="sim-clients">
          {clients.map((c) => {
            const on = depends(c, svc.id);
            return (
              <li key={c.id}>
                <strong>{c.id}</strong>
                <span className={on ? 'sim-on' : 'muted'}>{on ? 'talks to this simulator' : `talks to the real ${who}`}</span>
                {on
                  ? <button type="button" className="btn btn-small" onClick={() => disconnect(c.id, svc.id)}><Unlink size={13} />Back to {who}</button>
                  : <button type="button" className="btn btn-small" onClick={() => connect(c.id, svc.id)}><ArrowRight size={13} />Send it here</button>}
                {on ? <Addresses stack={stack} svc={svc} client={c} who={who} /> : null}
              </li>
            );
          })}
        </ul>
      ) : <p className="muted">There is no service on the canvas that talks to {who} yet. Add your server first.</p>}
      <p className="field-hint">
        Inside a service sent here, {SIM_HOSTS[svc.kind].join(', ')} lead to this simulator, so its code and settings stay as they are. Only on this machine: production files leave the
        simulators out.
      </p>
    </section>
  );
}

/** The iPhone signs in with a certificate NanoMDM has to accept. */
function Trust({ nano }) {
  const updateService = useStore((s) => s.updateService);
  if (nanoCa(nano)) return null;
  const on = Boolean(nano.simulatorCa);
  return (
    <div className={`finding finding-${on ? 'info' : 'warn'} sim-trust`}>
      <p>
        {on
          ? `On this machine ${nano.id} accepts the simulated phones only. Its certificate folder is used again in production, or when you turn this off.`
          : `${nano.id} reads its CA certificate from a folder Quay cannot see, so it would refuse this phone. Let it accept the simulated phones instead, on this machine only. To accept your real devices as well, paste your CA certificate under ${nano.id}’s Manage tab.`}
      </p>
      <button type="button" className="btn btn-small" onClick={() => updateService(nano.id, (s) => { if (on) delete s.simulatorCa; else s.simulatorCa = true; })}>{on ? 'Use the folder again' : 'Accept the simulated phones'}</button>
    </div>
  );
}

/** For servers that let a phone enrol only with a certificate step-ca gave it for attesting. */
function Attest({ svc, stack }) {
  const connect = useStore((s) => s.connect);
  const disconnect = useStore((s) => s.disconnect);
  const notify = useStore((s) => s.notify);
  const step = stack.services.find((s) => s.kind === 'step-ca' && depends(svc, s.id)) || stack.services.find((s) => s.kind === 'step-ca');
  const container = useStore((s) => (step ? s.matched[step.id] : null));
  const [accepts, setAccepts] = useState(null); // does step-ca have the provisioner for simulated phones?
  const [busy, setBusy] = useState(false);
  const running = isUp(statusOf(container));
  const containerId = container?.id;
  useEffect(() => {
    let stale = false;
    setAccepts(null);
    if (running) api.manageInfo(containerId, 'step-ca').then((r) => { if (!stale) setAccepts(r.simulator); }, () => {});
    return () => { stale = true; };
  }, [running, containerId]);
  if (!step) return null;
  const on = depends(svc, step.id);
  const set = async (next) => {
    setBusy(true);
    try {
      await api.manage(containerId, 'step-ca', { action: next ? 'addSimulator' : 'removeSimulator' });
      setAccepts(next);
      if (next && !on) connect(svc.id, step.id);
      if (!next && on) disconnect(svc.id, step.id);
      notify(next ? `${step.id} accepts the simulated phones now. Deploy ${svc.id} to let it attest.` : `${step.id} no longer accepts the simulated phones.`, 'ok');
    } catch (err) {
      notify(err.message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section>
      <h3>Attest with step-ca</h3>
      <p className="muted">
        {on && accepts ? `The phone proves itself to ${step.id}, gets a certificate from it, and shows that to your server.`
          : 'If your server answers 401 or 403 because it wants a certificate from step-ca, let the phone attest first, as a real iPhone does.'}
      </p>
      {!running ? <p className="finding finding-info">Start {step.id} first.</p> : (
        <div className="btn-row">
          {on && accepts
            ? <button type="button" className="btn btn-small" disabled={busy} onClick={() => set(false)}>{busy ? 'Working…' : 'Stop attesting'}</button>
            : <button type="button" className="btn btn-small" disabled={busy || accepts === null} onClick={() => set(true)}>{busy ? 'Working…' : 'Attest with step-ca'}</button>}
        </div>
      )}
      <p className="field-hint">
        This adds a provisioner called quay-simulator to {step.id}, which gives certificates to simulated phones only; the others stay as they are. Use it on a step-ca for testing, not on
        one your real servers trust. Your server has to trust the root of this {step.id}, and so does NanoMDM. Stop attesting removes it.
      </p>
    </section>
  );
}

async function asBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

/** The two files a server gets from Apple Business Manager. */
function Tokens({ containerId, vpp, onDone }) {
  const notify = useStore((s) => s.notify);
  const [busy, setBusy] = useState(false);
  const make = async (file, action, type, said) => {
    if (!file) return;
    setBusy(true);
    try {
      const { name, content, problem } = (await api.manage(containerId, 'simulator', { action, content: await asBase64(file) })).message;
      if (problem) notify(problem, 'bad');
      else {
        download(name, content, type);
        notify(said, 'ok');
      }
      await onDone();
    } catch (err) {
      notify(err.message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
    <section>
      <h3>Push certificate (APNs)</h3>
      <ol className="sim-steps">
        <li><p>Download the certificate signing request (CSR) from your own server, as you would for Apple’s push certificates site.</p></li>
        <li>
          <p>Give it to the simulator here. You get the push certificate (.pem) back.</p>
          <label className={`btn btn-small${busy ? ' is-disabled' : ''}`}>
            {busy ? 'Working…' : 'Choose the CSR'}
            <input type="file" className="sr-only" disabled={busy} onChange={(e) => { make(e.target.files[0], 'pushcert', 'application/x-pem-file', 'Downloaded the push certificate. Upload it in your server.'); e.target.value = ''; }} />
          </label>
        </li>
        <li><p>Upload that certificate in your server.</p></li>
      </ol>
      <p className="field-hint">It works with this simulator only. Pushes to real phones need the certificate from Apple, so keep that one for your real server.</p>
    </section>
    <section>
      <h3>Tokens from Apple Business Manager</h3>
      <ol className="sim-steps">
        <li><p>Download the server certificate from your own server, as you would for Apple Business Manager.</p></li>
        <li>
          <p>Give it to the simulator here. You get the MDM server token (.p7m) back.</p>
          <label className={`btn btn-small${busy ? ' is-disabled' : ''}`}>
            {busy ? 'Working…' : 'Choose the server certificate'}
            <input type="file" className="sr-only" disabled={busy} onChange={(e) => { make(e.target.files[0], 'token', 'application/pkcs7-mime', 'Downloaded the server token. Upload it in your server.'); e.target.value = ''; }} />
          </label>
        </li>
        <li><p>Upload that file in your server. The simulated phones count as assigned to it already.</p></li>
      </ol>
      <div className="btn-row">
        <button type="button" className="btn btn-small" onClick={() => download('quay-simulator.vpptoken', vpp, 'text/plain')}>Download the content token (.vpptoken)</button>
      </div>
      <p className="field-hint">The content token is for apps (VPP), and needs no certificate. Send your server to this simulator before you upload either, or it asks the real Apple and is refused.</p>
    </section>
    </>
  );
}

/** Which service on the canvas the PC finds behind the public address of an enrolment link. */
function WindowsServer({ svc, stack }) {
  const connect = useStore((s) => s.connect);
  const disconnect = useStore((s) => s.disconnect);
  const list = windowsServers(stack);
  const linked = list.find((s) => depends(svc, s.id))?.id || '';
  const pick = (id) => {
    if (linked) disconnect(svc.id, linked);
    if (id) connect(svc.id, id);
  };
  return (
    <section>
      <h3>Server</h3>
      <label className="field field-wide">
        <span className="field-label">The PC enrols in</span>
        <select className="input" value={linked} onChange={(e) => pick(e.target.value)}>
          <option value="">Not on this canvas</option>
          {list.map((s) => <option key={s.id} value={s.id}>{s.id}</option>)}
        </select>
        <span className="field-hint">Your enrolment links name your public address. For this PC that address leads to the service picked here, so your settings stay as they are.</span>
      </label>
    </section>
  );
}

/** Hands the PC an enrolment link, as if a person opened it. */
function Enrol({ containerId, enrolled, onDone }) {
  const notify = useStore((s) => s.notify);
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const give = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const { text, problem } = (await api.manage(containerId, 'simulator', { action: 'link', content: btoa(unescape(encodeURIComponent(link))) })).message;
      notify(problem || text, problem ? 'bad' : 'ok');
      if (!problem) setLink('');
      await onDone();
    } catch (err) {
      notify(err.message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section>
      <h3>{enrolled ? 'Enrol this PC again' : 'Enrol this PC'}</h3>
      <form className="sim-link" onSubmit={give}>
        <input className="input mono" aria-label="Enrolment link" value={link} onChange={(e) => setLink(e.target.value)} placeholder="ms-device-enrollment:?mode=mdm&servername=…" spellCheck={false} autoComplete="off" />
        <button type="submit" className="btn btn-primary" disabled={busy || !link.trim()}>{busy ? 'Working…' : 'Open the link'}</button>
      </form>
      <p className="field-hint">Create an enrolment link in your server and paste it here. Most servers let one link be used once.{enrolled ? ' The PC leaves its present enrolment first, so remove the device in your server before you use a new link.' : ''}</p>
    </section>
  );
}

/** A server that shows a sign-in page before it gives the profile: the person does that part. */
function SignIn({ containerId, onDone }) {
  const notify = useStore((s) => s.notify);
  const [busy, setBusy] = useState(false);
  const act = async (action, content) => {
    setBusy(true);
    try {
      return (await api.manage(containerId, 'simulator', { action, content })).message;
    } catch (err) {
      return { problem: err.message };
    } finally {
      setBusy(false);
    }
  };
  const open = async () => {
    // Opened before the wait, or the browser takes it for a pop-up.
    const tab = window.open('about:blank', '_blank');
    const { url, problem } = await act('signin');
    if (!url || !/^https?:/.test(url)) {
      tab?.close();
      notify(problem || 'The phone got no sign-in page.', 'bad');
      await onDone();
      return;
    }
    const target = new URL(url);
    if (target.hostname === 'localhost') target.hostname = window.location.hostname;
    if (tab) {
      tab.opener = null;
      tab.location.replace(target.href);
    } else notify('The browser blocked the new tab. Allow pop-ups for Quay, then try again.', 'bad');
  };
  const take = async (file) => {
    if (!file) return;
    const { text: said, problem } = await act('profile', await asBase64(file));
    notify(problem || said, problem ? 'bad' : 'ok');
    await onDone();
  };
  return (
    <section>
      <h3>Sign in for the phone</h3>
      <ol className="sim-steps">
        <li>
          <p>Open the page the phone was sent to, and sign in. The address holds a token that may last only a few minutes.</p>
          <button type="button" className="btn btn-small btn-primary" disabled={busy} onClick={open}>Open the sign-in page</button>
        </li>
        <li>
          <p>Your browser downloads the enrolment profile (.mobileconfig) at the end. Give that file to the phone.</p>
          <label className={`btn btn-small${busy ? ' is-disabled' : ''}`}>
            Choose the profile
            <input type="file" className="sr-only" disabled={busy} onChange={(e) => { take(e.target.files[0]); e.target.value = ''; }} />
          </label>
        </li>
      </ol>
    </section>
  );
}

export default function SimulatorPanel({ svc, container }) {
  const stack = useStore((s) => s.stack);
  const matched = useStore((s) => s.matched);
  const drift = useStore((s) => s.checks.drift);
  const connected = useStore((s) => s.runtime.docker.connected);
  const openDialog = useStore((s) => s.openDialog);
  const notify = useStore((s) => s.notify);
  const running = Boolean(connected && container && isUp(statusOf(container)));
  const [state, setState] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const server = svc.kind in SIM_HOSTS;
  const containerId = container?.id;

  const read = useCallback(async () => {
    try {
      setState(await api.manageInfo(containerId, 'simulator'));
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, [containerId]);

  useEffect(() => {
    if (!running) return undefined;
    let stopped = false;
    let timer = null;
    const loop = async () => {
      if (!document.hidden) await read();
      if (!stopped) timer = setTimeout(loop, 2500);
    };
    loop();
    return () => { stopped = true; clearTimeout(timer); };
  }, [running, read]);

  const act = async (action) => {
    setBusy(action);
    try {
      const { message } = await api.manage(containerId, 'simulator', { action });
      notify(message, 'ok');
      await read();
    } catch (err) {
      notify(err.message, 'bad');
    } finally {
      setBusy('');
    }
  };

  // The services on the other end of this simulator's lines.
  const near = useMemo(() => (server
    ? stack.services.filter((s) => s.id !== svc.id && (depends(s, svc.id) || drift[s.id]?.some((d) => d.field === 'simulator')))
    : stack.services.filter((s) => depends(svc, s.id))), [stack, svc, drift, server]);
  const nano = svc.kind === 'iphone' ? near.find((s) => s.kind === 'nanomdm') : null;
  const stale = [svc, ...near].filter((s) => !matched[s.id] || drift[s.id]?.length).map((s) => s.id);
  const issues = useMemo(() => withSimulators(stack).issues.filter((i) => (i.service === svc.id || near.some((s) => s.id === i.service)) && !/reads its CA certificate/.test(i.message)), [stack, svc.id, near]);
  const missing = svc.kind === 'windows' && !near.length && !svc.env.some((e) => e.key === 'SERVER_URL' && e.value) ? 'This PC is not linked to a server. An enrolment link would then lead to the public address in it, which may be your real server.'
    : svc.kind === 'samsung' && !near.some((s) => s.kind === 'google-server') ? 'This phone needs the Google simulator. Add it from Add service, and Quay links the two.'
    : svc.kind === 'iphone' && !nano && !svc.env.some((e) => e.key === 'ENROLL_URL' && e.value) ? 'This phone has no server to enrol in. Draw a line from it to NanoMDM, or give it the address of an enrolment profile below.'
      : svc.kind === 'iphone' && !near.some((s) => s.kind === 'apple-server') ? 'No Apple simulator is linked, so no push can reach this phone. It asks the server every 15 seconds instead.' : '';

  return (
    <div className="pane simulator">
      <p className="muted">{ABOUT[svc.kind]}</p>

      {missing ? <p className="finding finding-info">{missing}</p> : null}
      {nano && !near.some((s) => s.kind === 'step-ca') ? <Trust nano={nano} /> : null}
      {near.filter((s) => s.kind === 'nanomdm').map((s) => <NanoTables key={s.id} svc={s} quiet />)}
      {issues.map((i, n) => <p key={n} className={`finding finding-${i.level}`}><strong>{i.service}</strong>: {i.message}</p>)}
      {connected && stale.length ? (
        <div className="finding finding-warn sim-trust">
          <p>{`What runs is not what the canvas says yet for ${stale.join(', ')}. Deploy to apply it.`}</p>
          <button type="button" className="btn btn-primary btn-small" onClick={() => openDialog({ type: 'deploy', services: stale })}><Rocket size={13} />Deploy {stale.length === 1 ? stale[0] : `these ${stale.length}`}</button>
        </div>
      ) : null}
      {!connected ? <p className="finding finding-info">Docker is not running, so the simulator is not either.</p> : null}
      {connected && container && !running ? <p className="finding finding-info">The simulator is stopped. Start it to see what arrives.</p> : null}
      {running && error ? <p className="finding finding-warn">{error}</p> : null}

      {running && state ? (
        <>
          <ul className="sim-checks">
            {state.checks.map((c) => (
              <li key={c.id} className={`tone-${TONE[c.state]}`}>
                <i className="lamp" />
                <div>
                  <span className="sim-question"><strong>{c.title}</strong><b>{ANSWER[c.state]}</b></span>
                  <p>{c.detail}</p>
                </div>
              </li>
            ))}
          </ul>
          {svc.kind === 'windows' ? <Enrol containerId={containerId} enrolled={state.checks[0].state === 'ok'} onDone={read} /> : null}
          {state.asks === 'signin' ? <SignIn containerId={containerId} onDone={read} /> : null}
          <div className="btn-row">
            {BUTTONS[svc.kind].map(([action, label]) => <button key={action} type="button" className="btn btn-small" disabled={Boolean(busy)} onClick={() => act(action)}>{busy === action ? 'Working…' : label}</button>)}
          </div>
          <section>
            <h3>What arrived</h3>
            {state.received.length ? state.received.map((r) => <Received key={r.id} item={r} />) : <p className="muted">Nothing yet. Settings show up here the moment they arrive.</p>}
          </section>
        </>
      ) : null}

      {server ? <Clients svc={svc} stack={stack} /> : null}
      {svc.kind === 'apple-server' && running && state ? <Tokens containerId={containerId} vpp={state.facts.vpp?.value || ''} onDone={read} /> : null}

      {svc.kind === 'windows' ? <WindowsServer svc={svc} stack={stack} /> : null}
      {svc.kind === 'iphone' ? <Attest svc={svc} stack={stack} /> : null}

      {SIM_SETTINGS[svc.kind].length ? (
        <section>
          <h3>Options</h3>
          {SIM_SETTINGS[svc.kind].map((f) => <Setting key={f.key} svc={svc} field={f} />)}
        </section>
      ) : null}

      {running && state ? (
        <>
          <section>
            <h3>Details for your server</h3>
            {Object.entries(state.facts).map(([k, f]) => <Fact key={k} fact={f} />)}
          </section>
          <section>
            <h3>Conversation</h3>
            {state.log.length ? (
              <ol className="sim-log">
                {state.log.map((l, i) => (
                  <li key={i} className={l.ok === true ? 'tone-ok' : l.ok === false ? 'tone-bad' : 'tone-off'}>
                    <i className="lamp" />
                    <span>{l.what}{l.times ? ` (${l.times} times)` : ''}{l.detail ? <em>{l.detail}</em> : null}</span>
                    <time>{clockTime(l.at)}</time>
                  </li>
                ))}
              </ol>
            ) : <p className="muted">Nothing has been said since it started.</p>}
          </section>
        </>
      ) : null}
    </div>
  );
}
