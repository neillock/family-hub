import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Layers, Lightbulb, Moon, Plug, Power, RefreshCw, Sun } from 'lucide-react';
import { api } from '../api';
import { ConfirmModal } from './Modal';

function isLightDevice(device) {
  if (!device) return false;
  if (device.supportsBrightness || device.supportsColor || device.supportsColorTemp) {
    return true;
  }
  const typeStr = String(device.deviceType || '');
  const aliasStr = String(device.alias || '');
  return /bulb|light|lamp|dimmer|strip/i.test(typeStr) || /light|lamp|bulb/i.test(aliasStr);
}

export function SmartHomeView({
  tapoState,
  loading,
  isParent = true,
  allowedLights = [],
  onSetTapoState,
  onRefreshTapo,
  onToast,
  onError,
}) {
  const [scanning, setScanning] = useState(false);
  const [refreshingStatus, setRefreshingStatus] = useState(false);
  const [busyHosts, setBusyHosts] = useState({});
  const [busyRooms, setBusyRooms] = useState({});
  const [busyGroups, setBusyGroups] = useState({});
  const [selectedRoom, setSelectedRoom] = useState('all');
  const [draftBrightness, setDraftBrightness] = useState({});
  const [confirmAllOff, setConfirmAllOff] = useState(false);
  const [turningAllOff, setTurningAllOff] = useState(false);
  const brightnessTimers = useRef({});

  useEffect(() => {
    return () => {
      for (const timer of Object.values(brightnessTimers.current)) {
        clearTimeout(timer);
      }
    };
  }, []);

  const allDevices = tapoState?.devices || [];
  const unsupported = tapoState?.unsupported || [];
  const configured = tapoState ? tapoState.configured !== false : true;

  const isScoped = Array.isArray(allowedLights) && allowedLights.length > 0;
  const allowedGroupIds = useMemo(() => {
    const s = new Set();
    for (const item of allowedLights || []) {
      if (typeof item === 'string' && item.startsWith('group:')) {
        s.add(item.slice(6));
      }
    }
    return s;
  }, [allowedLights]);
  const allowedDeviceHosts = useMemo(() => {
    const s = new Set();
    for (const item of allowedLights || []) {
      if (typeof item === 'string' && !item.startsWith('group:')) {
        s.add(item);
      }
    }
    return s;
  }, [allowedLights]);

  const devices = useMemo(() => {
    if (!isScoped) return allDevices;
    return allDevices.filter((d) => allowedDeviceHosts.has(d.host));
  }, [allDevices, isScoped, allowedDeviceHosts]);

  const customGroups = useMemo(() => {
    const raw = Array.isArray(tapoState?.groups) ? tapoState.groups : [];
    const byHost = new Map(allDevices.map((d) => [d.host, d]));
    return raw
      .filter((g) => !isScoped || allowedGroupIds.has(String(g.id)))
      .map((g) => {
        const members = (g.hosts || []).map((h) => byHost.get(h)).filter(Boolean);
        return {
          id: g.id,
          name: g.name,
          devices: members,
          onCount: members.filter((d) => Boolean(d.isOn)).length,
        };
      })
      .filter((g) => g.devices.length > 0);
  }, [tapoState?.groups, allDevices, isScoped, allowedGroupIds]);

  // All devices controllable by this tablet (explicit individual devices + members of allowed groups)
  const controlledDevices = useMemo(() => {
    if (!isScoped) return allDevices;
    const seen = new Map();
    for (const d of devices) seen.set(d.host, d);
    for (const g of customGroups) {
      for (const d of g.devices) seen.set(d.host, d);
    }
    return Array.from(seen.values());
  }, [isScoped, allDevices, devices, customGroups]);

  const onDevices = controlledDevices.filter((d) => Boolean(d.isOn));
  const onCount = onDevices.length;

  const roomGroups = useMemo(() => {
    const order = Array.isArray(tapoState?.rooms) ? tapoState.rooms : [];
    const byRoom = new Map();
    for (const dev of devices) {
      const rName = dev.room || 'Other';
      if (!byRoom.has(rName)) byRoom.set(rName, []);
      byRoom.get(rName).push(dev);
    }
    const keys = Array.from(byRoom.keys()).sort((a, b) => {
      if (a === 'Other' && b !== 'Other') return 1;
      if (b === 'Other' && a !== 'Other') return -1;
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });
    return keys.map((name) => {
      const items = byRoom.get(name) || [];
      return {
        name,
        devices: items,
        onCount: items.filter((d) => Boolean(d.isOn)).length,
      };
    });
  }, [devices, tapoState?.rooms]);

  const visibleGroups =
    selectedRoom === 'all'
      ? roomGroups
      : roomGroups.filter((g) => g.name === selectedRoom);

  async function handleCustomGroupPower(group, turnOn) {
    if (busyGroups[group.id]) return;
    const targets = turnOn
      ? group.devices.filter((d) => !d.isOn).map((d) => d.host)
      : group.devices.filter((d) => d.isOn).map((d) => d.host);
    const hosts = targets.length > 0 ? targets : group.devices.map((d) => d.host);
    if (hosts.length === 0) return;

    const hostSet = new Set(hosts);
    setBusyGroups((prev) => ({ ...prev, [group.id]: true }));
    onSetTapoState((prev) => {
      if (!prev || !Array.isArray(prev.devices)) return prev;
      return {
        ...prev,
        devices: prev.devices.map((d) =>
          hostSet.has(d.host) ? { ...d, isOn: turnOn } : d
        ),
      };
    });

    try {
      const res = await api.tapoRoomPower(hosts, turnOn);
      if (res && Array.isArray(res.devices)) {
        onSetTapoState((prev) => ({ ...(prev || {}), ...res }));
      }
      onToast(`${group.name}: turned ${turnOn ? 'on' : 'off'}`);
    } catch (err) {
      onError(err.message || `Could not switch ${group.name}`);
      await onRefreshTapo();
    } finally {
      setBusyGroups((prev) => {
        const next = { ...prev };
        delete next[group.id];
        return next;
      });
    }
  }

  async function handleRoomPower(group, turnOn) {
    if (busyRooms[group.name]) return;
    const targets = turnOn
      ? group.devices.filter((d) => !d.isOn).map((d) => d.host)
      : group.devices.filter((d) => d.isOn).map((d) => d.host);
    const hosts = targets.length > 0 ? targets : group.devices.map((d) => d.host);
    if (hosts.length === 0) return;

    const hostSet = new Set(hosts);
    setBusyRooms((prev) => ({ ...prev, [group.name]: true }));
    onSetTapoState((prev) => {
      if (!prev || !Array.isArray(prev.devices)) return prev;
      return {
        ...prev,
        devices: prev.devices.map((d) =>
          hostSet.has(d.host) ? { ...d, isOn: turnOn } : d
        ),
      };
    });

    try {
      const res = await api.tapoRoomPower(hosts, turnOn);
      if (res && Array.isArray(res.devices)) {
        onSetTapoState((prev) => ({ ...(prev || {}), ...res }));
      }
      onToast(`${group.name}: turned ${turnOn ? 'on' : 'off'}`);
    } catch (err) {
      onError(err.message || `Could not switch ${group.name}`);
      await onRefreshTapo();
    } finally {
      setBusyRooms((prev) => {
        const next = { ...prev };
        delete next[group.name];
        return next;
      });
    }
  }

  async function handleRefreshStatus() {
    if (refreshingStatus) return;
    setRefreshingStatus(true);
    try {
      const res = await api.refreshTapoStatus();
      if (res && Array.isArray(res.devices)) {
        onSetTapoState(res);
        const lit = res.devices.filter((d) => Boolean(d.isOn)).length;
        onToast(`Lights refreshed (${lit} of ${res.devices.length} on)`);
      } else {
        await onRefreshTapo();
        onToast('Lights refreshed');
      }
    } catch (err) {
      onError(err.message || 'Could not refresh light status');
    } finally {
      setRefreshingStatus(false);
    }
  }

  async function handleScanNetwork() {
    setScanning(true);
    try {
      const res = await api.discoverTapo();
      if (res && Array.isArray(res.devices)) {
        onSetTapoState(res);
        onToast(
          `Found ${res.devices.length} smart device${res.devices.length === 1 ? '' : 's'}`
        );
      } else {
        await onRefreshTapo();
        onToast('Smart home scan complete');
      }
    } catch (err) {
      onError(err.message || 'Could not scan for Tapo/Kasa devices');
    } finally {
      setScanning(false);
    }
  }

  async function handleToggle(device) {
    const host = device.host;
    if (busyHosts[host]) return;

    const prevIsOn = Boolean(device.isOn);
    const optimisticIsOn = !prevIsOn;

    setBusyHosts((prev) => ({ ...prev, [host]: true }));
    onSetTapoState((prev) => {
      if (!prev || !Array.isArray(prev.devices)) return prev;
      return {
        ...prev,
        devices: prev.devices.map((d) =>
          d.host === host ? { ...d, isOn: optimisticIsOn } : d
        ),
      };
    });

    try {
      const res = await api.tapoToggle(host);
      onSetTapoState((prev) => {
        if (!prev || !Array.isArray(prev.devices)) return prev;
        return {
          ...prev,
          devices: prev.devices.map((d) => {
            if (d.host !== host) return d;
            if (res && res.device && typeof res.device === 'object') {
              return { ...d, ...res.device };
            }
            if (res && typeof res.isOn === 'boolean') {
              return { ...d, isOn: res.isOn };
            }
            return { ...d, isOn: optimisticIsOn };
          }),
        };
      });
    } catch (err) {
      // Revert optimistic toggle
      onSetTapoState((prev) => {
        if (!prev || !Array.isArray(prev.devices)) return prev;
        return {
          ...prev,
          devices: prev.devices.map((d) =>
            d.host === host ? { ...d, isOn: prevIsOn } : d
          ),
        };
      });
      onError(err.message || `Could not switch ${device.alias || host}`);
    } finally {
      setBusyHosts((prev) => {
        const next = { ...prev };
        delete next[host];
        return next;
      });
    }
  }

  function handleBrightnessChange(device, rawVal) {
    const host = device.host;
    const clamped = Math.max(1, Math.min(100, Math.round(Number(rawVal) || 1)));
    setDraftBrightness((prev) => ({ ...prev, [host]: clamped }));

    if (brightnessTimers.current[host]) {
      clearTimeout(brightnessTimers.current[host]);
    }
    brightnessTimers.current[host] = setTimeout(async () => {
      try {
        const res = await api.tapoLight(host, { brightness: clamped });
        onSetTapoState((prev) => {
          if (!prev || !Array.isArray(prev.devices)) return prev;
          return {
            ...prev,
            devices: prev.devices.map((d) => {
              if (d.host !== host) return d;
              if (res && res.device && typeof res.device === 'object') {
                return { ...d, ...res.device };
              }
              return {
                ...d,
                isOn: true,
                light: { ...(d.light || {}), brightness: clamped },
              };
            }),
          };
        });
      } catch (err) {
        onError(err.message || `Could not set brightness for ${device.alias || host}`);
      } finally {
        setDraftBrightness((prev) => {
          const next = { ...prev };
          delete next[host];
          return next;
        });
      }
    }, 180);
  }

  async function handleConfirmAllOff() {
    setTurningAllOff(true);
    const hosts = onDevices.map((d) => d.host);
    try {
      await api.tapoAllOff(hosts);
      onSetTapoState((prev) => {
        if (!prev || !Array.isArray(prev.devices)) return prev;
        const hostSet = new Set(hosts);
        return {
          ...prev,
          devices: prev.devices.map((d) =>
            hostSet.has(d.host) ? { ...d, isOn: false } : d
          ),
        };
      });
      setConfirmAllOff(false);
      onToast(
        `Turned off ${hosts.length} device${hosts.length === 1 ? '' : 's'}`
      );
      setTimeout(() => onRefreshTapo(), 500);
    } catch (err) {
      onError(err.message || 'Could not turn all devices off');
    } finally {
      setTurningAllOff(false);
    }
  }

  return (
    <section className="smart-layout" aria-label="Smart Home Lights and Switches">
      <div className="view-header">
        <div className="view-title-group">
          <h1 className="view-title">Lights &amp; Switches</h1>
          <span className="secondary">
            {loading && controlledDevices.length === 0
              ? 'Loading switches…'
              : controlledDevices.length > 0
                ? `${onCount} of ${controlledDevices.length} on${
                    isScoped ? ' · this tablet' : ''
                  }${
                    tapoState?.statusRefreshedAt || tapoState?.discoveredAt
                      ? ` · synced ${new Date(
                          tapoState.statusRefreshedAt || tapoState.discoveredAt
                        ).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })} (auto 1m)`
                      : ''
                  }`
                : configured
                  ? isScoped
                    ? 'No assigned lights available'
                    : 'No switches found yet'
                  : 'Tapo not configured yet'}
          </span>
        </div>

        <div className="view-actions">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={refreshingStatus || scanning}
            onClick={handleRefreshStatus}
          >
            <RefreshCw size={18} />
            <span>{refreshingStatus ? 'Refreshing…' : 'Refresh'}</span>
          </button>

          {isParent && (
            <button
              type="button"
              className="btn btn-subtle btn-sm"
              disabled={scanning || refreshingStatus}
              onClick={handleScanNetwork}
              title="Full LAN scan for newly added plugs or bulbs"
            >
              <span>{scanning ? 'Scanning…' : 'Scan New'}</span>
            </button>
          )}

          <button
            type="button"
            className={onCount > 0 ? 'btn btn-bedtime' : 'btn btn-subtle'}
            disabled={onCount === 0 || turningAllOff}
            onClick={() => setConfirmAllOff(true)}
          >
            <Moon size={18} />
            <span>All Off{onCount > 0 ? ` (${onCount})` : ''}</span>
          </button>
        </div>
      </div>

      {!configured && devices.length === 0 ? (
        <div className="card smart-empty">
          <Lightbulb size={36} />
          <h2>Connect Tapo &amp; Kasa Switches</h2>
          <p className="secondary">
            Add your Tapo account credentials on the server to control Tapo plugs and lights, or tap Scan Network to find local Kasa switches on your Wi-Fi.
          </p>
          {isParent && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={scanning}
              onClick={handleScanNetwork}
            >
              <RefreshCw size={18} />
              <span>{scanning ? 'Scanning…' : 'Scan Network'}</span>
            </button>
          )}
        </div>
      ) : loading && devices.length === 0 ? (
        <div className="card empty-state">Loading smart switches…</div>
      ) : controlledDevices.length === 0 && customGroups.length === 0 ? (
        <div className="card smart-empty">
          <Lightbulb size={36} />
          <h2>No Switches Discovered Yet</h2>
          <p className="secondary">
            Make sure your Tapo or Kasa plugs and lights are powered on and on the same Wi-Fi network, then tap Scan Network.
          </p>
          {isParent && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={scanning}
              onClick={handleScanNetwork}
            >
              <RefreshCw size={18} />
              <span>{scanning ? 'Scanning…' : 'Scan Network'}</span>
            </button>
          )}
        </div>
      ) : (
        <>
          {customGroups.length > 0 && (
            <div className="smart-groups-section" aria-label="Device groups">
              <div className="smart-groups-heading">
                <Layers size={16} />
                <span>Groups</span>
              </div>
              <div className="smart-groups-grid">
                {customGroups.map((grp) => {
                  const busy = Boolean(busyGroups[grp.id]);
                  const allOn = grp.onCount === grp.devices.length;
                  const anyOn = grp.onCount > 0;
                  return (
                    <div
                      key={grp.id}
                      className={anyOn ? 'card smart-group-card is-on' : 'card smart-group-card'}
                    >
                      <div className="smart-group-info">
                        <div className="smart-group-name truncate">{grp.name}</div>
                        <div className="smart-group-meta">
                          {grp.onCount} of {grp.devices.length} on
                        </div>
                      </div>
                      <div className="smart-group-actions">
                        <button
                          type="button"
                          className={allOn ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                          disabled={busy || allOn}
                          onClick={() => handleCustomGroupPower(grp, true)}
                        >
                          <Sun size={14} />
                          <span>On</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-subtle btn-sm"
                          disabled={busy || !anyOn}
                          onClick={() => handleCustomGroupPower(grp, false)}
                        >
                          <Moon size={14} />
                          <span>Off</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {roomGroups.length > 1 && (
            <div className="member-chips" role="tablist" aria-label="Filter lights by room">
              <button
                type="button"
                role="tab"
                aria-selected={selectedRoom === 'all'}
                className={selectedRoom === 'all' ? 'member-chip active-all' : 'member-chip'}
                onClick={() => setSelectedRoom('all')}
              >
                All Rooms ({onCount}/{devices.length})
              </button>
              {roomGroups.map((g) => {
                const active = selectedRoom === g.name;
                return (
                  <button
                    key={g.name}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={active ? 'member-chip active-all' : 'member-chip'}
                    onClick={() => setSelectedRoom(active ? 'all' : g.name)}
                  >
                    <span>{g.name}</span>
                    {g.onCount > 0 && <span className="room-chip-on-dot">{g.onCount}</span>}
                  </button>
                );
              })}
            </div>
          )}

          <div className="smart-rooms-stack">
            {visibleGroups.map((group) => {
              const roomBusy = Boolean(busyRooms[group.name]);
              const allOn = group.onCount === group.devices.length && group.devices.length > 0;
              return (
                <div key={group.name} className="smart-room-section">
                  <div className="smart-room-header">
                    <div className="smart-room-title-row">
                      <h2 className="smart-room-title">{group.name}</h2>
                      <span className="smart-room-count">
                        {group.onCount} of {group.devices.length} on
                      </span>
                    </div>

                    {group.devices.length > 1 && (
                      <div className="smart-room-actions">
                        <button
                          type="button"
                          className="btn btn-subtle btn-sm"
                          disabled={roomBusy || allOn}
                          onClick={() => handleRoomPower(group, true)}
                        >
                          <Power size={15} />
                          <span>All On</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-subtle btn-sm"
                          disabled={roomBusy || group.onCount === 0}
                          onClick={() => handleRoomPower(group, false)}
                        >
                          <Moon size={15} />
                          <span>All Off</span>
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="smart-grid">
                    {group.devices.map((device) => {
                      const isOn = Boolean(device.isOn);
                      const isBusy = Boolean(busyHosts[device.host]) || roomBusy;
                      const showLightIcon = isLightDevice(device);
                      const currentBrightness =
                        draftBrightness[device.host] !== undefined
                          ? draftBrightness[device.host]
                          : Math.max(
                              1,
                              Math.min(100, Math.round(Number(device.light?.brightness ?? 100)))
                            );

                      return (
                        <div
                          key={device.host}
                          className={
                            isOn
                              ? isBusy
                                ? 'card smart-card is-on is-busy'
                                : 'card smart-card is-on'
                              : isBusy
                                ? 'card smart-card is-busy'
                                : 'card smart-card'
                          }
                        >
                          <button
                            type="button"
                            className="smart-toggle-btn"
                            disabled={isBusy}
                            aria-pressed={isOn}
                            aria-label={`Toggle ${device.alias || device.host} ${isOn ? 'off' : 'on'}`}
                            onClick={() => handleToggle(device)}
                          >
                            <div className="smart-card-top">
                              <div className={isOn ? 'smart-icon-badge is-on' : 'smart-icon-badge'}>
                                {showLightIcon ? <Lightbulb size={26} /> : <Plug size={26} />}
                              </div>

                              <div className={isOn ? 'smart-power-pill is-on' : 'smart-power-pill'}>
                                <Power size={15} />
                                <span>{isBusy ? 'Switching…' : isOn ? 'On' : 'Off'}</span>
                              </div>
                            </div>

                            <div className="smart-card-info">
                              <div className="smart-alias truncate">
                                {device.alias || device.host}
                              </div>
                              <div className="smart-meta">
                                {device.model && (
                                  <span className="smart-model-badge">{device.model}</span>
                                )}
                                {device.supportsBrightness && isOn && (
                                  <span className="smart-meta-sub">{currentBrightness}%</span>
                                )}
                              </div>
                            </div>
                          </button>

                          {device.supportsBrightness && (
                            <div className="smart-brightness-row">
                              <Sun size={18} className="smart-sun-icon" />
                              <input
                                type="range"
                                className="volume-slider smart-brightness-slider"
                                min={1}
                                max={100}
                                value={currentBrightness}
                                aria-label={`${device.alias || device.host} brightness`}
                                onChange={(e) => handleBrightnessChange(device, e.target.value)}
                              />
                              <span className="volume-num">{currentBrightness}%</span>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {unsupported.length > 0 && (
        <div className="card smart-empty">
          <strong>
            {unsupported.length} more Tapo device{unsupported.length === 1 ? '' : 's'} found (TPAP locked)
          </strong>
          <p className="muted">
            {unsupported.map((u) => `${u.model} (${u.host})`).join(' · ')}
          </p>
          <p className="muted">
            To unlock them: open the <strong>Tapo app</strong> on your phone →{' '}
            <strong>Me → Third-Party Services → Third-Party Compatibility</strong> → toggle{' '}
            <strong>ON</strong> (or off &amp; back on), then tap <strong>Scan Network</strong> above.
          </p>
        </div>
      )}

      <ConfirmModal
        open={confirmAllOff}
        title="Turn Off All Lights & Switches"
        message={`Turn off all ${onCount} active light${onCount === 1 ? '' : 's'} and switch${onCount === 1 ? '' : 'es'} now?`}
        confirmLabel="Turn All Off"
        danger={false}
        busy={turningAllOff}
        onConfirm={handleConfirmAllOff}
        onCancel={() => setConfirmAllOff(false)}
      />
    </section>
  );
}
