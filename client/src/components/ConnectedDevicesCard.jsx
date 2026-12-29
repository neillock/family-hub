import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Clock,
  Disc3,
  Download,
  Layers,
  Lightbulb,
  Monitor,
  Moon,
  Pause,
  Pencil,
  Play,
  PowerOff,
  RefreshCw,
  RotateCcw,
  Save,
  Shield,
  Smartphone,
  Sun,
  Tablet,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { ConfirmModal } from './Modal';
import { TimePickerField } from './DateTimePickers';

const IDLE_TIMEOUT_OPTIONS = [
  { value: 0, label: 'Off (manual / schedule only)' },
  { value: 2, label: 'After 2 minutes' },
  { value: 5, label: 'After 5 minutes' },
  { value: 10, label: 'After 10 minutes' },
  { value: 15, label: 'After 15 minutes' },
  { value: 30, label: 'After 30 minutes' },
  { value: 60, label: 'After 60 minutes' },
];

function formatRelativeSeen(ms) {
  if (!ms) return 'Never';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 10) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function DeviceIcon({ type }) {
  if (type === 'amoled') return <Disc3 size={20} />;
  if (type === 'fire_tablet') return <Tablet size={20} />;
  if (type === 'phone') return <Smartphone size={20} />;
  return <Monitor size={20} />;
}

function stateLabel(dev) {
  if (dev.terminated) return 'Terminated';
  if (dev.paused) return 'Paused';
  if (!dev.online) return 'Offline';
  switch (dev.screenState) {
    case 'jukebox':
      return 'Jukebox';
    case 'screensaver':
      return 'Screensaver';
    case 'sleeping':
      return 'Sleeping';
    case 'home':
      return 'Home';
    default:
      return 'Awake';
  }
}

function dotClass(dev) {
  if (dev.terminated) return 'dev-dot is-terminated';
  if (dev.paused) return 'dev-dot is-paused';
  if (!dev.online) return 'dev-dot is-offline';
  if (dev.screenState === 'sleeping') return 'dev-dot is-sleeping';
  return 'dev-dot is-online';
}

export function ConnectedDevicesCard({
  authRole,
  tapoState,
  onRefreshTapo,
  onRefreshAuthStatus,
  onRequestLogout,
  onToast,
  onError,
}) {
  const [devices, setDevices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState('');

  // Pairing code state
  const [kioskCode, setKioskCode] = useState(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [generatingCode, setGeneratingCode] = useState(false);

  // Inline rename state
  const [renamingId, setRenamingId] = useState(null);
  const [renameValue, setRenameValue] = useState('');

  // Expanded per-device sleep schedule editor & per-device lights picker
  const [expandedId, setExpandedId] = useState(null);
  const [sleepDrafts, setSleepDrafts] = useState({});
  const [expandedLightsId, setExpandedLightsId] = useState(null);
  const [lightsDrafts, setLightsDrafts] = useState({});

  // Confirm modals
  const [confirmTerminateDevice, setConfirmTerminateDevice] = useState(null);
  const [confirmTerminateAll, setConfirmTerminateAll] = useState(false);

  const loadDevices = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    try {
      const res = await api.getDevices();
      if (Array.isArray(res?.devices)) {
        setDevices(res.devices);
      }
    } catch (err) {
      if (!silent) onError(err.message || 'Could not load connected devices');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    if (authRole !== 'parent') return undefined;
    loadDevices();
    const id = setInterval(() => {
      if (!document.hidden) loadDevices({ silent: true });
    }, 15000);
    return () => clearInterval(id);
  }, [authRole, loadDevices]);

  useEffect(() => {
    if (!kioskCode?.expiresAt) return undefined;
    const tick = () => {
      const diff = Math.max(
        0,
        Math.round((new Date(kioskCode.expiresAt).getTime() - Date.now()) / 1000)
      );
      setSecondsLeft(diff);
      if (diff === 0) setKioskCode(null);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [kioskCode]);

  async function handleGenerateCode() {
    setGeneratingCode(true);
    try {
      const res = await api.generateKioskCode();
      setKioskCode(res);
      onToast('Pairing code generated (valid 5 minutes)');
    } catch (err) {
      onError(err.message || 'Could not generate pairing code');
    } finally {
      setGeneratingCode(false);
    }
  }

  function openSleepEditor(dev) {
    if (expandedId === dev.id) {
      setExpandedId(null);
      return;
    }
    const eff = dev.effectiveSleep || {};
    setSleepDrafts((prev) => ({
      ...prev,
      [dev.id]: {
        useCustomSleep: dev.role === 'amoled' ? true : Boolean(dev.useCustomSleep),
        sleepEnabled: Boolean(dev.useCustomSleep || dev.role === 'amoled' ? dev.sleepEnabled : eff.sleepEnabled),
        sleepStart: (dev.useCustomSleep || dev.role === 'amoled' ? dev.sleepStart : eff.sleepStart) || '22:00',
        sleepEnd: (dev.useCustomSleep || dev.role === 'amoled' ? dev.sleepEnd : eff.sleepEnd) || '07:00',
        sleepStyle: (dev.useCustomSleep || dev.role === 'amoled' ? dev.sleepStyle : eff.sleepStyle) || 'dim-clock',
        screensaverMinutes:
          dev.useCustomSleep || dev.role === 'amoled'
            ? Number(dev.screensaverMinutes ?? 0)
            : Number(eff.screensaverMinutes ?? 5),
      },
    }));
    setExpandedLightsId(null);
    setExpandedId(dev.id);
  }

  function openLightsEditor(dev) {
    if (expandedLightsId === dev.id) {
      setExpandedLightsId(null);
      return;
    }
    setExpandedId(null);
    setLightsDrafts((prev) => ({
      ...prev,
      [dev.id]: Array.isArray(dev.allowedLights) ? [...dev.allowedLights] : [],
    }));
    setExpandedLightsId(dev.id);
    if ((!tapoState?.devices || tapoState.devices.length === 0) && onRefreshTapo) {
      onRefreshTapo();
    }
  }

  function toggleLightDraft(devId, token) {
    setLightsDrafts((prev) => {
      const cur = Array.isArray(prev[devId]) ? prev[devId] : [];
      const exists = cur.includes(token);
      return {
        ...prev,
        [devId]: exists ? cur.filter((x) => x !== token) : [...cur, token],
      };
    });
  }

  async function handleSaveLights(dev, overrideList = null) {
    const nextList = Array.isArray(overrideList)
      ? overrideList
      : Array.isArray(lightsDrafts[dev.id])
        ? lightsDrafts[dev.id]
        : [];
    setBusyKey(`lights:${dev.id}`);
    try {
      await api.updateDevice(dev.id, { allowedLights: nextList });
      await loadDevices({ silent: true });
      if (onRefreshAuthStatus) onRefreshAuthStatus();
      onToast(
        nextList.length > 0
          ? `Saved ${nextList.length} light${nextList.length === 1 ? '' : 's'} for ${dev.name}`
          : `${dev.name} can now control all lights`
      );
      setExpandedLightsId(null);
    } catch (err) {
      onError(err.message || 'Could not save allowed lights');
    } finally {
      setBusyKey('');
    }
  }

  function updateDraft(devId, patch) {
    setSleepDrafts((prev) => ({
      ...prev,
      [devId]: { ...(prev[devId] || {}), ...patch },
    }));
  }

  async function handleSaveSleep(dev) {
    const draft = sleepDrafts[dev.id];
    if (!draft) return;
    setBusyKey(`save:${dev.id}`);
    try {
      await api.updateDevice(dev.id, {
        useCustomSleep: dev.role === 'amoled' ? true : Boolean(draft.useCustomSleep),
        sleepEnabled: Boolean(draft.sleepEnabled),
        sleepStart: draft.sleepStart,
        sleepEnd: draft.sleepEnd,
        sleepStyle: draft.sleepStyle,
        screensaverMinutes: Number(draft.screensaverMinutes) || 0,
      });
      await loadDevices({ silent: true });
      onToast(`Saved sleep timing for ${dev.name}`);
      setExpandedId(null);
    } catch (err) {
      onError(err.message || 'Could not save device sleep timing');
    } finally {
      setBusyKey('');
    }
  }

  async function handleSaveRename(dev) {
    const trimmed = renameValue.trim();
    if (!trimmed || trimmed === dev.name) {
      setRenamingId(null);
      return;
    }
    setBusyKey(`rename:${dev.id}`);
    try {
      await api.updateDevice(dev.id, { name: trimmed });
      setRenamingId(null);
      await loadDevices({ silent: true });
      onToast(`Renamed to "${trimmed}"`);
    } catch (err) {
      onError(err.message || 'Could not rename device');
    } finally {
      setBusyKey('');
    }
  }

  async function handleDeviceAction(dev, action, successText) {
    setBusyKey(`${action}:${dev.id}`);
    try {
      await api.deviceAction(dev.id, action);
      await loadDevices({ silent: true });
      if (onRefreshAuthStatus) onRefreshAuthStatus();
      onToast(successText);
    } catch (err) {
      onError(err.message || 'Device command failed');
    } finally {
      setBusyKey('');
    }
  }

  async function handleBulkAction(action, label) {
    setBusyKey(`bulk:${action}`);
    try {
      const res = await api.deviceBulkAction(action);
      if (Array.isArray(res?.devices)) {
        setDevices(res.devices);
      } else {
        await loadDevices({ silent: true });
      }
      if (onRefreshAuthStatus) onRefreshAuthStatus();
      const n = Number(res?.affected || 0);
      onToast(n > 0 ? `${label} (${n} device${n === 1 ? '' : 's'})` : 'No active display devices affected');
    } catch (err) {
      onError(err.message || 'Bulk action failed');
    } finally {
      setBusyKey('');
    }
  }

  if (authRole !== 'parent') {
    return (
      <div className="card settings-card">
        <div className="tablet-card-head">
          <h3>This Tablet</h3>
        </div>
        <div className="feed-row">
          <Shield size={18} />
          <span className="secondary">
            This tablet stays permanently paired across updates and Pi reboots. To manage devices or sleep schedules, open Settings on a Parent phone.
          </span>
          <button
            type="button"
            className="btn btn-subtle btn-sm"
            onClick={onRequestLogout}
          >
            Unpair
          </button>
        </div>
      </div>
    );
  }

  const activeDevices = devices.filter((d) => !d.terminated);
  const onlineCount = activeDevices.filter((d) => d.online).length;
  const displayCount = activeDevices.filter((d) => d.role === 'kiosk' || d.role === 'amoled').length;
  const otherSessionCount = activeDevices.filter((d) => !d.isCurrentSession).length;

  return (
    <div className="card settings-card settings-card-wide">
      <div className="tablet-card-head">
        <div>
          <h3>Connected Devices</h3>
          <p className="desc" style={{ marginBottom: 0 }}>
            Live Fire tablets, AMOLED Jukebox, and admin sessions connected to the Hub. Pause, terminate, or customise sleep timings for each device separately.
          </p>
        </div>
        <div className="dev-head-right">
          <span className={onlineCount > 0 ? 'tablet-status-pill is-paired' : 'tablet-status-pill'}>
            {onlineCount} online · {activeDevices.length} active
          </span>
          <button
            type="button"
            className="btn btn-subtle btn-icon"
            aria-label="Refresh connected devices"
            disabled={loading}
            onClick={() => loadDevices()}
          >
            <RefreshCw size={16} />
          </button>
        </div>
      </div>

      {/* Bulk All-Devices Controls */}
      <div className="dev-bulk-bar">
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={Boolean(busyKey) || displayCount === 0}
            onClick={() => handleBulkAction('pause_all', 'Paused all display devices')}
          >
            <Pause size={15} />
            <span>{busyKey === 'bulk:pause_all' ? 'Pausing…' : 'Pause All'}</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={Boolean(busyKey) || displayCount === 0}
            onClick={() => handleBulkAction('resume_all', 'Resumed & woke all displays')}
          >
            <Play size={15} />
            <span>{busyKey === 'bulk:resume_all' ? 'Waking…' : 'Resume / Wake All'}</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={Boolean(busyKey) || displayCount === 0}
            onClick={() => handleBulkAction('sleep_all', 'Put all displays to sleep')}
          >
            <Moon size={15} />
            <span>{busyKey === 'bulk:sleep_all' ? 'Sleeping…' : 'Sleep All'}</span>
          </button>
          <button
            type="button"
            className="btn btn-danger btn-sm"
            disabled={Boolean(busyKey) || otherSessionCount === 0}
            onClick={() => setConfirmTerminateAll(true)}
          >
            <PowerOff size={15} />
            <span>Terminate All</span>
          </button>
        </div>

        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={generatingCode}
          onClick={handleGenerateCode}
        >
          <Tablet size={16} />
          <span>{generatingCode ? 'Generating…' : 'Pair New Tablet'}</span>
        </button>
      </div>

      {kioskCode && (
        <div className="kiosk-code-box" role="status">
          <div className="kiosk-code-value">{kioskCode.code}</div>
          <div className="kiosk-code-timer">
            Expires in {Math.floor(secondsLeft / 60)}:
            {String(secondsLeft % 60).padStart(2, '0')}
          </div>
        </div>
      )}

      {/* Device List */}
      {loading && devices.length === 0 ? (
        <div className="dev-empty">Loading connected devices…</div>
      ) : devices.length === 0 ? (
        <div className="dev-empty">No devices registered yet.</div>
      ) : (
        <div className="dev-list">
          {devices.map((dev) => {
            const isDisplay = dev.role === 'kiosk' || dev.role === 'amoled';
            const isAmoled = dev.role === 'amoled';
            const isExpanded = expandedId === dev.id;
            const draft = sleepDrafts[dev.id];
            const eff = dev.effectiveSleep || {};

            return (
              <div
                key={dev.id}
                className={`dev-card${dev.terminated ? ' is-terminated' : ''}${dev.paused ? ' is-paused' : ''}`}
              >
                <div className="dev-card-top">
                  <div className="dev-card-ident">
                    <div className={`dev-icon-box is-${dev.deviceType}`}>
                      <DeviceIcon type={dev.deviceType} />
                    </div>
                    <div className="dev-card-meta">
                      {renamingId === dev.id ? (
                        <div className="dev-rename-row">
                          <input
                            type="text"
                            className="input input-sm"
                            value={renameValue}
                            maxLength={48}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') handleSaveRename(dev);
                              if (e.key === 'Escape') setRenamingId(null);
                            }}
                          />
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={busyKey === `rename:${dev.id}`}
                            onClick={() => handleSaveRename(dev)}
                          >
                            <Check size={14} />
                          </button>
                          <button
                            type="button"
                            className="btn btn-subtle btn-sm"
                            onClick={() => setRenamingId(null)}
                          >
                            <X size={14} />
                          </button>
                        </div>
                      ) : (
                        <div className="dev-name-row">
                          <span className={dotClass(dev)} aria-hidden="true" />
                          <span className="dev-name">{dev.name}</span>
                          {dev.isCurrentSession && (
                            <span className="dev-badge is-self">This device</span>
                          )}
                          <span className={`dev-badge is-state-${dev.terminated ? 'terminated' : dev.paused ? 'paused' : dev.online ? 'online' : 'offline'}`}>
                            {stateLabel(dev)}
                          </span>
                          <button
                            type="button"
                            className="dev-rename-btn"
                            aria-label={`Rename ${dev.name}`}
                            onClick={() => {
                              setRenamingId(dev.id);
                              setRenameValue(dev.name);
                            }}
                          >
                            <Pencil size={13} />
                          </button>
                        </div>
                      )}

                      <div className="dev-sub">
                        {[
                          dev.model || (isAmoled ? 'ESP32-S3 AMOLED' : dev.role),
                          dev.ipAddress || null,
                          dev.firmwareVersion ? `FW ${dev.firmwareVersion.slice(0, 8)}` : null,
                          `Seen ${formatRelativeSeen(dev.lastSeenAt)}`,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>

                      {isDisplay && !dev.terminated && (
                        <div className="dev-schedule-summary">
                          <Clock size={12} />
                          <span>
                            {eff.sleepEnabled
                              ? `Sleep ${eff.sleepStart}–${eff.sleepEnd}`
                              : 'Overnight sleep off'}
                            {!isAmoled && !dev.useCustomSleep ? ' (Hub default)' : ' (Custom)'}
                            {' · '}
                            {eff.screensaverMinutes > 0
                              ? `${isAmoled ? 'Auto-sleep' : 'Screensaver'} ${eff.screensaverMinutes}m`
                              : `${isAmoled ? 'Auto-sleep' : 'Screensaver'} off`}
                            {!isAmoled && (
                              <>
                                {' · '}
                                {Array.isArray(dev.allowedLights) && dev.allowedLights.length > 0
                                  ? `${dev.allowedLights.length} light${dev.allowedLights.length === 1 ? '' : 's'} selected`
                                  : 'All lights'}
                              </>
                            )}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* Per-Device Action Buttons */}
                <div className="dev-actions">
                  {!dev.terminated && isDisplay && (
                    <>
                      {dev.paused ? (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={Boolean(busyKey)}
                          onClick={() => handleDeviceAction(dev, 'resume', `Resumed ${dev.name}`)}
                        >
                          <Play size={14} />
                          <span>Resume</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={Boolean(busyKey)}
                          onClick={() => handleDeviceAction(dev, 'pause', `Paused ${dev.name}`)}
                        >
                          <Pause size={14} />
                          <span>Pause</span>
                        </button>
                      )}

                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={Boolean(busyKey)}
                        onClick={() => handleDeviceAction(dev, 'sleep', `Putting ${dev.name} to sleep…`)}
                      >
                        <Moon size={14} />
                        <span>Sleep</span>
                      </button>

                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={Boolean(busyKey)}
                        onClick={() => handleDeviceAction(dev, 'wake', `Waking ${dev.name}…`)}
                      >
                        <Sun size={14} />
                        <span>Wake</span>
                      </button>

                      {!isAmoled ? (
                        <button
                          type="button"
                          className="btn btn-subtle btn-sm"
                          disabled={Boolean(busyKey)}
                          onClick={() => handleDeviceAction(dev, 'reload', `Reloading ${dev.name}…`)}
                        >
                          <RefreshCw size={14} />
                          <span>Reload</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-subtle btn-sm"
                          disabled={Boolean(busyKey)}
                          onClick={() => handleDeviceAction(dev, 'ota', `Triggered OTA check on ${dev.name}`)}
                        >
                          <Download size={14} />
                          <span>Check OTA</span>
                        </button>
                      )}

                      <button
                        type="button"
                        className={isExpanded ? 'btn btn-primary btn-sm' : 'btn btn-subtle btn-sm'}
                        onClick={() => openSleepEditor(dev)}
                      >
                        <Clock size={14} />
                        <span>Sleep Timing</span>
                      </button>

                      {!isAmoled && (
                        <button
                          type="button"
                          className={
                            expandedLightsId === dev.id
                              ? 'btn btn-primary btn-sm'
                              : 'btn btn-subtle btn-sm'
                          }
                          onClick={() => openLightsEditor(dev)}
                        >
                          <Lightbulb size={14} />
                          <span>Lights</span>
                        </button>
                      )}
                    </>
                  )}

                  {!dev.terminated && !dev.isCurrentSession && (
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm dev-btn-danger"
                      disabled={Boolean(busyKey)}
                      onClick={() => setConfirmTerminateDevice(dev)}
                    >
                      <PowerOff size={14} />
                      <span>Terminate</span>
                    </button>
                  )}

                  {dev.terminated && isAmoled && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={Boolean(busyKey)}
                      onClick={() => handleDeviceAction(dev, 'restore', `Re-authorised ${dev.name}`)}
                    >
                      <RotateCcw size={14} />
                      <span>Re-authorise</span>
                    </button>
                  )}

                  {dev.terminated && !dev.isCurrentSession && (
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm"
                      disabled={Boolean(busyKey)}
                      onClick={() => handleDeviceAction(dev, 'remove', `Removed ${dev.name}`)}
                    >
                      <Trash2 size={14} />
                      <span>Remove</span>
                    </button>
                  )}
                </div>

                {/* Expandable Per-Device Sleep & Idle Editor */}
                {isExpanded && draft && (
                  <div className="dev-sleep-drawer">
                    {!isAmoled && (
                      <label className="gcal-toggle dev-toggle-row">
                        <input
                          type="checkbox"
                          checked={Boolean(draft.useCustomSleep)}
                          onChange={(e) =>
                            updateDraft(dev.id, { useCustomSleep: e.target.checked })
                          }
                        />
                        <div className="feed-meta">
                          <div className="feed-name">Customise sleep timing for {dev.name}</div>
                          <div className="feed-status">
                            {draft.useCustomSleep
                              ? 'Uses this tablet’s own schedule below'
                              : 'Inherits the Hub’s default Overnight Night Mode schedule'}
                          </div>
                        </div>
                      </label>
                    )}

                    {(isAmoled || draft.useCustomSleep) && (
                      <>
                        <label className="gcal-toggle dev-toggle-row">
                          <input
                            type="checkbox"
                            checked={Boolean(draft.sleepEnabled)}
                            onChange={(e) =>
                              updateDraft(dev.id, { sleepEnabled: e.target.checked })
                            }
                          />
                          <div className="feed-meta">
                            <div className="feed-name">Enable Overnight Sleep Schedule</div>
                            <div className="feed-status">
                              {draft.sleepEnabled
                                ? `Sleeps automatically from ${draft.sleepStart} to ${draft.sleepEnd}`
                                : 'No automatic overnight sleep on this device'}
                            </div>
                          </div>
                        </label>

                        {draft.sleepEnabled && (
                          <div className="field-row">
                            <div className="field">
                              <label className="field-label" htmlFor={`sleep-start-${dev.id}`}>
                                Bedtime (Sleep)
                              </label>
                              <TimePickerField
                                id={`sleep-start-${dev.id}`}
                                value={draft.sleepStart}
                                onChange={(val) => updateDraft(dev.id, { sleepStart: val })}
                              />
                            </div>
                            <div className="field">
                              <label className="field-label" htmlFor={`sleep-end-${dev.id}`}>
                                Morning (Wake)
                              </label>
                              <TimePickerField
                                id={`sleep-end-${dev.id}`}
                                value={draft.sleepEnd}
                                onChange={(val) => updateDraft(dev.id, { sleepEnd: val })}
                              />
                            </div>
                          </div>
                        )}

                        {!isAmoled && draft.sleepEnabled && (
                          <div className="field">
                            <div className="field-label">Night Screen Style</div>
                            <div className="btn-row">
                              <button
                                type="button"
                                className={
                                  draft.sleepStyle === 'dim-clock'
                                    ? 'btn btn-primary btn-sm'
                                    : 'btn btn-secondary btn-sm'
                                }
                                onClick={() => updateDraft(dev.id, { sleepStyle: 'dim-clock' })}
                              >
                                <Moon size={14} />
                                <span>Ultra-Dim Clock</span>
                              </button>
                              <button
                                type="button"
                                className={
                                  draft.sleepStyle === 'pitch-black'
                                    ? 'btn btn-primary btn-sm'
                                    : 'btn btn-secondary btn-sm'
                                }
                                onClick={() => updateDraft(dev.id, { sleepStyle: 'pitch-black' })}
                              >
                                <span>Pitch Black</span>
                              </button>
                            </div>
                          </div>
                        )}

                        <div className="field">
                          <label className="field-label" htmlFor={`idle-timeout-${dev.id}`}>
                            {isAmoled
                              ? 'Auto-Sleep When Idle (not playing)'
                              : 'Screensaver Idle Timeout'}
                          </label>
                          <select
                            id={`idle-timeout-${dev.id}`}
                            className="select"
                            value={draft.screensaverMinutes}
                            onChange={(e) =>
                              updateDraft(dev.id, { screensaverMinutes: Number(e.target.value) })
                            }
                          >
                            {IDLE_TIMEOUT_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </>
                    )}

                    <div className="btn-row">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busyKey === `save:${dev.id}`}
                        onClick={() => handleSaveSleep(dev)}
                      >
                        <Save size={15} />
                        <span>{busyKey === `save:${dev.id}` ? 'Saving…' : 'Save Timing'}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-subtle btn-sm"
                        onClick={() => setExpandedId(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {/* Expandable Per-Tablet Allowed Lights & Groups Picker */}
                {!isAmoled && expandedLightsId === dev.id && (() => {
                  const selected = Array.isArray(lightsDrafts[dev.id]) ? lightsDrafts[dev.id] : [];
                  const selectedSet = new Set(selected);
                  const allTapoDevices = Array.isArray(tapoState?.devices) ? tapoState.devices : [];
                  const allTapoGroups = Array.isArray(tapoState?.groups) ? tapoState.groups : [];
                  return (
                    <div className="dev-sleep-drawer dev-lights-drawer">
                      <div className="dev-lights-head">
                        <div>
                          <div className="feed-name">Lights &amp; Groups on {dev.name}</div>
                          <div className="feed-status">
                            {selected.length === 0
                              ? 'No lights picked: this tablet can control every light in the house.'
                              : `Scoped to ${selected.length} selected item${selected.length === 1 ? '' : 's'} (applies to Ambient Dashboard & Lights tab).`}
                          </div>
                        </div>
                        {selected.length > 0 && (
                          <button
                            type="button"
                            className="btn btn-subtle btn-sm"
                            onClick={() =>
                              setLightsDrafts((prev) => ({ ...prev, [dev.id]: [] }))
                            }
                          >
                            Allow All
                          </button>
                        )}
                      </div>

                      {allTapoDevices.length === 0 && allTapoGroups.length === 0 ? (
                        <div className="feed-status">
                          No smart lights loaded yet. Open the Lights tab or refresh Tapo devices first.
                        </div>
                      ) : (
                        <>
                          {allTapoGroups.length > 0 && (
                            <div className="dev-lights-section">
                              <div className="dev-lights-label">
                                <Layers size={13} />
                                <span>Light Groups</span>
                              </div>
                              <div className="dev-light-chip-grid">
                                {allTapoGroups.map((grp) => {
                                  const token = `group:${grp.id}`;
                                  const active = selectedSet.has(token);
                                  return (
                                    <button
                                      key={token}
                                      type="button"
                                      className={
                                        active
                                          ? 'dev-light-chip is-selected'
                                          : 'dev-light-chip'
                                      }
                                      aria-pressed={active}
                                      onClick={() => toggleLightDraft(dev.id, token)}
                                    >
                                      <Layers size={14} />
                                      <span className="truncate">{grp.name}</span>
                                      <span className="dev-light-chip-sub">
                                        {(grp.hosts || []).length}
                                      </span>
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {allTapoDevices.length > 0 && (
                            <div className="dev-lights-section">
                              <div className="dev-lights-label">
                                <Lightbulb size={13} />
                                <span>Individual Lights &amp; Plugs</span>
                              </div>
                              <div className="dev-light-chip-grid">
                                {allTapoDevices.map((light) => {
                                  const token = light.host;
                                  const active = selectedSet.has(token);
                                  return (
                                    <button
                                      key={token}
                                      type="button"
                                      className={
                                        active
                                          ? 'dev-light-chip is-selected'
                                          : 'dev-light-chip'
                                      }
                                      aria-pressed={active}
                                      onClick={() => toggleLightDraft(dev.id, token)}
                                    >
                                      <Lightbulb size={14} />
                                      <span className="truncate">
                                        {light.alias || light.host}
                                      </span>
                                      {light.room && (
                                        <span className="dev-light-chip-sub">
                                          {light.room}
                                        </span>
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </>
                      )}

                      <div className="btn-row">
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={busyKey === `lights:${dev.id}`}
                          onClick={() => handleSaveLights(dev)}
                        >
                          <Save size={15} />
                          <span>
                            {busyKey === `lights:${dev.id}` ? 'Saving…' : 'Save Lights'}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-subtle btn-sm"
                          onClick={() => setExpandedLightsId(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  );
                })()}
              </div>
            );
          })}
        </div>
      )}

      <ConfirmModal
        open={Boolean(confirmTerminateDevice)}
        title={`Terminate ${confirmTerminateDevice?.name || 'Device'}`}
        message={
          confirmTerminateDevice?.role === 'amoled'
            ? `Disconnect "${confirmTerminateDevice?.name}" from the Hub? Its screen will sleep and Sonos controls will be blocked until you tap Re-authorise.`
            : `Terminate "${confirmTerminateDevice?.name}" immediately? It will be signed out and require a new login or 6-character pairing code to reconnect.`
        }
        confirmLabel="Terminate Device"
        busy={Boolean(busyKey)}
        onConfirm={async () => {
          const target = confirmTerminateDevice;
          setConfirmTerminateDevice(null);
          if (target) {
            await handleDeviceAction(target, 'terminate', `Terminated ${target.name}`);
          }
        }}
        onCancel={() => setConfirmTerminateDevice(null)}
      />

      <ConfirmModal
        open={confirmTerminateAll}
        title="Terminate All Connected Devices"
        message="Immediately disconnect ALL paired Fire tablets, the AMOLED Jukebox, and any other signed-in devices? Your current admin session will stay signed in."
        confirmLabel="Terminate All"
        busy={busyKey === 'bulk:terminate_all'}
        onConfirm={async () => {
          setConfirmTerminateAll(false);
          await handleBulkAction('terminate_all', 'Terminated all other devices');
        }}
        onCancel={() => setConfirmTerminateAll(false)}
      />
    </div>
  );
}
