import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  CloudSun,
  Disc3,
  Image as ImageIcon,
  Music,
  Pause,
  Play,
  Radio,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Speaker,
  Volume2,
} from 'lucide-react';
import { api } from '../api';
import { formatClock, getEventDateKeys, isSafeLocalArtUrl, isSafePhotoUrl, toDateKey } from '../utils';

const FACEPLATES = [
  { id: 'silver', label: 'Classic Silver' },
  { id: 'black', label: 'Space Black' },
  { id: 'u2', label: 'U2 Edition' },
];

const FACEPLATE_KEY = 'familyHub.ipodFaceplate';
const CLICKER_KEY = 'familyHub.ipodClicker';

function readStoredFaceplate() {
  try {
    const v = localStorage.getItem(FACEPLATE_KEY);
    if (v && FACEPLATES.some((f) => f.id === v)) return v;
  } catch {
    // Ignore storage errors
  }
  return 'silver';
}

function readStoredClicker() {
  try {
    const v = localStorage.getItem(CLICKER_KEY);
    if (v === '0') return false;
  } catch {
    // Ignore storage errors
  }
  return true;
}

function formatSec(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function IpodClassicDeck({
  now,
  settings,
  room,
  roomLabel,
  isPlaying,
  busy,
  coverUrl,
  trackTitle,
  trackArtist,
  albumTitle,
  durationSec,
  displayPos,
  draftVolume,
  handleVolumeDelta,
  runTransport,
  items = [],
  members = [],
  photosState,
  events = [],
  weather,
  jukeboxSession,
  handleSwapCd,
  onSwitchRoom,
  onRefreshSonos,
  allSpeakerChoices = [],
  speakerMenuOpen = false,
  setSpeakerMenuOpen,
  speakerMenuRef,
  renderSpeakerPopover,
  activeQueueItems = [],
  handlePlayQueueTrack,
  handleToggleShuffle,
  handleCycleRepeat,
  handleSelectSkin,
  skinOptions = [],
  activeSkin = 'ipod-classic',
  renderDesignPicker,
  onToast,
  onError,
}) {
  const [faceplate, setFaceplate] = useState(readStoredFaceplate);
  const [clickerOn, setClickerOn] = useState(readStoredClicker);
  const [stack, setStack] = useState([{ view: 'home', title: 'iPod', index: 0 }]);
  const [slideDir, setSlideDir] = useState('none'); // 'fwd' | 'back' | 'none'
  const [radioStations, setRadioStations] = useState([]);
  const [loadingRadio, setLoadingRadio] = useState(false);
  const [volOverlayUntil, setVolOverlayUntil] = useState(0);
  const [localVol, setLocalVol] = useState(draftVolume ?? room?.volume ?? 20);
  const [photoIdx, setPhotoIdx] = useState(0);
  const [coverFlowIdx, setCoverFlowIdx] = useState(0);

  const audioCtxRef = useRef(null);
  const wheelRef = useRef(null);
  const dragRef = useRef(null);
  const cfSwipeRef = useRef(null);
  const lastInteractionRef = useRef(Date.now());
  const volFlushRef = useRef(null);
  const pendingVolDeltaRef = useRef(0);
  const listViewportRef = useRef(null);

  const markInteraction = useCallback(() => {
    lastInteractionRef.current = Date.now();
  }, []);

  useEffect(() => {
    if (typeof draftVolume === 'number') setLocalVol(draftVolume);
  }, [draftVolume]);

  // Crisp synthesized mechanical iPod click-wheel tick via WebAudio
  const playTick = useCallback(() => {
    if (!clickerOn || typeof window === 'undefined') return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtxRef.current) {
        audioCtxRef.current = new AC();
      }
      const ctx = audioCtxRef.current;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      const nowT = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(2400, nowT);
      osc.frequency.exponentialRampToValueAtTime(520, nowT + 0.008);
      gain.gain.setValueAtTime(0.065, nowT);
      gain.gain.exponentialRampToValueAtTime(0.0001, nowT + 0.01);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(nowT);
      osc.stop(nowT + 0.012);
    } catch {
      // Ignore audio errors
    }
  }, [clickerOn]);

  // Preload radio stations once so Radio menu is instant
  useEffect(() => {
    let active = true;
    setLoadingRadio(true);
    api
      .getRadioStations()
      .then((data) => {
        if (active && Array.isArray(data?.stations)) {
          setRadioStations(data.stations);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingRadio(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const currentFrame = stack[stack.length - 1];
  const currentView = currentFrame.view;

  // Authentic iPod Classic behavior: after 15s idle on any menu while playing, slide smoothly to Now Playing
  useEffect(() => {
    if (!isPlaying || currentView === 'now-playing' || currentView === 'photos') {
      return undefined;
    }
    const id = setInterval(() => {
      if (Date.now() - lastInteractionRef.current >= 15000) {
        setSlideDir('fwd');
        setStack((prev) => {
          const top = prev[prev.length - 1];
          if (!top || top.view === 'now-playing' || top.view === 'photos') return prev;
          return [...prev, { view: 'now-playing', title: 'Now Playing', index: 0 }];
        });
      }
    }, 1000);
    return () => clearInterval(id);
  }, [isPlaying, currentView]);

  const pushView = useCallback(
    (nextFrame) => {
      markInteraction();
      playTick();
      setSlideDir('fwd');
      setStack((prev) => [...prev, { index: 0, ...nextFrame }]);
    },
    [markInteraction, playTick]
  );

  const popView = useCallback(() => {
    markInteraction();
    setStack((prev) => {
      if (prev.length <= 1) return prev;
      playTick();
      setSlideDir('back');
      return prev.slice(0, -1);
    });
  }, [markInteraction, playTick]);

  const setCurrentIndex = useCallback((nextIdx) => {
    setStack((prev) => {
      const top = prev[prev.length - 1];
      if (!top || top.index === nextIdx) return prev;
      const copy = prev.slice();
      copy[copy.length - 1] = { ...top, index: nextIdx };
      return copy;
    });
  }, []);

  // Safe local/uploaded photos for the iPod Photos menu
  const safePhotos = useMemo(() => {
    const raw = photosState?.photos || [];
    return raw.filter((p) => p && isSafePhotoUrl(p.url));
  }, [photosState]);

  // Unique artists derived from shelf CDs
  const artistList = useMemo(() => {
    const map = new Map();
    for (const it of items || []) {
      const name = String(it.artist || 'Various Artists').trim() || 'Various Artists';
      if (!map.has(name)) {
        map.set(name, []);
      }
      map.get(name).push(it);
    }
    return Array.from(map.entries())
      .map(([name, albums]) => ({ name, albums }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [items]);

  const playlistItems = useMemo(
    () => (items || []).filter((it) => String(it.itemType || '').toLowerCase() === 'playlist'),
    [items]
  );

  const albumItems = useMemo(
    () => (items || []).filter((it) => String(it.itemType || '').toLowerCase() !== 'playlist'),
    [items]
  );

  const todayEvents = useMemo(() => {
    const todayKey = toDateKey(now || new Date());
    return (events || []).filter((ev) => getEventDateKeys(ev).includes(todayKey));
  }, [events, now]);

  // Build rows for whichever menu screen is currently active
  const menuRows = useMemo(() => {
    if (currentView === 'home') {
      return [
        { id: 'music', label: 'Music', arrow: true },
        { id: 'radio', label: 'Radio', arrow: true },
        { id: 'photos', label: 'Photos', arrow: true },
        { id: 'speakers', label: 'Speakers', arrow: true },
        { id: 'extras', label: 'Extras', arrow: true },
        { id: 'settings', label: 'Settings', arrow: true },
        { id: 'shuffle', label: 'Shuffle Songs', arrow: false },
        { id: 'now-playing', label: 'Now Playing', arrow: true },
      ];
    }
    if (currentView === 'music') {
      return [
        { id: 'coverflow', label: 'Cover Flow', arrow: true },
        { id: 'albums', label: 'Albums', arrow: true },
        { id: 'playlists', label: 'Playlists', arrow: true },
        { id: 'shelves', label: 'Family Shelves', arrow: true },
        { id: 'artists', label: 'Artists', arrow: true },
        { id: 'upnext', label: 'Up Next', arrow: true },
      ];
    }
    if (currentView === 'albums') {
      const list = albumItems.length > 0 ? albumItems : items;
      return list.map((it) => ({
        id: `cd:${it.id}`,
        label: it.title,
        sub: it.artist,
        art: isSafeLocalArtUrl(it.artProxyUrl) ? it.artProxyUrl : null,
        item: it,
        arrow: false,
      }));
    }
    if (currentView === 'playlists') {
      const list = playlistItems.length > 0 ? playlistItems : items;
      return list.map((it) => ({
        id: `pl:${it.id}`,
        label: it.title,
        sub: it.artist,
        art: isSafeLocalArtUrl(it.artProxyUrl) ? it.artProxyUrl : null,
        item: it,
        arrow: false,
      }));
    }
    if (currentView === 'shelves') {
      return [
        { id: 'shelf:all', label: 'All CDs', count: items.length, memberId: 'all', arrow: true },
        ...(members || []).map((m) => ({
          id: `shelf:${m.id}`,
          label: m.name,
          memberId: m.id,
          count: items.filter((it) => Number(it.memberId) === Number(m.id)).length,
          arrow: true,
        })),
      ];
    }
    if (currentView === 'member-shelf') {
      const mId = currentFrame.memberId;
      const list =
        mId === 'all'
          ? items
          : items.filter((it) => Number(it.memberId) === Number(mId));
      return list.map((it) => ({
        id: `cd:${it.id}`,
        label: it.title,
        sub: it.artist,
        art: isSafeLocalArtUrl(it.artProxyUrl) ? it.artProxyUrl : null,
        item: it,
        arrow: false,
      }));
    }
    if (currentView === 'artists') {
      return artistList.map((a) => ({
        id: `artist:${a.name}`,
        label: a.name,
        albums: a.albums,
        art: isSafeLocalArtUrl(a.albums[0]?.artProxyUrl) ? a.albums[0].artProxyUrl : null,
        arrow: true,
      }));
    }
    if (currentView === 'artist-albums') {
      return (currentFrame.albums || []).map((it) => ({
        id: `cd:${it.id}`,
        label: it.title,
        sub: it.artist,
        art: isSafeLocalArtUrl(it.artProxyUrl) ? it.artProxyUrl : null,
        item: it,
        arrow: false,
      }));
    }
    if (currentView === 'upnext') {
      return (activeQueueItems || []).map((q, idx) => ({
        id: `q:${q.queuePosition || idx}`,
        label: q.title || `Track ${idx + 1}`,
        sub: q.artist || '',
        art: isSafeLocalArtUrl(q.artProxyUrl) ? q.artProxyUrl : null,
        queueItem: q,
        isCurrent: Boolean(q.isCurrent),
        arrow: false,
      }));
    }
    if (currentView === 'radio') {
      return (radioStations || []).map((st) => ({
        id: st.id || st.name,
        label: st.name,
        sub: st.subtitle || 'Sonos Radio',
        station: st,
        arrow: false,
      }));
    }
    if (currentView === 'speakers') {
      return (allSpeakerChoices || []).map((ch) => ({
        id: ch.id,
        label: ch.label,
        rightTag: ch.isActive ? '●' : ch.isPlaying ? '♪' : '',
        choice: ch,
        arrow: false,
      }));
    }
    if (currentView === 'extras') {
      return [
        { id: 'clock', label: 'Clock', arrow: true },
        { id: 'today', label: "Today's Events", arrow: true },
        { id: 'weather', label: 'Weather', arrow: true },
      ];
    }
    if (currentView === 'settings') {
      const fpLabel = FACEPLATES.find((f) => f.id === faceplate)?.label || 'Silver';
      const repLabel =
        room?.repeat === 'one' ? 'One' : room?.repeat === 'all' ? 'All' : 'Off';
      return [
        { id: 'faceplate', label: 'Faceplate', rightTag: fpLabel.replace('Classic ', ''), arrow: false },
        { id: 'clicker', label: 'Clicker', rightTag: clickerOn ? 'On' : 'Off', arrow: false },
        { id: 'shuffle-mode', label: 'Shuffle', rightTag: room?.shuffle ? 'Songs' : 'Off', arrow: false },
        { id: 'repeat-mode', label: 'Repeat', rightTag: repLabel, arrow: false },
        { id: 'jukebox-style', label: 'Jukebox Style', arrow: true },
      ];
    }
    if (currentView === 'jukebox-style') {
      return (skinOptions || []).map((opt) => ({
        id: opt.id,
        label: opt.label,
        rightTag: opt.id === activeSkin ? '✓' : '',
        skinId: opt.id,
        arrow: false,
      }));
    }
    return [];
  }, [
    currentView,
    currentFrame,
    items,
    albumItems,
    playlistItems,
    members,
    artistList,
    activeQueueItems,
    radioStations,
    allSpeakerChoices,
    faceplate,
    clickerOn,
    room?.shuffle,
    room?.repeat,
    skinOptions,
    activeSkin,
  ]);

  const clampedIndex =
    menuRows.length > 0 ? Math.max(0, Math.min(menuRows.length - 1, currentFrame.index || 0)) : 0;
  const activeRow = menuRows[clampedIndex] || null;

  // Keep selected menu row scrolled smoothly into view inside the LCD
  useEffect(() => {
    const vp = listViewportRef.current;
    if (!vp) return;
    const el = vp.querySelector('.ipod-row.is-selected');
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [clampedIndex, currentView]);

  // Batched Sonos volume flush when spinning Click Wheel on Now Playing
  const adjustVolumeWheel = useCallback(
    (step) => {
      const delta = step > 0 ? 2 : -2;
      setLocalVol((prev) => Math.max(0, Math.min(100, Number(prev || 0) + delta)));
      setVolOverlayUntil(Date.now() + 2200);
      pendingVolDeltaRef.current += delta;
      if (volFlushRef.current) clearTimeout(volFlushRef.current);
      volFlushRef.current = setTimeout(() => {
        const d = pendingVolDeltaRef.current;
        pendingVolDeltaRef.current = 0;
        if (d !== 0 && handleVolumeDelta) {
          handleVolumeDelta(d);
        }
      }, 140);
    },
    [handleVolumeDelta]
  );

  // Trigger currently highlighted item (Centre Select button or direct row tap)
  const activateRow = useCallback(
    async (row) => {
      if (!row) return;
      if (currentView === 'home') {
        if (row.id === 'music') pushView({ view: 'music', title: 'Music' });
        else if (row.id === 'radio') pushView({ view: 'radio', title: 'Radio' });
        else if (row.id === 'photos') {
          setPhotoIdx(0);
          pushView({ view: 'photos', title: 'Photos' });
        } else if (row.id === 'speakers') pushView({ view: 'speakers', title: 'Speakers' });
        else if (row.id === 'extras') pushView({ view: 'extras', title: 'Extras' });
        else if (row.id === 'settings') pushView({ view: 'settings', title: 'Settings' });
        else if (row.id === 'now-playing') pushView({ view: 'now-playing', title: 'Now Playing' });
        else if (row.id === 'shuffle') {
          if (items.length === 0) {
            onToast?.('Add albums to your Jukebox shelf first');
            return;
          }
          const pick = items[Math.floor(Math.random() * items.length)];
          if (handleSwapCd) {
            handleSwapCd(pick);
          }
          if (room && !room.shuffle && handleToggleShuffle) {
            setTimeout(() => handleToggleShuffle(), 900);
          }
          pushView({ view: 'now-playing', title: 'Now Playing' });
        }
        return;
      }

      if (currentView === 'music') {
        if (row.id === 'coverflow') {
          setCoverFlowIdx(0);
          pushView({ view: 'coverflow', title: 'Cover Flow' });
        } else if (row.id === 'albums') pushView({ view: 'albums', title: 'Albums' });
        else if (row.id === 'playlists') pushView({ view: 'playlists', title: 'Playlists' });
        else if (row.id === 'shelves') pushView({ view: 'shelves', title: 'Shelves' });
        else if (row.id === 'artists') pushView({ view: 'artists', title: 'Artists' });
        else if (row.id === 'upnext') pushView({ view: 'upnext', title: 'Up Next' });
        return;
      }

      if (currentView === 'shelves') {
        pushView({ view: 'member-shelf', title: row.label, memberId: row.memberId });
        return;
      }

      if (currentView === 'artists') {
        pushView({ view: 'artist-albums', title: row.label, albums: row.albums });
        return;
      }

      if (
        (currentView === 'albums' ||
          currentView === 'playlists' ||
          currentView === 'member-shelf' ||
          currentView === 'artist-albums') &&
        row.item
      ) {
        if (handleSwapCd) handleSwapCd(row.item);
        pushView({ view: 'now-playing', title: 'Now Playing' });
        return;
      }

      if (currentView === 'upnext' && row.queueItem) {
        if (handlePlayQueueTrack) handlePlayQueueTrack(row.queueItem);
        pushView({ view: 'now-playing', title: 'Now Playing' });
        return;
      }

      if (currentView === 'radio' && row.station) {
        const targetRoomId = room?.id || allSpeakerChoices[0]?.id;
        if (!targetRoomId) {
          onError?.('No Sonos speaker found');
          return;
        }
        playTick();
        onToast?.(`Tuning ${row.station.name}…`);
        try {
          await api.playRadioStation({
            roomId: targetRoomId,
            favoriteId: row.station.favoriteId || '',
            tuneinId: row.station.tuneinId || '',
            streamUrl: row.station.streamUrl || '',
            name: row.station.name,
            artUrl: row.station.artUrl || '',
          });
          if (onRefreshSonos) {
            onRefreshSonos();
            setTimeout(() => onRefreshSonos(), 900);
          }
        } catch (err) {
          onError?.(err.message || 'Could not tune station');
        }
        return;
      }

      if (currentView === 'speakers' && row.choice) {
        playTick();
        if (onSwitchRoom) onSwitchRoom(row.choice.id);
        onToast?.(`iPod controlling ${row.choice.label}`);
        popView();
        return;
      }

      if (currentView === 'extras') {
        if (row.id === 'clock') pushView({ view: 'extra-clock', title: 'Clock' });
        else if (row.id === 'today') pushView({ view: 'extra-today', title: 'Today' });
        else if (row.id === 'weather') pushView({ view: 'extra-weather', title: 'Weather' });
        return;
      }

      if (currentView === 'settings') {
        if (row.id === 'faceplate') {
          playTick();
          const idx = FACEPLATES.findIndex((f) => f.id === faceplate);
          const next = FACEPLATES[(idx + 1) % FACEPLATES.length].id;
          setFaceplate(next);
          try {
            localStorage.setItem(FACEPLATE_KEY, next);
          } catch {
            // Ignore
          }
        } else if (row.id === 'clicker') {
          const next = !clickerOn;
          setClickerOn(next);
          try {
            localStorage.setItem(CLICKER_KEY, next ? '1' : '0');
          } catch {
            // Ignore
          }
        } else if (row.id === 'shuffle-mode') {
          playTick();
          if (handleToggleShuffle) handleToggleShuffle();
        } else if (row.id === 'repeat-mode') {
          playTick();
          if (handleCycleRepeat) handleCycleRepeat();
        } else if (row.id === 'jukebox-style') {
          pushView({ view: 'jukebox-style', title: 'Jukebox Style' });
        }
        return;
      }

      if (currentView === 'jukebox-style' && row.skinId) {
        playTick();
        if (handleSelectSkin) handleSelectSkin(row.skinId);
      }
    },
    [
      currentView,
      pushView,
      popView,
      playTick,
      items,
      handleSwapCd,
      room,
      handleToggleShuffle,
      handleCycleRepeat,
      handlePlayQueueTrack,
      allSpeakerChoices,
      onSwitchRoom,
      onRefreshSonos,
      faceplate,
      clickerOn,
      handleSelectSkin,
      onToast,
      onError,
    ]
  );

  // Step the wheel by +1 (clockwise) or -1 (counter-clockwise)
  const stepWheel = useCallback(
    (dir) => {
      if (!dir) return;
      markInteraction();
      playTick();
      if (currentView === 'now-playing') {
        adjustVolumeWheel(dir);
        return;
      }
      if (currentView === 'coverflow') {
        if (items.length === 0) return;
        setCoverFlowIdx((prev) => Math.max(0, Math.min(items.length - 1, prev + dir)));
        return;
      }
      if (currentView === 'photos') {
        if (safePhotos.length === 0) return;
        setPhotoIdx((prev) => (prev + dir + safePhotos.length) % safePhotos.length);
        return;
      }
      if (menuRows.length > 0) {
        const next = Math.max(0, Math.min(menuRows.length - 1, clampedIndex + dir));
        setCurrentIndex(next);
      }
    },
    [
      playTick,
      currentView,
      adjustVolumeWheel,
      items.length,
      safePhotos.length,
      menuRows.length,
      clampedIndex,
      setCurrentIndex,
    ]
  );

  const handleCenterSelect = useCallback(() => {
    if (currentView === 'coverflow') {
      const picked = items[coverFlowIdx];
      if (picked && handleSwapCd) {
        playTick();
        handleSwapCd(picked);
        pushView({ view: 'now-playing', title: 'Now Playing' });
      }
      return;
    }
    if (currentView === 'now-playing') {
      playTick();
      setVolOverlayUntil(Date.now() + 2400);
      return;
    }
    if (currentView === 'photos') {
      stepWheel(1);
      return;
    }
    if (activeRow) {
      activateRow(activeRow);
    }
  }, [currentView, items, coverFlowIdx, handleSwapCd, playTick, pushView, stepWheel, activeRow, activateRow]);

  // Circular Click-Wheel pointer handler (distinguishes smooth circular scrub vs cardinal button tap)
  function handleWheelPointerDown(e) {
    markInteraction();
    if (e.target.closest('.ipod-center-btn')) return;
    const el = wheelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = e.clientX - cx;
    const dy = e.clientY - cy;
    const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
    dragRef.current = {
      pointerId: e.pointerId,
      cx,
      cy,
      lastAngle: angle,
      accumDeg: 0,
      totalAbsDeg: 0,
      startX: e.clientX,
      startY: e.clientY,
      scrubbed: false,
    };
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture errors
    }
  }

  function handleWheelPointerMove(e) {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.cx;
    const dy = e.clientY - d.cy;
    const dist = Math.hypot(dx, dy);
    if (dist < 14) return;
    const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
    let delta = angle - d.lastAngle;
    if (delta > 180) delta -= 360;
    if (delta < -180) delta += 360;
    d.lastAngle = angle;
    d.accumDeg += delta;
    d.totalAbsDeg += Math.abs(delta);
    if (d.totalAbsDeg >= 12) {
      d.scrubbed = true;
    }
    const STEP_DEG = 20;
    while (d.accumDeg >= STEP_DEG) {
      d.accumDeg -= STEP_DEG;
      stepWheel(1);
    }
    while (d.accumDeg <= -STEP_DEG) {
      d.accumDeg += STEP_DEG;
      stepWheel(-1);
    }
  }

  function handleWheelPointerUp(e) {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d || d.scrubbed) return;
    const dx = e.clientX - d.cx;
    const dy = e.clientY - d.cy;
    const dist = Math.hypot(dx, dy);
    if (dist < 18) return;
    // Determine cardinal zone (Top=MENU, Bottom=PLAY/PAUSE, Left=PREV, Right=NEXT)
    if (Math.abs(dy) >= Math.abs(dx)) {
      if (dy < 0) {
        popView();
      } else {
        playTick();
        if (runTransport) runTransport('toggle');
      }
    } else if (dx < 0) {
      playTick();
      if (currentView === 'photos' || currentView === 'coverflow') {
        stepWheel(-1);
      } else if (runTransport) {
        runTransport('previous');
      }
    } else {
      playTick();
      if (currentView === 'photos' || currentView === 'coverflow') {
        stepWheel(1);
      } else if (runTransport) {
        runTransport('next');
      }
    }
  }

  // Right-half live preview artwork for split-screen menus (just like the real iPod Classic!)
  const splitPreview = useMemo(() => {
    const fallbackCover =
      coverUrl ||
      (items[0] && isSafeLocalArtUrl(items[0].artProxyUrl) ? items[0].artProxyUrl : null);

    if (currentView === 'albums' || currentView === 'playlists' || currentView === 'member-shelf' || currentView === 'artist-albums' || currentView === 'artists' || currentView === 'upnext') {
      return {
        kind: 'art',
        url: activeRow?.art || fallbackCover,
        caption: activeRow?.label || albumTitle || '',
        sub: activeRow?.sub || '',
      };
    }
    if (currentView === 'home' && activeRow?.id === 'photos' && safePhotos[0]) {
      return { kind: 'art', url: safePhotos[0].url, caption: 'Family Photos', sub: `${safePhotos.length} photos` };
    }
    if (currentView === 'home' && activeRow?.id === 'radio') {
      return { kind: 'radio', caption: radioStations[0]?.name || 'Heart London', sub: 'Sonos Radio' };
    }
    if (currentView === 'home' && activeRow?.id === 'speakers') {
      return { kind: 'speaker', caption: roomLabel, sub: isPlaying ? 'Playing' : 'Ready' };
    }
    if (currentView === 'home' && activeRow?.id === 'extras') {
      return { kind: 'clock', caption: formatClock(now || new Date(), settings?.timeFormat || '24h'), sub: weather ? `${Math.round(weather.temperature)}°${weather.unit || 'C'}` : '' };
    }
    if (currentView === 'home' && activeRow?.id === 'settings') {
      return {
        kind: 'settings',
        caption: FACEPLATES.find((f) => f.id === faceplate)?.label || 'Classic Silver',
        sub: `Clicker: ${clickerOn ? 'On' : 'Off'}`,
      };
    }
    if (currentView === 'radio') {
      return { kind: 'radio', caption: activeRow?.label || 'Sonos Radio', sub: activeRow?.sub || 'Tap Select to tune' };
    }
    if (currentView === 'speakers') {
      return {
        kind: 'speaker',
        caption: activeRow?.label || roomLabel,
        sub: activeRow?.choice?.isPlaying ? activeRow.choice.trackTitle || 'Playing' : 'Idle',
      };
    }
    if (currentView === 'settings' || currentView === 'jukebox-style') {
      return {
        kind: 'settings',
        caption: activeRow?.label || 'Settings',
        sub: activeRow?.rightTag || 'Press Centre to change',
      };
    }
    return {
      kind: 'art',
      url: fallbackCover,
      caption: trackTitle || 'iPod Classic',
      sub: trackArtist || roomLabel,
    };
  }, [
    currentView,
    activeRow,
    coverUrl,
    items,
    albumTitle,
    safePhotos,
    radioStations,
    roomLabel,
    isPlaying,
    now,
    settings?.timeFormat,
    weather,
    faceplate,
    clickerOn,
    trackTitle,
    trackArtist,
  ]);

  const isFullLcd =
    currentView === 'now-playing' ||
    currentView === 'coverflow' ||
    currentView === 'photos' ||
    currentView === 'extra-clock' ||
    currentView === 'extra-today' ||
    currentView === 'extra-weather';

  const progressPct =
    durationSec > 0 ? Math.max(0, Math.min(100, (displayPos / durationSec) * 100)) : 0;
  const remainingSec = durationSec > 0 ? Math.max(0, durationSec - displayPos) : 0;
  const showVolOverlay = Date.now() < volOverlayUntil;
  const queueIdx = activeQueueItems.findIndex((q) => q.isCurrent);
  const trackCounterText =
    activeQueueItems.length > 0 && queueIdx >= 0
      ? `${queueIdx + 1} of ${activeQueueItems.length}`
      : roomLabel;

  // Direct horizontal touch/pointer swipe on the Cover Flow stage
  function handleCfPointerDown(e) {
    markInteraction();
    cfSwipeRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      lastX: e.clientX,
      accumX: 0,
      swiped: false,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture errors
    }
  }

  function handleCfPointerMove(e) {
    const s = cfSwipeRef.current;
    if (!s || s.pointerId !== e.pointerId) return;
    const dx = e.clientX - s.lastX;
    s.lastX = e.clientX;
    s.accumX += dx;
    if (Math.abs(e.clientX - s.startX) > 12) {
      s.swiped = true;
    }
    const STEP_PX = 42;
    while (s.accumX <= -STEP_PX) {
      s.accumX += STEP_PX;
      stepWheel(1);
    }
    while (s.accumX >= STEP_PX) {
      s.accumX -= STEP_PX;
      stepWheel(-1);
    }
  }

  function handleCfPointerUp() {
    if (cfSwipeRef.current?.swiped) {
      const ref = cfSwipeRef.current;
      setTimeout(() => {
        if (cfSwipeRef.current === ref) cfSwipeRef.current = null;
      }, 60);
    } else {
      cfSwipeRef.current = null;
    }
  }

  return (
    <div className="ipod-stage" onPointerDown={markInteraction}>
      {/* Centre Stage: Authentic 6th/7th-Gen iPod Classic Body (cqw proportion-locked!) */}
      <div className="ipod-center-stage">
        <div className={`ipod-body-wrap finish-${faceplate}`}>
        <div className="ipod-body">
          <div className="ipod-anodised-sheen" aria-hidden="true" />

          {/* Glossy Black Bezel + Crisp 4:3 Colour LCD */}
          <div className="ipod-screen-bezel">
            <div
              className="ipod-lcd"
              onWheel={(e) => {
                if (Math.abs(e.deltaY) > 6) stepWheel(e.deltaY > 0 ? 1 : -1);
              }}
            >
              {/* Classic Aqua Metallic Top Status Bar */}
              <div className="ipod-statusbar">
                <span className="ipod-status-title truncate">{currentFrame.title}</span>
                <div className="ipod-status-right">
                  {isPlaying ? (
                    <span className="ipod-status-play" aria-label="Playing">▶</span>
                  ) : (
                    <span className="ipod-status-pause" aria-label="Paused">❚❚</span>
                  )}
                  <span className="ipod-battery" aria-hidden="true">
                    <span className="ipod-battery-fill" />
                  </span>
                </div>
              </div>

              {/* LCD Content Viewport */}
              <div
                key={`${stack.length}-${currentView}`}
                className={
                  slideDir === 'fwd'
                    ? 'ipod-lcd-body slide-fwd'
                    : slideDir === 'back'
                      ? 'ipod-lcd-body slide-back'
                      : 'ipod-lcd-body'
                }
              >
                {!isFullLcd ? (
                  /* Classic Split-Screen Menu (Left 50% List + Right 50% Dynamic Preview) */
                  <div className="ipod-split">
                    <div ref={listViewportRef} className="ipod-menu-col" role="listbox">
                      {menuRows.length === 0 ? (
                        <div className="ipod-empty-msg">
                          {currentView === 'radio' && loadingRadio
                            ? 'Loading stations…'
                            : 'No items'}
                        </div>
                      ) : (
                        menuRows.map((row, idx) => {
                          const selected = idx === clampedIndex;
                          return (
                            <button
                              key={row.id}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              className={selected ? 'ipod-row is-selected' : 'ipod-row'}
                              onClick={() => {
                                setCurrentIndex(idx);
                                activateRow(row);
                              }}
                            >
                              <span className="ipod-row-label truncate">{row.label}</span>
                              {row.rightTag ? (
                                <span className="ipod-row-tag">{row.rightTag}</span>
                              ) : row.arrow ? (
                                <ChevronRight className="ipod-row-chev" />
                              ) : null}
                            </button>
                          );
                        })
                      )}
                    </div>

                    <div className="ipod-preview-col">
                      {splitPreview.kind === 'art' && splitPreview.url ? (
                        <img
                          src={splitPreview.url}
                          alt=""
                          className="ipod-preview-art"
                        />
                      ) : splitPreview.kind === 'radio' ? (
                        <div className="ipod-preview-card is-radio">
                          <Radio className="ipod-preview-icon" />
                          <div className="ipod-preview-cap truncate">{splitPreview.caption}</div>
                          <div className="ipod-preview-sub truncate">{splitPreview.sub}</div>
                        </div>
                      ) : splitPreview.kind === 'speaker' ? (
                        <div className="ipod-preview-card is-speaker">
                          <Speaker className="ipod-preview-icon" />
                          <div className="ipod-preview-cap truncate">{splitPreview.caption}</div>
                          <div className="ipod-preview-sub truncate">{splitPreview.sub}</div>
                        </div>
                      ) : splitPreview.kind === 'clock' ? (
                        <div className="ipod-preview-card is-clock">
                          <Clock className="ipod-preview-icon" />
                          <div className="ipod-preview-big">{splitPreview.caption}</div>
                          {splitPreview.sub && (
                            <div className="ipod-preview-sub">{splitPreview.sub}</div>
                          )}
                        </div>
                      ) : splitPreview.kind === 'settings' ? (
                        <div className="ipod-preview-card is-settings">
                          <Disc3 className="ipod-preview-icon" />
                          <div className="ipod-preview-cap truncate">{splitPreview.caption}</div>
                          <div className="ipod-preview-sub truncate">{splitPreview.sub}</div>
                        </div>
                      ) : (
                        <div className="ipod-preview-card">
                          <Music className="ipod-preview-icon" />
                          <div className="ipod-preview-cap truncate">{splitPreview.caption}</div>
                        </div>
                      )}
                    </div>
                  </div>
                ) : currentView === 'now-playing' ? (
                  /* Classic iPod Now Playing Screen (Tilted Art + Reflection + Blue Progress / Volume) */
                  <div className="ipod-np">
                    <div className="ipod-np-top">
                      <div className="ipod-np-art-col">
                        <div className="ipod-np-art-frame">
                          {coverUrl ? (
                            <img src={coverUrl} alt="" className="ipod-np-art" />
                          ) : (
                            <div className="ipod-np-art-fallback">
                              <Music size={24} />
                            </div>
                          )}
                        </div>
                        {coverUrl && (
                          <div className="ipod-np-reflection" aria-hidden="true">
                            <img src={coverUrl} alt="" />
                          </div>
                        )}
                      </div>

                      <div className="ipod-np-meta">
                        <div className="ipod-np-title truncate">{trackTitle || 'Not Playing'}</div>
                        <div className="ipod-np-artist truncate">{trackArtist || roomLabel}</div>
                        <div className="ipod-np-album truncate">{albumTitle || ''}</div>
                        <div className="ipod-np-badges">
                          <span className="ipod-np-counter truncate">{trackCounterText}</span>
                          {room?.shuffle && <Shuffle className="ipod-np-mini-icon" />}
                          {room?.repeat === 'one' ? (
                            <Repeat1 className="ipod-np-mini-icon" />
                          ) : room?.repeat === 'all' ? (
                            <Repeat className="ipod-np-mini-icon" />
                          ) : null}
                        </div>
                      </div>
                    </div>

                    <div className="ipod-np-bottom">
                      {showVolOverlay ? (
                        <div className="ipod-vol-bar-row">
                          <Volume2 className="ipod-vol-icon" />
                          <div className="ipod-gloss-track">
                            <div
                              className="ipod-gloss-fill"
                              style={{ width: `${Math.max(0, Math.min(100, localVol))}%` }}
                            />
                          </div>
                          <span className="ipod-time-txt">{Math.round(localVol)}%</span>
                        </div>
                      ) : (
                        <div className="ipod-prog-row">
                          <span className="ipod-time-txt">{formatSec(displayPos)}</span>
                          <div className="ipod-gloss-track">
                            <div className="ipod-gloss-fill" style={{ width: `${progressPct}%` }} />
                          </div>
                          <span className="ipod-time-txt">
                            {durationSec > 0 ? `-${formatSec(remainingSec)}` : 'LIVE'}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                ) : currentView === 'coverflow' ? (
                  /* Classic 3D Cover Flow Inside the iPod LCD */
                  <div className="ipod-cf">
                    {items.length === 0 ? (
                      <div className="ipod-empty-msg">No albums on shelf yet</div>
                    ) : (
                      <>
                        <div
                          className="ipod-cf-stage"
                          onPointerDown={handleCfPointerDown}
                          onPointerMove={handleCfPointerMove}
                          onPointerUp={handleCfPointerUp}
                          onPointerCancel={() => {
                            cfSwipeRef.current = null;
                          }}
                        >
                          {items.map((it, idx) => {
                            const offset = idx - coverFlowIdx;
                            if (Math.abs(offset) > 2) return null;
                            const art = isSafeLocalArtUrl(it.artProxyUrl) ? it.artProxyUrl : null;
                            return (
                              <button
                                key={it.id}
                                type="button"
                                className={offset === 0 ? 'ipod-cf-card is-center' : 'ipod-cf-card'}
                                style={{
                                  transform:
                                    offset === 0
                                      ? 'translateX(0%) scale(1) rotateY(0deg)'
                                      : `translateX(${offset * 58}%) scale(${
                                          Math.abs(offset) === 1 ? 0.78 : 0.62
                                        }) rotateY(${offset > 0 ? -48 : 48}deg)`,
                                  zIndex: 10 - Math.abs(offset),
                                  opacity: Math.abs(offset) === 2 ? 0.55 : 1,
                                }}
                                onClick={() => {
                                  if (cfSwipeRef.current?.swiped) return;
                                  if (offset === 0) {
                                    handleCenterSelect();
                                  } else {
                                    markInteraction();
                                    playTick();
                                    setCoverFlowIdx(idx);
                                  }
                                }}
                              >
                                {art ? (
                                  <img src={art} alt="" />
                                ) : (
                                  <div className="ipod-np-art-fallback">
                                    <Music size={20} />
                                  </div>
                                )}
                              </button>
                            );
                          })}
                        </div>
                        <div className="ipod-cf-caption">
                          <div className="ipod-cf-title truncate">
                            {items[coverFlowIdx]?.title || ''}
                          </div>
                          <div className="ipod-cf-artist truncate">
                            {items[coverFlowIdx]?.artist || ''}
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                ) : currentView === 'photos' ? (
                  /* Classic iPod Family Photo Viewer */
                  <div className="ipod-photos-view">
                    {safePhotos.length === 0 ? (
                      <div className="ipod-empty-msg">
                        <ImageIcon size={20} />
                        <span>No family photos uploaded yet</span>
                      </div>
                    ) : (
                      <>
                        <img
                          src={safePhotos[photoIdx % safePhotos.length].url}
                          alt=""
                          className="ipod-photo-img"
                          onClick={() => stepWheel(1)}
                        />
                        <div className="ipod-photo-counter">
                          {(photoIdx % safePhotos.length) + 1} / {safePhotos.length}
                        </div>
                      </>
                    )}
                  </div>
                ) : currentView === 'extra-clock' ? (
                  <div className="ipod-extra-view">
                    <div className="ipod-extra-clock">
                      {formatClock(now || new Date(), settings?.timeFormat || '24h')}
                    </div>
                    <div className="ipod-extra-sub">
                      {(now || new Date()).toLocaleDateString(undefined, {
                        weekday: 'long',
                        day: 'numeric',
                        month: 'long',
                      })}
                    </div>
                  </div>
                ) : currentView === 'extra-weather' ? (
                  <div className="ipod-extra-view">
                    <CloudSun className="ipod-extra-icon" />
                    <div className="ipod-extra-clock">
                      {weather && typeof weather.temperature === 'number'
                        ? `${Math.round(weather.temperature)}°${weather.unit || 'C'}`
                        : '--°'}
                    </div>
                    <div className="ipod-extra-sub">
                      {weather?.condition || 'Local Weather'}
                      {weather?.label ? ` · ${weather.label}` : ''}
                    </div>
                  </div>
                ) : (
                  /* Today's Events inside Extras */
                  <div className="ipod-extra-list">
                    {todayEvents.length === 0 ? (
                      <div className="ipod-empty-msg">No events scheduled today</div>
                    ) : (
                      todayEvents.slice(0, 6).map((ev) => (
                        <div key={ev.id || ev.title} className="ipod-extra-event">
                          <span className="ipod-extra-ev-title truncate">{ev.title}</span>
                          {ev.start_time && ev.start_time.includes('T') && (
                            <span className="ipod-extra-ev-time">
                              {ev.start_time.slice(11, 16)}
                            </span>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Tactile Circular Click Wheel */}
          <div className="ipod-wheel-area">
            <div
              ref={wheelRef}
              className="ipod-click-wheel"
              role="application"
              aria-label="iPod Click Wheel — drag in a circle to scroll, tap MENU, Play/Pause, Previous, Next, or Centre Select"
              onPointerDown={handleWheelPointerDown}
              onPointerMove={handleWheelPointerMove}
              onPointerUp={handleWheelPointerUp}
              onPointerCancel={() => {
                dragRef.current = null;
              }}
              onWheel={(e) => {
                if (Math.abs(e.deltaY) > 6) stepWheel(e.deltaY > 0 ? 1 : -1);
              }}
            >
              <span className="ipod-wheel-lbl ipod-lbl-menu" aria-hidden="true">
                MENU
              </span>
              <span className="ipod-wheel-lbl ipod-lbl-prev" aria-hidden="true">
                <SkipBack className="ipod-wheel-ico" fill="currentColor" />
              </span>
              <span className="ipod-wheel-lbl ipod-lbl-next" aria-hidden="true">
                <SkipForward className="ipod-wheel-ico" fill="currentColor" />
              </span>
              <span className="ipod-wheel-lbl ipod-lbl-play" aria-hidden="true">
                <Play className="ipod-wheel-ico-sm" fill="currentColor" />
                <Pause className="ipod-wheel-ico-sm" fill="currentColor" />
              </span>

              <button
                type="button"
                className="ipod-center-btn"
                disabled={busy}
                aria-label="Select"
                onClick={(e) => {
                  e.stopPropagation();
                  handleCenterSelect();
                }}
              />
            </div>
          </div>
        </div>
        </div>
      </div>

      {/* Bottom-Docked Bar (Design Picker + Interactive Speaker Switcher) */}
      <div className="ipod-footer-bar">
        {renderDesignPicker && renderDesignPicker()}
        <div ref={speakerMenuRef} className="cd-speaker-anchor ipod-speaker-anchor">
          <button
            type="button"
            className={
              speakerMenuOpen
                ? 'cd-deck-room-pill is-switchable is-active'
                : 'cd-deck-room-pill is-switchable'
            }
            aria-expanded={speakerMenuOpen}
            aria-label={`Speaker: ${roomLabel}. Tap to switch speakers.`}
            onClick={() => {
              if (allSpeakerChoices.length > 0 && setSpeakerMenuOpen) {
                setSpeakerMenuOpen((v) => !v);
              }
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
              (speakerMenuOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />)}
          </button>
          {renderSpeakerPopover && renderSpeakerPopover()}
        </div>
      </div>
    </div>
  );
}
