import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  Nfc,
  RefreshCw,
  Send,
  Shield,
  Smartphone,
} from 'lucide-react';
import { api } from '../api';

export function NfcTapSetupCard({ authRole, onOpenQuickDrop, onToast, onError }) {
  const [token, setToken] = useState('');
  const [recentDrops, setRecentDrops] = useState([]);
  const [devices, setDevices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [revealToken, setRevealToken] = useState(false);
  const [copiedKey, setCopiedKey] = useState('');
  const [selectedTarget, setSelectedTarget] = useState('all');
  const [senderName, setSenderName] = useState('iPhone');
  const [busy, setBusy] = useState(false);

  const loadConfig = useCallback(async () => {
    if (authRole !== 'parent') return;
    try {
      const [cfg, devRes] = await Promise.all([
        api.getDropConfig(),
        api.getDevices().catch(() => ({ devices: [] })),
      ]);
      setToken(cfg?.token || '');
      setRecentDrops(Array.isArray(cfg?.recentDrops) ? cfg.recentDrops : []);
      const tablets = (devRes?.devices || []).filter(
        (d) => d.deviceType === 'fire_tablet' || d.role === 'kiosk'
      );
      setDevices(tablets);
    } catch (err) {
      onError?.(err.message || 'Could not load NFC Quick Drop settings');
    } finally {
      setLoading(false);
    }
  }, [authRole, onError]);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  if (authRole !== 'parent') return null;

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://familyhub.local:3456';
  const endpointUrl = `${origin}/api/drop`;
  const writableNfcUrl = `${origin}/?drop=1&target=${encodeURIComponent(selectedTarget)}`;
  const maskedToken = token ? `${token.slice(0, 6)}••••••••••••••••${token.slice(-4)}` : '';

  async function copyValue(val, key, label) {
    try {
      await navigator.clipboard.writeText(val);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 2000);
      onToast?.(`Copied ${label}`);
    } catch {
      onToast?.(`Select and copy the ${label} manually`);
    }
  }

  async function handleRotateToken() {
    setBusy(true);
    try {
      const res = await api.rotateDropToken();
      setToken(res?.token || '');
      setRevealToken(true);
      onToast?.('Rotated Quick Drop token — update your iPhone Shortcut with the new token.');
    } catch (err) {
      onError?.(err.message || 'Could not rotate token');
    } finally {
      setBusy(false);
    }
  }

  async function handleSendTestDrop() {
    setBusy(true);
    try {
      await api.sendQuickDrop({
        content: 'Tap-to-Share is working! Try beaming a Spotify link, web link, photo, or note.',
        sender: senderName.trim() || 'iPhone',
        target: selectedTarget,
      });
      onToast?.('Test drop sent — look at your Fire tablet!');
      loadConfig();
    } catch (err) {
      onError?.(err.message || 'Could not send test drop');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card settings-card nfc-setup-card">
      <div className="nfc-head-row">
        <div>
          <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Nfc size={19} />
            <span>Tap-to-Share (NFC Card &amp; iPhone Shortcuts)</span>
          </h3>
          <p className="desc">
            Tap your iPhone against any NFC card or bezel sticker to beam <strong>Spotify links</strong> (Play Now / Add to Shelf choice), <strong>web links</strong>, <strong>Screensaver photos</strong>, or <strong>quick notes</strong> straight onto a Fire tablet.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {onOpenQuickDrop && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onOpenQuickDrop(selectedTarget)}
            >
              <Smartphone size={15} />
              <span>Quick Drop Now</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={handleSendTestDrop}
          >
            <Send size={15} />
            <span>Send Test to Tablet</span>
          </button>
        </div>
      </div>

      {loading ? (
        <p className="desc">Loading Quick Drop settings…</p>
      ) : (
        <>
          <div className="field-row" style={{ marginTop: 12 }}>
            <div className="field">
              <label className="field-label" htmlFor="nfc-target-select">Which tablet is this NFC card on?</label>
              <select
                id="nfc-target-select"
                className="select"
                value={selectedTarget}
                onChange={(e) => setSelectedTarget(e.target.value)}
              >
                <option value="all">All Wall Tablets</option>
                {devices.map((d) => (
                  <option key={d.id} value={d.name}>
                    {d.name} ({d.model || d.deviceType})
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="nfc-sender-input">Your Sender Label</label>
              <input
                id="nfc-sender-input"
                type="text"
                className="input"
                value={senderName}
                onChange={(e) => setSenderName(e.target.value)}
                placeholder="e.g. Alex"
              />
            </div>
          </div>

          <div className="nfc-block">
            <div className="nfc-block-title">Option 1: Silent Tap-to-Beam (Works with ANY blank NFC card + Apple Shortcuts)</div>
            <ol className="nfc-steps">
              <li>
                Open iPhone <strong>Shortcuts</strong> → <strong>Automation</strong> → <strong>+</strong> → <strong>NFC</strong> → tap <strong>Scan</strong> and hold the top of your iPhone to your NFC card → choose <strong>Run Immediately</strong>.
              </li>
              <li>Add action: <strong>Get Clipboard</strong> (or for a Share Sheet photo Shortcut, accept <em>Images</em> and pass <em>Base64 Encode</em> into <code>photoBase64</code>).</li>
              <li>
                Add action: <strong>Get Contents of URL</strong> → Method <strong>POST</strong> → Request Body <strong>JSON</strong>:
                <div className="nfc-copy-grid">
                  <div className="nfc-copy-item">
                    <span className="nfc-copy-label">URL:</span>
                    <code>{endpointUrl}</code>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => copyValue(endpointUrl, 'url', 'endpoint URL')}
                    >
                      {copiedKey === 'url' ? <Check size={14} /> : <Copy size={14} />}
                      <span>{copiedKey === 'url' ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>

                  <div className="nfc-copy-item">
                    <span className="nfc-copy-label">Header <code>X-Drop-Token</code>:</span>
                    <code>{revealToken ? token : maskedToken}</code>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setRevealToken((v) => !v)}
                      aria-label={revealToken ? 'Hide token' : 'Reveal token'}
                    >
                      {revealToken ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => copyValue(token, 'token', 'X-Drop-Token')}
                    >
                      {copiedKey === 'token' ? <Check size={14} /> : <Copy size={14} />}
                      <span>{copiedKey === 'token' ? 'Copied' : 'Copy'}</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={busy}
                      onClick={handleRotateToken}
                    >
                      <RefreshCw size={14} />
                      <span>Rotate</span>
                    </button>
                  </div>

                  <div className="nfc-copy-item">
                    <span className="nfc-copy-label">JSON fields:</span>
                    <code>
                      target = &quot;{selectedTarget}&quot; · sender = &quot;{senderName || 'iPhone'}&quot; · content = [Clipboard]
                    </code>
                  </div>
                </div>
              </li>
            </ol>
          </div>

          <div className="nfc-block">
            <div className="nfc-block-title">Option 2: Writable NFC Sticker URL (Zero-Shortcut Fallback + Camera Roll Photos)</div>
            <p className="desc" style={{ margin: '4px 0 8px' }}>
              Write this URL to an NTAG215 sticker with the free <strong>NFC Tools</strong> app so any phone tapped to the bezel gets a 1-tap banner to drop links, notes, or photos:
            </p>
            <div className="nfc-copy-item">
              <code>{writableNfcUrl}</code>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => copyValue(writableNfcUrl, 'nfc-url', 'NFC URL')}
              >
                {copiedKey === 'nfc-url' ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedKey === 'nfc-url' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </div>

          <div className="nfc-security-note">
            <Shield size={14} />
            <span>Protected by your Hub&apos;s LAN-only IP guard + 192-bit token auth (never accessible from outside your home Wi-Fi).</span>
          </div>

          {recentDrops.length > 0 && (
            <div className="nfc-recent">
              <div className="nfc-block-title">Recent Drops</div>
              {recentDrops.slice(0, 4).map((d) => (
                <div key={d.seq} className="nfc-recent-row">
                  <span className="nfc-type-pill">{d.type}</span>
                  <span className="truncate" style={{ flex: 1 }}>{d.title}</span>
                  <span className="secondary" style={{ fontSize: '0.78rem' }}>
                    {d.sender} → {d.target}
                  </span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
