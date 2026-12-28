import { useCallback, useEffect, useMemo, useState } from 'react';
import { Copy, Dices, Download, Eye, EyeOff, Link2, Lock, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import {
  ADMIN_LOGINS, LOGINS, SAFE_PASSWORD, SAFE_PASSWORD_HINT, addObserveKeys, clearMqttTls, clearRedisPassword, collectorsOn, connectService, connectionFor, expand,
  hasObserveKeys, manageMqtt, mqttCertificate, mqttManaged, mqttSettings, mqttUsers, fixNanoStorage, nanoCa, nanoDsnFor, nanoDsnValue, nanoCaPath, nanoStorageClash, pemCertificates, redisHasPassword, removeMqttUser, sendTelemetryTo,
  setMqttPlain, setMqttTls, setMqttUser, setNanoCa, setRedisPassword, valueOf,
} from '../../shared/manage.js';
import { isUp, statusOf } from '../../shared/runtime.js';
import NanoTables from './NanoTables.jsx';
import { api } from '../api.js';
import { useStore } from '../store.js';
import { bytes, copyText, download, since } from '../format.js';

// Unambiguous characters only, all safe inside a URL and a start command.
export function generatePassword(length = 24) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const random = crypto.getRandomValues(new Uint32Array(length));
  return Array.from(random, (n) => alphabet[n % alphabet.length]).join('');
}

// With onChange it is an ordinary field. With onCommit it edits a saved value: it keeps a
// draft and saves on blur, Enter or Generate, so half-typed passwords never reach the canvas.
function PasswordInput({ value, onChange, onCommit, label = 'Password', placeholder = 'password' }) {
  const [shown, setShown] = useState(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const current = onCommit ? draft : value;
  const change = (v) => (onCommit ? setDraft(v) : onChange(v));
  return (
    <div className="pw">
      <input
        className="input mono"
        type={shown ? 'text' : 'password'}
        value={current}
        placeholder={placeholder}
        aria-label={label}
        onChange={(e) => change(e.target.value)}
        onBlur={() => onCommit && draft !== value && onCommit(draft)}
        onKeyDown={(e) => onCommit && e.key === 'Enter' && e.currentTarget.blur()}
        spellCheck={false}
        autoComplete="new-password"
      />
      <button type="button" className="icon-btn" title={shown ? 'Hide' : 'Show'} onClick={() => setShown((s) => !s)}>{shown ? <EyeOff size={14} /> : <Eye size={14} />}</button>
      <button
        type="button"
        className="icon-btn"
        title="Make a random password"
        onClick={() => {
          const next = generatePassword();
          setShown(true);
          if (onCommit) onCommit(next);
          else onChange(next);
        }}
      >
        <Dices size={15} />
      </button>
    </div>
  );
}

// A plain text field for a saved value, saved on blur or Enter.
function CommitText({ value, onCommit, label }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <input className="input mono" value={draft} aria-label={label} onChange={(e) => setDraft(e.target.value)} onBlur={() => draft !== value && onCommit(draft)} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} spellCheck={false} autoComplete="off" />
  );
}

// A value that may hold a password: hidden until asked for, with a copy button.
function Secret({ label, value, secret = true }) {
  const notify = useStore((s) => s.notify);
  const [shown, setShown] = useState(!secret);
  // Picking another login can turn a plain address into one that carries a password: hide it again.
  useEffect(() => setShown(!secret), [secret, value]);
  return (
    <div className="secret-row">
      <span className="muted">{label}</span>
      <code className="mono">{shown ? value : value.replace(/(:\/\/[^:@/]*:)[^@]+@/, '$1••••••@')}</code>
      {secret ? <button type="button" className="icon-btn" title={shown ? 'Hide the password' : 'Show the password'} onClick={() => setShown((s) => !s)}>{shown ? <EyeOff size={14} /> : <Eye size={14} />}</button> : <span className="icon-gap" />}
      <button type="button" className="icon-btn" title="Copy" onClick={async () => { if (await copyText(value)) notify(`Copied the ${label.toLowerCase()} address.`); }}><Copy size={14} /></button>
    </div>
  );
}

// A destructive button that asks once more before it acts.
function Confirm({ label, question, action, onConfirm, disabled }) {
  const [open, setOpen] = useState(false);
  if (!open) return <button type="button" className="icon-btn" title={label} aria-label={label} disabled={disabled} onClick={() => setOpen(true)}><Trash2 size={14} /></button>;
  return (
    <span className="confirm-inline">
      <span>{question}</span>
      <button type="button" className="btn btn-danger" onClick={() => { setOpen(false); onConfirm(); }}>{action}</button>
      <button type="button" className="btn" onClick={() => setOpen(false)}>Keep</button>
    </span>
  );
}

/** The variables that hold the service's first-run login, editable in one place. */
function Login({ svc, deployed }) {
  const updateService = useStore((s) => s.updateService);
  const def = ADMIN_LOGINS[svc.kind];
  const rows = [
    def.user && ['User', def.user, false],
    def.password && ['Password', def.password, true],
    def.database && ['Database', def.database, false],
    def.root && ['Root password', def.root, true],
  ].filter(Boolean).filter(([, key]) => svc.env.some((e) => e.key === key));
  if (!rows.length) return null;
  const set = (key, value) => updateService(svc.id, (s) => { s.env.find((e) => e.key === key).value = value; });
  const data = ['postgres', 'mysql', 'mariadb', 'mongo', 'rabbitmq'].includes(svc.kind);
  const live = ['postgres', 'mysql', 'mariadb'].includes(svc.kind);
  return (
    <section>
      <h3>Login</h3>
      <div className="login-grid">
        {rows.map(([label, key, secret]) => (
          <label key={key} className="field">
            <span className="field-label">{label} <span className="mono muted">{key}</span></span>
            {secret
              ? <PasswordInput value={svc.env.find((e) => e.key === key).value} label={label} onCommit={(v) => set(key, v)} />
              : <CommitText value={svc.env.find((e) => e.key === key).value} label={label} onCommit={(v) => set(key, v)} />}
          </label>
        ))}
      </div>
      {data && deployed ? (
        <p className="field-hint">
          The image reads these only when it creates its data for the first time. This service already has a container, so changing them here does not change the
          running {svc.kind === 'rabbitmq' ? 'broker' : 'database'}.{live ? ' To change a password in the running database, use Users below; Quay updates the variable for you.' : ''}
        </p>
      ) : data ? <p className="field-hint">Used when the service first starts and creates its data.</p> : null}
    </section>
  );
}

/** Databases and users inside a running PostgreSQL, MySQL or MariaDB. */
function SqlAdmin({ svc, container, onLogin }) {
  const stack = useStore((s) => s.stack);
  const notify = useStore((s) => s.notify);
  const updateService = useStore((s) => s.updateService);
  const def = LOGINS[svc.kind];
  const postgres = svc.kind === 'postgres';
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [dbName, setDbName] = useState('');
  const [dbOwner, setDbOwner] = useState('');
  const [userName, setUserName] = useState('');
  const [userPass, setUserPass] = useState('');
  const [userDb, setUserDb] = useState('');
  const [editing, setEditing] = useState(null); // user whose password is being changed
  const [newPass, setNewPass] = useState('');

  const load = useCallback(() => {
    setError('');
    api.manageInfo(container.id, svc.kind).then(setInfo).catch((err) => setError(err.message));
  }, [container.id, svc.kind]);
  useEffect(load, [load]);

  const call = async (body, after) => {
    setBusy(true);
    try {
      const { message } = await api.manage(container.id, svc.kind, body);
      notify(message, 'ok');
      after?.();
      load();
    } catch (err) {
      notify(err.message, 'bad');
    } finally {
      setBusy(false);
    }
  };

  const mainUser = valueOf(stack, svc, def.user) || info?.mainUser;
  const changePassword = (user) => call({ action: 'setPassword', name: user.name, host: user.host, password: newPass }, () => {
    // Keep the canvas in step when it is the login the variables describe.
    if (user.name === valueOf(stack, svc, def.user) && svc.env.some((e) => e.key === def.password)) {
      updateService(svc.id, (s) => { s.env.find((e) => e.key === def.password).value = newPass; });
    }
    setEditing(null);
    setNewPass('');
  });

  if (error) return <section><h3>Databases and users</h3><p className="finding finding-warn">{error}</p><button type="button" className="btn" onClick={load}><RefreshCw size={14} />Try again</button></section>;
  if (!info) return <section><h3>Databases and users</h3><p className="muted">Reading the database…</p></section>;

  return (
    <>
      <section>
        <h3>Databases <span className="muted head-note">{postgres ? 'PostgreSQL' : svc.kind === 'mariadb' ? 'MariaDB' : 'MySQL'} {info.version}</span></h3>
        <ul className="admin-list">
          {info.databases.map((d) => (
            <li key={d.name}>
              <span className="mono">{d.name}</span>
              <span className="muted">{bytes(d.size)}{d.owner ? `, owned by ${d.owner}` : ''}</span>
              {d.protected ? <span className="tag">system</span> : (
                <Confirm label={`Delete database ${d.name}`} question={`Delete ${d.name} and everything in it?`} action="Delete database" disabled={busy} onConfirm={() => call({ action: 'dropDatabase', name: d.name })} />
              )}
            </li>
          ))}
        </ul>
        <form className="admin-form" onSubmit={(e) => { e.preventDefault(); call({ action: 'createDatabase', name: dbName.trim(), owner: dbOwner || undefined }, () => setDbName('')); }}>
          <input className="input mono" value={dbName} onChange={(e) => setDbName(e.target.value)} placeholder="new_database" aria-label="Name of the new database" spellCheck={false} />
          {postgres ? (
            <select className="input" value={dbOwner} onChange={(e) => setDbOwner(e.target.value)} aria-label="Owner">
              <option value="">Owner: {mainUser}</option>
              {info.users.filter((u) => u.name !== mainUser).map((u) => <option key={u.name} value={u.name}>Owner: {u.name}</option>)}
            </select>
          ) : null}
          <button type="submit" className="btn" disabled={busy || !dbName.trim()}><Plus size={14} />Create database</button>
        </form>
      </section>

      <section>
        <h3>Users</h3>
        <ul className="admin-list">
          {info.users.map((u) => {
            const key = `${u.name}@${u.host || ''}`;
            const locked = u.name === 'root' && !postgres;
            return (
              <li key={key} className={editing === key ? 'is-editing' : ''}>
                <span className="mono">{u.name}{u.host && u.host !== '%' ? <span className="muted">@{u.host}</span> : null}</span>
                <span className="muted">{u.superuser ? 'administrator' : ''}{u.name === mainUser ? `${u.superuser ? ', ' : ''}the login in Variables` : ''}</span>
                {editing === key ? (
                  <span className="admin-edit">
                    <PasswordInput value={newPass} onChange={setNewPass} label={`New password for ${u.name}`} placeholder="new password" />
                    <button type="button" className="btn btn-primary" disabled={busy || !newPass} onClick={() => changePassword(u)}><Save size={14} />Save</button>
                    <button type="button" className="btn" onClick={() => { setEditing(null); setNewPass(''); }}>Cancel</button>
                  </span>
                ) : (
                  <>
                    {locked ? <span className="tag" title="Set MYSQL_ROOT_PASSWORD under Login before the first deploy">set in Login</span> : <button type="button" className="btn btn-small" disabled={busy} onClick={() => { setEditing(key); setNewPass(''); }}>Change password</button>}
                    {u.name === info.mainUser || locked ? <span className="icon-gap" /> : (
                      <Confirm label={`Delete user ${u.name}`} question={`Delete the user ${u.name}?`} action="Delete user" disabled={busy} onConfirm={() => call({ action: 'dropUser', name: u.name, host: u.host })} />
                    )}
                  </>
                )}
              </li>
            );
          })}
        </ul>
        <form
          className="admin-form admin-form-user"
          onSubmit={(e) => {
            e.preventDefault();
            const created = { user: userName.trim(), password: userPass, database: userDb };
            call({ action: 'createUser', name: created.user, password: created.password, database: created.database || undefined }, () => {
              onLogin(created);
              setUserName('');
              setUserPass('');
            });
          }}
        >
          <input className="input mono" value={userName} onChange={(e) => setUserName(e.target.value)} placeholder="new_user" aria-label="Name of the new user" spellCheck={false} />
          <PasswordInput value={userPass} onChange={setUserPass} label="Password of the new user" />
          <select className="input" value={userDb} onChange={(e) => setUserDb(e.target.value)} aria-label="Database the user gets full access to">
            <option value="">No database yet</option>
            {info.databases.filter((d) => !d.protected).map((d) => <option key={d.name} value={d.name}>Full access to {d.name}</option>)}
          </select>
          <button type="submit" className="btn" disabled={busy || !userName.trim() || !userPass}><Plus size={14} />Create user</button>
        </form>
        <p className="field-hint">
          These act on the running database on this machine, at once. They are not written into the compose file, so repeat them on the production database, or
          create the same users there in its own first-run script.
        </p>
      </section>
    </>
  );
}

/** Redis: a password set on the canvas, and what the running server holds. */
function RedisAdmin({ svc, container, running }) {
  const editStack = useStore((s) => s.editStack);
  const notify = useStore((s) => s.notify);
  const hasPassword = redisHasPassword(svc);
  const [password, setPassword] = useState('');
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmFlush, setConfirmFlush] = useState(false);

  const load = useCallback(() => {
    if (!running) return;
    setError('');
    api.manageInfo(container.id, 'redis').then(setInfo).catch((err) => setError(err.message));
  }, [running, container?.id]);
  useEffect(load, [load]);

  const apply = () => {
    let changed = [];
    editStack((stack) => { changed = setRedisPassword(stack, svc.id, password); });
    setPassword('');
    notify(`Redis now asks for a password.${changed.length ? ` Updated ${changed.join(', ')} to sign in.` : ''} Redeploy${changed.length ? ' these services' : ' it'} to apply.`, 'ok');
  };
  const remove = () => {
    let changed = [];
    editStack((stack) => { changed = clearRedisPassword(stack, svc.id); });
    notify(`Redis no longer asks for a password.${changed.length ? ` Updated ${changed.join(', ')}.` : ''} Redeploy to apply.`);
  };
  const act = async (action) => {
    setBusy(true);
    try {
      const { message } = await api.manage(container.id, 'redis', { action });
      notify(message, 'ok');
      load();
    } catch (err) {
      notify(err.message, 'bad');
    } finally {
      setBusy(false);
      setConfirmFlush(false);
    }
  };

  return (
    <>
      <section>
        <h3>Password</h3>
        <p className="muted">{hasPassword ? 'Clients must send the password to use this Redis.' : 'This Redis has no password: anything that can reach its port can read and write it.'}</p>
        <div className="admin-form">
          <PasswordInput value={password} onChange={setPassword} placeholder={hasPassword ? 'new password' : 'password'} />
          <button type="button" className="btn btn-primary" disabled={!SAFE_PASSWORD.test(password)} onClick={apply}>{hasPassword ? 'Change password' : 'Set password'}</button>
          {hasPassword ? <button type="button" className="btn" onClick={remove}>Remove password</button> : null}
        </div>
        <p className="field-hint">
          {password && !SAFE_PASSWORD.test(password) ? SAFE_PASSWORD_HINT : 'Quay adds it to the start command and the health check, and puts it into the redis:// addresses of the services that use this Redis. It takes effect on the next deploy.'}
        </p>
      </section>

      {running ? (
        <section>
          <h3>Right now {info ? <span className="muted head-note">Redis {info.version}</span> : null}</h3>
          {error ? <p className="finding finding-warn">{error}</p> : !info ? <p className="muted">Asking Redis…</p> : (
            <>
              <dl className="facts">
                <dt>Keys</dt><dd>{info.keys.toLocaleString()}{info.databases.length > 1 ? ` across ${info.databases.length} databases` : ''}</dd>
                <dt>Memory</dt><dd>{info.memory}{info.memoryLimit ? ` of ${info.memoryLimit}` : ''}</dd>
                <dt>Clients</dt><dd>{info.clients}</dd>
                <dt>Saved to disk</dt><dd>{info.appendOnly ? 'Every write is logged (append-only file). ' : ''}{info.lastSave ? `Last snapshot ${since(new Date(info.lastSave).toISOString())} ago${info.lastSaveOk ? '' : ', and it failed'}.` : 'No snapshot yet.'}</dd>
              </dl>
              <div className="btn-row">
                <button type="button" className="btn" disabled={busy} onClick={() => act('save')}><Save size={14} />Save a snapshot now</button>
                <button type="button" className="btn" onClick={load}><RefreshCw size={14} />Refresh</button>
                {!confirmFlush ? <button type="button" className="btn btn-danger-quiet" disabled={busy || !info.keys} onClick={() => setConfirmFlush(true)}><Trash2 size={14} />Delete every key</button> : null}
              </div>
              {confirmFlush ? (
                <div className="btn-row confirm-row">
                  <span>Delete all {info.keys.toLocaleString()} keys in this Redis? This cannot be undone.</span>
                  <button type="button" className="btn btn-danger" onClick={() => act('flushAll')}>Delete every key</button>
                  <button type="button" className="btn" onClick={() => setConfirmFlush(false)}>Keep them</button>
                </div>
              ) : null}
            </>
          )}
        </section>
      ) : null}
    </>
  );
}

/** The broker's mqtts listener: its certificate, and whether the unencrypted listener stays. */
function MqttEncryption({ svc }) {
  const updateService = useStore((s) => s.updateService);
  const notify = useStore((s) => s.notify);
  const settings = mqttSettings(svc);
  const pem = mqttCertificate(svc);
  const [names, setNames] = useState(`${svc.id}, localhost, 127.0.0.1`);
  const [own, setOwn] = useState(false);
  const [cert, setCert] = useState('');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [facts, setFacts] = useState(null);

  // Read what the stored certificate is for, so the panel can say who it covers and when it ends.
  useEffect(() => {
    let alive = true;
    setFacts(null);
    if (settings.tls && pem) api.inspectCertificate(pem).then((f) => alive && setFacts(f)).catch(() => {});
    return () => { alive = false; };
  }, [settings.tls, pem]);

  const apply = (certPem, keyPem, selfSigned, message) => {
    updateService(svc.id, (s) => setMqttTls(s, certPem, keyPem, { selfSigned }));
    setOwn(false);
    setCert('');
    setKey('');
    notify(`${message} MQTTS listens on port 8883. Redeploy ${svc.id} to apply.`, 'ok');
  };
  const make = async () => {
    setBusy(true);
    try {
      const made = await api.selfSigned(names.split(/[,\s]+/).filter(Boolean));
      apply(made.cert, made.key, true, `Made a self-signed certificate for ${made.names.join(', ')}.`);
    } catch (err) {
      notify(err.message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  const useOwn = async () => {
    setBusy(true);
    try {
      const info = await api.inspectCertificate(cert, key);
      apply(cert, key, info.selfSigned, `Using your certificate for ${info.names.join(', ') || 'the broker'}.`);
    } catch (err) {
      notify(err.message, 'bad');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h3>Encryption (MQTTS)</h3>
      {settings.tls ? (
        <>
          <p className="muted">
            <Lock size={13} className="inline-icon" />MQTTS is on, on port 8883.
            {facts ? ` The certificate covers ${facts.names.join(', ') || 'no names'} and ends on ${facts.expires.slice(0, 10)} (${facts.daysLeft} days).${facts.selfSigned ? ' It is self-signed.' : ` Issued by ${facts.issuer || 'your authority'}.`}` : ''}
          </p>
          <label className="check">
            <input type="checkbox" checked={settings.plain} onChange={(e) => updateService(svc.id, (s) => setMqttPlain(s, e.target.checked))} />
            <span>Also keep the unencrypted listener on port 1883<small>{settings.plain ? 'On: older clients keep working, but traffic on 1883 is not encrypted.' : 'Off: every client must use mqtts on 8883.'}</small></span>
          </label>
          <div className="btn-row">
            <button type="button" className="btn" onClick={() => download(`${svc.id}-mqtts.crt`, pem, 'application/x-pem-file')}><Download size={14} />Download the certificate</button>
            <button type="button" className="btn" onClick={() => setOwn((v) => !v)}>Replace the certificate</button>
            <button type="button" className="btn btn-danger-quiet" onClick={() => { updateService(svc.id, (s) => clearMqttTls(s)); notify(`MQTTS is off. Redeploy ${svc.id} to apply.`); }}>Turn MQTTS off</button>
          </div>
          {facts?.selfSigned ? (
            <p className="field-hint">
              Clients do not trust a self-signed certificate on their own. Give them the downloaded file as their CA certificate, and connect with one of the names it covers.
            </p>
          ) : null}
        </>
      ) : (
        <>
          <p className="muted">Off. Clients connect on port 1883 and everything, passwords included, travels unencrypted.</p>
          <div className="admin-form">
            <input className="input mono" value={names} onChange={(e) => setNames(e.target.value)} aria-label="Names the certificate covers" spellCheck={false} />
            <button type="button" className="btn btn-primary" disabled={busy || !names.trim()} onClick={make}><Lock size={14} />Turn on with a self-signed certificate</button>
          </div>
          <p className="field-hint">
            List every name or address clients use to reach the broker: the service name for other services, plus the server's domain or IP address for devices outside.
            Or <button type="button" className="link-btn" onClick={() => setOwn((v) => !v)}>use a certificate of your own</button>, for example one issued by step-ca.
          </p>
        </>
      )}
      {own ? (
        <div className="own-cert">
          <label className="field">
            <span className="field-label">Certificate (PEM, with any intermediate certificates after it)</span>
            <textarea className="input mono" rows={5} value={cert} onChange={(e) => setCert(e.target.value)} placeholder="-----BEGIN CERTIFICATE-----" spellCheck={false} />
          </label>
          <label className="field">
            <span className="field-label">Private key (PEM, without a passphrase)</span>
            <textarea className="input mono" rows={5} value={key} onChange={(e) => setKey(e.target.value)} placeholder="-----BEGIN PRIVATE KEY-----" spellCheck={false} />
          </label>
          <div className="btn-row">
            <button type="button" className="btn btn-primary" disabled={busy || !cert.trim() || !key.trim()} onClick={useOwn}>Use this certificate</button>
            <button type="button" className="btn" onClick={() => setOwn(false)}>Cancel</button>
          </div>
        </div>
      ) : null}
      <p className="field-hint">The certificate and key are stored as two variables (the key as a secret), so they reach production through <span className="mono">.env</span> like the passwords.</p>
    </section>
  );
}

/** NanoMDM 0.9+: a variable that doubles a storage flag stops it at start. Offers the rename. */
function NanoStorage({ svc }) {
  const editStack = useStore((s) => s.editStack);
  const notify = useStore((s) => s.notify);
  const clash = nanoStorageClash(svc);
  if (!clash.length) return null;
  const fix = () => {
    let renamed = [];
    editStack((stack) => { renamed = fixNanoStorage(stack, svc.id); });
    notify(renamed.length ? `Renamed ${renamed.join(', ')}. Redeploy ${svc.id} to apply.` : 'Nothing to rename.', renamed.length ? 'ok' : undefined);
  };
  return (
    <section>
      <h3>Storage setting</h3>
      <p className="finding finding-warn">
        NanoMDM 0.9 and newer read <span className="mono">{clash.join(', ')}</span> from the environment as well as from the start command.
        The value arrives twice and NanoMDM stops with "must have same number of storage and DSN flags".
      </p>
      <div className="btn-row">
        <button type="button" className="btn btn-primary" onClick={fix}>Rename the variable</button>
      </div>
      <p className="field-hint">The value stays the same. Only the name changes, here and wherever another service refers to it.</p>
    </section>
  );
}

/** NanoMDM: the CA certificate it checks device certificates against, kept on the canvas. */
function NanoCa({ svc }) {
  const updateService = useStore((s) => s.updateService);
  const notify = useStore((s) => s.notify);
  const stack = useStore((s) => s.stack);
  const matched = useStore((s) => s.matched);
  const stored = nanoCa(svc);
  const where = nanoCaPath(svc);
  const [text, setText] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [facts, setFacts] = useState(null);
  const count = pemCertificates(stored).length;
  // A step-ca on this canvas that is running can hand over its own certificates.
  const authority = stack.services.find((s) => s.kind === 'step-ca' && matched[s.id]?.state === 'running');

  useEffect(() => {
    let alive = true;
    setFacts(null);
    const first = pemCertificates(stored)[0];
    if (first) api.inspectCertificate(first).then((f) => alive && setFacts(f)).catch(() => {});
    return () => { alive = false; };
  }, [stored]);

  const save = (pem, from) => {
    try {
      let removed = [];
      const blocks = pemCertificates(pem).length;
      if (!blocks) throw new Error('Paste the certificate as text, from "-----BEGIN CERTIFICATE-----" to "-----END CERTIFICATE-----".');
      updateService(svc.id, (s) => { removed = setNanoCa(s, pem); });
      setText('');
      setEditing(false);
      notify(`Saved ${blocks} certificate${blocks === 1 ? '' : 's'}${from ? ` from ${from}` : ''}.${removed.length ? ` The folder mount ${removed.join(', ')} is replaced by this file.` : ''} Redeploy ${svc.id} to apply.`, 'ok');
    } catch (err) {
      notify(err.message, 'bad');
    }
  };
  const fromAuthority = async () => {
    setBusy(true);
    try {
      const got = await api.manageInfo(matched[authority.id].id, 'step-ca');
      save(got.certificates, authority.id);
    } catch (err) {
      notify(err.message, 'bad');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h3>CA certificate</h3>
      {stored ? (
        <p className="muted">
          <Lock size={13} className="inline-icon" />Quay delivers {count === 1 ? 'one certificate' : `${count} certificates`} to <span className="mono">{where}</span>.
          {facts ? ` The first is ${facts.names[0] || facts.issuer || 'unnamed'} and ends on ${facts.expires.slice(0, 10)} (${facts.daysLeft} days).` : ''}
        </p>
      ) : (
        <p className="muted">
          NanoMDM reads its CA certificate from <span className="mono">{where}</span> and stops at start when the file is missing.
          It only accepts devices whose identity certificate was issued by this CA, usually your SCEP or step-ca authority.
        </p>
      )}
      <div className="btn-row">
        {!editing ? <button type="button" className={`btn${stored ? '' : ' btn-primary'}`} onClick={() => setEditing(true)}>{stored ? 'Replace the certificate' : 'Paste the certificate'}</button> : null}
        {authority ? <button type="button" className="btn" disabled={busy} onClick={fromAuthority}>Use the certificates of {authority.id}</button> : null}
        {stored ? <button type="button" className="btn" onClick={() => download(`${svc.id}-ca.pem`, stored, 'application/x-pem-file')}><Download size={14} />Download</button> : null}
      </div>
      {editing ? (
        <div className="own-cert">
          <label className="field">
            <span className="field-label">CA certificate (PEM; add intermediate certificates after it)</span>
            <textarea className="input mono" rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder="-----BEGIN CERTIFICATE-----" spellCheck={false} />
          </label>
          <div className="btn-row">
            <button type="button" className="btn btn-primary" disabled={!text.trim()} onClick={() => save(text)}><Save size={14} />Save certificate</button>
            <button type="button" className="btn" onClick={() => { setEditing(false); setText(''); }}>Cancel</button>
          </div>
        </div>
      ) : null}
      <p className="field-hint">
        The certificate is kept on the canvas and handed to Docker with the deploy, so no folder on the server is needed.
        The handoff bundle carries it as <span className="mono">nanomdm-ca.pem</span>.
      </p>
    </section>
  );
}

/** MQTT: who may connect, set on the canvas and written into the broker's configuration. */
function MqttAdmin({ svc }) {
  const updateService = useStore((s) => s.updateService);
  const notify = useStore((s) => s.notify);
  const managed = mqttManaged(svc);
  const users = mqttUsers(svc);
  const settings = mqttSettings(svc);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');

  if (!managed) {
    return (
      <section>
        <h3>Users and login</h3>
        <p className="muted">This broker reads a configuration file you maintain yourself, so Quay cannot add users to it.</p>
        <button type="button" className="btn btn-primary" onClick={() => updateService(svc.id, (s) => manageMqtt(s))}>Let Quay write the configuration</button>
        <p className="field-hint">Quay then writes <span className="mono">mosquitto.conf</span> and a small start script, and stops mounting your own file. Users, the login rule and the WebSocket listener are set here.</p>
      </section>
    );
  }

  const add = () => {
    try {
      updateService(svc.id, (s) => {
        setMqttUser(s, name.trim(), password);
        // The first user usually means the broker should stop accepting strangers.
        if (!mqttUsers(svc).length) s.mqtt = { ...s.mqtt, anonymous: false };
      });
      notify(`Added the MQTT user ${name.trim()}.${users.length ? '' : ' The broker now asks for a login.'} Redeploy ${svc.id} to apply.`, 'ok');
      setName('');
      setPassword('');
    } catch (err) {
      notify(err.message, 'bad');
    }
  };
  const valid = /^[A-Za-z0-9_]{1,32}$/.test(name.trim()) && SAFE_PASSWORD.test(password);

  return (
    <>
      <section>
        <h3>Who may connect</h3>
        <label className="check">
          <input type="checkbox" checked={!settings.anonymous} onChange={(e) => updateService(svc.id, (s) => { s.mqtt = { ...s.mqtt, anonymous: !e.target.checked }; })} />
          <span>Ask for a user name and password<small>{settings.anonymous ? 'Off: anyone who can reach the port may publish and subscribe.' : users.length ? 'On: only the users below can connect.' : 'On, but there are no users yet, so nothing can connect. Add one below.'}</small></span>
        </label>
        {svc.ports.some((p) => String(p.container) === '9001') ? (
          <label className="check">
            <input type="checkbox" checked={settings.websockets} onChange={(e) => updateService(svc.id, (s) => { s.mqtt = { ...s.mqtt, websockets: e.target.checked }; })} />
            <span>WebSocket listener on port 9001<small>For browsers and web apps that speak MQTT over WebSocket.</small></span>
          </label>
        ) : null}
      </section>
      <section>
        <h3>Users</h3>
        {users.length ? (
          <ul className="admin-list">
            {users.map((u) => (
              <li key={u.name}>
                <span className="mono">{u.name}</span>
                <span className="muted mono">MQTT_USER_{u.name}</span>
                <PasswordInput
                  value={u.password}
                  label={`Password of ${u.name}`}
                  onCommit={(v) => {
                    if (!SAFE_PASSWORD.test(v)) notify(SAFE_PASSWORD_HINT, 'bad');
                    else updateService(svc.id, (s) => { s.env.find((e) => e.key === `MQTT_USER_${u.name}`).value = v; });
                  }}
                />
                <Confirm label={`Remove user ${u.name}`} question={`Remove the user ${u.name}?`} action="Remove user" onConfirm={() => updateService(svc.id, (s) => removeMqttUser(s, u.name))} />
              </li>
            ))}
          </ul>
        ) : <p className="muted">No users yet.</p>}
        <form className="admin-form" onSubmit={(e) => { e.preventDefault(); if (valid) add(); }}>
          <input className="input mono" value={name} onChange={(e) => setName(e.target.value)} placeholder="user_name" aria-label="Name of the new MQTT user" spellCheck={false} />
          <PasswordInput value={password} onChange={setPassword} label="Password of the new MQTT user" />
          <button type="submit" className="btn" disabled={!valid}><Plus size={14} />Add user</button>
        </form>
        <p className="field-hint">
          {password && !SAFE_PASSWORD.test(password) ? SAFE_PASSWORD_HINT : 'Each user is a secret variable; the broker builds its password file from them when it starts, so the same users exist on production. Redeploy to apply a change.'}
        </p>
      </section>
      <MqttEncryption svc={svc} />
    </>
  );
}

/** Hands this service's address and login to another service on the canvas. */
function Connect({ svc, created }) {
  const stack = useStore((s) => s.stack);
  const editStack = useStore((s) => s.editStack);
  const notify = useStore((s) => s.notify);
  const def = LOGINS[svc.kind];
  const others = stack.services.filter((s) => s.id !== svc.id);
  const apps = others.filter((s) => ['nestjs', 'node', 'php', 'angular', 'custom'].includes(s.kind));
  const [target, setTarget] = useState((apps[0] || others[0])?.id || '');
  const [mode, setMode] = useState('url');
  const [name, setName] = useState('');
  const [who, setWho] = useState('main');
  const [plain, setPlain] = useState(false);
  const [style, setStyle] = useState(''); // for S3 storage: '' = an S3 SDK, 'minio' = the MinIO client
  const bothListeners = svc.kind === 'mqtt' && mqttSettings(svc).tls && mqttSettings(svc).plain;
  const logins = useMemo(() => {
    const list = [{ id: 'main', label: svc.kind === 'mqtt' ? 'No login' : 'The main login', login: undefined }];
    if (svc.kind === 'mqtt') for (const u of mqttUsers(svc)) list.push({ id: `mqtt:${u.name}`, label: u.name, login: { mqttUser: u.name } });
    for (const c of created) list.push({ id: `new:${c.user}`, label: `${c.user}${c.database ? ` on ${c.database}` : ''} (just created)`, login: c });
    return list;
  }, [svc, created]);
  useEffect(() => {
    if (!logins.some((l) => l.id === who)) setWho('main');
    // Offer the newest login first: a user is usually created in order to be used.
    else if (svc.kind === 'mqtt' && who === 'main' && logins.length > 1) setWho(logins[1].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logins.length]);
  useEffect(() => { if (created.length) setWho(`new:${created[created.length - 1].user}`); }, [created]);

  const login = logins.find((l) => l.id === who)?.login;
  const conn = connectionFor(svc, login, { plain: bothListeners && plain, style });
  const single = mode === 'url' && !conn.partsOnly;
  const fallback = single ? def.urlVar : conn.prefix || def.prefix;
  // NanoMDM reads its database address from its start command, so it gets its own variable.
  const nanoKey = nanoDsnFor(svc, stack.services.find((s) => s.id === target));
  const preview = nanoKey
    ? [[nanoKey, nanoDsnValue(conn.url)]]
    : single ? [[(name || fallback).toUpperCase(), conn.url]] : conn.parts.map((p) => [`${(name || fallback).toUpperCase()}${p.suffix}`, p.value]);
  const published = svc.ports.find((p) => p.access !== 'internal' && p.host !== '' && p.host != null && String(p.container) === String(conn.port));
  const real = expand(stack, svc, conn.url);

  const add = () => {
    let set = [];
    editStack((st) => { set = connectService(st, svc.id, target, { mode, name: name.trim() || undefined, login, plain: bothListeners && plain, style }); });
    notify(`Added ${set.join(', ')} to ${target} and linked it to ${svc.id}.`, 'ok');
  };

  return (
    <>
      {others.length ? (
        <section>
          <h3>Connect a service</h3>
          <div className="connect-grid">
            <label className="field">
              <span className="field-label">Service that needs it</span>
              <select className="input" value={target} onChange={(e) => setTarget(e.target.value)}>
                {others.map((s) => <option key={s.id} value={s.id}>{s.id}</option>)}
              </select>
            </label>
            {logins.length > 1 ? (
              <label className="field">
                <span className="field-label">Signs in as</span>
                <select className="input" value={who} onChange={(e) => setWho(e.target.value)}>
                  {logins.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
                </select>
              </label>
            ) : null}
            {bothListeners ? (
              <label className="field">
                <span className="field-label">Over</span>
                <select className="input" value={plain ? 'plain' : 'tls'} onChange={(e) => setPlain(e.target.value === 'plain')}>
                  <option value="tls">MQTTS, encrypted (port 8883)</option>
                  <option value="plain">MQTT, not encrypted (port 1883)</option>
                </select>
              </label>
            ) : null}
            {def.s3 ? (
              <div className="field">
                <span className="field-label">For</span>
                <div className="segmented segmented-sm" role="radiogroup" aria-label="Which client library the service uses">
                  <button type="button" role="radio" aria-checked={style === ''} className={style === '' ? 'is-on' : ''} onClick={() => { setStyle(''); setName(''); }}>An S3 SDK</button>
                  <button type="button" role="radio" aria-checked={style === 'minio'} className={style === 'minio' ? 'is-on' : ''} onClick={() => { setStyle('minio'); setName(''); }}>The MinIO client</button>
                </div>
              </div>
            ) : null}
            {conn.partsOnly || nanoKey ? null : (
              <div className="field">
                <span className="field-label">As</span>
                <div className="segmented segmented-sm" role="radiogroup" aria-label="How the address is written">
                  <button type="button" role="radio" aria-checked={mode === 'url'} className={mode === 'url' ? 'is-on' : ''} onClick={() => { setMode('url'); setName(''); }}>One address</button>
                  <button type="button" role="radio" aria-checked={mode === 'parts'} className={mode === 'parts' ? 'is-on' : ''} onClick={() => { setMode('parts'); setName(''); }}>Separate variables</button>
                </div>
              </div>
            )}
            {nanoKey ? null : (
              <label className="field">
                <span className="field-label">{single ? 'Variable name' : 'Names start with'}</span>
                <input className="input mono" value={name} onChange={(e) => setName(e.target.value)} placeholder={fallback} spellCheck={false} autoComplete="off" />
              </label>
            )}
          </div>
          <dl className="connect-preview">
            {preview.map(([key, value]) => (<div key={key}><dt className="mono">{key}</dt><dd className="mono">{value.replace(/(:\/\/[^:@/]*:)(?!\$\{\{)[^@]+@/, '$1••••••@')}</dd></div>))}
          </dl>
          {def.s3 ? (
            <p className="field-hint">
              {style === 'minio'
                ? <>The MinIO client (the <span className="mono">minio</span> package) takes the host name alone and refuses one that starts with <span className="mono">http://</span>. In the app, read the port as a number and the SSL value as true or false.</>
                : <>The AWS SDK and most S3 libraries take the endpoint as a full address. If the service uses the <span className="mono">minio</span> package, choose The MinIO client instead.</>}
            </p>
          ) : null}
          {nanoKey ? (
            <p className="field-hint">
              NanoMDM takes its database address from its start command. Quay writes it to <span className="mono">{nanoKey}</span>, points <span className="mono">-storage-dsn</span> at it,
              and adds <span className="mono">sslmode=disable</span> because this PostgreSQL does not use TLS inside the stack. The user must exist in the running database: create it under Databases and users above.
            </p>
          ) : null}
          <button type="button" className="btn btn-primary" disabled={!target} onClick={add}><Link2 size={14} />Add to {target || 'a service'}</button>
          <p className="field-hint">
            Values written as <span className="mono">{'${{'}{svc.id}.NAME{'}}'}</span> follow this service: change the password here and every connected service gets the new one at the next deploy.
            {single ? ' If a password contains characters such as @ or /, use separate variables instead.' : ''}
          </p>
        </section>
      ) : null}
      <section>
        <h3>Addresses</h3>
        <Secret label="From another service" value={real} secret={conn.hasSecret} />
        {published ? <Secret label="From this machine" value={real.replace(`${svc.id}:${conn.port}`, `localhost:${published.host}`)} secret={conn.hasSecret} /> : <p className="muted">Not published on this machine. Give it a host port under Settings to connect from outside Docker.</p>}
      </section>
    </>
  );
}

/** For an app: where its traces, metrics and logs go. */
function Observability({ svc }) {
  const stack = useStore((s) => s.stack);
  const editStack = useStore((s) => s.editStack);
  const openDialog = useStore((s) => s.openDialog);
  const select = useStore((s) => s.select);
  const notify = useStore((s) => s.notify);
  const collectors = collectorsOn(stack);
  const endpoint = svc.env.find((e) => e.key === 'OTEL_EXPORTER_OTLP_ENDPOINT')?.value;
  const observe = hasObserveKeys(svc);
  return (
    <>
      <section>
        <h3>Send telemetry to a collector</h3>
        <p className="muted">
          {endpoint ? <>This service exports OpenTelemetry data to <span className="mono">{endpoint}</span>.</> : 'OpenTelemetry traces, metrics and logs, kept on your own servers (SigNoz, or any OTLP collector on the canvas).'}
        </p>
        {collectors.length ? (
          <div className="btn-row">
            {collectors.map((c) => (
              <button
                type="button"
                key={c.id}
                className="btn"
                onClick={() => {
                  editStack((st) => sendTelemetryTo(st, svc.id, c.id));
                  notify(`${svc.id} now sends OpenTelemetry data to ${c.id}. The app also needs the OpenTelemetry SDK installed; redeploy to apply.`, 'ok');
                }}
              >
                <Link2 size={14} />Send to {c.id}
              </button>
            ))}
          </div>
        ) : (
          <button type="button" className="btn" onClick={() => openDialog({ type: 'guide', guide: 'signoz' })}>Add SigNoz to the canvas…</button>
        )}
        <p className="field-hint">
          Sets <span className="mono">OTEL_EXPORTER_OTLP_ENDPOINT</span>, <span className="mono">OTEL_EXPORTER_OTLP_PROTOCOL</span> and <span className="mono">OTEL_SERVICE_NAME</span>, and joins
          the collector's network. The app must load the OpenTelemetry SDK, for example by starting with
          <span className="mono"> node --require @opentelemetry/auto-instrumentations-node/register dist/main.js</span>.
        </p>
      </section>
      {svc.kind === 'nestjs' ? (
        <section>
          <h3>NestJS Observe</h3>
          <p className="muted">
            The hosted monitoring service from the NestJS team. There is nothing to run here: the <span className="mono">@nestjs/observe</span> package inside your app sends its
            requests, errors, logs and traces to their cloud.
          </p>
          {observe ? (
            <button type="button" className="btn" onClick={() => select(svc.id, 'variables')}>Fill in the two keys under Variables</button>
          ) : (
            <button type="button" className="btn" onClick={() => { editStack((st) => addObserveKeys(st.services.find((s) => s.id === svc.id))); notify('Added OBSERVE_APP_KEY and OBSERVE_APP_SECRET as empty secrets. Paste the values from your Observe dashboard under Variables.', 'ok'); }}>
              <Plus size={14} />Add the Observe keys
            </button>
          )}
          <ol className="steps">
            <li>In the app's source: <span className="mono">npm install @nestjs/observe</span>, then <span className="mono">npx @nestjs/observe link</span> to get the two keys.</li>
            <li>Put them in <span className="mono">OBSERVE_APP_KEY</span> and <span className="mono">OBSERVE_APP_SECRET</span>. They are secrets, so the production export keeps them in <span className="mono">.env</span>.</li>
            <li>Rebuild the image and redeploy.</li>
          </ol>
          <p className="finding finding-warn">
            Observe is not self-hosted: your app's telemetry leaves your servers and is stored by NestJS in the United States (AWS us-east-1). It has a free tier and paid plans.
          </p>
        </section>
      ) : null}
    </>
  );
}

export default function ManagePanel({ svc, container }) {
  const probes = useStore((s) => s.checks.probes[svc.id]);
  const connected = useStore((s) => s.runtime.docker.connected);
  const running = Boolean(connected && container && isUp(statusOf(container, probes)));
  // Users created in the running database during this visit, offered when connecting a service.
  const [created, setCreated] = useState([]);
  useEffect(() => setCreated([]), [svc.id]);
  const sql = ['postgres', 'mysql', 'mariadb'].includes(svc.kind);
  const app = svc.kind === 'nestjs' || svc.kind === 'node';

  return (
    <div className="pane manage">
      {app ? <Observability svc={svc} /> : null}
      {svc.kind === 'redis' ? <RedisAdmin svc={svc} container={container} running={running} /> : null}
      {svc.kind === 'mqtt' ? <MqttAdmin svc={svc} /> : null}
      {svc.kind === 'nanomdm' ? <NanoStorage svc={svc} /> : null}
      {svc.kind === 'nanomdm' ? <NanoTables svc={svc} /> : null}
      {svc.kind === 'nanomdm' ? <NanoCa svc={svc} /> : null}
      {ADMIN_LOGINS[svc.kind] && svc.kind !== 'redis' ? <Login svc={svc} deployed={Boolean(container)} /> : null}
      {sql && running ? <SqlAdmin svc={svc} container={container} onLogin={(c) => setCreated((list) => [...list.filter((x) => x.user !== c.user), c])} /> : null}
      {sql && !running ? (
        <section>
          <h3>Databases and users</h3>
          <p className="muted">{container ? 'Start this service to create databases and users in it.' : 'Deploy this service to create databases and users in it.'}</p>
        </section>
      ) : null}
      {LOGINS[svc.kind] ? <Connect svc={svc} created={created} /> : null}
    </div>
  );
}
