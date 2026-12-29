import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, clearCsrfToken } from './api';
import { AuthGate } from './components/AuthGate';
import { CalendarView } from './components/CalendarView';
import { CdPlayerDeck } from './components/CdPlayerDeck';
import { ChoresView } from './components/ChoresView';
import { GeminiView } from './components/GeminiView';
import { JukeboxView } from './components/JukeboxView';
import { MealsListsView } from './components/MealsListsView';
import { NavRail } from './components/NavRail';
import { NightSleepOverlay } from './components/NightSleepOverlay';
import { OnboardingWizard } from './components/OnboardingWizard';
import { QrCodeModal } from './components/QrCodeModal';
import { QuickAddModal } from './components/QuickAddModal';
import { QuickDropModal } from './components/QuickDropModal';
import { QuickDropOverlay } from './components/QuickDropOverlay';
import { RobertsRadioView } from './components/RobertsRadioView';
import { Screensaver } from './components/Screensaver';
import { SettingsView } from './components/SettingsView';
import { SmartHomeView } from './components/SmartHomeView';
import { SonosView } from './components/SonosView';
import { SpotifyView } from './components/SpotifyView';
import { Toast } from './components/Toast';
import { TopBar } from './components/TopBar';

function parseHHMMToMinutes(str, fallbackMinutes) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(str || '').trim());
  if (!m) return fallbackMinutes;
  return Number(m[1]) * 60 + Number(m[2]);
}

function isWithinNightWindow(dateObj, startStr, endStr) {
  const startMin = parseHHMMToMinutes(startStr, 22 * 60);
  const endMin = parseHHMMToMinutes(endStr, 7 * 60);
  if (startMin === endMin) return false;
  const cur = dateObj.getHours() * 60 + dateObj.getMinutes();
  if (startMin < endMin) {
    return cur >= startMin && cur < endMin;
  }
  return cur >= startMin || cur < endMin;
}

const VALID_VIEW_TABS = new Set([
  'today',
  'calendar',
  'chores',
  'meals',
  'home',
  'sonos',
  'spotify',
  'jukebox',
  'radio',
  'gemini',
  'settings',
]);

function readInitialViewHash() {
  try {
    const raw = (window.location.hash || '').replace(/^#/, '');
    if (!raw) return {};
    const params = new URLSearchParams(raw);
    const tab = params.get('tab');
    const itemRaw = params.get('item');
    const itemId = itemRaw ? Number.parseInt(itemRaw, 10) : null;
    return {
      tab: tab && VALID_VIEW_TABS.has(tab) ? tab : null,
      deck: params.get('deck') === '1',
      roomId: params.get('room') || '',
      itemId: Number.isInteger(itemId) && itemId > 0 ? itemId : null,
      ss: params.get('ss') === '1',
      night: params.get('night') === '1',
    };
  } catch {
    return {};
  }
}

function writeViewHash({ tab, deck, roomId, itemId, ss, night }) {
  try {
    const params = new URLSearchParams();
    if (tab && VALID_VIEW_TABS.has(tab)) params.set('tab', tab);
    if (deck) params.set('deck', '1');
    if (roomId) params.set('room', String(roomId));
    if (Number.isInteger(itemId) && itemId > 0) params.set('item', String(itemId));
    if (ss) params.set('ss', '1');
    if (night) params.set('night', '1');
    const hashStr = params.toString();
    const nextUrl = `${window.location.pathname}${window.location.search}${hashStr ? `#${hashStr}` : ''}`;
    if (nextUrl !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      window.history.replaceState(null, '', nextUrl);
    }
  } catch {
    // Ignore history API restrictions
  }
}

export function App() {
  const initialViewRef = useRef(null);
  if (!initialViewRef.current) {
    initialViewRef.current = readInitialViewHash();
  }
  const initialView = initialViewRef.current;

  const [auth, setAuth] = useState({
    loading: true,
    initialized: true,
    authenticated: false,
    role: null,
    activeKiosks: 0,
    device: null,
  });

  const [activeTab, setActiveTab] = useState(() => initialView.tab || 'calendar');
  const [bootstrap, setBootstrap] = useState(null);
  const [weather, setWeather] = useState(null);
  const [sonosState, setSonosState] = useState(null);
  const [tapoState, setTapoState] = useState(null);
  const [tapoLoading, setTapoLoading] = useState(false);
  const [photosState, setPhotosState] = useState(null);
  const [jukeboxItems, setJukeboxItems] = useState([]);
  const [jukeboxLoading, setJukeboxLoading] = useState(false);
  const [jukeboxSession, setJukeboxSession] = useState(() =>
    initialView.deck
      ? {
          seq: 0,
          roomId: initialView.roomId || '',
          item: null,
          itemId: initialView.itemId || null,
          startedAt: Date.now(),
        }
      : null
  ); // { roomId, item, startedAt }
  const [cdDeckOpen, setCdDeckOpen] = useState(() => Boolean(initialView.deck));
  const [now, setNow] = useState(() => new Date());
  const [screensaverActive, setScreensaverActive] = useState(() => Boolean(initialView.ss));
  const [nightSleepActive, setNightSleepActive] = useState(() => Boolean(initialView.night));
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [qrModalOpen, setQrModalOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [quickDropOpen, setQuickDropOpen] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get('drop') === '1';
    } catch {
      return false;
    }
  });
  const [quickDropTarget, setQuickDropTarget] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get('target') || 'all';
    } catch {
      return 'all';
    }
  });
  const [activeDrop, setActiveDrop] = useState(null);
  const [nextUpRequest, setNextUpRequest] = useState(null);
  const [jukeboxAddRequest, setJukeboxAddRequest] = useState(null);
  const [calendarEventRequest, setCalendarEventRequest] = useState(null);
  const [toast, setToast] = useState(null);

  const onboardingAutoCheckedRef = useRef(false);

  const toastTimer = useRef(null);
  const lastActivityRef = useRef(Date.now());
  const manualNightRef = useRef(false);
  const wasInNightWindowRef = useRef(false);
  const lastJukeboxSeqRef = useRef(0);
  const lastJukeboxVersionRef = useRef(null);
  const lastDropSeqRef = useRef(0);
  const jukeboxPausedSinceRef = useRef(null);
  const buildIdRef = useRef(null);
  const kioskCmdRef = useRef(null);
  const deviceCmdRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const hasTapoLoadedRef = useRef(false);
  const viewStateRef = useRef({
    tab: initialView.tab || 'calendar',
    deck: Boolean(initialView.deck),
    roomId: initialView.roomId || '',
    itemId: initialView.itemId || null,
    ss: Boolean(initialView.ss),
    night: Boolean(initialView.night),
  });

  useEffect(() => {
    const nextState = {
      tab: activeTab,
      deck: cdDeckOpen,
      roomId: jukeboxSession?.roomId || '',
      itemId: jukeboxSession?.item?.id ?? jukeboxSession?.itemId ?? null,
      ss: screensaverActive,
      night: nightSleepActive,
    };
    viewStateRef.current = nextState;
    if (auth.authenticated) {
      writeViewHash(nextState);
    }
  }, [
    auth.authenticated,
    activeTab,
    cdDeckOpen,
    screensaverActive,
    nightSleepActive,
    jukeboxSession,
  ]);

  // Hydrate restored Jukebox CD metadata after reload once shelf items arrive
  useEffect(() => {
    if (!jukeboxSession || jukeboxSession.item || !jukeboxSession.itemId) return;
    const match = (jukeboxItems || []).find(
      (it) => Number(it.id) === Number(jukeboxSession.itemId)
    );
    if (match) {
      setJukeboxSession((prev) => (prev ? { ...prev, item: match } : prev));
    }
  }, [jukeboxItems, jukeboxSession]);

  // If Jukebox deck was restored without a roomId, lock onto whichever Sonos room is playing
  useEffect(() => {
    if (!cdDeckOpen || !jukeboxSession || jukeboxSession.roomId) return;
    const playingRoom = (sonosState?.rooms || []).find((r) => r.transportState === 'PLAYING');
    if (playingRoom) {
      setJukeboxSession((prev) => (prev ? { ...prev, roomId: playingRoom.id } : prev));
    }
  }, [cdDeckOpen, jukeboxSession, sonosState]);

  const showToast = useCallback((message, type = 'info') => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ message, type });
    toastTimer.current = setTimeout(() => setToast(null), 3200);
  }, []);

  const showError = useCallback((message) => showToast(message, 'error'), [showToast]);

  const handleUnauthorized = useCallback(async () => {
    // Double-check /api/auth/status before kicking a paired tablet to the login screen
    try {
      const status = await api.getAuthStatus();
      if (status && status.authenticated) {
        return;
      }
    } catch {
      // Transient network / Pi restart error — stay in current view and let heartbeat retry
      return;
    }
    clearCsrfToken();
    setBootstrap(null);
    setSonosState(null);
    setTapoState(null);
    setPhotosState(null);
    setJukeboxItems([]);
    setJukeboxSession(null);
    setCdDeckOpen(false);
    setScreensaverActive(false);
    setNightSleepActive(false);
    manualNightRef.current = false;
    setAuth((prev) => ({ ...prev, authenticated: false, role: null }));
  }, []);

  const loadAuthStatus = useCallback(async () => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    try {
      const vs = viewStateRef.current;
      const reportedState = vs.night
        ? 'sleeping'
        : vs.deck
          ? 'jukebox'
          : vs.ss
            ? 'screensaver'
            : 'awake';
      const status = await api.getAuthStatus(reportedState);
      if (status.buildId) {
        if (buildIdRef.current && buildIdRef.current !== status.buildId) {
          // New deployment detected on Pi — persist current screen/Jukebox state in URL hash
          // and navigate with a cache-busting query param so Android WebView never serves stale index.html
          writeViewHash(viewStateRef.current);
          const nextUrl = `${window.location.pathname}?_v=${encodeURIComponent(status.buildId)}${window.location.hash}`;
          window.location.replace(nextUrl);
          return;
        }
        buildIdRef.current = status.buildId;
      }

      if (status.authenticated && status.activeJukebox && Number(status.activeJukebox.seq || 0) > lastJukeboxSeqRef.current) {
        const aj = status.activeJukebox;
        const prevSeq = lastJukeboxSeqRef.current;
        lastJukeboxSeqRef.current = Number(aj.seq);
        const isFreshTrigger = Date.now() - Number(aj.startedAt || 0) < 120000;
        if (prevSeq > 0 || isFreshTrigger) {
          jukeboxPausedSinceRef.current = null;
          setJukeboxSession({
            seq: aj.seq,
            roomId: aj.roomId,
            item: aj.item,
            isRadio: Boolean(aj.isRadio),
            startedAt: Number(aj.startedAt || Date.now()),
          });
          if (status.role === 'kiosk' && !status.device?.paused) {
            manualNightRef.current = false;
            setNightSleepActive(false);
            setScreensaverActive(false);
            setCdDeckOpen(true);
          }
        }
      }

      if (status.authenticated && typeof status.jukeboxVersion === 'number') {
        if (lastJukeboxVersionRef.current === null) {
          lastJukeboxVersionRef.current = status.jukeboxVersion;
        } else if (status.jukeboxVersion !== lastJukeboxVersionRef.current) {
          lastJukeboxVersionRef.current = status.jukeboxVersion;
          api
            .getJukeboxItems()
            .then((data) => {
              if (Array.isArray(data?.items)) setJukeboxItems(data.items);
            })
            .catch(() => {});
        }
      }

      if (status.authenticated && status.latestDrop && Number(status.latestDrop.seq || 0) > lastDropSeqRef.current) {
        const drop = status.latestDrop;
        const prevDropSeq = lastDropSeqRef.current;
        lastDropSeqRef.current = Number(drop.seq);
        const isFreshDrop = Date.now() - Number(drop.createdAt || 0) < 90000;
        const target = String(drop.target || 'all').trim().toLowerCase();
        const devId = String(status.device?.id || '').toLowerCase();
        const devName = String(status.device?.name || '').toLowerCase();
        const devModel = String(status.device?.model || '').toLowerCase();
        const matchesThisDevice =
          target === '' ||
          target === 'all' ||
          (devId && devId === target) ||
          (devName && devName.includes(target)) ||
          (devModel && devModel.includes(target));

        if ((prevDropSeq > 0 || isFreshDrop) && matchesThisDevice && !status.device?.paused) {
          if (status.role === 'kiosk') {
            lastActivityRef.current = Date.now();
            setScreensaverActive(false);
            setActiveDrop(drop);
          }
        }
      }

      if (status.authenticated && status.role === 'kiosk') {
        const applyKioskCommandDelta = (cmd, prev) => {
          if (Number(cmd.reloadSeq || 0) > Number(prev.reloadSeq || 0)) {
            writeViewHash(viewStateRef.current);
            const nextUrl = `${window.location.pathname}?_v=${Date.now()}${window.location.hash}`;
            window.location.replace(nextUrl);
            return true;
          }
          if (Number(cmd.nightSeq || 0) > Number(prev.nightSeq || 0)) {
            manualNightRef.current = true;
            setScreensaverActive(false);
            setCdDeckOpen(false);
            setNightSleepActive(true);
          } else if (Number(cmd.screensaverSeq || 0) > Number(prev.screensaverSeq || 0)) {
            manualNightRef.current = false;
            setNightSleepActive(false);
            setScreensaverActive(true);
          } else if (Number(cmd.wakeSeq || 0) > Number(prev.wakeSeq || 0)) {
            lastActivityRef.current = Date.now();
            manualNightRef.current = false;
            setNightSleepActive(false);
            setScreensaverActive(false);
            setCdDeckOpen(false);
          }
          return false;
        };

        if (status.kioskCommands) {
          const cmd = status.kioskCommands;
          if (!kioskCmdRef.current) {
            kioskCmdRef.current = { ...cmd };
          } else {
            const prev = kioskCmdRef.current;
            kioskCmdRef.current = { ...cmd };
            if (applyKioskCommandDelta(cmd, prev)) return;
          }
        }

        if (status.device?.commands) {
          const dcmd = status.device.commands;
          if (!deviceCmdRef.current) {
            deviceCmdRef.current = { ...dcmd };
          } else {
            const prev = deviceCmdRef.current;
            deviceCmdRef.current = { ...dcmd };
            if (applyKioskCommandDelta(dcmd, prev)) return;
          }
        }

        if (status.device?.paused) {
          setScreensaverActive(false);
          setCdDeckOpen(false);
        }
      }

      setAuth({
        loading: false,
        initialized: Boolean(status.initialized),
        authenticated: Boolean(status.authenticated),
        role: status.role || null,
        activeKiosks: Number(status.activeKiosks || 0),
        device: status.device || null,
      });
    } catch (err) {
      // On transient network / Pi restart failure, keep retrying instead of dumping the tablet to sign-in
      if (!err || !err.status) {
        reconnectTimerRef.current = setTimeout(() => {
          loadAuthStatus();
        }, 3000);
        return;
      }
      setAuth({ loading: false, initialized: true, authenticated: false, role: null });
      showError(err.message || 'Could not reach server');
    }
  }, [showError]);

  const refreshBootstrap = useCallback(async () => {
    try {
      const data = await api.getBootstrap();
      setBootstrap(data);
    } catch (err) {
      if (err.status === 401) handleUnauthorized();
    }
  }, [handleUnauthorized]);

  const refreshWeather = useCallback(async () => {
    try {
      const data = await api.getWeather();
      setWeather(data);
    } catch (err) {
      if (err.status === 401) handleUnauthorized();
    }
  }, [handleUnauthorized]);

  const refreshSonos = useCallback(async () => {
    try {
      const data = await api.getSonosState();
      setSonosState(data);
    } catch (err) {
      if (err.status === 401) handleUnauthorized();
    }
  }, [handleUnauthorized]);

  const refreshTapo = useCallback(async () => {
    if (!hasTapoLoadedRef.current) {
      setTapoLoading(true);
    }
    try {
      const data = await api.getTapoDevices();
      hasTapoLoadedRef.current = true;
      setTapoState(data);
    } catch (err) {
      if (err.status === 401) handleUnauthorized();
    } finally {
      setTapoLoading(false);
    }
  }, [handleUnauthorized]);

  const refreshPhotos = useCallback(async () => {
    try {
      const data = await api.getPhotos();
      setPhotosState(data);
    } catch (err) {
      if (err.status === 401) handleUnauthorized();
    }
  }, [handleUnauthorized]);

  const refreshJukebox = useCallback(async () => {
    setJukeboxLoading(true);
    try {
      const data = await api.getJukeboxItems();
      setJukeboxItems(Array.isArray(data?.items) ? data.items : []);
    } catch (err) {
      if (err.status === 401) handleUnauthorized();
    } finally {
      setJukeboxLoading(false);
    }
  }, [handleUnauthorized]);

  // Deep-link /?tab=settings (from scanning the tablet's Admin QR code on a Parent phone)
  useEffect(() => {
    if (!auth.authenticated || auth.role !== 'parent') return;
    try {
      const params = new URLSearchParams(window.location.search);
      const requestedTab = params.get('tab');
      if (requestedTab === 'settings') {
        setActiveTab('settings');
        params.delete('tab');
        const nextUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}#tab=settings`;
        window.history.replaceState({}, '', nextUrl);
      }
    } catch {
      // Ignore
    }
  }, [auth.authenticated, auth.role]);

  // Initial auth check + detect OAuth completion redirect query param
  useEffect(() => {
    loadAuthStatus();
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('google') === 'connected') {
        showToast('Google Calendar connected & synced!');
        params.delete('google');
        const nextUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}${window.location.hash || ''}`;
        window.history.replaceState({}, '', nextUrl);
      }
    } catch {
      // Ignore URL parse errors
    }
    return () => {
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
      }
    };
  }, [loadAuthStatus, showToast]);

  // Load initial data on authentication
  useEffect(() => {
    if (!auth.authenticated) return;
    refreshBootstrap();
    refreshWeather();
    refreshSonos();
    refreshPhotos();
    refreshTapo();
    refreshJukebox();
  }, [auth.authenticated, refreshBootstrap, refreshWeather, refreshSonos, refreshPhotos, refreshTapo, refreshJukebox]);

  // Refresh Jukebox shelf when visiting Jukebox tab
  useEffect(() => {
    if (!auth.authenticated || activeTab !== 'jukebox') return;
    refreshJukebox();
  }, [auth.authenticated, activeTab, refreshJukebox]);

  const deviceCfg = auth.device || null;
  const deviceAllowedLights = Array.isArray(deviceCfg?.allowedLights) ? deviceCfg.allowedLights : [];
  const devicePaused = Boolean(auth.role === 'kiosk' && deviceCfg?.paused);
  const screensaverMinutes =
    deviceCfg && typeof deviceCfg.screensaverMinutes === 'number'
      ? deviceCfg.screensaverMinutes
      : Number(bootstrap?.settings?.screensaverMinutes) || 0;
  const nightModeEnabled =
    deviceCfg && typeof deviceCfg.sleepEnabled === 'boolean'
      ? deviceCfg.sleepEnabled
      : bootstrap?.settings?.nightModeEnabled !== false;
  const nightModeStart =
    deviceCfg?.sleepStart || bootstrap?.settings?.nightModeStart || '22:00';
  const nightModeEnd =
    deviceCfg?.sleepEnd || bootstrap?.settings?.nightModeEnd || '07:00';
  const effectiveNightStyle =
    deviceCfg?.sleepStyle || bootstrap?.settings?.nightModeStyle || 'dim-clock';

  // Sync Overnight Night Mode schedule & real hardware screen sleep with FamilyHub.apk (if running inside our native Fire kiosk app)
  useEffect(() => {
    const bridge = window.FamilyHubNative;
    if (!auth.authenticated || !bridge || typeof bridge.configureNightSchedule !== 'function') return;
    try {
      bridge.configureNightSchedule(Boolean(nightModeEnabled), String(nightModeStart), String(nightModeEnd));
    } catch {
      // Ignore native bridge errors
    }
  }, [auth.authenticated, nightModeEnabled, nightModeStart, nightModeEnd]);

  useEffect(() => {
    const bridge = window.FamilyHubNative;
    if (!auth.authenticated || !bridge || typeof bridge.setNightMode !== 'function') return;
    try {
      bridge.setNightMode(Boolean(nightSleepActive || devicePaused), String(nightModeEnd));
    } catch {
      // Ignore native bridge errors
    }
  }, [auth.authenticated, nightSleepActive, devicePaused, nightModeEnd]);

  useEffect(() => {
    const onNativeWake = () => {
      manualNightRef.current = false;
      lastActivityRef.current = Date.now();
      setNightSleepActive(false);
    };
    window.addEventListener('familyhub-native-wake', onNativeWake);
    return () => window.removeEventListener('familyhub-native-wake', onNativeWake);
  }, []);

  const isMusicRoomPlaying = useCallback((r) => {
    if (!r) return false;
    if (r.transportState !== 'PLAYING' && r.transportState !== 'TRANSITIONING') return false;
    if (String(r.track?.source || '').toUpperCase() === 'TV') return false;
    if (String(r.track?.title || '').toLowerCase() === 'tv audio') return false;
    return true;
  }, []);

  const isJukeboxPlayingNow = useCallback(() => {
    const rooms = sonosState?.rooms || [];
    // When sitting on the Radio tab, stay awake whenever ANY speaker is playing radio (or within 25s of tuning)
    if (activeTab === 'radio' && !cdDeckOpen) {
      if (jukeboxSession && Date.now() - Number(jukeboxSession.startedAt || 0) < 25000) {
        return true;
      }
      if (rooms.some((r) => isMusicRoomPlaying(r) && Boolean(r.track?.isRadio))) {
        return true;
      }
    }
    if (jukeboxSession) {
      const elapsed = Date.now() - Number(jukeboxSession.startedAt || 0);
      if (elapsed < 20000) return true;
      if (jukeboxSession.roomId) {
        const target = rooms.find(
          (r) => r.id === jukeboxSession.roomId || r.coordinatorId === jukeboxSession.roomId
        );
        if (isMusicRoomPlaying(target)) return true;
      }
    }
    return rooms.some(isMusicRoomPlaying);
  }, [activeTab, cdDeckOpen, jukeboxSession, sonosState, isMusicRoomPlaying]);

  // Keep Jukebox/Radio paused timestamp in sync with live Sonos state
  useEffect(() => {
    if (!cdDeckOpen && activeTab !== 'radio') {
      jukeboxPausedSinceRef.current = null;
      return;
    }
    if (isJukeboxPlayingNow()) {
      jukeboxPausedSinceRef.current = null;
    } else if (!jukeboxPausedSinceRef.current) {
      jukeboxPausedSinceRef.current = Date.now();
    }
  }, [cdDeckOpen, activeTab, isJukeboxPlayingNow]);

  // Load Tapo devices when on Lights tab OR showing the Ambient Dashboard Screensaver
  useEffect(() => {
    if (!auth.authenticated || (activeTab !== 'home' && !screensaverActive)) return undefined;
    refreshTapo();
    const tapoTimer = setInterval(() => {
      if (!document.hidden) refreshTapo();
    }, 20000);
    return () => clearInterval(tapoTimer);
  }, [auth.authenticated, activeTab, screensaverActive, refreshTapo]);

  // Clock ticker (every 15 seconds — gentle on Fire HD 10 CPU)
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 15000);
    return () => clearInterval(id);
  }, []);

  // Periodic polling (respects document.hidden)
  useEffect(() => {
    if (!auth.authenticated) return undefined;

    const sonosIntervalMs =
      activeTab === 'sonos' || activeTab === 'spotify' || activeTab === 'radio' || cdDeckOpen
        ? 5000
        : 12000;
    const sonosTimer = setInterval(() => {
      if (!document.hidden) refreshSonos();
    }, sonosIntervalMs);

    const familyTimer = setInterval(() => {
      if (!document.hidden) refreshBootstrap();
    }, 60000);

    const weatherTimer = setInterval(() => {
      if (!document.hidden) refreshWeather();
    }, 10 * 60000);

    const photosTimer = setInterval(() => {
      if (!document.hidden) refreshPhotos();
    }, 30 * 60000);

    // Keep paired kiosk session sliding-renewed, execute remote commands & NFC drops quickly
    const heartbeatMs = auth.role === 'kiosk' ? 2500 : 60000;
    const heartbeatTimer = setInterval(() => {
      if (!document.hidden) loadAuthStatus();
    }, heartbeatMs);

    return () => {
      clearInterval(sonosTimer);
      clearInterval(familyTimer);
      clearInterval(weatherTimer);
      clearInterval(photosTimer);
      clearInterval(heartbeatTimer);
    };
  }, [auth.authenticated, auth.role, activeTab, cdDeckOpen, refreshSonos, refreshBootstrap, refreshWeather, refreshPhotos, loadAuthStatus]);

  // Keep latest idle/screensaver/night-mode values in a ref so the timer is NEVER reset by 5s/12s Sonos polls!
  const idleCheckRef = useRef({});
  idleCheckRef.current = {
    role: auth.role,
    screensaverMinutes,
    screensaverActive,
    cdDeckOpen,
    nightModeEnabled,
    nightModeStart,
    nightModeEnd,
    nightSleepActive,
    activeTab,
    sonosRooms: sonosState?.rooms || [],
    isMusicRoomPlaying,
    isJukeboxPlayingNow,
  };

  // Idle timer for Ambient Screensaver + Overnight Night Sleep (tablets auto-sleep overnight)
  useEffect(() => {
    if (!auth.authenticated) return undefined;

    const markActive = () => {
      lastActivityRef.current = Date.now();
    };

    window.addEventListener('pointerdown', markActive, { passive: true });
    window.addEventListener('keydown', markActive, { passive: true });

    const checkId = setInterval(() => {
      if (document.hidden) return;
      const cur = idleCheckRef.current;
      const nowDate = new Date();
      const inNightWindow =
        cur.role === 'kiosk' &&
        cur.nightModeEnabled &&
        isWithinNightWindow(nowDate, cur.nightModeStart, cur.nightModeEnd);

      // Morning wake: when night window ends, wake scheduled night sleep automatically
      if (!inNightWindow && wasInNightWindowRef.current && cur.nightSleepActive && !manualNightRef.current) {
        setNightSleepActive(false);
        lastActivityRef.current = Date.now();
      }
      wasInNightWindowRef.current = inNightWindow;

      if (inNightWindow) {
        // Only stay awake in Night Window if Jukebox or Radio is open AND actively playing
        if ((cur.cdDeckOpen || cur.activeTab === 'radio') && cur.isJukeboxPlayingNow()) {
          if (cur.screensaverActive) setScreensaverActive(false);
          return;
        }

        // Never show bright photo screensaver or paused Jukebox during night hours -> Night Sleep
        if (cur.screensaverActive) {
          setScreensaverActive(false);
          manualNightRef.current = false;
          setNightSleepActive(true);
          return;
        }
        if (cur.cdDeckOpen) {
          const pausedMs = jukeboxPausedSinceRef.current
            ? Date.now() - jukeboxPausedSinceRef.current
            : 0;
          const idleMs = Date.now() - lastActivityRef.current;
          if (pausedMs >= 60000 && idleMs >= 60000) {
            jukeboxPausedSinceRef.current = null;
            setJukeboxSession(null);
            setCdDeckOpen(false);
            manualNightRef.current = false;
            setNightSleepActive(true);
          }
          return;
        }
        if (!cur.nightSleepActive) {
          const idleMs = Date.now() - lastActivityRef.current;
          if (idleMs >= 60 * 1000) {
            manualNightRef.current = false;
            setNightSleepActive(true);
          }
        }
        return;
      }

      // On Fire tablets sitting on the Radio tab while radio is actively playing,
      // automatically expand into fullscreen Roberts Revival Petite mode after 2 minutes idle.
      if (
        cur.role === 'kiosk' &&
        cur.activeTab === 'radio' &&
        !cur.cdDeckOpen &&
        !cur.nightSleepActive &&
        !cur.screensaverActive
      ) {
        const playingRadioRoom = (cur.sonosRooms || []).find(
          (r) => cur.isMusicRoomPlaying(r) && Boolean(r.track?.isRadio)
        );
        if (playingRadioRoom && Date.now() - lastActivityRef.current >= 2 * 60 * 1000) {
          jukeboxPausedSinceRef.current = null;
          setJukeboxSession({
            seq: lastJukeboxSeqRef.current,
            roomId: playingRadioRoom.coordinatorId || playingRadioRoom.id,
            item: null,
            isRadio: true,
            startedAt: Date.now(),
          });
          setCdDeckOpen(true);
          return;
        }
      }

      if (cur.nightSleepActive || cur.screensaverActive || cur.screensaverMinutes <= 0) return;

      const idleMs = Date.now() - lastActivityRef.current;
      const requiredIdleMs = Math.max(60000, cur.screensaverMinutes * 60000);

      // In Jukebox or Radio mode: stay open while music/radio is actively playing; if idle & silent, switch to Photo Screensaver
      if (cur.cdDeckOpen || cur.activeTab === 'radio') {
        if (cur.isJukeboxPlayingNow()) {
          jukeboxPausedSinceRef.current = null;
          return;
        }
        if (!jukeboxPausedSinceRef.current) {
          jukeboxPausedSinceRef.current = Date.now();
          return;
        }
        const pausedMs = Date.now() - jukeboxPausedSinceRef.current;
        if (pausedMs >= 60000 && idleMs >= requiredIdleMs) {
          jukeboxPausedSinceRef.current = null;
          setJukeboxSession(null);
          setCdDeckOpen(false);
          setScreensaverActive(true);
        }
        return;
      }

      // Not in Jukebox mode: always go to Photo Screensaver once idle timeout elapses
      if (idleMs >= requiredIdleMs) {
        setScreensaverActive(true);
      }
    }, 5000);

    return () => {
      window.removeEventListener('pointerdown', markActive);
      window.removeEventListener('keydown', markActive);
      clearInterval(checkId);
    };
  }, [auth.authenticated]);

  const isParent = auth.role === 'parent';

  // Ensure kiosk sessions never land on Settings
  useEffect(() => {
    if (auth.authenticated && !isParent && activeTab === 'settings') {
      setActiveTab('calendar');
    }
  }, [auth.authenticated, isParent, activeTab]);

  // Update page title when hubName changes
  useEffect(() => {
    if (bootstrap?.settings?.hubName) {
      document.title = bootstrap.settings.hubName;
    }
  }, [bootstrap?.settings?.hubName]);

  // Auto-open First-Run Onboarding Guide once for a freshly initialized Parent session
  useEffect(() => {
    if (
      auth.authenticated &&
      auth.role === 'parent' &&
      bootstrap?.settings &&
      !onboardingAutoCheckedRef.current
    ) {
      onboardingAutoCheckedRef.current = true;
      if (bootstrap.settings.onboardingCompleted === 'false') {
        setOnboardingOpen(true);
      }
    }
  }, [auth.authenticated, auth.role, bootstrap?.settings]);

  // Header Sonos quick controls
  async function handleTopBarTogglePlay(roomId) {
    try {
      await api.sonosTransport(roomId, 'toggle');
      setTimeout(() => refreshSonos(), 350);
    } catch (err) {
      showError(err.message || 'Could not toggle Sonos playback');
    }
  }

  async function handleTopBarVolumeDelta(roomId, delta) {
    try {
      await api.sonosVolume(roomId, { delta });
      await refreshSonos();
    } catch (err) {
      showError(err.message || 'Could not adjust Sonos volume');
    }
  }

  // Instant optimistic chore toggle for tactile kid experience
  function handleOptimisticToggleChore(chore) {
    setBootstrap((prev) => {
      if (!prev) return prev;
      const nextDone = !chore.completedToday;
      const delta = nextDone ? chore.stars || 1 : -(chore.stars || 1);
      return {
        ...prev,
        chores: prev.chores.map((c) =>
          c.id === chore.id ? { ...c, completedToday: nextDone } : c
        ),
        members: prev.members.map((m) =>
          m.id === chore.memberId
            ? { ...m, stars: Math.max(0, (m.stars || 0) + delta) }
            : m
        ),
      };
    });
  }

  if (auth.loading) {
    return (
      <div className="center-screen">
        <span>Loading Family Hub…</span>
      </div>
    );
  }

  if (!auth.initialized || !auth.authenticated) {
    return (
      <>
        <AuthGate
          initialized={auth.initialized}
          onAuthenticated={(res) => {
            kioskCmdRef.current = null;
            deviceCmdRef.current = null;
            setAuth({
              loading: false,
              initialized: true,
              authenticated: Boolean(res?.authenticated ?? true),
              role: res?.role || 'parent',
              activeKiosks: 0,
              device: null,
            });
            loadAuthStatus();
          }}
        />
        <Toast toast={toast} />
      </>
    );
  }

  const members = bootstrap?.members || [];
  const events = bootstrap?.events || [];
  const feeds = bootstrap?.feeds || [];
  const googleCalendars = bootstrap?.googleCalendars || [];
  const googleConnected = Boolean(bootstrap?.googleConnected);
  const chores = bootstrap?.chores || [];
  const rewards = bootstrap?.rewards || [];
  const redemptions = bootstrap?.redemptions || [];
  const meals = bootstrap?.meals || [];
  const lists = bootstrap?.lists || [];
  const notes = bootstrap?.notes || [];
  const settings = bootstrap?.settings || {};
  const visibleTabs =
    Array.isArray(settings?.visibleTabs) && settings.visibleTabs.length > 0
      ? settings.visibleTabs
      : ['today', 'calendar', 'chores', 'meals', 'home', 'sonos', 'spotify', 'jukebox', 'gemini'];

  const effectiveTab =
    activeTab === 'settings'
      ? isParent
        ? 'settings'
        : visibleTabs[0]
      : visibleTabs.includes(activeTab)
        ? activeTab
        : visibleTabs[0];

  return (
    <div className="app-shell">
      <TopBar
        now={now}
        settings={settings}
        weather={weather}
        sonosState={sonosState}
        isParent={isParent}
        onOpenSonos={(roomId) => {
          setActiveTab('sonos');
          if (roomId) {
            setNextUpRequest({ roomId, openQueue: false, ts: Date.now() });
          }
        }}
        onOpenNextUp={(roomId) => {
          setActiveTab('sonos');
          setNextUpRequest({ roomId, openQueue: true, ts: Date.now() });
        }}
        onOpenJukebox={(roomId) => {
          const targetId = roomId || jukeboxSession?.roomId || '';
          const sameRoom =
            jukeboxSession &&
            targetId &&
            jukeboxSession.roomId === targetId;
          if (!sameRoom && targetId) {
            setJukeboxSession({
              seq: lastJukeboxSeqRef.current,
              roomId: targetId,
              item: null,
              startedAt: Date.now(),
            });
          }
          setScreensaverActive(false);
          setCdDeckOpen(true);
        }}
        onSonosTogglePlay={handleTopBarTogglePlay}
        onSonosVolumeDelta={handleTopBarVolumeDelta}
        onQuickAdd={() => setQuickAddOpen(true)}
        onOpenQr={() => setQrModalOpen(true)}
        onStartScreensaver={() => {
          setScreensaverActive(true);
        }}
      />

      <div className="app-body">
        <NavRail
          activeTab={effectiveTab}
          isParent={isParent}
          visibleTabs={visibleTabs}
          onSelect={setActiveTab}
        />

        <main className="app-main">
          {!bootstrap ? (
            <div className="empty-state">Loading family board…</div>
          ) : effectiveTab === 'today' || effectiveTab === 'calendar' ? (
            <CalendarView
              key={effectiveTab}
              members={members}
              events={events}
              notes={notes}
              settings={settings}
              googleCalendars={googleCalendars}
              googleConnected={googleConnected}
              isParent={isParent}
              initialViewMode={effectiveTab === 'today' ? 'agenda' : 'week'}
              openEventRequest={calendarEventRequest}
              onConsumeOpenEventRequest={() => setCalendarEventRequest(null)}
              onRefresh={refreshBootstrap}
              onToast={showToast}
              onError={showError}
            />
          ) : effectiveTab === 'chores' ? (
            <ChoresView
              members={members}
              chores={chores}
              rewards={rewards}
              redemptions={redemptions}
              isParent={isParent}
              onRefresh={refreshBootstrap}
              onOptimisticToggleChore={handleOptimisticToggleChore}
              onToast={showToast}
              onError={showError}
            />
          ) : effectiveTab === 'meals' ? (
            <MealsListsView
              meals={meals}
              lists={lists}
              isParent={isParent}
              onRefresh={refreshBootstrap}
              onToast={showToast}
              onError={showError}
            />
          ) : effectiveTab === 'home' ? (
            <SmartHomeView
              tapoState={tapoState}
              loading={tapoLoading}
              isParent={isParent}
              allowedLights={deviceAllowedLights}
              onSetTapoState={setTapoState}
              onRefreshTapo={refreshTapo}
              onToast={showToast}
              onError={showError}
            />
          ) : effectiveTab === 'sonos' ? (
            <SonosView
              sonosState={sonosState}
              settings={settings}
              members={members}
              nextUpRequest={nextUpRequest}
              onRefreshSonos={refreshSonos}
              onRefreshBootstrap={refreshBootstrap}
              onJukeboxUpdated={setJukeboxItems}
              onToast={showToast}
              onError={showError}
            />
          ) : effectiveTab === 'spotify' ? (
            <SpotifyView
              sonosState={sonosState}
              members={members}
              isParent={isParent}
              onRefreshSonos={refreshSonos}
              onJukeboxUpdated={setJukeboxItems}
              onToast={showToast}
              onError={showError}
            />
          ) : effectiveTab === 'jukebox' ? (
            <JukeboxView
              items={jukeboxItems}
              members={members}
              loading={jukeboxLoading}
              sonosState={sonosState}
              settings={settings}
              isParent={isParent}
              jukeboxSession={jukeboxSession}
              addRequest={jukeboxAddRequest}
              onSetItems={setJukeboxItems}
              onPlayCd={({ roomId, item, seq, optimistic, confirmed, previousTrackKey }) => {
                if (Number(seq || 0) > lastJukeboxSeqRef.current) {
                  lastJukeboxSeqRef.current = Number(seq);
                }
                jukeboxPausedSinceRef.current = null;
                setJukeboxSession((prev) => ({
                  seq: seq || lastJukeboxSeqRef.current,
                  roomId,
                  item,
                  optimistic: Boolean(optimistic),
                  previousTrackKey,
                  startedAt: confirmed && prev?.item?.id === item?.id && prev?.startedAt ? prev.startedAt : Date.now(),
                }));
                manualNightRef.current = false;
                setNightSleepActive(false);
                setScreensaverActive(false);
                setCdDeckOpen(true);
                if (!optimistic) {
                  refreshSonos();
                  setTimeout(() => refreshSonos(), 650);
                  setTimeout(() => refreshSonos(), 1800);
                }
              }}
              onOpenDeck={() => {
                if (!jukeboxSession) {
                  const playingRoom = (sonosState?.rooms || []).find(
                    (r) => r.transportState === 'PLAYING'
                  );
                  if (playingRoom) {
                    setJukeboxSession({
                      seq: lastJukeboxSeqRef.current,
                      roomId: playingRoom.coordinatorId || playingRoom.id,
                      item: null,
                      startedAt: Date.now(),
                    });
                  }
                }
                setScreensaverActive(false);
                setCdDeckOpen(true);
              }}
              onToast={showToast}
              onError={showError}
            />
          ) : effectiveTab === 'radio' ? (
            <RobertsRadioView
              now={now}
              authRole={auth.role}
              settings={settings}
              sonosState={sonosState}
              activeRoomId={jukeboxSession?.roomId || ''}
              onSwitchRoom={(nextRoomId) => {
                lastActivityRef.current = Date.now();
                setJukeboxSession((prev) => ({
                  seq: lastJukeboxSeqRef.current,
                  roomId: nextRoomId,
                  item: prev?.item || null,
                  startedAt: Date.now(),
                }));
              }}
              onRadioStarted={(roomId) => {
                lastActivityRef.current = Date.now();
                jukeboxPausedSinceRef.current = null;
                setJukeboxSession({
                  seq: lastJukeboxSeqRef.current,
                  roomId,
                  item: null,
                  isRadio: true,
                  startedAt: Date.now(),
                });
                manualNightRef.current = false;
                setNightSleepActive(false);
                setScreensaverActive(false);
              }}
              onOpenFullscreen={(roomId) => {
                lastActivityRef.current = Date.now();
                jukeboxPausedSinceRef.current = null;
                setJukeboxSession({
                  seq: lastJukeboxSeqRef.current,
                  roomId: roomId || jukeboxSession?.roomId || '',
                  item: null,
                  isRadio: true,
                  startedAt: Date.now(),
                });
                setScreensaverActive(false);
                setCdDeckOpen(true);
              }}
              onRefreshSonos={refreshSonos}
              onOpenShelf={() => setActiveTab('jukebox')}
              onToast={showToast}
              onError={showError}
            />
          ) : effectiveTab === 'gemini' ? (
            <GeminiView
              onNavigate={(target) => {
                if (target === 'screensaver') {
                  setScreensaverActive(true);
                } else if (target) {
                  setActiveTab(target);
                }
              }}
              onRefreshBootstrap={refreshBootstrap}
              onRefreshTapo={refreshTapo}
              onRefreshSonos={refreshSonos}
              onToast={showToast}
              onError={showError}
            />
          ) : (
            <SettingsView
              authRole={auth.role}
              activeKiosks={auth.activeKiosks}
              members={members}
              feeds={feeds}
              settings={settings}
              sonosState={sonosState}
              tapoState={tapoState}
              photosState={photosState}
              onSetTapoState={setTapoState}
              onRefresh={refreshBootstrap}
              onRefreshWeather={refreshWeather}
              onRefreshPhotos={refreshPhotos}
              onRefreshSonos={refreshSonos}
              onRefreshTapo={refreshTapo}
              onRefreshAuthStatus={loadAuthStatus}
              onOpenOnboarding={() => setOnboardingOpen(true)}
              onOpenQuickDrop={(target) => {
                setQuickDropTarget(target || 'all');
                setQuickDropOpen(true);
              }}
              onLoggedOut={handleUnauthorized}
              onToast={showToast}
              onError={showError}
            />
          )}
        </main>
      </div>

      <QuickAddModal
        open={quickAddOpen}
        members={members}
        googleCalendars={googleCalendars}
        googleConnected={googleConnected}
        visibleTabs={visibleTabs}
        isParent={isParent}
        onClose={() => setQuickAddOpen(false)}
        onRefresh={refreshBootstrap}
        onToast={showToast}
        onError={showError}
      />

      <QrCodeModal open={qrModalOpen} onClose={() => setQrModalOpen(false)} />

      <QuickDropModal
        open={quickDropOpen}
        defaultTarget={quickDropTarget}
        onClose={() => {
          setQuickDropOpen(false);
          if (window.location.search.includes('drop=1')) {
            window.history.replaceState(null, '', window.location.pathname + window.location.hash);
          }
        }}
        onToast={showToast}
        onError={showError}
      />

      {activeDrop && !nightSleepActive && !devicePaused && (
        <QuickDropOverlay
          drop={activeDrop}
          members={members}
          sonosState={sonosState}
          settings={settings}
          onDismiss={() => {
            lastActivityRef.current = Date.now();
            setActiveDrop(null);
          }}
          onPlayStarted={({ roomId, item }) => {
            jukeboxPausedSinceRef.current = null;
            setJukeboxSession({
              seq: lastJukeboxSeqRef.current,
              roomId,
              item,
              optimistic: true,
              startedAt: Date.now(),
            });
            setScreensaverActive(false);
            setCdDeckOpen(true);
            refreshSonos();
            setTimeout(() => refreshSonos(), 700);
          }}
          onJukeboxUpdated={setJukeboxItems}
          onRefreshBootstrap={refreshBootstrap}
          onRefreshPhotos={refreshPhotos}
          onOpenScreensaver={() => setScreensaverActive(true)}
          onToast={showToast}
          onError={showError}
        />
      )}

      <OnboardingWizard
        open={onboardingOpen && isParent}
        members={members}
        settings={settings}
        onClose={() => setOnboardingOpen(false)}
        onRefresh={refreshBootstrap}
        onRefreshWeather={refreshWeather}
        onRefreshSonos={refreshSonos}
        onRefreshTapo={refreshTapo}
        onToast={showToast}
        onError={showError}
      />

      {cdDeckOpen && !nightSleepActive && !devicePaused && (
        <CdPlayerDeck
          now={now}
          authRole={auth.role}
          settings={settings}
          deviceJukeboxSkin={deviceCfg?.jukeboxSkin || settings?.jukeboxSkin || 'black-frame'}
          sonosState={sonosState}
          jukeboxSession={jukeboxSession}
          items={jukeboxItems}
          members={members}
          photosState={photosState}
          events={events}
          weather={weather}
          onRefreshAuthStatus={loadAuthStatus}
          onSelectCd={({ roomId, item, seq, optimistic, confirmed, previousTrackKey }) => {
            if (Number(seq || 0) > lastJukeboxSeqRef.current) {
              lastJukeboxSeqRef.current = Number(seq);
            }
            jukeboxPausedSinceRef.current = null;
            setJukeboxSession((prev) => ({
              seq: seq || lastJukeboxSeqRef.current,
              roomId,
              item,
              optimistic: Boolean(optimistic),
              previousTrackKey,
              startedAt: confirmed && prev?.item?.id === item?.id && prev?.startedAt ? prev.startedAt : Date.now(),
            }));
            if (!optimistic) {
              refreshSonos();
              setTimeout(() => refreshSonos(), 650);
              setTimeout(() => refreshSonos(), 1800);
            }
          }}
          onSwitchRoom={(nextRoomId) => {
            lastActivityRef.current = Date.now();
            jukeboxPausedSinceRef.current = null;
            setJukeboxSession({
              seq: lastJukeboxSeqRef.current,
              roomId: nextRoomId,
              item: null,
              startedAt: Date.now(),
            });
            refreshSonos();
          }}
          onClose={() => {
            lastActivityRef.current = Date.now();
            setCdDeckOpen(false);
            if (!isJukeboxPlayingNow()) {
              jukeboxPausedSinceRef.current = null;
              setJukeboxSession(null);
            }
          }}
          onOpenShelf={() => {
            lastActivityRef.current = Date.now();
            setCdDeckOpen(false);
            if (!isJukeboxPlayingNow()) {
              jukeboxPausedSinceRef.current = null;
              setJukeboxSession(null);
            }
            setActiveTab('jukebox');
          }}
          onOpenAddToShelf={(memberId) => {
            lastActivityRef.current = Date.now();
            setCdDeckOpen(false);
            setActiveTab('jukebox');
            setJukeboxAddRequest({ memberId: memberId || null, ts: Date.now() });
          }}
          onRefreshSonos={refreshSonos}
          onRefreshBootstrap={refreshBootstrap}
          onToast={showToast}
          onError={showError}
        />
      )}

      {screensaverActive && !nightSleepActive && !devicePaused && !cdDeckOpen && (
        <Screensaver
          now={now}
          settings={settings}
          weather={weather}
          events={events}
          members={members}
          sonosState={sonosState}
          tapoState={tapoState}
          allowedLights={deviceAllowedLights}
          photos={photosState?.photos || []}
          isParent={isParent}
          onWake={() => {
            lastActivityRef.current = Date.now();
            setScreensaverActive(false);
          }}
          onOpenMusic={(roomId) => {
            lastActivityRef.current = Date.now();
            setScreensaverActive(false);
            setActiveTab('sonos');
            if (roomId) {
              setNextUpRequest({ roomId, openQueue: false, ts: Date.now() });
            }
          }}
          onOpenJukebox={(roomId) => {
            lastActivityRef.current = Date.now();
            setScreensaverActive(false);
            if (roomId) {
              setJukeboxSession((prev) => ({ ...(prev || {}), roomId }));
            }
            setCdDeckOpen(true);
          }}
          onOpenRadio={() => {
            lastActivityRef.current = Date.now();
            setScreensaverActive(false);
            setActiveTab('radio');
          }}
          onOpenLights={() => {
            lastActivityRef.current = Date.now();
            setScreensaverActive(false);
            setActiveTab('home');
          }}
          onOpenCalendar={() => {
            lastActivityRef.current = Date.now();
            setScreensaverActive(false);
            setActiveTab(visibleTabs.includes('today') ? 'today' : 'calendar');
          }}
          onOpenCalendarEvent={(ev) => {
            lastActivityRef.current = Date.now();
            setScreensaverActive(false);
            setActiveTab(visibleTabs.includes('calendar') ? 'calendar' : 'today');
            if (ev) {
              setCalendarEventRequest({ event: ev, ts: Date.now() });
            }
          }}
          onRefreshSonos={refreshSonos}
          onRefreshTapo={refreshTapo}
        />
      )}

      {(nightSleepActive || devicePaused) && (
        <NightSleepOverlay
          now={now}
          paused={devicePaused}
          settings={{ ...settings, nightModeStyle: effectiveNightStyle }}
          onWake={() => {
            if (devicePaused) return;
            lastActivityRef.current = Date.now();
            manualNightRef.current = false;
            setNightSleepActive(false);
          }}
        />
      )}

      <Toast toast={toast} />
    </div>
  );
}
