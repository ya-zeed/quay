import { useState } from 'react';
import { useStore } from '../store.js';

export default function Login() {
  const login = useStore((s) => s.login);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    const failure = await login(password);
    setBusy(false);
    if (failure) {
      setError(failure);
      setPassword('');
    }
  };

  return (
    <div className="boot">
      <form className="login" onSubmit={submit}>
        <div className="brand" aria-label="Quay">
          <svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true">
            <rect x="4" y="8" width="24" height="16" rx="2.5" fill="none" stroke="currentColor" strokeWidth="2.6" />
            <path d="M11 8v16M16 8v16M21 8v16" stroke="currentColor" strokeWidth="2.2" />
          </svg>
          <span>Quay</span>
        </div>
        <label className="field">
          <span className="field-label">Password</span>
          <input className={`input${error ? ' has-error' : ''}`} type="password" value={password} onChange={(e) => { setPassword(e.target.value); setError(''); }} autoFocus autoComplete="current-password" />
          {error ? <span className="field-error">{error}</span> : <span className="field-hint">The password set as QUAY_PASSWORD on the machine that runs Quay.</span>}
        </label>
        <button type="submit" className="btn btn-primary" disabled={busy || !password}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </div>
  );
}
