import React, { useState } from 'react';
import { Home, KeyRound, Lock, Tablet } from 'lucide-react';
import { api } from '../api';

export function AuthGate({ initialized, onAuthenticated }) {
  const [tab, setTab] = useState('password');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function handleSetup(e) {
    e.preventDefault();
    setError('');
    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      const res = await api.setupPassword(password);
      onAuthenticated(res);
    } catch (err) {
      setError(err.message || 'Could not complete setup.');
    } finally {
      setBusy(false);
    }
  }

  async function handleLogin(e) {
    e.preventDefault();
    setError('');
    if (!password) {
      setError('Please enter the parent password.');
      return;
    }
    setBusy(true);
    try {
      const res = await api.login(password);
      onAuthenticated(res);
    } catch (err) {
      setError(err.message || 'Invalid password.');
    } finally {
      setBusy(false);
    }
  }

  async function handlePair(e) {
    e.preventDefault();
    setError('');
    const cleaned = code.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (cleaned.length !== 6) {
      setError('Enter the 6-character pairing code from Settings on a parent phone or Mac.');
      return;
    }
    setBusy(true);
    try {
      const res = await api.pairKiosk(cleaned);
      onAuthenticated(res);
    } catch (err) {
      setError(err.message || 'Pairing code invalid or expired.');
    } finally {
      setBusy(false);
    }
  }

  if (!initialized) {
    return (
      <div className="auth-screen">
        <div className="auth-card">
          <div className="auth-brand">
            <div className="auth-logo">
              <Home size={28} />
            </div>
            <div>
              <h1 className="auth-title">Welcome to Family Hub</h1>
            </div>
          </div>
          <p className="auth-subtitle">
            Create a parent password to secure your family calendar, chores, and house Sonos controls.
          </p>

          {error && <div className="field-error" role="alert">{error}</div>}

          <form onSubmit={handleSetup}>
            <div className="field">
              <label className="field-label" htmlFor="setup-password">
                Parent Password (min 10 characters)
              </label>
              <input
                id="setup-password"
                type="password"
                className="input"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Choose a strong password (10+ characters)"
                required
                minLength={10}
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="setup-confirm">
                Confirm Password
              </label>
              <input
                id="setup-confirm"
                type="password"
                className="input"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Re-enter password"
                required
                minLength={10}
              />
            </div>

            <button type="submit" className="btn btn-primary auth-submit" disabled={busy}>
              <Lock size={18} />
              {busy ? 'Setting up…' : 'Create Family Hub'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="auth-screen">
      <div className="auth-card">
        <div className="auth-brand">
          <div className="auth-logo">
            <Home size={28} />
          </div>
          <div>
            <h1 className="auth-title">Family Hub</h1>
          </div>
        </div>
        <p className="auth-subtitle">
          Sign in as a parent or pair a wall tablet with a 6-character code.
        </p>

        <div className="auth-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'password'}
            className={tab === 'password' ? 'auth-tab active' : 'auth-tab'}
            onClick={() => {
              setTab('password');
              setError('');
            }}
          >
            <KeyRound size={17} />
            Parent Password
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'pair'}
            className={tab === 'pair' ? 'auth-tab active' : 'auth-tab'}
            onClick={() => {
              setTab('pair');
              setError('');
            }}
          >
            <Tablet size={17} />
            Pair This Tablet
          </button>
        </div>

        {error && <div className="field-error" role="alert">{error}</div>}

        {tab === 'password' ? (
          <form onSubmit={handleLogin}>
            <div className="field">
              <label className="field-label" htmlFor="login-password">
                Parent Password
              </label>
              <input
                id="login-password"
                type="password"
                className="input"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter parent password"
                required
              />
            </div>
            <button type="submit" className="btn btn-primary auth-submit" disabled={busy}>
              <Lock size={18} />
              {busy ? 'Signing in…' : 'Sign In'}
            </button>
          </form>
        ) : (
          <form onSubmit={handlePair}>
            <div className="field">
              <label className="field-label" htmlFor="pair-code">
                6-Character Pairing Code
              </label>
              <input
                id="pair-code"
                type="text"
                className="input pair-code-input"
                inputMode="text"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck="false"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
                placeholder="A1B2C3"
                required
              />
            </div>
            <button type="submit" className="btn btn-primary auth-submit" disabled={busy}>
              <Tablet size={18} />
              {busy ? 'Pairing tablet…' : 'Pair Kitchen Tablet'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
