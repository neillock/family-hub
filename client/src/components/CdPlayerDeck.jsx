import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioLines,
  Check,
  ChevronDown,
  ChevronUp,
  Disc3,
  LayoutGrid,
  ListMusic,
  Lock,
  Music,
  Palette,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Speaker,
  Sun,
  Volume1,
  Volume2,
  WifiOff,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useHomeWifiWakeLock } from '../hooks/useHomeWifiWakeLock';
import { colorKeyFromHex, formatClock, isSafeLocalArtUrl } from '../utils';
import { MarshallJukeboxDeck } from './MarshallJukeboxDeck';
import { Wallbox50Deck } from './Wallbox50Deck';
import { RobertsRadioView } from './RobertsRadioView';
import { IpodClassicDeck } from './IpodClassicDeck';

function parseClockSeconds(str) {
  if (!str || typeof str !== 'string') return 0;
  const parts = str.trim().split(':').map((n) => Number.parseInt(n, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

function formatSec(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

const JUKEBOX_SKIN_OPTIONS = [
  { id: 'black-frame', label: 'Black Frame' },
  { id: 'white-frame', label: 'White Frame' },
  { id: 'walnut-vinyl', label: 'Walnut Vinyl' },
  { id: 'retro-hifi', label: '90s Hi-Fi' },
  { id: 'marshall-vinyl', label: 'Marshall Vinyl' },
  { id: 'wallbox-amber', label: 'Wallbox 50 · Amber' },
  { id: 'wallbox-neon', label: 'Wallbox 50 · 80s Neon' },
  { id: 'ipod-classic', label: 'iPod Classic' },
];

export function CdPlayerDeck({
  now,
  authRole,
  settings,
  deviceJukeboxSkin,
  sonosState,
  jukeboxSession,
  items = [],
  members = [],
  photosState,
  events = [],
  weather,
  onSelectCd,
  onSwitchRoom,
  onClose,
  onOpenShelf,
  onOpenAddToShelf,
  onRefreshSonos,
  onRefreshBootstrap,
  onRefreshAuthStatus,
  onToast,
  onError,
}) {
  const rooms = sonosState?.rooms || [];
  const room =
    rooms.find(
      (r) =>
        r.id === jukeboxSession?.roomId ||
        r.coordinatorId === jukeboxSession?.roomId
    ) ||
    rooms.find((r) => r.transportState === 'PLAYING') ||
    rooms[0] ||
    null;

  const currentTrackKey = `${room?.track?.title || ''}::${room?.track?.artProxyUrl || ''}`;
  const sessionAgeMs = jukeboxSession?.startedAt ? now.getTime() - jukeboxSession.startedAt : Infinity;
  const isCdTransitioning = Boolean(
    jukeboxSession?.item &&
      sessionAgeMs < 7500 &&
      (jukeboxSession.optimistic ||
        !room?.track?.title ||
        (jukeboxSession.previousTrackKey !== undefined &&
          currentTrackKey === jukeboxSession.previousTrackKey))
  );

  const isPlaying = isCdTransitioning || room?.transportState === 'PLAYING';
  const [busy, setBusy] = useState(false);
  const [switchingCdId, setSwitchingCdId] = useState(null);
  const [shelfFilter, setShelfFilter] = useState('all'); // 'all' | memberId
  const [skinPickerOpen, setSkinPickerOpen] = useState(false);
  const [optimisticSkin, setOptimisticSkin] = useState(null);
  const skinControlRef = useRef(null);
  const skinAutoCloseRef = useRef(null);
  const skinSaveSeqRef = useRef(0);
  const [speakerMenuOpen, setSpeakerMenuOpen] = useState(false);
  const speakerMenuRef = useRef(null);
  const speakerAutoCloseRef = useRef(null);
  const [nextUpOpen, setNextUpOpen] = useState(false);
  const [queueByRoom, setQueueByRoom] = useState({});
  const [loadingQueue, setLoadingQueue] = useState(false);
  const [jumpingTrackKey, setJumpingTrackKey] = useState(null);
  const swipeStartRef = useRef(null);
  const swipeMovedRef = useRef(false);
  const lastSwipeAtRef = useRef(0);

  // Home-Wi-Fi-fenced Keep Awake for phone / browser (Fire kiosks already manage their own screen)
  const isPhoneOrWeb = authRole === 'parent';
  const {
    enabled: keepAwakeEnabled,
    status: wakeStatus,
    httpsUrl: wakeHttpsUrl,
    toggle: toggleKeepAwake,
    resumeFromTap: resumeKeepAwakeFromTap,
  } = useHomeWifiWakeLock({ active: isPhoneOrWeb });

  const clearSkinAutoClose = useCallback(() => {
    if (skinAutoCloseRef.current) {
      clearTimeout(skinAutoCloseRef.current);
      skinAutoCloseRef.current = null;
    }
  }, []);

  const scheduleSkinAutoClose = useCallback(() => {
    clearSkinAutoClose();
    skinAutoCloseRef.current = setTimeout(() => {
      setSkinPickerOpen(false);
    }, 5000);
  }, [clearSkinAutoClose]);

  const clearSpeakerAutoClose = useCallback(() => {
    if (speakerAutoCloseRef.current) {
      clearTimeout(speakerAutoCloseRef.current);
      speakerAutoCloseRef.current = null;
    }
  }, []);

  const scheduleSpeakerAutoClose = useCallback(() => {
    clearSpeakerAutoClose();
    speakerAutoCloseRef.current = setTimeout(() => {
      setSpeakerMenuOpen(false);
    }, 5000);
  }, [clearSpeakerAutoClose]);

  useEffect(() => {
    if (!skinPickerOpen) {
      clearSkinAutoClose();
      return undefined;
    }
    scheduleSkinAutoClose();
    const onPointerDown = (e) => {
      if (skinControlRef.current && !skinControlRef.current.contains(e.target)) {
        setSkinPickerOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setSkinPickerOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      clearSkinAutoClose();
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [skinPickerOpen, clearSkinAutoClose, scheduleSkinAutoClose]);

  useEffect(() => {
    if (!speakerMenuOpen) {
      clearSpeakerAutoClose();
      return undefined;
    }
    scheduleSpeakerAutoClose();
    const onPointerDown = (e) => {
      if (speakerMenuRef.current && !speakerMenuRef.current.contains(e.target)) {
        setSpeakerMenuOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setSpeakerMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      clearSpeakerAutoClose();
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [speakerMenuOpen, clearSpeakerAutoClose, scheduleSpeakerAutoClose]);

  const persistedSkin = deviceJukeboxSkin || settings?.jukeboxSkin || 'black-frame';
  const activeSkin = optimisticSkin || persistedSkin;

  useEffect(() => {
    setOptimisticSkin(null);
  }, [persistedSkin]);

  async function handleSelectSkin(skinId) {
    setOptimisticSkin(skinId);
    scheduleSkinAutoClose();
    if (skinId === persistedSkin) return;
    const seq = ++skinSaveSeqRef.current;
    try {
      await api.setJukeboxSkin(skinId);
      if (seq !== skinSaveSeqRef.current) return;
      const label = JUKEBOX_SKIN_OPTIONS.find((s) => s.id === skinId)?.label || skinId;
      onToast && onToast(`This device: ${label}`);
      if (onRefreshAuthStatus) await onRefreshAuthStatus();
      else if (onRefreshBootstrap) await onRefreshBootstrap();
    } catch (err) {
      if (seq !== skinSaveSeqRef.current) return;
      setOptimisticSkin(null);
      onError && onError(err.message || 'Could not save Jukebox design');
    }
  }

  // Deduplicated unique speaker / group list for clean 1-tap switching
  const allSpeakerChoices = useMemo(() => {
    const seen = new Set();
    const list = [];
    const activeCoordId = room ? room.coordinatorId || room.id : null;
    for (const r of rooms) {
      const coordId = r.coordinatorId || r.id;
      if (seen.has(coordId)) continue;
      seen.add(coordId);
      const coord = rooms.find((x) => x.id === coordId) || r;
      const label =
        Array.isArray(coord.memberNames) && coord.memberNames.length > 1
          ? coord.memberNames.join(' + ')
          : coord.name;
      list.push({
        id: coord.id,
        label,
        isPlaying: coord.transportState === 'PLAYING',
        isActive: Boolean(activeCoordId && coordId === activeCoordId),
        trackTitle: coord.track?.title || '',
      });
    }
    return list;
  }, [rooms, room]);

  const durationSec = isCdTransitioning ? 0 : parseClockSeconds(room?.track?.duration);
  const serverPosSec = isCdTransitioning ? 0 : parseClockSeconds(room?.track?.position);
  const [displayPos, setDisplayPos] = useState(serverPosSec);
  const [seeking, setSeeking] = useState(false);
  const [draftVolume, setDraftVolume] = useState(null);
  const volumeTimerRef = useRef(null);

  useEffect(() => {
    setDraftVolume(null);
  }, [room?.id]);

  useEffect(() => {
    if (!seeking) {
      setDisplayPos(serverPosSec);
    }
  }, [serverPosSec, room?.id, room?.track?.title, seeking]);

  // Deduplicated coordinators that are actively playing (plus currently loaded room if paused)
  const switchablePlayers = useMemo(() => {
    const seen = new Set();
    const list = [];
    const activeCoordId = room ? room.coordinatorId || room.id : null;
    for (const r of rooms) {
      const coordId = r.coordinatorId || r.id;
      if (seen.has(coordId)) continue;
      seen.add(coordId);
      const coord = rooms.find((x) => x.id === coordId) || r;
      const isActive = Boolean(activeCoordId && coordId === activeCoordId);
      const isCoordPlaying = coord.transportState === 'PLAYING';
      if (!isCoordPlaying && !isActive) continue;
      const label =
        Array.isArray(coord.memberNames) && coord.memberNames.length > 1
          ? coord.memberNames.join(' + ')
          : coord.name;
      list.push({
        id: coord.id,
        label,
        isPlaying: isCoordPlaying,
        isActive,
        trackTitle: coord.track?.title || '',
      });
    }
    return list;
  }, [rooms, room]);

  useEffect(() => {
    if (!isPlaying || seeking || durationSec <= 0) return undefined;
    const id = setInterval(() => {
      setDisplayPos((p) => (p + 1 <= durationSec ? p + 1 : p));
    }, 1000);
    return () => clearInterval(id);
  }, [isPlaying, seeking, durationSec]);

  // Members that actually have at least 1 CD on their shelf
  const populatedMembers = useMemo(() => {
    const memberIdsWithItems = new Set(
      (items || []).map((it) => Number(it.memberId)).filter((n) => Number.isFinite(n) && n > 0)
    );
    return (members || []).filter((m) => memberIdsWithItems.has(Number(m.id)));
  }, [items, members]);

  const shelfCds = useMemo(() => {
    if (shelfFilter === 'all') return items || [];
    return (items || []).filter((it) => Number(it.memberId) === Number(shelfFilter));
  }, [items, shelfFilter]);

  // Prefer new CD cover during optimistic transition, then seamlessly hand over to live Sonos artwork
  const liveArt = isSafeLocalArtUrl(room?.track?.artProxyUrl)
    ? room.track.artProxyUrl
    : null;
  const cdArt = isSafeLocalArtUrl(jukeboxSession?.item?.artProxyUrl)
    ? jukeboxSession.item.artProxyUrl
    : null;
  const coverUrl = isCdTransitioning ? cdArt || liveArt : liveArt || cdArt;

  const roomLabel =
    Array.isArray(room?.memberNames) && room.memberNames.length > 1
      ? room.memberNames.join(' + ')
      : room?.name || 'Sonos';

  const trackTitle = isCdTransitioning
    ? jukeboxSession?.item?.title || 'Loading CD…'
    : room?.track?.title || jukeboxSession?.item?.title || 'Loading CD…';
  const trackArtist = isCdTransitioning
    ? jukeboxSession?.item?.artist || ''
    : room?.track?.artist || jukeboxSession?.item?.artist || '';
  const albumTitle = isCdTransitioning
    ? ''
    : room?.track?.album ||
      (jukeboxSession?.item?.title && jukeboxSession.item.title !== trackTitle
        ? jukeboxSession.item.title
        : '');

  const trackNoDisplay =
    Number.isInteger(room?.queueTrackNumber) && room.queueTrackNumber > 0
      ? String(room.queueTrackNumber).padStart(2, '0')
      : '01';
  const oledTimeDisplay = formatSec(displayPos);
  const timeStr = formatClock(now, settings?.timeFormat || '24h');

  async function runTransport(action) {
    if (!room || busy) return;
    setBusy(true);
    try {
      await api.sonosTransport(room.id, action);
      setTimeout(() => onRefreshSonos && onRefreshSonos(), 350);
    } catch (err) {
      onError && onError(err.message || 'Playback command failed');
    } finally {
      setBusy(false);
    }
  }

  async function handleSwapCd(item, e) {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    if (switchingCdId || !onSelectCd) return;
    if (jukeboxSession?.item?.id === item.id && isPlaying && room?.usingQueue !== false) return;
    const targetRoomId = room?.id || jukeboxSession?.roomId || '';
    const previousTrackKey = `${room?.track?.title || ''}::${room?.track?.artProxyUrl || ''}`;
    setSwitchingCdId(item.id);
    // Instantly swap & spin the new CD cover while Sonos queues it in the background
    onSelectCd({
      seq: 0,
      roomId: targetRoomId,
      item,
      optimistic: true,
      previousTrackKey,
    });
    try {
      const res = await api.playJukeboxItem(item.id, targetRoomId);
      onSelectCd({
        seq: res.activeSession?.seq || 0,
        roomId: res.roomId || targetRoomId,
        item: res.item || item,
        optimistic: false,
        confirmed: true,
        previousTrackKey,
      });
    } catch (err) {
      onError && onError(err.message || `Could not play "${item.title}"`);
    } finally {
      setSwitchingCdId(null);
    }
  }

  async function handleVolumeDelta(delta) {
    if (!room) return;
    const base = draftVolume !== null ? draftVolume : Number(room.volume ?? 0);
    const next = Math.max(0, Math.min(100, base + delta));
    setDraftVolume(next);
    try {
      await api.sonosVolume(room.id, { delta });
      setTimeout(() => {
        setDraftVolume(null);
        if (onRefreshSonos) onRefreshSonos();
      }, 250);
    } catch (err) {
      setDraftVolume(null);
      onError && onError(err.message || 'Could not adjust volume');
    }
  }

  function handleVolumeSlider(rawVal) {
    if (!room) return;
    const clamped = Math.max(0, Math.min(100, Math.round(Number(rawVal) || 0)));
    setDraftVolume(clamped);
    if (volumeTimerRef.current) clearTimeout(volumeTimerRef.current);
    volumeTimerRef.current = setTimeout(async () => {
      try {
        await api.sonosVolume(room.id, { volume: clamped });
        setTimeout(() => {
          setDraftVolume(null);
          if (onRefreshSonos) onRefreshSonos();
        }, 250);
      } catch (err) {
        setDraftVolume(null);
        onError && onError(err.message || 'Could not set volume');
      }
    }, 120);
  }

  async function handleSeekCommit(targetSec) {
    setSeeking(false);
    if (!room || durationSec <= 0) return;
    try {
      await api.sonosSeek(room.id, Math.max(0, Math.min(durationSec, Math.floor(targetSec))));
      setTimeout(() => onRefreshSonos && onRefreshSonos(), 400);
    } catch (err) {
      onError && onError(err.message || 'Could not seek track');
    }
  }

  async function handleToggleShuffle() {
    if (!room) return;
    try {
      const next = !room.shuffle;
      await api.sonosPlayMode(room.id, { shuffle: next });
      onToast && onToast(next ? 'Shuffle on' : 'Shuffle off');
      setTimeout(() => onRefreshSonos && onRefreshSonos(), 350);
    } catch (err) {
      onError && onError(err.message || 'Could not update shuffle');
    }
  }

  async function handleCycleRepeat() {
    if (!room) return;
    const next = room.repeat === 'off' ? 'all' : room.repeat === 'all' ? 'one' : 'off';
    try {
      await api.sonosPlayMode(room.id, { repeat: next });
      onToast &&
        onToast(
          next === 'all' ? 'Repeat album' : next === 'one' ? 'Repeat track' : 'Repeat off'
        );
      setTimeout(() => onRefreshSonos && onRefreshSonos(), 350);
    } catch (err) {
      onError && onError(err.message || 'Could not update repeat');
    }
  }

  const loadRoomQueue = useCallback(
    async (roomId, { silent = false } = {}) => {
      if (!roomId) return;
      if (!silent) setLoadingQueue(true);
      try {
        const data = await api.getSonosQueue(roomId);
        setQueueByRoom((prev) => ({ ...prev, [roomId]: data }));
      } catch (err) {
        if (!silent) {
          onError && onError(err.message || 'Could not load Up Next queue');
        }
      } finally {
        if (!silent) setLoadingQueue(false);
      }
    },
    [onError]
  );

  // Quietly keep the active room's Up Next track fresh whenever room or track changes
  useEffect(() => {
    if (!room?.id) return;
    if (nextUpOpen) {
      loadRoomQueue(room.id, { silent: false });
    } else if (room.usingQueue) {
      loadRoomQueue(room.id, { silent: true });
    } else {
      // Clear stale cached Sonos queue immediately when Spotify Connect / external source takes over
      setQueueByRoom((prev) => {
        if (!prev[room.id]) return prev;
        const next = { ...prev };
        delete next[room.id];
        return next;
      });
    }
  }, [nextUpOpen, room?.id, room?.track?.title, room?.usingQueue, loadRoomQueue]);

  useEffect(() => {
    if (!nextUpOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setNextUpOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [nextUpOpen]);

  async function handlePlayQueueTrack(qItem) {
    if (!room?.id || !qItem?.trackNumber || jumpingTrackKey) return;
    const key = `${room.id}:${qItem.trackNumber}`;
    setJumpingTrackKey(key);
    try {
      await api.sonosPlayQueueTrack(room.id, qItem.trackNumber);
      onToast && onToast(`Playing "${qItem.title}"`);
      setTimeout(() => onRefreshSonos && onRefreshSonos(), 450);
      setTimeout(() => loadRoomQueue(room.id), 900);
    } catch (err) {
      onError && onError(err.message || 'Could not jump to queued track');
    } finally {
      setJumpingTrackKey(null);
    }
  }

  function handleStageTouchStart(e) {
    if (!e.touches || e.touches.length !== 1) {
      swipeStartRef.current = null;
      swipeMovedRef.current = false;
      return;
    }
    const targetEl = e.target;
    if (
      targetEl &&
      targetEl.closest &&
      targetEl.closest('input, .cd-speaker-popover, .cd-nextup-sheet')
    ) {
      swipeStartRef.current = null;
      swipeMovedRef.current = false;
      return;
    }
    swipeMovedRef.current = false;
    swipeStartRef.current = {
      x: e.touches[0].clientX,
      y: e.touches[0].clientY,
      t: Date.now(),
    };
  }

  function handleStageTouchMove(e) {
    const start = swipeStartRef.current;
    if (!start || !e.touches || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - start.x;
    const dy = e.touches[0].clientY - start.y;
    if (Math.hypot(dx, dy) > 14) {
      swipeMovedRef.current = true;
      lastSwipeAtRef.current = Date.now();
    }
  }

  function handleStageTouchEnd(e) {
    const start = swipeStartRef.current;
    const hadDrag = swipeMovedRef.current;
    swipeStartRef.current = null;
    swipeMovedRef.current = false;
    if (!start || !e.changedTouches || e.changedTouches.length === 0) {
      return;
    }
    const dx = e.changedTouches[0].clientX - start.x;
    const dy = e.changedTouches[0].clientY - start.y;
    const dt = Date.now() - start.t;
    if (hadDrag || Math.hypot(dx, dy) > 14) {
      lastSwipeAtRef.current = Date.now();
    }
    if (allSpeakerChoices.length <= 1) return;
    if (dt > 900 || Math.abs(dx) < 42 || Math.abs(dx) < Math.abs(dy) * 1.15) {
      return;
    }
    const currentIdx = Math.max(
      0,
      allSpeakerChoices.findIndex((c) => c.isActive)
    );
    const delta = dx < 0 ? 1 : -1;
    const nextIdx = (currentIdx + delta + allSpeakerChoices.length) % allSpeakerChoices.length;
    const nextChoice = allSpeakerChoices[nextIdx];
    if (nextChoice && !nextChoice.isActive && onSwitchRoom) {
      lastSwipeAtRef.current = Date.now();
      setSpeakerMenuOpen(false);
      onSwitchRoom(nextChoice.id);
    }
  }

  const activeQueueData = room?.id ? queueByRoom[room.id] : null;
  const activeQueueItems = room?.usingQueue === false ? [] : activeQueueData?.items || [];
  const nextUpTrack = useMemo(() => {
    if (!room?.usingQueue || isCdTransitioning || activeQueueItems.length === 0) return null;
    const curIdx = activeQueueItems.findIndex((it) => it.isCurrent);
    if (curIdx >= 0 && curIdx + 1 < activeQueueItems.length) {
      return activeQueueItems[curIdx + 1];
    }
    if (curIdx === -1 && activeQueueItems.length > 0) {
      return activeQueueItems[0];
    }
    return null;
  }, [activeQueueItems, room?.usingQueue, isCdTransitioning]);

  const isMarshallRework = activeSkin === 'marshall-vinyl';
  const isWallboxRework = activeSkin === 'wallbox-amber' || activeSkin === 'wallbox-neon';
  const isIpodRework = activeSkin === 'ipod-classic';

  function renderSpeakerPopover() {
    if (allSpeakerChoices.length === 0) return null;
    return (
      <div
        className={speakerMenuOpen ? 'cd-speaker-popover is-open' : 'cd-speaker-popover'}
        role="dialog"
        aria-label="Choose Sonos speaker"
        aria-hidden={!speakerMenuOpen}
        onPointerDown={scheduleSpeakerAutoClose}
        onScroll={scheduleSpeakerAutoClose}
      >
        <div className="cd-speaker-pop-head">
          <div className="cd-speaker-pop-title">
            <Speaker size={15} />
            <span>Play on Speaker</span>
          </div>
          <button
            type="button"
            className="cd-speaker-close-btn"
            aria-label="Close speaker picker"
            tabIndex={speakerMenuOpen ? 0 : -1}
            onClick={() => setSpeakerMenuOpen(false)}
          >
            <X size={15} />
          </button>
        </div>

        <div className="cd-speaker-pop-list">
          {allSpeakerChoices.map((choice) => {
            const subText =
              choice.isPlaying && choice.trackTitle
                ? `Playing · ${choice.trackTitle}`
                : choice.isPlaying
                  ? 'Playing'
                  : 'Idle';
            return (
              <button
                key={choice.id}
                type="button"
                tabIndex={speakerMenuOpen ? 0 : -1}
                className={choice.isActive ? 'cd-speaker-pick-row is-active' : 'cd-speaker-pick-row'}
                onClick={() => {
                  scheduleSpeakerAutoClose();
                  if (!choice.isActive && onSwitchRoom) {
                    onSwitchRoom(choice.id);
                  }
                }}
              >
                <span
                  className={choice.isPlaying ? 'cd-room-dot is-playing' : 'cd-room-dot'}
                  aria-hidden="true"
                />
                <span className="cd-speaker-row-meta">
                  <span className="cd-speaker-row-name truncate">{choice.label}</span>
                  <span className="cd-speaker-row-sub truncate">{subText}</span>
                </span>
                {choice.isActive && <Check size={16} className="cd-speaker-active-check" />}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  function renderDesignPicker() {
    return (
      <div
        ref={skinControlRef}
        className={skinPickerOpen ? 'cd-skin-control is-open' : 'cd-skin-control'}
      >
        <button
          type="button"
          className={skinPickerOpen ? 'cd-skin-trigger is-open' : 'cd-skin-trigger'}
          onClick={() => setSkinPickerOpen((v) => !v)}
          aria-expanded={skinPickerOpen}
          aria-label="Choose Jukebox design for this device"
          title="Choose Jukebox design for this device"
        >
          <Palette size={14} />
        </button>
        <div
          className={skinPickerOpen ? 'cd-skin-tray is-open' : 'cd-skin-tray'}
          role="group"
          aria-label="Jukebox designs"
          aria-hidden={!skinPickerOpen}
        >
          {JUKEBOX_SKIN_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              tabIndex={skinPickerOpen ? 0 : -1}
              className={activeSkin === opt.id ? 'cd-skin-opt is-active' : 'cd-skin-opt'}
              onClick={() => handleSelectSkin(opt.id)}
            >
              <span className={`cd-skin-swatch swatch-${opt.id}`} aria-hidden="true" />
              <span>{opt.label}</span>
            </button>
          ))}
        </div>
      </div>
    );
  }

  const reworkProps = {
    now,
    settings,
    room,
    roomLabel,
    isPlaying,
    busy,
    switchingCdId,
    coverUrl,
    trackTitle,
    trackArtist,
    albumTitle,
    durationSec,
    displayPos,
    setDisplayPos,
    setSeeking,
    handleSeekCommit,
    draftVolume,
    handleVolumeDelta,
    runTransport,
    items,
    members,
    photosState,
    events,
    weather,
    shelfCds,
    shelfFilter,
    setShelfFilter,
    populatedMembers,
    jukeboxSession,
    handleSwapCd,
    handlePlayQueueTrack,
    handleToggleShuffle,
    handleCycleRepeat,
    handleSelectSkin,
    skinOptions: JUKEBOX_SKIN_OPTIONS,
    activeSkin,
    onSwitchRoom,
    onRefreshSonos,
    onOpenAddToShelf,
    onOpenShelf,
    allSpeakerChoices,
    speakerMenuOpen,
    setSpeakerMenuOpen,
    speakerMenuRef,
    renderSpeakerPopover,
    activeQueueItems,
    nextUpTrack,
    onOpenNextUp: () => {
      setSpeakerMenuOpen(false);
      setNextUpOpen(true);
    },
    onToast,
    onError,
    renderDesignPicker,
  };

  // Auto-switch to the Roberts Revival Petite Radio deck whenever playing radio or opened from Radio tab!
  if (!isCdTransitioning && (room?.track?.isRadio || jukeboxSession?.isRadio)) {
    return (
      <RobertsRadioView
        fullscreen
        now={now}
        authRole={authRole}
        settings={settings}
        sonosState={sonosState}
        activeRoomId={room?.id || jukeboxSession?.roomId || ''}
        onSwitchRoom={onSwitchRoom}
        onRefreshSonos={onRefreshSonos}
        onOpenShelf={onOpenShelf}
        onClose={onClose}
        onToast={onToast}
        onError={onError}
      />
    );
  }

  return (
    <div
      className={`cd-deck-overlay skin-${activeSkin}`}
      role="dialog"
      aria-modal="true"
      aria-label="Wall-mounted Jukebox"
      onPointerDown={isPhoneOrWeb ? resumeKeepAwakeFromTap : undefined}
    >
      {/* Top minimal gallery bar */}
      <div className="cd-deck-topbar">
        <div className="cd-deck-clock">{timeStr}</div>
        <div className="cd-deck-top-actions">
          {isPhoneOrWeb && (
            <button
              type="button"
              className={
                wakeStatus === 'home'
                  ? 'cd-deck-top-btn cd-awake-btn is-home'
                  : wakeStatus === 'away'
                    ? 'cd-deck-top-btn cd-awake-btn is-away'
                    : wakeStatus === 'needs-tap' || wakeStatus === 'needs-https'
                      ? 'cd-deck-top-btn cd-awake-btn is-pending'
                      : 'cd-deck-top-btn cd-awake-btn'
              }
              aria-pressed={keepAwakeEnabled && wakeStatus === 'home'}
              title={
                wakeStatus === 'home'
                  ? 'Native iOS Screen Wake Lock active on home Wi-Fi — auto-locks when you leave home'
                  : wakeStatus === 'away'
                    ? 'Left home Wi-Fi — wake lock released so your phone can auto-lock'
                    : wakeStatus === 'needs-https'
                      ? 'Open via HTTPS (:3443) so iOS allows Screen Wake Lock'
                      : wakeStatus === 'needs-tap'
                        ? 'Tap to resume Home Wi-Fi Keep Awake'
                        : 'Keep phone screen awake while on your home Wi-Fi'
              }
              onClick={async () => {
                const nowOn = await toggleKeepAwake();
                if (onToast && wakeStatus !== 'needs-https') {
                  if (nowOn && typeof window !== 'undefined' && !window.isSecureContext) {
                    onToast('iPhone requires HTTPS (:3443) for Keep Awake — tap the button below');
                  } else {
                    onToast(
                      nowOn
                        ? 'Keep Awake ON (auto-locks if you leave home Wi-Fi)'
                        : 'Keep Awake OFF — normal phone auto-lock'
                    );
                  }
                }
              }}
            >
              {wakeStatus === 'away' || wakeStatus === 'needs-https' ? (
                <Lock size={15} />
              ) : (
                <Sun size={15} />
              )}
              <span className="cd-awake-label">
                {wakeStatus === 'home'
                  ? 'Awake'
                  : wakeStatus === 'away'
                    ? 'Away'
                    : wakeStatus === 'needs-https'
                      ? 'Use HTTPS'
                      : wakeStatus === 'needs-tap'
                        ? 'Tap Awake'
                        : 'Keep Awake'}
              </span>
              {wakeStatus === 'home' && <span className="cd-awake-dot" aria-hidden="true" />}
            </button>
          )}
          {room && (
            <button
              type="button"
              className={nextUpOpen ? 'cd-deck-top-btn is-active' : 'cd-deck-top-btn'}
              onClick={() => {
                setSpeakerMenuOpen(false);
                setNextUpOpen((v) => !v);
              }}
            >
              <ListMusic size={16} />
              <span>Up Next</span>
            </button>
          )}
          <button
            type="button"
            className="cd-deck-top-btn"
            onClick={onOpenShelf}
          >
            <LayoutGrid size={16} />
            <span>All Shelves</span>
          </button>
          <button
            type="button"
            className="cd-deck-top-btn"
            onClick={onClose}
            aria-label="Back to hub"
          >
            <X size={18} />
            <span>Hub</span>
          </button>
        </div>
      </div>

      {isPhoneOrWeb && wakeStatus === 'away' && (
        <div className="cd-away-banner" role="status">
          <WifiOff size={14} />
          <span>Off home Wi-Fi — wake lock released so your iPhone can auto-lock</span>
        </div>
      )}

      {isPhoneOrWeb && wakeStatus === 'needs-https' && wakeHttpsUrl && (
        <div className="cd-away-banner cd-https-banner" role="status">
          <Lock size={14} />
          <span>iOS requires HTTPS to keep the screen awake:</span>
          <a href={wakeHttpsUrl} className="cd-https-link">
            Open HTTPS (:3443)
          </a>
          <a href="/api/auth/ca-cert" className="cd-https-link is-subtle">
            Trust Cert
          </a>
        </div>
      )}

      {isMarshallRework ? (
        <div
          className="cd-rework-shell"
          onTouchStart={handleStageTouchStart}
          onTouchMove={handleStageTouchMove}
          onTouchEnd={handleStageTouchEnd}
        >
          <MarshallJukeboxDeck {...reworkProps} />
        </div>
      ) : isWallboxRework ? (
        <div
          className="cd-rework-shell"
          onTouchStart={handleStageTouchStart}
          onTouchMove={handleStageTouchMove}
          onTouchEnd={handleStageTouchEnd}
        >
          <Wallbox50Deck
            {...reworkProps}
            variant={activeSkin === 'wallbox-neon' ? 'neon' : 'amber'}
          />
        </div>
      ) : isIpodRework ? (
        <div className="cd-rework-shell cd-ipod-shell">
          <IpodClassicDeck {...reworkProps} />
        </div>
      ) : (
      <>
      {/* Main Stage: CoolGeek M1 Shadow-Box Music Frame CD Player + Info/Controls */}
      <div
        className="cd-deck-stage"
        onTouchStart={handleStageTouchStart}
        onTouchMove={handleStageTouchMove}
        onTouchEnd={handleStageTouchEnd}
      >
        {/* Deep Matte-Black Shadow-Box Picture Frame */}
        <div className="mf-frame-outer">
          <div className="mf-frame-recess">
            {/* Suspended Transparent Acrylic Plate with 4 Silver Corner Standoffs */}
            <div className="mf-acrylic-plate">
              <span className="mf-standoff mf-standoff-tl" aria-hidden="true" />
              <span className="mf-standoff mf-standoff-tr" aria-hidden="true" />
              <span className="mf-standoff mf-standoff-bl" aria-hidden="true" />
              <span className="mf-standoff mf-standoff-br" aria-hidden="true" />

              {/* Photorealistic CoolGeek M1 Matte-Black Hi-Fi Motherboard seated BEHIND the CD */}
              <div className="mf-pcb">
                <img
                  src="/pcb-m1.jpg"
                  alt=""
                  className="mf-pcb-photo"
                  aria-hidden="true"
                />

                {/* Live Digital OLED Readout aligned inside the PCB's top hardware window */}
                <div className="mf-oled-window" aria-label={`Track ${trackNoDisplay}, time ${oledTimeDisplay}`}>
                  <span
                    className={isPlaying ? 'mf-pcb-led is-playing' : 'mf-pcb-led'}
                    aria-hidden="true"
                  />
                  <span className="mf-oled-track">{trackNoDisplay}</span>
                  <span className="mf-oled-time">{oledTimeDisplay}</span>
                </div>
              </div>

              {/* Open Spinning Compact Disc mounted directly over the motherboard */}
              <button
                type="button"
                className="mf-cd-stage"
                onClick={() => {
                  if (Date.now() - lastSwipeAtRef.current < 500) return;
                  runTransport('toggle');
                }}
                aria-label={isPlaying ? 'Pause CD' : 'Play CD'}
                title={isPlaying ? 'Tap CD to pause' : 'Tap CD to play'}
              >
                <div className={isPlaying ? 'mf-cd-disc is-spinning' : 'mf-cd-disc is-paused'}>
                  {coverUrl ? (
                    <img src={coverUrl} alt="" className="mf-cd-art" />
                  ) : (
                    <div className="mf-cd-matte-fallback">
                      <span className="mf-cd-fallback-text">Design &amp; Living</span>
                    </div>
                  )}
                  {/* Authentic iridescent silver CD polycarbonate rim & optical sheen */}
                  <div className="mf-cd-rim" aria-hidden="true" />
                  <div className="mf-cd-sheen" aria-hidden="true" />
                  {/* Clean slim polycarbonate clamping ring */}
                  <div className="mf-cd-clear-hub" aria-hidden="true" />
                  {/* Brushed aluminium CD centre spindle with 3 locking ball-bearings */}
                  <div className="mf-cd-spindle" aria-hidden="true">
                    <span className="mf-spindle-dot mf-sd-1" />
                    <span className="mf-spindle-dot mf-sd-2" />
                    <span className="mf-spindle-dot mf-sd-3" />
                    <span className="mf-spindle-core" />
                  </div>
                </div>
              </button>
            </div>
          </div>
        </div>

        {/* Track Readout & Clean Gallery Controls */}
        <div className="cd-deck-controls-col">
          <div ref={speakerMenuRef} className="cd-speaker-anchor">
            <button
              type="button"
              className="cd-deck-room-pill is-switchable"
              aria-expanded={speakerMenuOpen}
              aria-label={`Speaker: ${roomLabel}. Tap to switch speakers.`}
              onClick={() => {
                if (Date.now() - lastSwipeAtRef.current < 500) return;
                if (allSpeakerChoices.length > 0) setSpeakerMenuOpen((v) => !v);
              }}
            >
              <span
                className={isPlaying ? 'cd-room-dot is-playing' : 'cd-room-dot'}
                aria-hidden="true"
              />
              <span className="truncate">{roomLabel}</span>
              <span className="cd-room-sep">·</span>
              <span>{isPlaying ? 'PLAYING' : 'PAUSED'}</span>
              {allSpeakerChoices.length > 1 &&
                (speakerMenuOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />)}
            </button>

            {allSpeakerChoices.length > 0 && (
              <div
                className={speakerMenuOpen ? 'cd-speaker-popover is-open' : 'cd-speaker-popover'}
                role="dialog"
                aria-label="Choose Sonos speaker"
                aria-hidden={!speakerMenuOpen}
                onPointerDown={scheduleSpeakerAutoClose}
                onScroll={scheduleSpeakerAutoClose}
              >
                <div className="cd-speaker-pop-head">
                  <div className="cd-speaker-pop-title">
                    <Speaker size={15} />
                    <span>Play on Speaker</span>
                  </div>
                  <button
                    type="button"
                    className="cd-speaker-close-btn"
                    aria-label="Close speaker picker"
                    tabIndex={speakerMenuOpen ? 0 : -1}
                    onClick={() => setSpeakerMenuOpen(false)}
                  >
                    <X size={15} />
                  </button>
                </div>

                <div className="cd-speaker-pop-list">
                  {allSpeakerChoices.map((choice) => {
                    const subText =
                      choice.isPlaying && choice.trackTitle
                        ? `Playing · ${choice.trackTitle}`
                        : choice.isPlaying
                          ? 'Playing'
                          : 'Idle';
                    return (
                      <button
                        key={choice.id}
                        type="button"
                        tabIndex={speakerMenuOpen ? 0 : -1}
                        className={choice.isActive ? 'cd-speaker-pick-row is-active' : 'cd-speaker-pick-row'}
                        onClick={() => {
                          scheduleSpeakerAutoClose();
                          if (!choice.isActive && onSwitchRoom) {
                            onSwitchRoom(choice.id);
                          }
                        }}
                      >
                        <span
                          className={choice.isPlaying ? 'cd-room-dot is-playing' : 'cd-room-dot'}
                          aria-hidden="true"
                        />
                        <span className="cd-speaker-row-meta">
                          <span className="cd-speaker-row-name truncate">{choice.label}</span>
                          <span className="cd-speaker-row-sub truncate">{subText}</span>
                        </span>
                        {choice.isActive && <Check size={16} className="cd-speaker-active-check" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <h2 className="cd-deck-title">{trackTitle}</h2>
          {trackArtist && <div className="cd-deck-artist">{trackArtist}</div>}
          {albumTitle && <div className="cd-deck-album">{albumTitle}</div>}

          {/* Draggable Seek Bar */}
          {durationSec > 0 && (
            <div className="cd-seek-wrap">
              <span className="cd-seek-time">{formatSec(displayPos)}</span>
              <input
                type="range"
                className="cd-seek-slider"
                min={0}
                max={durationSec}
                value={Math.min(displayPos, durationSec)}
                aria-label="Track position"
                onMouseDown={() => setSeeking(true)}
                onTouchStart={() => setSeeking(true)}
                onChange={(e) => setDisplayPos(Number(e.target.value))}
                onMouseUp={(e) => handleSeekCommit(Number(e.currentTarget.value))}
                onTouchEnd={(e) => handleSeekCommit(Number(e.currentTarget.value))}
              />
              <span className="cd-seek-time">{formatSec(durationSec)}</span>
            </div>
          )}

          {/* Main Transport Controls */}
          <div className="cd-transport-row">
            <button
              type="button"
              className={room?.shuffle ? 'cd-btn is-active' : 'cd-btn'}
              onClick={handleToggleShuffle}
              aria-label="Toggle shuffle"
            >
              <Shuffle size={18} />
            </button>
            <button
              type="button"
              className="cd-btn"
              disabled={busy}
              onClick={() => runTransport('previous')}
              aria-label="Previous track"
            >
              <SkipBack size={22} />
            </button>
            <button
              type="button"
              className="cd-btn cd-btn-play"
              disabled={busy}
              onClick={() => runTransport('toggle')}
              aria-label={isPlaying ? 'Pause' : 'Play'}
            >
              {isPlaying ? <Pause size={28} /> : <Play size={28} />}
            </button>
            <button
              type="button"
              className="cd-btn"
              disabled={busy}
              onClick={() => runTransport('next')}
              aria-label="Next track"
            >
              <SkipForward size={22} />
            </button>
            <button
              type="button"
              className={room?.repeat && room.repeat !== 'off' ? 'cd-btn is-active' : 'cd-btn'}
              onClick={handleCycleRepeat}
              aria-label="Cycle repeat mode"
            >
              {room?.repeat === 'one' ? <Repeat1 size={18} /> : <Repeat size={18} />}
            </button>
          </div>

          {/* Volume Bar */}
          {room && (
            <div className="cd-volume-row">
              <button
                type="button"
                className="cd-vol-btn"
                onClick={() => handleVolumeDelta(-2)}
                aria-label="Volume down"
              >
                <Volume1 size={18} />
              </button>
              <input
                type="range"
                className="cd-vol-slider"
                min={0}
                max={100}
                value={draftVolume !== null ? draftVolume : Number(room.volume ?? 0)}
                aria-label={`${roomLabel} volume`}
                onChange={(e) => handleVolumeSlider(e.target.value)}
              />
              <span className="cd-vol-readout">
                <span>{draftVolume !== null ? draftVolume : room.volume ?? 0}%</span>
              </span>
              <button
                type="button"
                className="cd-vol-btn"
                onClick={() => handleVolumeDelta(2)}
                aria-label="Volume up"
              >
                <Volume2 size={18} />
              </button>
            </div>
          )}

          {/* Visible Live "Up Next" Preview Bar right below controls */}
          {room && (room.usingQueue || activeQueueItems.length > 0) && (
            <button
              type="button"
              className="cd-upnext-bar"
              onClick={() => {
                if (Date.now() - lastSwipeAtRef.current < 500) return;
                setSpeakerMenuOpen(false);
                setNextUpOpen(true);
              }}
            >
              <ListMusic size={15} className="cd-upnext-icon" />
              <span className="cd-upnext-label">Up next</span>
              <span className="cd-upnext-track truncate">
                {nextUpTrack
                  ? `${nextUpTrack.title}${nextUpTrack.artist ? ` — ${nextUpTrack.artist}` : ''}`
                  : 'View queue'}
              </span>
              <ChevronDown size={14} className="cd-upnext-chev" />
            </button>
          )}

          {allSpeakerChoices.length > 1 && (
            <div className="cd-swipe-dots" aria-label="Swipe left or right to switch Sonos speakers">
              {allSpeakerChoices.map((choice) => (
                <button
                  key={choice.id}
                  type="button"
                  className={
                    choice.isActive
                      ? 'cd-swipe-dot is-active'
                      : choice.isPlaying
                        ? 'cd-swipe-dot is-playing'
                        : 'cd-swipe-dot'
                  }
                  aria-label={`Switch to ${choice.label}`}
                  title={choice.label}
                  onClick={() => {
                    if (!choice.isActive && onSwitchRoom) onSwitchRoom(choice.id);
                  }}
                />
              ))}
              <span className="cd-swipe-hint">Swipe for rooms</span>
            </div>
          )}
        </div>
      </div>

      {/* Floating Wall Shelf of CD Covers directly beneath the Music Frame! */}
      <div className="cd-deck-shelf-section">
        <div className="cd-deck-shelf-tabs">
          {renderDesignPicker()}

          {items.length > 0 && (
            <button
              type="button"
              className={shelfFilter === 'all' ? 'cd-shelf-tab is-active' : 'cd-shelf-tab'}
              onClick={() => setShelfFilter('all')}
            >
              All
            </button>
          )}
          {populatedMembers.length > 1 &&
            populatedMembers.map((m) => {
              const active = Number(shelfFilter) === Number(m.id);
              const cKey = colorKeyFromHex(m.color);
              return (
                <button
                  key={m.id}
                  type="button"
                  className={active ? 'cd-shelf-tab is-active' : 'cd-shelf-tab'}
                  onClick={() => setShelfFilter(active ? 'all' : Number(m.id))}
                >
                  <span className={`dot dot-${cKey}`} aria-hidden="true" />
                  <span>{m.name}</span>
                </button>
              );
            })}
        </div>

        {items.length > 0 && (
          <>
            <div className="cd-deck-shelf-scroll" role="list" aria-label="CD covers on shelf">
              {shelfCds.map((item) => {
                const itemArt = isSafeLocalArtUrl(item.artProxyUrl) ? item.artProxyUrl : null;
                const isSelected =
                  (isCdTransitioning || room?.usingQueue !== false) &&
                  jukeboxSession?.item?.id === item.id;
                const isSwitching = switchingCdId === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="listitem"
                    className={isSelected ? 'cd-mini-case is-active' : 'cd-mini-case'}
                    disabled={Boolean(switchingCdId)}
                    onClick={(e) => handleSwapCd(item, e)}
                    aria-label={`Play ${item.title}`}
                    title={`${item.title}${item.artist ? ` — ${item.artist}` : ''}`}
                  >
                    <div className="cd-mini-cover">
                      <div className="cd-jewel-spine" aria-hidden="true" />
                      {itemArt ? (
                        <img src={itemArt} alt="" className="cd-jewel-img" />
                      ) : (
                        <div className="cd-jewel-placeholder">
                          <Music size={22} />
                        </div>
                      )}
                      <div className="cd-jewel-gloss" aria-hidden="true" />
                      {isSwitching && (
                        <div className="cd-case-loading">
                          <Disc3 size={20} className="cd-icon-spin" />
                        </div>
                      )}
                    </div>
                    <div className="cd-mini-title truncate">{item.title}</div>
                  </button>
                );
              })}

              <button
                type="button"
                role="listitem"
                className="cd-mini-case cd-mini-add"
                onClick={() => {
                  if (onOpenAddToShelf) {
                    onOpenAddToShelf(shelfFilter !== 'all' ? Number(shelfFilter) : null);
                  } else if (onOpenShelf) {
                    onOpenShelf();
                  }
                }}
                aria-label="Add more to shelf"
              >
                <div className="cd-mini-cover cd-mini-add-cover">
                  <Plus size={26} />
                </div>
                <div className="cd-mini-title">Add more</div>
              </button>
            </div>
            <div className="cd-deck-shelf-ledge" aria-hidden="true" />
          </>
        )}
      </div>
      </>
      )}

      {/* Floating Up Next Queue Sheet */}
      {nextUpOpen && room && (
        <div
          className="cd-nextup-backdrop"
          onClick={() => setNextUpOpen(false)}
          role="presentation"
        >
          <div
            className="cd-nextup-sheet"
            role="dialog"
            aria-label={`Up Next for ${roomLabel}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="cd-nextup-head">
              <div className="cd-nextup-title-wrap">
                <ListMusic size={18} />
                <h3 className="cd-nextup-title truncate">
                  Up Next · {roomLabel}
                  {typeof activeQueueData?.total === 'number' && activeQueueData.total > 0
                    ? ` (${activeQueueData.total})`
                    : ''}
                </h3>
              </div>
              <div className="cd-nextup-head-actions">
                <button
                  type="button"
                  className="cd-nextup-refresh-btn"
                  disabled={loadingQueue}
                  onClick={() => loadRoomQueue(room.id)}
                >
                  <RefreshCw size={14} />
                  <span>{loadingQueue ? 'Loading…' : 'Refresh'}</span>
                </button>
                <button
                  type="button"
                  className="cd-speaker-close-btn"
                  aria-label="Close Up Next"
                  onClick={() => setNextUpOpen(false)}
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {loadingQueue && activeQueueItems.length === 0 ? (
              <div className="cd-nextup-empty">Loading queue…</div>
            ) : activeQueueItems.length === 0 ? (
              <div className="cd-nextup-empty">
                {activeQueueData?.message ||
                  'No queued tracks right now (live radio or empty queue). Pick an album or playlist from the shelf to see Up Next.'}
              </div>
            ) : (
              <div className="cd-nextup-list">
                {activeQueueItems.map((qItem) => {
                  const qArt = isSafeLocalArtUrl(qItem.artProxyUrl) ? qItem.artProxyUrl : null;
                  const jumpKey = `${room.id}:${qItem.trackNumber}`;
                  const isJumping = jumpingTrackKey === jumpKey;
                  return (
                    <button
                      key={qItem.id || qItem.trackNumber}
                      type="button"
                      className={qItem.isCurrent ? 'cd-nextup-row is-current' : 'cd-nextup-row'}
                      disabled={Boolean(jumpingTrackKey)}
                      onClick={() => handlePlayQueueTrack(qItem)}
                    >
                      <span className="cd-nextup-num">
                        {qItem.isCurrent ? <AudioLines size={15} /> : qItem.trackNumber}
                      </span>
                      <span className="cd-nextup-art">
                        {qArt ? <img src={qArt} alt="" loading="lazy" /> : <Music size={15} />}
                      </span>
                      <span className="cd-nextup-meta">
                        <span className="cd-nextup-track truncate">{qItem.title}</span>
                        {qItem.artist && (
                          <span className="cd-nextup-artist truncate">{qItem.artist}</span>
                        )}
                      </span>
                      <span className="cd-nextup-status">
                        {isJumping ? 'Starting…' : qItem.isCurrent ? 'Playing' : 'Play'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
