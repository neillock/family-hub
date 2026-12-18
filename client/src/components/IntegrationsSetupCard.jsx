import React, { useCallback, useEffect, useState } from 'react';
import {
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Lightbulb,
  Music,
  RefreshCw,
  Shield,
  Sparkles,
  Speaker,
  Trash2,
} from 'lucide-react';
import { api } from '../api';

function StatusBadge({ connected, partial, label }) {
  const cls = connected
    ? 'int-badge int-badge--ok'
    : partial
      ? 'int-badge int-badge--warn'
      : 'int-badge int-badge--idle';
  return <span className={cls}>{label}</span>;
}

export function IntegrationsSetupCard({
  authRole,
  onlyServices = null,
  compact = false,
  onRefreshSonos,
  onRefreshTapo,
  onRefreshBootstrap,
  onToast,
  onError,
}) {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [openKey, setOpenKey] = useState(null);
  const [busyKey, setBusyKey] = useState(null);
  const [copiedUri, setCopiedUri] = useState('');

  // Sonos form
  const [sonosSeedIps, setSonosSeedIps] = useState('');
  const [sonosDefaultRoom, setSonosDefaultRoom] = useState('');

  // Spotify form
  const [spotifyClientId, setSpotifyClientId] = useState('');
  const [spotifyClientSecret, setSpotifyClientSecret] = useState('');
  const [spotifyRedirectUri, setSpotifyRedirectUri] = useState('http://127.0.0.1:8000/auth/spotify/callback');
  const [spotifyAuthUrl, setSpotifyAuthUrl] = useState('');
  const [spotifyCallbackInput, setSpotifyCallbackInput] = useState('');

  // Tapo form
  const [tapoUsername, setTapoUsername] = useState('');
  const [tapoPassword, setTapoPassword] = useState('');
  const [tapoExtraHosts, setTapoExtraHosts] = useState('');

  // Google form
  const [googleClientId, setGoogleClientId] = useState('');
  const [googleClientSecret, setGoogleClientSecret] = useState('');
  const [googleRedirectUri, setGoogleRedirectUri] = useState('http://127.0.0.1:8000/auth/google/callback');
  const [googleAuthUrl, setGoogleAuthUrl] = useState('');
  const [googleCallbackInput, setGoogleCallbackInput] = useState('');

  // Gemini form
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [geminiLimit, setGeminiLimit] = useState('100');

  const loadStatus = useCallback(async () => {
    if (authRole !== 'parent') return;
    try {
      const data = await api.getIntegrationsStatus();
      setStatus(data);
      setSonosSeedIps((data.sonos?.seedIps || []).join(', '));
      setSonosDefaultRoom(data.sonos?.defaultRoom || '');
      if (data.spotify?.redirectUri) setSpotifyRedirectUri(data.spotify.redirectUri);
      setTapoExtraHosts((data.tapo?.extraHosts || []).join(', '));
      if (data.google?.redirectUri) setGoogleRedirectUri(data.google.redirectUri);
      if (data.gemini?.dailyRequestLimit) setGeminiLimit(String(data.gemini.dailyRequestLimit));
    } catch (err) {
      onError?.(err.message || 'Could not load integration status');
    } finally {
      setLoading(false);
    }
  }, [authRole, onError]);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  if (authRole !== 'parent') return null;

  const showService = (key) => !Array.isArray(onlyServices) || onlyServices.includes(key);

  const toggleOpen = (key) => setOpenKey((prev) => (prev === key ? null : key));

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedUri(label);
      setTimeout(() => setCopiedUri(''), 2000);
      onToast?.('Copied to clipboard');
    } catch {
      onToast?.('Select and copy the URI manually');
    }
  }

  async function handleSonosScan(e) {
    e?.preventDefault?.();
    setBusyKey('sonos');
    try {
      const res = await api.configureSonosIntegration({
        seedIps: sonosSeedIps,
        defaultRoom: sonosDefaultRoom || undefined,
        scan: true,
      });
      setStatus(res.status);
      onRefreshSonos?.();
      if (res.scanError) {
        onError?.(res.scanError);
      } else if (res.discoveredCount > 0) {
        onToast?.(`Found ${res.discoveredCount} Sonos speaker${res.discoveredCount === 1 ? '' : 's'}!`);
      } else {
        onToast?.('No speakers found yet — try entering one speaker IP below.');
      }
    } catch (err) {
      onError?.(err.message || 'Sonos setup failed');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveSpotify(e) {
    e.preventDefault();
    setBusyKey('spotify-save');
    try {
      const res = await api.configureSpotifyIntegration({
        clientId: spotifyClientId,
        clientSecret: spotifyClientSecret,
        redirectUri: spotifyRedirectUri,
      });
      setStatus(res.status);
      setSpotifyClientSecret('');
      onToast?.('Spotify app credentials saved! Now click Sign in with Spotify.');
    } catch (err) {
      onError?.(err.message || 'Could not save Spotify credentials');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleStartSpotifyOAuth() {
    setBusyKey('spotify-oauth');
    try {
      const res = await api.getSpotifyAuthUrl();
      if (res?.url) {
        setSpotifyAuthUrl(res.url);
        window.open(res.url, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      onError?.(err.message || 'Could not start Spotify sign-in');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCompleteSpotifyOAuth(e) {
    e.preventDefault();
    if (!spotifyCallbackInput.trim()) return;
    setBusyKey('spotify-complete');
    try {
      await api.completeSpotifyAuth(spotifyCallbackInput.trim());
      setSpotifyCallbackInput('');
      setSpotifyAuthUrl('');
      await loadStatus();
      onToast?.('Spotify connected!');
    } catch (err) {
      onError?.(err.message || 'Could not finish Spotify sign-in');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveTapo(e) {
    e.preventDefault();
    setBusyKey('tapo');
    try {
      const res = await api.configureTapoIntegration({
        username: tapoUsername || undefined,
        password: tapoPassword || undefined,
        extraHosts: tapoExtraHosts,
        discover: true,
      });
      setStatus(res.status);
      setTapoPassword('');
      onRefreshTapo?.();
      if (res.discoverError) {
        onError?.(res.discoverError);
      } else {
        onToast?.(
          res.discoveredCount > 0
            ? `Tapo saved & discovered ${res.discoveredCount} device${res.discoveredCount === 1 ? '' : 's'}!`
            : 'Tapo saved! No devices found yet — check Third-Party Compatibility in the Tapo app.'
        );
      }
    } catch (err) {
      onError?.(err.message || 'Tapo setup failed');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleScanGovee() {
    setBusyKey('govee');
    try {
      const res = await api.scanGoveeIntegration();
      setStatus(res.status);
      onRefreshTapo?.();
      if (res.scanError) {
        onError?.(res.scanError);
      } else {
        onToast?.(
          res.discoveredCount > 0
            ? `Found ${res.discoveredCount} Govee LAN light${res.discoveredCount === 1 ? '' : 's'}!`
            : 'No Govee LAN lights responded — make sure LAN Control is enabled in Govee Home.'
        );
      }
    } catch (err) {
      onError?.(err.message || 'Govee scan failed');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveGoogle(e) {
    e.preventDefault();
    setBusyKey('google-save');
    try {
      const res = await api.configureGoogleIntegration({
        clientId: googleClientId,
        clientSecret: googleClientSecret,
        redirectUri: googleRedirectUri,
      });
      setStatus(res.status);
      setGoogleClientSecret('');
      onToast?.('Google OAuth credentials saved! Click Sign in with Google next.');
    } catch (err) {
      onError?.(err.message || 'Could not save Google credentials');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleStartGoogleOAuth() {
    setBusyKey('google-oauth');
    try {
      const res = await api.getGoogleAuthUrl();
      if (res?.url) {
        setGoogleAuthUrl(res.url);
        window.open(res.url, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      onError?.(err.message || 'Could not start Google Calendar sign-in');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCompleteGoogleOAuth(e) {
    e.preventDefault();
    if (!googleCallbackInput.trim()) return;
    setBusyKey('google-complete');
    try {
      await api.completeGoogleAuth(googleCallbackInput.trim());
      setGoogleCallbackInput('');
      setGoogleAuthUrl('');
      await loadStatus();
      onRefreshBootstrap?.();
      onToast?.('Google Calendar connected!');
    } catch (err) {
      onError?.(err.message || 'Could not finish Google sign-in');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveGemini(e) {
    e.preventDefault();
    setBusyKey('gemini');
    try {
      const res = await api.configureGeminiIntegration({
        apiKey: geminiApiKey || undefined,
        dailyRequestLimit: Number(geminiLimit) || 100,
      });
      setStatus(res.status);
      setGeminiApiKey('');
      onToast?.('Gemini Assistant updated!');
    } catch (err) {
      onError?.(err.message || 'Could not save Gemini key');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRemove(service, label) {
    setBusyKey(`remove-${service}`);
    try {
      const res = await api.removeIntegration(service);
      setStatus(res.status);
      onToast?.(`Cleared stored ${label} credentials`);
    } catch (err) {
      onError?.(err.message || `Could not clear ${label}`);
    } finally {
      setBusyKey(null);
    }
  }

  const sonosRooms = status?.sonos?.rooms || [];

  return (
    <div className={compact ? 'integrations-stack' : 'card settings-card integrations-card'}>
      {!compact && (
        <>
          <div className="int-header-row">
            <div>
              <h3>Guided Integrations Setup</h3>
              <p className="desc">
                Connect Sonos, Spotify, Tapo/Kasa, Govee, Google Calendar, or Gemini right from here —
                no SSH or manual <code>.env</code> editing needed. Credentials are encrypted locally on your Hub and never sent back to browsers.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={loadStatus}
              disabled={loading}
              aria-label="Refresh integration status"
            >
              <RefreshCw size={15} />
              <span>Refresh</span>
            </button>
          </div>
          <div className="int-security-note">
            <Shield size={15} />
            <span>Write-only encrypted local storage (<code>data/integrations.json</code>). Changes take effect immediately.</span>
          </div>
        </>
      )}

      {loading && !status ? (
        <p className="desc">Checking connected integrations…</p>
      ) : (
        <div className="int-accordion">
          {/* 1. SONOS */}
          {showService('sonos') && (
            <div className="int-item">
              <button
                type="button"
                className="int-item-head"
                onClick={() => toggleOpen('sonos')}
                aria-expanded={openKey === 'sonos'}
              >
                <div className="int-item-title">
                  <Speaker size={18} />
                  <div>
                    <div className="int-name">Sonos Speakers</div>
                    <div className="int-sub">
                      {sonosRooms.length > 0
                        ? `${sonosRooms.length} speaker${sonosRooms.length === 1 ? '' : 's'} discovered · Default: ${status?.sonos?.defaultRoom || 'First speaker'}`
                        : 'Auto-discovered on your home Wi-Fi — no account needed'}
                    </div>
                  </div>
                </div>
                <div className="int-item-right">
                  <StatusBadge
                    connected={sonosRooms.length > 0}
                    label={sonosRooms.length > 0 ? `${sonosRooms.length} Found` : 'Not Scanned'}
                  />
                  {openKey === 'sonos' ? <ChevronUp size={17} /> : <ChevronDown size={17} />}
                </div>
              </button>

              {openKey === 'sonos' && (
                <form className="int-item-body" onSubmit={handleSonosScan}>
                  <ol className="int-steps">
                    <li>Make sure your Hub and Sonos speakers are on the same home Wi-Fi network.</li>
                    <li>Click <strong>Scan Network for Sonos</strong> below.</li>
                    <li>
                      <strong>On a mesh router (Eero, Deco, UniFi) and nothing shows up?</strong> Open the Sonos app →
                      <em> Settings → About My System</em> → copy any <strong>one</strong> speaker IP address and paste it below.
                    </li>
                  </ol>
                  <div className="form-row">
                    <div className="form-field">
                      <label htmlFor="int-sonos-seeds">Fallback Speaker IP(s) (optional, comma-separated)</label>
                      <input
                        id="int-sonos-seeds"
                        type="text"
                        placeholder="e.g. 192.168.1.50"
                        value={sonosSeedIps}
                        onChange={(e) => setSonosSeedIps(e.target.value)}
                      />
                    </div>
                    <div className="form-field">
                      <label htmlFor="int-sonos-room">Default Room</label>
                      {sonosRooms.length > 0 ? (
                        <select
                          id="int-sonos-room"
                          value={sonosDefaultRoom}
                          onChange={(e) => setSonosDefaultRoom(e.target.value)}
                        >
                          {sonosRooms.map((r) => (
                            <option key={r.id} value={r.name}>
                              {r.name}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          id="int-sonos-room"
                          type="text"
                          placeholder="e.g. Living Room"
                          value={sonosDefaultRoom}
                          onChange={(e) => setSonosDefaultRoom(e.target.value)}
                        />
                      )}
                    </div>
                  </div>
                  <div className="int-actions">
                    <button type="submit" className="btn btn-primary btn-sm" disabled={busyKey === 'sonos'}>
                      <RefreshCw size={15} />
                      <span>{busyKey === 'sonos' ? 'Scanning…' : 'Save & Scan Network for Sonos'}</span>
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          {/* 2. SPOTIFY */}
          {showService('spotify') && (
            <div className="int-item">
              <button
                type="button"
                className="int-item-head"
                onClick={() => toggleOpen('spotify')}
                aria-expanded={openKey === 'spotify'}
              >
                <div className="int-item-title">
                  <Music size={18} />
                  <div>
                    <div className="int-name">Spotify → Sonos &amp; Jukebox</div>
                    <div className="int-sub">
                      {status?.spotify?.authenticated
                        ? `Connected as ${status.spotify.displayName || 'Spotify user'}`
                        : status?.spotify?.credentialsConfigured
                          ? 'App credentials saved — finish OAuth sign-in below'
                          : 'Search albums, playlists & library and play on any Sonos speaker'}
                    </div>
                  </div>
                </div>
                <div className="int-item-right">
                  <StatusBadge
                    connected={Boolean(status?.spotify?.authenticated)}
                    partial={Boolean(status?.spotify?.credentialsConfigured && !status?.spotify?.authenticated)}
                    label={
                      status?.spotify?.authenticated
                        ? 'Connected'
                        : status?.spotify?.credentialsConfigured
                          ? 'Sign-In Needed'
                          : 'Optional'
                    }
                  />
                  {openKey === 'spotify' ? <ChevronUp size={17} /> : <ChevronDown size={17} />}
                </div>
              </button>

              {openKey === 'spotify' && (
                <div className="int-item-body">
                  <ol className="int-steps">
                    <li>
                      Open the{' '}
                      <a
                        href="https://developer.spotify.com/dashboard"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="int-link"
                      >
                        Spotify Developer Dashboard <ExternalLink size={13} />
                      </a>{' '}
                      and click <strong>Create app</strong> (select <em>Web API</em>).
                    </li>
                    <li>
                      Add this exact <strong>Redirect URI</strong> in your Spotify app settings (Spotify requires <code>127.0.0.1</code> loopback, never a LAN IP):
                      <div className="int-copy-row">
                        <code>{spotifyRedirectUri}</code>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => copyText(spotifyRedirectUri, 'spotify')}
                        >
                          {copiedUri === 'spotify' ? <Check size={14} /> : <Copy size={14} />}
                          <span>{copiedUri === 'spotify' ? 'Copied' : 'Copy'}</span>
                        </button>
                      </div>
                    </li>
                    <li>Paste your <strong>Client ID</strong> and <strong>Client Secret</strong> below and click Save.</li>
                  </ol>

                  <form onSubmit={handleSaveSpotify}>
                    <div className="form-row">
                      <div className="form-field">
                        <label htmlFor="int-sp-id">
                          Client ID {status?.spotify?.clientIdMasked ? `(Saved: ${status.spotify.clientIdMasked})` : ''}
                        </label>
                        <input
                          id="int-sp-id"
                          type="text"
                          placeholder="Paste Spotify Client ID"
                          value={spotifyClientId}
                          onChange={(e) => setSpotifyClientId(e.target.value)}
                        />
                      </div>
                      <div className="form-field">
                        <label htmlFor="int-sp-secret">
                          Client Secret {status?.spotify?.hasClientSecret ? '(Saved — leave blank to keep)' : ''}
                        </label>
                        <input
                          id="int-sp-secret"
                          type="password"
                          autoComplete="new-password"
                          placeholder="Paste Spotify Client Secret"
                          value={spotifyClientSecret}
                          onChange={(e) => setSpotifyClientSecret(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="form-field">
                      <label htmlFor="int-sp-redirect">Redirect URI</label>
                      <input
                        id="int-sp-redirect"
                        type="url"
                        value={spotifyRedirectUri}
                        onChange={(e) => setSpotifyRedirectUri(e.target.value)}
                      />
                    </div>
                    <div className="int-actions">
                      <button type="submit" className="btn btn-primary btn-sm" disabled={busyKey === 'spotify-save'}>
                        <span>{busyKey === 'spotify-save' ? 'Saving…' : 'Save Spotify App'}</span>
                      </button>
                      {status?.spotify?.credentialsConfigured && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={handleStartSpotifyOAuth}
                          disabled={busyKey === 'spotify-oauth'}
                        >
                          <ExternalLink size={14} />
                          <span>Sign in with Spotify</span>
                        </button>
                      )}
                      {status?.spotify?.credentialsConfigured && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => handleRemove('spotify', 'Spotify')}
                          disabled={busyKey === 'remove-spotify'}
                        >
                          <Trash2 size={14} />
                          <span>Remove</span>
                        </button>
                      )}
                    </div>
                  </form>

                  {status?.spotify?.credentialsConfigured && !status?.spotify?.authenticated && (
                    <form className="int-oauth-paste" onSubmit={handleCompleteSpotifyOAuth}>
                      <label htmlFor="int-sp-cb">
                        Step 4: After authorising on Spotify, your browser will jump to a <code>127.0.0.1</code> page that won&apos;t load — copy the full URL from your browser address bar and paste it here:
                      </label>
                      <div className="int-copy-row">
                        <input
                          id="int-sp-cb"
                          type="text"
                          placeholder="http://127.0.0.1:8000/auth/spotify/callback?code=..."
                          value={spotifyCallbackInput}
                          onChange={(e) => setSpotifyCallbackInput(e.target.value)}
                        />
                        <button
                          type="submit"
                          className="btn btn-primary btn-sm"
                          disabled={busyKey === 'spotify-complete' || !spotifyCallbackInput.trim()}
                        >
                          <span>Connect</span>
                        </button>
                      </div>
                      {spotifyAuthUrl && (
                        <p className="int-hint">
                          Popup blocked?{' '}
                          <a href={spotifyAuthUrl} target="_blank" rel="noopener noreferrer" className="int-link">
                            Open Spotify authorisation link
                          </a>
                        </p>
                      )}
                    </form>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 3. TAPO / KASA */}
          {showService('tapo') && (
            <div className="int-item">
              <button
                type="button"
                className="int-item-head"
                onClick={() => toggleOpen('tapo')}
                aria-expanded={openKey === 'tapo'}
              >
                <div className="int-item-title">
                  <Lightbulb size={18} />
                  <div>
                    <div className="int-name">Tapo &amp; Kasa Smart Lights / Plugs</div>
                    <div className="int-sub">
                      {status?.tapo?.configured
                        ? `${status.tapo.deviceCount} device${status.tapo.deviceCount === 1 ? '' : 's'} discovered (${status.tapo.usernameMasked})`
                        : 'Local LAN control for TP-Link Tapo & Kasa plugs and bulbs'}
                    </div>
                  </div>
                </div>
                <div className="int-item-right">
                  <StatusBadge
                    connected={Boolean(status?.tapo?.configured && status?.tapo?.deviceCount > 0)}
                    partial={Boolean(status?.tapo?.configured && status?.tapo?.deviceCount === 0)}
                    label={
                      status?.tapo?.configured
                        ? status.tapo.deviceCount > 0
                          ? `${status.tapo.deviceCount} Devices`
                          : 'Configured'
                        : 'Optional'
                    }
                  />
                  {openKey === 'tapo' ? <ChevronUp size={17} /> : <ChevronDown size={17} />}
                </div>
              </button>

              {openKey === 'tapo' && (
                <form className="int-item-body" onSubmit={handleSaveTapo}>
                  <ol className="int-steps">
                    <li>
                      In the <strong>Tapo</strong> mobile app, open <em>Me → Third-Party Services → Third-Party Compatibility</em> and switch it <strong>ON</strong> (required for local LAN control).
                    </li>
                    <li>Enter your TP-Link / Tapo email &amp; password below and click <strong>Save &amp; Discover</strong>.</li>
                  </ol>
                  <div className="form-row">
                    <div className="form-field">
                      <label htmlFor="int-tapo-user">
                        TP-Link / Tapo Email {status?.tapo?.usernameMasked ? `(Saved: ${status.tapo.usernameMasked})` : ''}
                      </label>
                      <input
                        id="int-tapo-user"
                        type="email"
                        placeholder="you@example.com"
                        value={tapoUsername}
                        onChange={(e) => setTapoUsername(e.target.value)}
                      />
                    </div>
                    <div className="form-field">
                      <label htmlFor="int-tapo-pass">
                        Password {status?.tapo?.hasPassword ? '(Saved — leave blank to keep)' : ''}
                      </label>
                      <input
                        id="int-tapo-pass"
                        type="password"
                        autoComplete="new-password"
                        placeholder="Tapo account password"
                        value={tapoPassword}
                        onChange={(e) => setTapoPassword(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="form-field">
                    <label htmlFor="int-tapo-hosts">Extra Device IPs (optional, for devices missed by UDP broadcast)</label>
                    <input
                      id="int-tapo-hosts"
                      type="text"
                      placeholder="e.g. 192.168.1.60, 192.168.1.61"
                      value={tapoExtraHosts}
                      onChange={(e) => setTapoExtraHosts(e.target.value)}
                    />
                  </div>
                  <div className="int-actions">
                    <button type="submit" className="btn btn-primary btn-sm" disabled={busyKey === 'tapo'}>
                      <RefreshCw size={15} />
                      <span>{busyKey === 'tapo' ? 'Discovering…' : 'Save & Discover Tapo Devices'}</span>
                    </button>
                    {status?.tapo?.configured && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => handleRemove('tapo', 'Tapo')}
                        disabled={busyKey === 'remove-tapo'}
                      >
                        <Trash2 size={14} />
                        <span>Remove</span>
                      </button>
                    )}
                  </div>
                </form>
              )}
            </div>
          )}

          {/* 4. GOVEE */}
          {showService('govee') && (
            <div className="int-item">
              <button
                type="button"
                className="int-item-head"
                onClick={() => toggleOpen('govee')}
                aria-expanded={openKey === 'govee'}
              >
                <div className="int-item-title">
                  <Lightbulb size={18} />
                  <div>
                    <div className="int-name">Govee LAN Lights</div>
                    <div className="int-sub">
                      {status?.govee?.deviceCount > 0
                        ? `${status.govee.deviceCount} Govee light${status.govee.deviceCount === 1 ? '' : 's'} discovered`
                        : 'Direct local Wi-Fi control — no Govee cloud password required'}
                    </div>
                  </div>
                </div>
                <div className="int-item-right">
                  <StatusBadge
                    connected={(status?.govee?.deviceCount || 0) > 0}
                    label={
                      (status?.govee?.deviceCount || 0) > 0
                        ? `${status.govee.deviceCount} Found`
                        : 'Optional'
                    }
                  />
                  {openKey === 'govee' ? <ChevronUp size={17} /> : <ChevronDown size={17} />}
                </div>
              </button>

              {openKey === 'govee' && (
                <div className="int-item-body">
                  <ol className="int-steps">
                    <li>Open the <strong>Govee Home</strong> app → select your light → tap the gear icon → turn <strong>LAN Control ON</strong>.</li>
                    <li>Click <strong>Scan LAN for Govee Lights</strong> below.</li>
                  </ol>
                  <div className="int-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={handleScanGovee}
                      disabled={busyKey === 'govee'}
                    >
                      <RefreshCw size={15} />
                      <span>{busyKey === 'govee' ? 'Scanning…' : 'Scan LAN for Govee Lights'}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 5. GOOGLE CALENDAR */}
          {showService('google') && (
            <div className="int-item">
              <button
                type="button"
                className="int-item-head"
                onClick={() => toggleOpen('google')}
                aria-expanded={openKey === 'google'}
              >
                <div className="int-item-title">
                  <Calendar size={18} />
                  <div>
                    <div className="int-name">Google Calendar (Two-Way Sync)</div>
                    <div className="int-sub">
                      {status?.google?.connected
                        ? `Connected (${status.google.email || `${status.google.calendarCount} calendars`})`
                        : status?.google?.credentialsConfigured
                          ? 'OAuth credentials saved — sign in with Google below'
                          : 'Two-way family calendar sync (or use free read-only iCal URLs in Settings)'}
                    </div>
                  </div>
                </div>
                <div className="int-item-right">
                  <StatusBadge
                    connected={Boolean(status?.google?.connected)}
                    partial={Boolean(status?.google?.credentialsConfigured && !status?.google?.connected)}
                    label={
                      status?.google?.connected
                        ? 'Connected'
                        : status?.google?.credentialsConfigured
                          ? 'Sign-In Needed'
                          : 'Optional'
                    }
                  />
                  {openKey === 'google' ? <ChevronUp size={17} /> : <ChevronDown size={17} />}
                </div>
              </button>

              {openKey === 'google' && (
                <div className="int-item-body">
                  <ol className="int-steps">
                    <li>
                      In{' '}
                      <a
                        href="https://console.cloud.google.com/apis/credentials"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="int-link"
                      >
                        Google Cloud Console <ExternalLink size={13} />
                      </a>
                      , enable the <strong>Google Calendar API</strong> and create an <strong>OAuth Client ID</strong> (Web Application) with this Redirect URI:
                      <div className="int-copy-row">
                        <code>{googleRedirectUri}</code>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => copyText(googleRedirectUri, 'google')}
                        >
                          {copiedUri === 'google' ? <Check size={14} /> : <Copy size={14} />}
                          <span>{copiedUri === 'google' ? 'Copied' : 'Copy'}</span>
                        </button>
                      </div>
                    </li>
                    <li>Paste your Client ID &amp; Client Secret below, save, then click <strong>Sign in with Google</strong>.</li>
                  </ol>

                  <form onSubmit={handleSaveGoogle}>
                    <div className="form-row">
                      <div className="form-field">
                        <label htmlFor="int-gc-id">
                          Google Client ID {status?.google?.clientIdMasked ? `(Saved: ${status.google.clientIdMasked})` : ''}
                        </label>
                        <input
                          id="int-gc-id"
                          type="text"
                          placeholder="...apps.googleusercontent.com"
                          value={googleClientId}
                          onChange={(e) => setGoogleClientId(e.target.value)}
                        />
                      </div>
                      <div className="form-field">
                        <label htmlFor="int-gc-secret">
                          Client Secret {status?.google?.hasClientSecret ? '(Saved — leave blank to keep)' : ''}
                        </label>
                        <input
                          id="int-gc-secret"
                          type="password"
                          autoComplete="new-password"
                          placeholder="Paste Google Client Secret"
                          value={googleClientSecret}
                          onChange={(e) => setGoogleClientSecret(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="int-actions">
                      <button type="submit" className="btn btn-primary btn-sm" disabled={busyKey === 'google-save'}>
                        <span>{busyKey === 'google-save' ? 'Saving…' : 'Save Google OAuth'}</span>
                      </button>
                      {status?.google?.credentialsConfigured && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={handleStartGoogleOAuth}
                          disabled={busyKey === 'google-oauth'}
                        >
                          <ExternalLink size={14} />
                          <span>Sign in with Google</span>
                        </button>
                      )}
                      {status?.google?.credentialsConfigured && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => handleRemove('google', 'Google Calendar')}
                          disabled={busyKey === 'remove-google'}
                        >
                          <Trash2 size={14} />
                          <span>Remove</span>
                        </button>
                      )}
                    </div>
                  </form>

                  {status?.google?.credentialsConfigured && !status?.google?.connected && (
                    <form className="int-oauth-paste" onSubmit={handleCompleteGoogleOAuth}>
                      <label htmlFor="int-gc-cb">
                        Paste the full <code>127.0.0.1</code> callback URL after approving access on Google:
                      </label>
                      <div className="int-copy-row">
                        <input
                          id="int-gc-cb"
                          type="text"
                          placeholder="http://127.0.0.1:8000/auth/google/callback?code=..."
                          value={googleCallbackInput}
                          onChange={(e) => setGoogleCallbackInput(e.target.value)}
                        />
                        <button
                          type="submit"
                          className="btn btn-primary btn-sm"
                          disabled={busyKey === 'google-complete' || !googleCallbackInput.trim()}
                        >
                          <span>Connect</span>
                        </button>
                      </div>
                      {googleAuthUrl && (
                        <p className="int-hint">
                          Popup blocked?{' '}
                          <a href={googleAuthUrl} target="_blank" rel="noopener noreferrer" className="int-link">
                            Open Google authorisation link
                          </a>
                        </p>
                      )}
                    </form>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 6. GEMINI AI */}
          {showService('gemini') && (
            <div className="int-item">
              <button
                type="button"
                className="int-item-head"
                onClick={() => toggleOpen('gemini')}
                aria-expanded={openKey === 'gemini'}
              >
                <div className="int-item-title">
                  <Sparkles size={18} />
                  <div>
                    <div className="int-name">Gemini Home Assistant</div>
                    <div className="int-sub">
                      {status?.gemini?.configured
                        ? `Active · Daily cap: ${status.gemini.dailyRequestLimit} requests (${status.gemini.todayRequests} used today)`
                        : 'Optional voice & text assistant for calendar, lights & Sonos'}
                    </div>
                  </div>
                </div>
                <div className="int-item-right">
                  <StatusBadge
                    connected={Boolean(status?.gemini?.configured)}
                    label={status?.gemini?.configured ? 'Active' : 'Optional'}
                  />
                  {openKey === 'gemini' ? <ChevronUp size={17} /> : <ChevronDown size={17} />}
                </div>
              </button>

              {openKey === 'gemini' && (
                <form className="int-item-body" onSubmit={handleSaveGemini}>
                  <ol className="int-steps">
                    <li>
                      Create an API key in{' '}
                      <a
                        href="https://aistudio.google.com/apikey"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="int-link"
                      >
                        Google AI Studio <ExternalLink size={13} />
                      </a>
                      .
                    </li>
                    <li>Paste it below (stored encrypted locally, never exposed to wall tablets).</li>
                  </ol>
                  <div className="form-row">
                    <div className="form-field">
                      <label htmlFor="int-gem-key">
                        Gemini API Key {status?.gemini?.hasApiKey ? '(Saved — enter new key to replace)' : ''}
                      </label>
                      <input
                        id="int-gem-key"
                        type="password"
                        autoComplete="new-password"
                        placeholder="AIza..."
                        value={geminiApiKey}
                        onChange={(e) => setGeminiApiKey(e.target.value)}
                      />
                    </div>
                    <div className="form-field">
                      <label htmlFor="int-gem-limit">Daily Request Cap</label>
                      <input
                        id="int-gem-limit"
                        type="number"
                        min={5}
                        max={1000}
                        value={geminiLimit}
                        onChange={(e) => setGeminiLimit(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="int-actions">
                    <button type="submit" className="btn btn-primary btn-sm" disabled={busyKey === 'gemini'}>
                      <span>{busyKey === 'gemini' ? 'Saving…' : 'Save Gemini Settings'}</span>
                    </button>
                    {status?.gemini?.configured && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => handleRemove('gemini', 'Gemini')}
                        disabled={busyKey === 'remove-gemini'}
                      >
                        <Trash2 size={14} />
                        <span>Remove Key</span>
                      </button>
                    )}
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
