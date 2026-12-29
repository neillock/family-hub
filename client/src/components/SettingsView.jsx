import React, { useEffect, useRef, useState } from 'react';
import {
  CalendarPlus,
  Check,
  ExternalLink,
  Image,
  Lightbulb,
  LogOut,
  Moon,
  Plug,
  RefreshCw,
  Save,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Tablet,
  Trash2,
  Unlink,
  Upload,
  Users,
} from 'lucide-react';
import { api } from '../api';
import { COLOR_PALETTE, isSafePhotoUrl } from '../utils';
import { ConfirmModal } from './Modal';
import { TimePickerField } from './DateTimePickers';
import { ConnectedDevicesCard } from './ConnectedDevicesCard';
import { IntegrationsSetupCard } from './IntegrationsSetupCard';
import { NfcTapSetupCard } from './NfcTapSetupCard';

const SETTINGS_CATEGORIES = [
  { id: 'devices', label: 'Devices', icon: Tablet },
  { id: 'integrations', label: 'Integrations', icon: Plug },
  { id: 'display', label: 'Display & Hub', icon: SlidersHorizontal },
  { id: 'lights', label: 'Lights', icon: Lightbulb },
  { id: 'family', label: 'Family & Calendar', icon: Users },
  { id: 'ai', label: 'AI', icon: Sparkles },
];

const HUB_SECTION_OPTIONS = [
  { id: 'today', label: 'Today', desc: 'Daily agenda view for today at a glance' },
  { id: 'calendar', label: 'Calendar', desc: 'Monthly & weekly family calendar + Google Calendar' },
  { id: 'chores', label: 'Chores & Stars', desc: 'Kids routines, stars & rewards shop' },
  { id: 'meals', label: 'Meals & Lists', desc: 'Weekly dinner plan, shopping & to-do lists' },
  { id: 'home', label: 'Lights & Switches', desc: 'Tapo & Kasa smart plugs and bulbs' },
  { id: 'sonos', label: 'Sonos Music', desc: 'House speakers, Spotify search & favourites' },
  { id: 'spotify', label: 'Spotify', desc: 'Dedicated Spotify search to play on any Sonos speaker' },
  { id: 'jukebox', label: 'Jukebox', desc: 'Family music shelves & fullscreen wall-mounted Jukebox' },
  { id: 'radio', label: 'Radio', desc: 'Retro Roberts Revival Petite radio for Sonos Radio & UK stations' },
  { id: 'gemini', label: 'Gemini Assistant', desc: 'AI chat to control calendar, lights & Sonos' },
];

const SCREENSAVER_OPTIONS = [
  { value: 0, label: 'Off (manual only)' },
  { value: 2, label: 'After 2 minutes' },
  { value: 5, label: 'After 5 minutes' },
  { value: 10, label: 'After 10 minutes' },
  { value: 15, label: 'After 15 minutes' },
  { value: 30, label: 'After 30 minutes' },
];

const MAX_UPLOAD_BYTES = 6 * 1024 * 1024;
const ALLOWED_UPLOAD_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export function SettingsView({
  authRole,
  activeKiosks = 0,
  members,
  feeds,
  settings,
  sonosState,
  tapoState,
  photosState,
  onSetTapoState,
  onRefresh,
  onRefreshWeather,
  onRefreshPhotos,
  onRefreshSonos,
  onRefreshTapo,
  onRefreshAuthStatus,
  onOpenOnboarding,
  onOpenQuickDrop,
  onLoggedOut,
  onToast,
  onError,
}) {
  // Settings category tab state (persisted in sessionStorage for snappy phone navigation)
  const [activeCategory, setActiveCategory] = useState(() => {
    try {
      const saved = sessionStorage.getItem('familyHub.settingsCategory');
      if (saved && SETTINGS_CATEGORIES.some((c) => c.id === saved)) return saved;
    } catch {
      // Ignore storage errors
    }
    return 'devices';
  });

  function handleSelectCategory(catId) {
    setActiveCategory(catId);
    try {
      sessionStorage.setItem('familyHub.settingsCategory', catId);
    } catch {
      // Ignore storage errors
    }
  }

  // Member edits local state
  const [memberDrafts, setMemberDrafts] = useState({});
  const [savingMemberId, setSavingMemberId] = useState(null);

  // New iCal feed form
  const [feedForm, setFeedForm] = useState({
    name: '',
    url: '',
    memberId: members[0]?.id || '',
  });
  const [addingFeed, setAddingFeed] = useState(false);
  const [syncingFeeds, setSyncingFeeds] = useState(false);
  const [confirmDeleteFeed, setConfirmDeleteFeed] = useState(null);

  // Hub preferences form
  const [prefs, setPrefs] = useState({
    hubName: settings?.hubName || 'Family Hub',
    defaultSonosRoom: settings?.defaultSonosRoom || 'Living Room',
    weatherLabel: settings?.weatherLabel || '',
    weatherLat: settings?.weatherLat ?? '',
    weatherLon: settings?.weatherLon ?? '',
    tempUnit: settings?.tempUnit || 'C',
    timeFormat: settings?.timeFormat || '12h',
    screensaverMinutes: settings?.screensaverMinutes ?? 10,
    screensaverStyle: settings?.screensaverStyle === 'photos' ? 'photos' : 'ambient',
    ambientTheme: ['stone', 'slate', 'sage'].includes(settings?.ambientTheme)
      ? settings.ambientTheme
      : 'stone',
    nightModeEnabled: settings?.nightModeEnabled !== false,
    nightModeStart: settings?.nightModeStart || '22:00',
    nightModeEnd: settings?.nightModeEnd || '07:00',
    nightModeStyle: settings?.nightModeStyle === 'pitch-black' ? 'pitch-black' : 'dim-clock',
  });
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [savingNightMode, setSavingNightMode] = useState(false);
  const [savingTabs, setSavingTabs] = useState(false);
  const [newLightRoom, setNewLightRoom] = useState('');
  const [savingLightRoom, setSavingLightRoom] = useState(false);
  const [renameDrafts, setRenameDrafts] = useState({});

  // Custom Tapo device groups editor
  const [editingGroupId, setEditingGroupId] = useState(null);
  const [groupName, setGroupName] = useState('');
  const [groupHosts, setGroupHosts] = useState([]);
  const [savingGroup, setSavingGroup] = useState(false);

  // Tablet pairing code
  const [kioskCode, setKioskCode] = useState(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [generatingCode, setGeneratingCode] = useState(false);

  // Logout, force-unpair & remote tablet control state
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [confirmRevokeKiosks, setConfirmRevokeKiosks] = useState(false);
  const [revokingKiosks, setRevokingKiosks] = useState(false);
  const [sendingKioskCmd, setSendingKioskCmd] = useState(null);

  // Screensaver & Google Photos state
  const [albumUrlInput, setAlbumUrlInput] = useState(photosState?.albumUrl || '');
  const [savingAlbum, setSavingAlbum] = useState(false);
  const [syncingPhotos, setSyncingPhotos] = useState(false);
  const [uploadingPhotos, setUploadingPhotos] = useState(false);
  const [uploadProgress, setUploadProgress] = useState('');
  const [confirmDeletePhoto, setConfirmDeletePhoto] = useState(null);
  const [deletingPhoto, setDeletingPhoto] = useState(false);
  const photoFileInputRef = useRef(null);

  // Google Calendar OAuth two-way sync state
  const [googleStatus, setGoogleStatus] = useState(null);
  const [googleBusy, setGoogleBusy] = useState(false);
  const [googleAwaitingPaste, setGoogleAwaitingPaste] = useState(false);
  const [googleCallbackInput, setGoogleCallbackInput] = useState('');
  const [confirmDisconnectGoogle, setConfirmDisconnectGoogle] = useState(false);

  // Gemini usage & daily budget cap state
  const [geminiStatus, setGeminiStatus] = useState(null);
  const [geminiDailyLimit, setGeminiDailyLimit] = useState(80);
  const [savingGeminiLimit, setSavingGeminiLimit] = useState(false);

  async function loadGoogleStatus() {
    try {
      const st = await api.getGoogleStatus();
      setGoogleStatus(st);
    } catch {
      // Non-fatal
    }
  }

  async function loadGeminiStatus() {
    try {
      const st = await api.getGeminiStatus();
      setGeminiStatus(st);
      if (st?.limits?.dailyRequestLimit) {
        setGeminiDailyLimit(st.limits.dailyRequestLimit);
      }
    } catch {
      // Non-fatal
    }
  }

  useEffect(() => {
    loadGoogleStatus();
    loadGeminiStatus();
  }, []);

  useEffect(() => {
    setAlbumUrlInput(photosState?.albumUrl || '');
  }, [photosState?.albumUrl]);

  useEffect(() => {
    const map = {};
    for (const m of members || []) {
      map[m.id] = { name: m.name, color: m.color, email: m.email || '' };
    }
    setMemberDrafts(map);
    if (!feedForm.memberId && members && members.length > 0) {
      setFeedForm((f) => ({ ...f, memberId: members[0].id }));
    }
  }, [members]);

  useEffect(() => {
    if (!settings) return;
    setPrefs({
      hubName: settings.hubName || 'Family Hub',
      defaultSonosRoom: settings.defaultSonosRoom || 'Dining Room',
      weatherLabel: settings.weatherLabel || '',
      weatherLat: settings.weatherLat ?? '',
      weatherLon: settings.weatherLon ?? '',
      tempUnit: settings.tempUnit || 'C',
      timeFormat: settings.timeFormat || '12h',
      screensaverMinutes: settings.screensaverMinutes ?? 10,
      screensaverStyle: settings.screensaverStyle === 'photos' ? 'photos' : 'ambient',
      ambientTheme: ['stone', 'slate', 'sage'].includes(settings.ambientTheme)
        ? settings.ambientTheme
        : 'stone',
      nightModeEnabled: settings.nightModeEnabled !== false,
      nightModeStart: settings.nightModeStart || '22:00',
      nightModeEnd: settings.nightModeEnd || '07:00',
      nightModeStyle: settings.nightModeStyle === 'pitch-black' ? 'pitch-black' : 'dim-clock',
    });
  }, [settings]);

  useEffect(() => {
    if (!kioskCode?.expiresAt) return undefined;
    const tick = () => {
      const diff = Math.max(0, Math.round((new Date(kioskCode.expiresAt).getTime() - Date.now()) / 1000));
      setSecondsLeft(diff);
      if (diff === 0) setKioskCode(null);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [kioskCode]);

  async function handleSaveMember(memberId) {
    const draft = memberDrafts[memberId];
    if (!draft || !draft.name.trim()) return;
    setSavingMemberId(memberId);
    try {
      await api.updateMember(memberId, {
        name: draft.name.trim(),
        color: draft.color,
        email: (draft.email || '').trim(),
      });
      onToast('Family member saved');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not update member');
    } finally {
      setSavingMemberId(null);
    }
  }

  async function handleAddFeed(e) {
    e.preventDefault();
    const name = feedForm.name.trim();
    const url = feedForm.url.trim();
    if (!name || !url) return;
    if (!url.startsWith('https://')) {
      onError('Calendar feed URL must start with https://');
      return;
    }
    setAddingFeed(true);
    try {
      const created = await api.createFeed({
        name,
        url,
        memberId: feedForm.memberId ? Number(feedForm.memberId) || feedForm.memberId : null,
      });
      setFeedForm({ name: '', url: '', memberId: members[0]?.id || '' });
      if (created?.syncError) {
        onError(`Feed added, but sync failed: ${created.syncError}`);
      } else {
        onToast(`Calendar feed added (${created?.syncedCount ?? 0} events synced)`);
      }
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not add calendar feed');
    } finally {
      setAddingFeed(false);
    }
  }

  async function handleSyncFeeds() {
    setSyncingFeeds(true);
    try {
      await api.syncFeeds();
      onToast('Calendar feeds synced');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Calendar sync failed');
    } finally {
      setSyncingFeeds(false);
    }
  }

  async function handleDeleteFeed() {
    if (!confirmDeleteFeed) return;
    try {
      await api.deleteFeed(confirmDeleteFeed.id);
      setConfirmDeleteFeed(null);
      onToast('Calendar feed removed');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not remove feed');
    }
  }

  async function handleSavePrefs(e) {
    e.preventDefault();
    setSavingPrefs(true);
    try {
      const payload = {
        hubName: prefs.hubName.trim() || 'Family Hub',
        defaultSonosRoom: prefs.defaultSonosRoom.trim() || 'Dining Room',
        tempUnit: prefs.tempUnit,
        timeFormat: prefs.timeFormat,
        screensaverMinutes: Math.max(0, Math.round(Number(prefs.screensaverMinutes) || 0)),
        screensaverStyle: prefs.screensaverStyle === 'photos' ? 'photos' : 'ambient',
        ambientTheme: ['stone', 'slate', 'sage'].includes(prefs.ambientTheme)
          ? prefs.ambientTheme
          : 'stone',
      };
      if (prefs.weatherLabel.trim()) {
        payload.weatherLabel = prefs.weatherLabel.trim();
      }
      if (prefs.weatherLat !== '' && Number.isFinite(Number(prefs.weatherLat))) {
        payload.weatherLat = Number(prefs.weatherLat);
      }
      if (prefs.weatherLon !== '' && Number.isFinite(Number(prefs.weatherLon))) {
        payload.weatherLon = Number(prefs.weatherLon);
      }
      await api.updateSettings(payload);
      onToast('Preferences saved');
      await onRefresh();
      await onRefreshWeather();
    } catch (err) {
      onError(err.message || 'Could not save preferences');
    } finally {
      setSavingPrefs(false);
    }
  }

  async function handleSaveNightMode(e) {
    e.preventDefault();
    setSavingNightMode(true);
    try {
      await api.updateSettings({
        nightModeEnabled: Boolean(prefs.nightModeEnabled),
        nightModeStart: prefs.nightModeStart || '22:00',
        nightModeEnd: prefs.nightModeEnd || '07:00',
        nightModeStyle: prefs.nightModeStyle === 'pitch-black' ? 'pitch-black' : 'dim-clock',
      });
      onToast(
        prefs.nightModeEnabled
          ? `Night mode saved (${prefs.nightModeStart} – ${prefs.nightModeEnd})`
          : 'Overnight night mode disabled'
      );
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not save night mode schedule');
    } finally {
      setSavingNightMode(false);
    }
  }

  async function handleToggleSection(sectionId) {
    const current = Array.isArray(settings?.visibleTabs) && settings.visibleTabs.length > 0
      ? settings.visibleTabs
      : HUB_SECTION_OPTIONS.map((s) => s.id);
    const has = current.includes(sectionId);
    if (has && current.length <= 1) {
      onError('Keep at least one section enabled');
      return;
    }
    const next = has
      ? current.filter((id) => id !== sectionId)
      : HUB_SECTION_OPTIONS.map((s) => s.id).filter((id) => id === sectionId || current.includes(id));

    setSavingTabs(true);
    try {
      await api.updateSettings({ visibleTabs: next });
      await onRefresh();
      const label = HUB_SECTION_OPTIONS.find((s) => s.id === sectionId)?.label || sectionId;
      onToast(has ? `Hidden ${label}` : `Showing ${label}`);
    } catch (err) {
      onError(err.message || 'Could not update visible sections');
    } finally {
      setSavingTabs(false);
    }
  }

  async function handleAssignLightRoom(device, nextRoom) {
    setSavingLightRoom(true);
    try {
      const res = await api.updateTapoRooms({
        host: device.host,
        alias: device.alias,
        room: nextRoom,
      });
      if (onSetTapoState && res) onSetTapoState(res);
      onToast(`${device.alias || device.host} → ${nextRoom}`);
    } catch (err) {
      onError(err.message || 'Could not move device to room');
    } finally {
      setSavingLightRoom(false);
    }
  }

  async function handleRenameLight(device) {
    const nextName = (renameDrafts[device.host] ?? '').trim();
    if (!nextName || nextName === device.alias) return;
    setSavingLightRoom(true);
    try {
      const res = await api.updateTapoRooms({
        host: device.host,
        goveeDeviceId: device.goveeDeviceId || undefined,
        rename: nextName,
      });
      if (onSetTapoState && res) onSetTapoState(res);
      setRenameDrafts((prev) => {
        const next = { ...prev };
        delete next[device.host];
        return next;
      });
      onToast(`Renamed to "${nextName}"`);
    } catch (err) {
      onError(err.message || 'Could not rename device');
    } finally {
      setSavingLightRoom(false);
    }
  }

  function toggleGroupHost(host) {
    setGroupHosts((prev) =>
      prev.includes(host) ? prev.filter((h) => h !== host) : [...prev, host]
    );
  }

  function startEditGroup(grp) {
    setEditingGroupId(grp.id);
    setGroupName(grp.name);
    setGroupHosts(Array.isArray(grp.hosts) ? [...grp.hosts] : []);
  }

  function cancelEditGroup() {
    setEditingGroupId(null);
    setGroupName('');
    setGroupHosts([]);
  }

  async function handleSaveGroup(e) {
    e.preventDefault();
    const trimmed = groupName.trim();
    if (!trimmed) {
      onError('Enter a name for the group');
      return;
    }
    if (groupHosts.length === 0) {
      onError('Select at least one device for the group');
      return;
    }
    setSavingGroup(true);
    try {
      const res = await api.saveTapoGroup({
        ...(editingGroupId ? { id: editingGroupId } : {}),
        name: trimmed,
        hosts: groupHosts,
      });
      if (onSetTapoState && res) onSetTapoState(res);
      onToast(editingGroupId ? `Updated group "${trimmed}"` : `Created group "${trimmed}"`);
      cancelEditGroup();
    } catch (err) {
      onError(err.message || 'Could not save device group');
    } finally {
      setSavingGroup(false);
    }
  }

  async function handleDeleteGroup(grp) {
    setSavingGroup(true);
    try {
      const res = await api.deleteTapoGroup(grp.id);
      if (onSetTapoState && res) onSetTapoState(res);
      if (editingGroupId === grp.id) cancelEditGroup();
      onToast(`Removed group "${grp.name}"`);
    } catch (err) {
      onError(err.message || 'Could not remove device group');
    } finally {
      setSavingGroup(false);
    }
  }

  async function handleAddLightRoom(e) {
    e.preventDefault();
    const trimmed = newLightRoom.trim();
    if (!trimmed) return;
    setSavingLightRoom(true);
    try {
      const res = await api.updateTapoRooms({ addRoom: trimmed });
      if (onSetTapoState && res) onSetTapoState(res);
      setNewLightRoom('');
      onToast(`Added room "${trimmed}"`);
    } catch (err) {
      onError(err.message || 'Could not add room');
    } finally {
      setSavingLightRoom(false);
    }
  }

  async function handleRenameLight(device) {
    const nextName = (renameDrafts[device.host] ?? '').trim();
    if (!nextName || nextName === device.alias) return;
    setSavingLightRoom(true);
    try {
      const res = await api.updateTapoRooms({
        host: device.host,
        goveeDeviceId: device.goveeDeviceId || undefined,
        rename: nextName,
      });
      if (onSetTapoState && res) onSetTapoState(res);
      setRenameDrafts((prev) => {
        const next = { ...prev };
        delete next[device.host];
        return next;
      });
      onToast(`Renamed to "${nextName}"`);
    } catch (err) {
      onError(err.message || 'Could not rename device');
    } finally {
      setSavingLightRoom(false);
    }
  }

  function toggleGroupHost(host) {
    setGroupHosts((prev) =>
      prev.includes(host) ? prev.filter((h) => h !== host) : [...prev, host]
    );
  }

  function startEditGroup(grp) {
    setEditingGroupId(grp.id);
    setGroupName(grp.name);
    setGroupHosts(Array.isArray(grp.hosts) ? [...grp.hosts] : []);
  }

  function cancelEditGroup() {
    setEditingGroupId(null);
    setGroupName('');
    setGroupHosts([]);
  }

  async function handleSaveGroup(e) {
    e.preventDefault();
    const trimmed = groupName.trim();
    if (!trimmed) {
      onError('Enter a name for the group');
      return;
    }
    if (groupHosts.length === 0) {
      onError('Select at least one device for the group');
      return;
    }
    setSavingGroup(true);
    try {
      const res = await api.saveTapoGroup({
        ...(editingGroupId ? { id: editingGroupId } : {}),
        name: trimmed,
        hosts: groupHosts,
      });
      if (onSetTapoState && res) onSetTapoState(res);
      onToast(editingGroupId ? `Updated group "${trimmed}"` : `Created group "${trimmed}"`);
      cancelEditGroup();
    } catch (err) {
      onError(err.message || 'Could not save device group');
    } finally {
      setSavingGroup(false);
    }
  }

  async function handleDeleteGroup(grp) {
    setSavingGroup(true);
    try {
      const res = await api.deleteTapoGroup(grp.id);
      if (onSetTapoState && res) onSetTapoState(res);
      if (editingGroupId === grp.id) cancelEditGroup();
      onToast(`Removed group "${grp.name}"`);
    } catch (err) {
      onError(err.message || 'Could not remove device group');
    } finally {
      setSavingGroup(false);
    }
  }

  async function handleSaveGeminiLimit(e) {
    e.preventDefault();
    setSavingGeminiLimit(true);
    try {
      const st = await api.updateGeminiLimits({
        dailyRequestLimit: Math.max(5, Math.min(1000, Number(geminiDailyLimit) || 80)),
      });
      setGeminiStatus(st);
      onToast('Gemini daily budget saved');
    } catch (err) {
      onError(err.message || 'Could not update Gemini limit');
    } finally {
      setSavingGeminiLimit(false);
    }
  }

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

  async function handleLogout() {
    try {
      await api.logout();
      setConfirmLogout(false);
      onLoggedOut();
    } catch (err) {
      onError(err.message || 'Could not sign out');
    }
  }

  async function handleSaveAlbum(e) {
    e.preventDefault();
    const trimmed = albumUrlInput.trim();
    if (
      trimmed &&
      !trimmed.startsWith('https://photos.app.goo.gl/') &&
      !trimmed.startsWith('https://photos.google.com/share/')
    ) {
      onError('Please enter a valid Google Photos shared album link (https://photos.app.goo.gl/...)');
      return;
    }
    setSavingAlbum(true);
    try {
      const res = await api.setPhotosAlbum(trimmed);
      if (onRefreshPhotos) await onRefreshPhotos();
      if (!trimmed) {
        onToast('Google Photos album cleared');
      } else if (res?.lastError) {
        onError(`Album saved, but sync failed: ${res.lastError}`);
      } else {
        onToast(`Synced ${res?.googleCount ?? 0} Google Photos`);
      }
    } catch (err) {
      onError(err.message || 'Could not save Google Photos album');
    } finally {
      setSavingAlbum(false);
    }
  }

  async function handleSyncPhotosNow() {
    setSyncingPhotos(true);
    try {
      const res = await api.syncPhotos();
      if (onRefreshPhotos) await onRefreshPhotos();
      if (res?.lastError) {
        onError(`Photo sync error: ${res.lastError}`);
      } else {
        onToast(`Photos synced (${res?.googleCount ?? 0} Google Photos)`);
      }
    } catch (err) {
      onError(err.message || 'Could not sync Google Photos');
    } finally {
      setSyncingPhotos(false);
    }
  }

  async function handlePhotoFilesSelected(e) {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;

    setUploadingPhotos(true);
    let uploadedCount = 0;
    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        if (!ALLOWED_UPLOAD_TYPES.has(file.type)) {
          onError(`Skipped "${file.name}" — please upload JPEG, PNG, WebP, or GIF`);
          continue;
        }
        if (file.size > MAX_UPLOAD_BYTES) {
          onError(`Skipped "${file.name}" — file must be under 6 MB`);
          continue;
        }
        setUploadProgress(`Uploading ${i + 1} of ${files.length}…`);
        const dataUrl = await readFileAsDataUrl(file);
        await api.uploadPhoto(dataUrl, file.name);
        uploadedCount += 1;
      }
      if (uploadedCount > 0) {
        if (onRefreshPhotos) await onRefreshPhotos();
        onToast(`Uploaded ${uploadedCount} family photo${uploadedCount === 1 ? '' : 's'}`);
      }
    } catch (err) {
      onError(err.message || 'Could not upload photo');
      if (uploadedCount > 0 && onRefreshPhotos) {
        await onRefreshPhotos();
      }
    } finally {
      setUploadingPhotos(false);
      setUploadProgress('');
    }
  }

  async function handleDeleteLocalPhoto() {
    if (!confirmDeletePhoto) return;
    setDeletingPhoto(true);
    try {
      await api.deleteLocalPhoto(confirmDeletePhoto.id);
      setConfirmDeletePhoto(null);
      if (onRefreshPhotos) await onRefreshPhotos();
      onToast('Photo deleted');
    } catch (err) {
      onError(err.message || 'Could not delete photo');
    } finally {
      setDeletingPhoto(false);
    }
  }

  const roomNames = Array.from(
    new Set([
      'Dining Room',
      ...(sonosState?.rooms || []).map((r) => r.name),
      ...(prefs.defaultSonosRoom ? [prefs.defaultSonosRoom] : []),
    ])
  );

  async function handleRevokeKiosks() {
    setRevokingKiosks(true);
    try {
      const res = await api.revokeKiosks();
      setConfirmRevokeKiosks(false);
      if (onRefreshAuthStatus) await onRefreshAuthStatus();
      onToast(
        res?.revoked
          ? `Unpaired ${res.revoked} tablet session${res.revoked === 1 ? '' : 's'}`
          : 'No active paired tablets found'
      );
    } catch (err) {
      onError(err.message || 'Could not unpair tablets');
    } finally {
      setRevokingKiosks(false);
    }
  }

  async function handleRemoteKioskCommand(action, successMessage) {
    setSendingKioskCmd(action);
    try {
      await api.sendKioskCommand(action);
      onToast(successMessage);
    } catch (err) {
      onError(err.message || 'Could not send command to tablet');
    } finally {
      setSendingKioskCmd(null);
    }
  }

  async function handleConnectGoogle() {
    setGoogleBusy(true);
    try {
      const res = await api.getGoogleAuthUrl();
      if (res?.url) {
        window.open(res.url, '_blank', 'noopener,noreferrer');
        setGoogleAwaitingPaste(true);
        onToast('Sign in with Google in the new tab, then paste the redirect URL below if needed');
      }
    } catch (err) {
      onError(err.message || 'Could not start Google Calendar sign-in');
    } finally {
      setGoogleBusy(false);
    }
  }

  async function handleCompleteGoogleAuth(e) {
    e.preventDefault();
    if (!googleCallbackInput.trim()) return;
    setGoogleBusy(true);
    try {
      const st = await api.completeGoogleAuth(googleCallbackInput.trim());
      setGoogleStatus(st);
      setGoogleCallbackInput('');
      setGoogleAwaitingPaste(false);
      onToast('Google Calendar connected & synced!');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not complete Google Calendar sign-in');
    } finally {
      setGoogleBusy(false);
    }
  }

  async function handleSyncGoogle() {
    setGoogleBusy(true);
    try {
      const res = await api.syncGoogleCalendars();
      if (res?.status) setGoogleStatus(res.status);
      if (res?.error) {
        onError(`Google Calendar sync warning: ${res.error}`);
      } else {
        onToast('Google Calendars synced');
      }
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Google Calendar sync failed');
    } finally {
      setGoogleBusy(false);
    }
  }

  async function handleRefreshGoogleList() {
    setGoogleBusy(true);
    try {
      const st = await api.refreshGoogleCalendars();
      setGoogleStatus(st);
      onToast('Loaded Google Calendar list');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not refresh Google Calendars');
    } finally {
      setGoogleBusy(false);
    }
  }

  async function handleUpdateGoogleCalendar(calId, patch) {
    setGoogleBusy(true);
    try {
      const res = await api.updateGoogleCalendar(calId, patch);
      if (res?.status) setGoogleStatus(res.status);
      onToast('Google Calendar updated');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not update Google Calendar');
    } finally {
      setGoogleBusy(false);
    }
  }

  async function handleDisconnectGoogle() {
    setGoogleBusy(true);
    try {
      const st = await api.disconnectGoogle();
      setGoogleStatus(st);
      setConfirmDisconnectGoogle(false);
      setGoogleAwaitingPaste(false);
      onToast('Google Calendar disconnected');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Could not disconnect Google Calendar');
    } finally {
      setGoogleBusy(false);
    }
  }

  const memberMap = new Map((members || []).map((m) => [m.id, m]));

  return (
    <section aria-label="Settings" className="settings-view">
      <div className="view-header settings-top-header">
        <div className="view-title-group">
          <h1 className="view-title">Settings</h1>
        </div>
        {authRole === 'parent' && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {onOpenOnboarding && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={onOpenOnboarding}
              >
                <Sparkles size={16} />
                <span>Setup Guide</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={() => setConfirmLogout(true)}
            >
              <LogOut size={17} />
              <span>Sign Out (Parent)</span>
            </button>
          </div>
        )}
      </div>

      <div className="settings-tabs" role="tablist" aria-label="Settings categories">
        {SETTINGS_CATEGORIES.map((cat) => {
          const Icon = cat.icon;
          const isActive = activeCategory === cat.id;
          return (
            <button
              key={cat.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={isActive ? 'settings-tab is-active' : 'settings-tab'}
              onClick={() => handleSelectCategory(cat.id)}
            >
              <Icon size={16} aria-hidden="true" />
              <span>{cat.label}</span>
            </button>
          );
        })}
      </div>

      <div className="settings-grid">
        {activeCategory === 'integrations' && (
        /* 0. Guided Integrations Setup (Sonos, Spotify, Tapo, Govee, Google, Gemini) */
        <IntegrationsSetupCard
          authRole={authRole}
          onRefreshSonos={onRefreshSonos}
          onRefreshTapo={onRefreshTapo}
          onRefreshBootstrap={onRefresh}
          onToast={onToast}
          onError={onError}
        />
        )}

        {activeCategory === 'devices' && (
          <>
        {/* 1. Connected Devices — Fire Tablets, AMOLED & Admin Sessions */}
        <ConnectedDevicesCard
          authRole={authRole}
          tapoState={tapoState}
          onRefreshTapo={onRefreshTapo}
          onRefreshAuthStatus={onRefreshAuthStatus}
          onRequestLogout={() => setConfirmLogout(true)}
          onToast={onToast}
          onError={onError}
        />

        {/* 1a. Tap-to-Share (NFC Card & iPhone Shortcuts) */}
        <NfcTapSetupCard
          authRole={authRole}
          onOpenQuickDrop={onOpenQuickDrop}
          onToast={onToast}
          onError={onError}
        />

        {/* 1b. Default Overnight Night Mode Schedule (fallback for tablets without custom timing) */}
        <div className="card settings-card">
          <h3>Default Overnight Night Mode</h3>
          <p className="desc">
            Default overnight schedule used by wall tablets unless you set a custom schedule on an individual device above.
          </p>

          <form onSubmit={handleSaveNightMode}>
            <div className="gcal-row night-toggle-row">
              <label className="gcal-toggle">
                <input
                  type="checkbox"
                  checked={Boolean(prefs.nightModeEnabled)}
                  onChange={(e) =>
                    setPrefs({ ...prefs, nightModeEnabled: e.target.checked })
                  }
                />
                <div className="feed-meta">
                  <div className="feed-name">Enable Overnight Sleep Schedule</div>
                  <div className="feed-status">
                    {prefs.nightModeEnabled
                      ? `Tablets darken automatically from ${prefs.nightModeStart} to ${prefs.nightModeEnd}`
                      : 'Tablets stay on normal photo screensaver overnight'}
                  </div>
                </div>
              </label>
            </div>

            {prefs.nightModeEnabled && (
              <>
                <div className="field-row">
                  <div className="field">
                    <label className="field-label" htmlFor="night-start">Bedtime (Sleep)</label>
                    <TimePickerField
                      id="night-start"
                      value={prefs.nightModeStart}
                      onChange={(val) => setPrefs({ ...prefs, nightModeStart: val })}
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="night-end">Morning (Wake)</label>
                    <TimePickerField
                      id="night-end"
                      value={prefs.nightModeEnd}
                      onChange={(val) => setPrefs({ ...prefs, nightModeEnd: val })}
                    />
                  </div>
                </div>

                <div className="field">
                  <div className="field-label">Night Screen Style</div>
                  <div className="btn-row">
                    <button
                      type="button"
                      className={
                        prefs.nightModeStyle === 'dim-clock'
                          ? 'btn btn-primary btn-sm'
                          : 'btn btn-secondary btn-sm'
                      }
                      onClick={() => setPrefs({ ...prefs, nightModeStyle: 'dim-clock' })}
                    >
                      <Moon size={15} />
                      <span>Ultra-Dim Clock</span>
                    </button>
                    <button
                      type="button"
                      className={
                        prefs.nightModeStyle === 'pitch-black'
                          ? 'btn btn-primary btn-sm'
                          : 'btn btn-secondary btn-sm'
                      }
                      onClick={() => setPrefs({ ...prefs, nightModeStyle: 'pitch-black' })}
                    >
                      <span>Pitch Black (Blank)</span>
                    </button>
                  </div>
                </div>
              </>
            )}

            <button type="submit" className="btn btn-primary btn-sm" disabled={savingNightMode}>
              <Save size={16} />
              <span>{savingNightMode ? 'Saving…' : 'Save Night Schedule'}</span>
            </button>
          </form>
        </div>
          </>
        )}

        {activeCategory === 'display' && (
          <>
        {/* 2. Visible Sections (Left Sidebar / Tablet Nav) */}
        <div className="card settings-card">
          <h3>Visible Sections (Sidebar)</h3>
          <p className="desc">
            Choose which sections appear on the left rail of your Fire tablet and in the mobile bar. Your data is kept safely even if hidden.
          </p>

          <div className="gcal-list">
            {HUB_SECTION_OPTIONS.map((sec) => {
              const activeList =
                Array.isArray(settings?.visibleTabs) && settings.visibleTabs.length > 0
                  ? settings.visibleTabs
                  : HUB_SECTION_OPTIONS.map((s) => s.id);
              const enabled = activeList.includes(sec.id);
              const isLastEnabled = enabled && activeList.length <= 1;
              return (
                <div key={sec.id} className="gcal-row">
                  <label className="gcal-toggle">
                    <input
                      type="checkbox"
                      checked={enabled}
                      disabled={savingTabs || isLastEnabled}
                      onChange={() => handleToggleSection(sec.id)}
                    />
                    <div className="feed-meta">
                      <div className="feed-name">{sec.label}</div>
                      <div className="feed-status">{sec.desc}</div>
                    </div>
                  </label>
                </div>
              );
            })}
          </div>
        </div>
          </>
        )}

        {activeCategory === 'lights' && (
          <>
        {(!tapoState?.devices || tapoState.devices.length === 0) && (
          <div className="card settings-card settings-card-wide">
            <h3>Lights &amp; Device Groups</h3>
            <p className="desc" style={{ marginBottom: 0 }}>
              No smart plugs or lights discovered yet. Open the <strong>Lights</strong> tab and tap <strong>Scan New</strong> to discover Tapo, Kasa, or Govee LAN devices on your home Wi-Fi.
            </p>
          </div>
        )}

        {/* 2a. Custom Device Groups */}
        {tapoState?.devices && tapoState.devices.length > 0 && (
          <div className="card settings-card">
            <h3>Device Groups</h3>
            <p className="desc">
              Create custom groups (e.g. Downstairs, Evening Lamps, Outside) to switch multiple plugs together with one tap or via Gemini. A device can belong to multiple groups.
            </p>

            {Array.isArray(tapoState.groups) && tapoState.groups.length > 0 && (
              <div className="gcal-list group-saved-list">
                {tapoState.groups.map((grp) => {
                  const devNames = (grp.hosts || [])
                    .map((h) => tapoState.devices.find((d) => d.host === h)?.alias || h)
                    .join(', ');
                  return (
                    <div key={grp.id} className="gcal-row">
                      <div className="feed-meta">
                        <div className="feed-name">
                          {grp.name} ({grp.hosts.length})
                        </div>
                        <div className="feed-status truncate">{devNames}</div>
                      </div>
                      <div className="btn-row">
                        <button
                          type="button"
                          className="btn btn-subtle btn-sm"
                          disabled={savingGroup}
                          onClick={() => startEditGroup(grp)}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="btn btn-subtle btn-icon"
                          disabled={savingGroup}
                          aria-label={`Delete ${grp.name}`}
                          onClick={() => handleDeleteGroup(grp)}
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <form onSubmit={handleSaveGroup} className="group-editor-form">
              <div className="field">
                <label className="field-label" htmlFor="new-group-name">
                  {editingGroupId ? 'Edit Group Name' : 'New Group Name'}
                </label>
                <input
                  id="new-group-name"
                  type="text"
                  className="input"
                  value={groupName}
                  onChange={(e) => setGroupName(e.target.value)}
                  placeholder="e.g. Downstairs, Evening Lamps, Outside…"
                  maxLength={40}
                />
              </div>

              <div className="field">
                <div className="field-label">
                  Select Devices ({groupHosts.length} chosen)
                </div>
                <div className="group-device-picker">
                  {tapoState.devices.map((dev) => {
                    const selected = groupHosts.includes(dev.host);
                    return (
                      <button
                        key={dev.host}
                        type="button"
                        className={selected ? 'group-device-chip is-selected' : 'group-device-chip'}
                        aria-pressed={selected}
                        onClick={() => toggleGroupHost(dev.host)}
                      >
                        {selected && <Check size={14} />}
                        <span>{dev.alias || dev.host}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="btn-row">
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={savingGroup || !groupName.trim() || groupHosts.length === 0}
                >
                  <Save size={16} />
                  <span>
                    {savingGroup
                      ? 'Saving…'
                      : editingGroupId
                        ? 'Update Group'
                        : 'Create Group'}
                  </span>
                </button>
                {editingGroupId && (
                  <button
                    type="button"
                    className="btn btn-subtle btn-sm"
                    onClick={cancelEditGroup}
                  >
                    Cancel
                  </button>
                )}
              </div>
            </form>
          </div>
        )}

        {/* 2b. Lights & Rooms */}
        {tapoState?.devices && tapoState.devices.length > 0 && (
          <div className="card settings-card">
            <h3>Lights &amp; Rooms</h3>
            <p className="desc">
              Group your Tapo, Kasa &amp; Govee LAN lights by room (and rename Govee lights if you add more). Enable LAN Control in the Govee Home app, then tap Scan New on the Lights tab.
            </p>

            <form onSubmit={handleAddLightRoom} className="list-add-form">
              <input
                type="text"
                className="input"
                value={newLightRoom}
                onChange={(e) => setNewLightRoom(e.target.value)}
                placeholder="Add custom room (e.g. Hallway, Playroom…)"
                maxLength={40}
              />
              <button
                type="submit"
                className="btn btn-secondary"
                disabled={savingLightRoom || !newLightRoom.trim()}
              >
                Add Room
              </button>
            </form>

            <div className="gcal-list">
              {tapoState.devices.map((dev) => {
                const roomList = Array.isArray(tapoState.rooms) && tapoState.rooms.length > 0
                  ? tapoState.rooms
                  : ['Living Room', 'Dining Room', 'Garden & Porch', "Kids' Rooms", 'Office', 'Kitchen', 'Bedroom', 'Other'];
                const isGovee = dev.provider === 'govee';
                const draftName = renameDrafts[dev.host];
                return (
                  <div key={dev.host} className="gcal-row">
                    <div className="feed-meta">
                      {isGovee ? (
                        <div className="btn-row">
                          <input
                            type="text"
                            className="input input-sm"
                            aria-label={`Rename ${dev.alias || dev.host}`}
                            value={draftName !== undefined ? draftName : dev.alias || ''}
                            onChange={(e) =>
                              setRenameDrafts((prev) => ({ ...prev, [dev.host]: e.target.value }))
                            }
                            maxLength={60}
                          />
                          {draftName !== undefined && draftName.trim() && draftName.trim() !== dev.alias && (
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={savingLightRoom}
                              onClick={() => handleRenameLight(dev)}
                            >
                              Save
                            </button>
                          )}
                        </div>
                      ) : (
                        <div className="feed-name truncate">{dev.alias || dev.host}</div>
                      )}
                      <div className="feed-status">{dev.model}</div>
                    </div>
                    <select
                      className="select gcal-member-select"
                      aria-label={`Room for ${dev.alias || dev.host}`}
                      value={dev.room || 'Other'}
                      disabled={savingLightRoom}
                      onChange={(e) => handleAssignLightRoom(dev, e.target.value)}
                    >
                      {roomList.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  </div>
                );
              })}
            </div>
          </div>
        )}
          </>
        )}

        {activeCategory === 'ai' && (
        /* 2c. Gemini Assistant Usage & Spend Guardrails */
        <div className="card settings-card settings-card-wide">
          <div className="tablet-card-head">
            <h3>Gemini Assistant &amp; Spend Cap</h3>
            <span
              className={
                geminiStatus?.configured
                  ? 'tablet-status-pill is-paired'
                  : 'tablet-status-pill'
              }
            >
              {geminiStatus?.configured ? 'Ready' : 'Needs GEMINI_API_KEY'}
            </span>
          </div>
          <p className="desc">
            Uses <code>gemini-3.5-flash-lite</code> by default (ultra-low cost) with optional <code>gemini-4-hydrogen</code> for complex planning.
          </p>

          {geminiStatus?.usage && (
            <div className="gemini-stats-grid">
              <div className="gemini-stat-box">
                <div className="field-label">Today</div>
                <div className="gemini-stat-val">
                  {geminiStatus.usage.today.requests} / {geminiStatus.limits?.dailyRequestLimit ?? 80} reqs
                </div>
                <div className="feed-status">
                  {geminiStatus.usage.today.totalTokens.toLocaleString()} tokens · ~${geminiStatus.usage.today.estUsd.toFixed(4)}
                </div>
              </div>
              <div className="gemini-stat-box">
                <div className="field-label">This Month</div>
                <div className="gemini-stat-val">
                  {geminiStatus.usage.month.requests} reqs
                </div>
                <div className="feed-status">
                  {geminiStatus.usage.month.totalTokens.toLocaleString()} tokens · ~${geminiStatus.usage.month.estUsd.toFixed(4)}
                </div>
              </div>
            </div>
          )}

          <form onSubmit={handleSaveGeminiLimit} className="list-add-form">
            <input
              type="number"
              className="input"
              min={5}
              max={1000}
              value={geminiDailyLimit}
              onChange={(e) => setGeminiDailyLimit(e.target.value)}
              aria-label="Daily Gemini request cap"
            />
            <button type="submit" className="btn btn-secondary" disabled={savingGeminiLimit}>
              <Save size={16} />
              <span>{savingGeminiLimit ? 'Saving…' : 'Set Daily Cap'}</span>
            </button>
          </form>
        </div>
        )}

        {activeCategory === 'family' && (
          <>
        {/* 3. Family Members */}
        <div className="card settings-card">
          <h3>Family Members</h3>
          <p className="desc">Customise display names and calendar colours for everyone.</p>

          {(members || []).map((member) => {
            const draft = memberDrafts[member.id] || {
              name: member.name,
              color: member.color,
              email: member.email || '',
            };
            const changed =
              draft.name !== member.name ||
              draft.color !== member.color ||
              (draft.email || '') !== (member.email || '');
            return (
              <div key={member.id} className="member-edit-row">
                <div className="sonos-pill-text">
                  <div className="field-row">
                    <div className="field">
                      <input
                        type="text"
                        className="input"
                        aria-label={`Name for ${member.name}`}
                        value={draft.name}
                        maxLength={32}
                        onChange={(e) =>
                          setMemberDrafts((prev) => ({
                            ...prev,
                            [member.id]: { ...draft, name: e.target.value },
                          }))
                        }
                      />
                    </div>
                    <div className="field">
                      <input
                        type="email"
                        className="input"
                        aria-label={`Email for ${member.name}`}
                        placeholder="Email for calendar invites (optional)"
                        value={draft.email || ''}
                        maxLength={120}
                        onChange={(e) =>
                          setMemberDrafts((prev) => ({
                            ...prev,
                            [member.id]: { ...draft, email: e.target.value },
                          }))
                        }
                      />
                    </div>
                  </div>
                  <div className="swatch-picker">
                    {COLOR_PALETTE.slice(0, 8).map((c) => {
                      const active = (draft.color || '').toUpperCase() === c.hex.toUpperCase();
                      return (
                        <button
                          key={c.hex}
                          type="button"
                          className={
                            active
                              ? `swatch-btn swatch-${c.key} active`
                              : `swatch-btn swatch-${c.key}`
                          }
                          aria-label={`${member.name} colour ${c.label}`}
                          onClick={() =>
                            setMemberDrafts((prev) => ({
                              ...prev,
                              [member.id]: { ...draft, color: c.hex },
                            }))
                          }
                        >
                          {active && <Check size={14} strokeWidth={3} />}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <button
                  type="button"
                  className={changed ? 'btn btn-primary btn-sm' : 'btn btn-subtle btn-sm'}
                  disabled={!changed || savingMemberId === member.id}
                  onClick={() => handleSaveMember(member.id)}
                >
                  <Save size={16} />
                  <span>{savingMemberId === member.id ? '…' : 'Save'}</span>
                </button>
              </div>
            );
          })}
        </div>

        {/* 3. Google Calendar (Two-Way Sync & Invites) */}
        <div className="card settings-card">
          <div className="tablet-card-head">
            <h3>Google Calendar (Two-Way &amp; Invites)</h3>
            {googleStatus && (
              <span
                className={
                  googleStatus.connected
                    ? 'tablet-status-pill is-paired'
                    : 'tablet-status-pill'
                }
              >
                {googleStatus.connected
                  ? `Connected${googleStatus.email ? ` · ${googleStatus.email}` : ''}`
                  : googleStatus.configured
                    ? 'Ready to connect'
                    : 'Needs .env credentials'}
              </span>
            )}
          </div>
          <p className="desc">
            Two-way sync every 10 minutes. Add events &amp; send real Google Calendar invites from your phone or the wall tablet.
          </p>

          {!googleStatus?.configured ? (
            <div className="feed-row">
              <span className="secondary">
                Add <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> to <code>.env</code> on the Raspberry Pi and restart the service to enable Google sign-in.
              </span>
            </div>
          ) : googleStatus.connected ? (
            <>
              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={googleBusy}
                  onClick={handleSyncGoogle}
                >
                  <RefreshCw size={16} />
                  <span>{googleBusy ? 'Syncing…' : 'Sync Now'}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-subtle btn-sm"
                  disabled={googleBusy}
                  onClick={handleRefreshGoogleList}
                >
                  <CalendarPlus size={16} />
                  <span>Refresh List</span>
                </button>
                <button
                  type="button"
                  className="btn btn-subtle btn-sm"
                  disabled={googleBusy}
                  onClick={() => setConfirmDisconnectGoogle(true)}
                >
                  <Unlink size={16} />
                  <span>Disconnect</span>
                </button>
              </div>

              {googleStatus.lastSyncedAt && (
                <p className="feed-status">
                  Last synced {new Date(googleStatus.lastSyncedAt).toLocaleString()} (auto every 10 min)
                </p>
              )}

              <div className="gcal-list">
                {(googleStatus.calendars || []).map((cal) => (
                  <div key={cal.id} className="gcal-row">
                    <label className="gcal-toggle">
                      <input
                        type="checkbox"
                        checked={Boolean(cal.enabled)}
                        disabled={googleBusy}
                        onChange={(e) =>
                          handleUpdateGoogleCalendar(cal.id, { enabled: e.target.checked })
                        }
                      />
                      <div className="feed-meta">
                        <div className="feed-name truncate">
                          {cal.summary}
                          {cal.isPrimary ? ' (Primary)' : ''}
                        </div>
                        <div className="feed-status">
                          <span className="gcal-role-badge">
                            {cal.canWrite ? 'Two-way' : 'Read-only'}
                          </span>
                          {cal.lastError ? ` · Error: ${cal.lastError}` : ''}
                        </div>
                      </div>
                    </label>
                    <select
                      className="select gcal-member-select"
                      aria-label={`Assign ${cal.summary} to family member`}
                      value={cal.memberId || ''}
                      disabled={googleBusy}
                      onChange={(e) =>
                        handleUpdateGoogleCalendar(cal.id, {
                          memberId: e.target.value ? Number(e.target.value) : null,
                        })
                      }
                    >
                      <option value="">Unassigned</option>
                      {(members || []).map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <>
              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={googleBusy}
                  onClick={handleConnectGoogle}
                >
                  <ExternalLink size={17} />
                  <span>{googleBusy ? 'Opening…' : '1. Connect Google Calendar'}</span>
                </button>
              </div>

              <form onSubmit={handleCompleteGoogleAuth} className="gcal-complete-box">
                <label className="field-label" htmlFor="gcal-callback-url">
                  2. After approving in Google, your browser will show a &ldquo;can&rsquo;t connect to localhost&rdquo; page — copy that full address bar URL and paste it here:
                </label>
                <div className="list-add-form">
                  <input
                    id="gcal-callback-url"
                    type="url"
                    className="input"
                    value={googleCallbackInput}
                    onChange={(e) => setGoogleCallbackInput(e.target.value)}
                    placeholder="http://localhost:3456/api/google/callback?state=...&code=..."
                    required
                  />
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={googleBusy || !googleCallbackInput.trim()}
                  >
                    {googleBusy ? 'Connecting…' : 'Complete'}
                  </button>
                </div>
              </form>
            </>
          )}
        </div>

        {/* 4. Calendar iCal Feeds */}
        <div className="card settings-card">
          <div className="view-header">
            <div>
              <h3>Calendar Feeds (Google / Apple iCal)</h3>
              <p className="desc">
                Paste private HTTPS <code>.ics</code> calendar URLs to sync automatically.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={syncingFeeds}
              onClick={handleSyncFeeds}
            >
              <RefreshCw size={16} />
              <span>{syncingFeeds ? 'Syncing…' : 'Sync Now'}</span>
            </button>
          </div>

          {(feeds || []).map((feed) => {
            const owner = memberMap.get(feed.memberId);
            return (
              <div key={feed.id} className="feed-row">
                <div className="feed-meta">
                  <div className="feed-name truncate">
                    {feed.name} {owner ? `(${owner.name})` : ''}
                  </div>
                  <div className={feed.lastError ? 'feed-status err' : 'feed-status'}>
                    {feed.lastError
                      ? `Sync error: ${feed.lastError}`
                      : feed.lastSyncedAt
                        ? `Last synced ${new Date(feed.lastSyncedAt).toLocaleString()}`
                        : 'Not synced yet'}
                  </div>
                </div>
                <button
                  type="button"
                  className="chore-del-btn"
                  aria-label={`Remove ${feed.name}`}
                  onClick={() => setConfirmDeleteFeed(feed)}
                >
                  <Trash2 size={17} />
                </button>
              </div>
            );
          })}

          <form onSubmit={handleAddFeed}>
            <div className="field-row">
              <div className="field">
                <label className="field-label" htmlFor="feed-name">Calendar Name</label>
                <input
                  id="feed-name"
                  type="text"
                  className="input"
                  value={feedForm.name}
                  onChange={(e) => setFeedForm({ ...feedForm, name: e.target.value })}
                  placeholder="Family Google Calendar"
                  required
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="feed-member">Assign To</label>
                <select
                  id="feed-member"
                  className="select"
                  value={feedForm.memberId}
                  onChange={(e) => setFeedForm({ ...feedForm, memberId: e.target.value })}
                >
                  {(members || []).map((m) => (
                    <option key={m.id} value={m.id}>{m.name}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="feed-url">Secret HTTPS iCal (.ics) URL</label>
              <input
                id="feed-url"
                type="url"
                className="input"
                value={feedForm.url}
                onChange={(e) => setFeedForm({ ...feedForm, url: e.target.value })}
                placeholder="https://calendar.google.com/calendar/ical/.../basic.ics"
                required
              />
            </div>

            <button type="submit" className="btn btn-primary btn-sm" disabled={addingFeed}>
              <CalendarPlus size={17} />
              <span>{addingFeed ? 'Adding…' : 'Add Calendar Feed'}</span>
            </button>
          </form>
        </div>
          </>
        )}

        {activeCategory === 'display' && (
          <>
        {/* 4. Hub Preferences (Sonos Spotlight, Weather, Screensaver) */}
        <div className="card settings-card">
          <h3>Hub, Sonos &amp; Weather Preferences</h3>
          <p className="desc">
            Choose the default Sonos room shown in the header, weather coordinates, and ambient screensaver timeout.
          </p>

          <form onSubmit={handleSavePrefs}>
            <div className="field">
              <label className="field-label" htmlFor="pref-sonos">
                Default Spotlight Sonos Room
              </label>
              <select
                id="pref-sonos"
                className="select"
                value={prefs.defaultSonosRoom}
                onChange={(e) => setPrefs({ ...prefs, defaultSonosRoom: e.target.value })}
              >
                {roomNames.map((name) => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="pref-wlabel">Weather Location Label</label>
              <input
                id="pref-wlabel"
                type="text"
                className="input"
                value={prefs.weatherLabel}
                onChange={(e) => setPrefs({ ...prefs, weatherLabel: e.target.value })}
                placeholder="London, UK"
              />
            </div>

            <div className="field-row">
              <div className="field">
                <label className="field-label" htmlFor="pref-lat">Latitude</label>
                <input
                  id="pref-lat"
                  type="number"
                  step="any"
                  className="input"
                  value={prefs.weatherLat}
                  onChange={(e) => setPrefs({ ...prefs, weatherLat: e.target.value })}
                  placeholder="51.5072"
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="pref-lon">Longitude</label>
                <input
                  id="pref-lon"
                  type="number"
                  step="any"
                  className="input"
                  value={prefs.weatherLon}
                  onChange={(e) => setPrefs({ ...prefs, weatherLon: e.target.value })}
                  placeholder="-0.1276"
                />
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <label className="field-label" htmlFor="pref-unit">Temperature Unit</label>
                <select
                  id="pref-unit"
                  className="select"
                  value={prefs.tempUnit}
                  onChange={(e) => setPrefs({ ...prefs, tempUnit: e.target.value })}
                >
                  <option value="C">Celsius (°C)</option>
                  <option value="F">Fahrenheit (°F)</option>
                </select>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="pref-clock">Clock Format</label>
                <select
                  id="pref-clock"
                  className="select"
                  value={prefs.timeFormat}
                  onChange={(e) => setPrefs({ ...prefs, timeFormat: e.target.value })}
                >
                  <option value="12h">12-hour (2:30 PM)</option>
                  <option value="24h">24-hour (14:30)</option>
                </select>
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <label className="field-label" htmlFor="pref-ss">Ambient Screensaver Timeout</label>
                <select
                  id="pref-ss"
                  className="select"
                  value={prefs.screensaverMinutes}
                  onChange={(e) =>
                    setPrefs({ ...prefs, screensaverMinutes: Number(e.target.value) })
                  }
                >
                  {SCREENSAVER_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="pref-ss-style">Screensaver Style</label>
                <select
                  id="pref-ss-style"
                  className="select"
                  value={prefs.screensaverStyle}
                  onChange={(e) =>
                    setPrefs({ ...prefs, screensaverStyle: e.target.value })
                  }
                >
                  <option value="ambient">Ambient Home Dashboard (Clock, Weather &amp; Lights)</option>
                  <option value="photos">Google Photos Slideshow</option>
                </select>
              </div>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="pref-amb-theme">
                Ambient Dashboard Palette
              </label>
              <select
                id="pref-amb-theme"
                className="select"
                value={prefs.ambientTheme}
                onChange={(e) => setPrefs({ ...prefs, ambientTheme: e.target.value })}
              >
                <option value="stone">Warm Stone &amp; Alabaster (Light Neutral)</option>
                <option value="slate">Deep Slate &amp; Twilight (Dark Glass)</option>
                <option value="sage">Soft Sage &amp; Mist (Muted Botanical)</option>
              </select>
            </div>

            <button type="submit" className="btn btn-primary" disabled={savingPrefs}>
              <Save size={18} />
              <span>{savingPrefs ? 'Saving…' : 'Save Preferences'}</span>
            </button>
          </form>
        </div>

        {/* 5. Screensaver & Google Photos */}
        <div className="card settings-card">
          <h3>Screensaver &amp; Google Photos</h3>
          <p className="desc">
            Show family memories on the ambient screensaver from a Google Photos shared album or uploaded photos.
          </p>

          <div className="feed-row photos-status-row">
            <div className="feed-meta">
              <div className="feed-name photos-count-line">
                <Image size={16} />
                <span>
                  {photosState?.googleCount ?? 0} Google Photos · {photosState?.localCount ?? 0}{' '}
                  Uploaded
                </span>
              </div>
              <div className={photosState?.lastError ? 'feed-status err' : 'feed-status'}>
                {photosState?.lastError
                  ? `Sync error: ${photosState.lastError}`
                  : photosState?.lastSyncedAt
                    ? `Last synced ${new Date(photosState.lastSyncedAt).toLocaleString()}`
                    : 'Add a shared album link or upload family photos below'}
              </div>
            </div>
          </div>

          <form onSubmit={handleSaveAlbum}>
            <div className="field">
              <label className="field-label" htmlFor="photos-album-url">
                Google Photos Shared Album Link
              </label>
              <input
                id="photos-album-url"
                type="url"
                className="input"
                value={albumUrlInput}
                onChange={(e) => setAlbumUrlInput(e.target.value)}
                placeholder="https://photos.app.goo.gl/..."
              />
            </div>

            <div className="photos-actions-row">
              <button
                type="submit"
                className="btn btn-primary"
                disabled={savingAlbum}
              >
                <Save size={17} />
                <span>{savingAlbum ? 'Saving…' : 'Save & Sync'}</span>
              </button>

              <button
                type="button"
                className="btn btn-secondary"
                disabled={syncingPhotos || !photosState?.albumUrl}
                onClick={handleSyncPhotosNow}
              >
                <RefreshCw size={17} />
                <span>{syncingPhotos ? 'Syncing…' : 'Sync Now'}</span>
              </button>
            </div>
          </form>

          <div className="photos-upload-section">
            <div className="photos-upload-header">
              <div>
                <div className="field-label">Uploaded Family Photos</div>
                <div className="feed-status">JPEG, PNG, WebP, or GIF (up to 6 MB each)</div>
              </div>

              <input
                ref={photoFileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,image/gif"
                multiple
                className="sr-only"
                aria-label="Choose family photos to upload"
                onChange={handlePhotoFilesSelected}
              />

              <button
                type="button"
                className="btn btn-secondary"
                disabled={uploadingPhotos}
                onClick={() => photoFileInputRef.current?.click()}
              >
                <Upload size={17} />
                <span>{uploadingPhotos ? uploadProgress || 'Uploading…' : 'Upload Family Photos'}</span>
              </button>
            </div>

            {(() => {
              const localPhotos = (photosState?.photos || []).filter(
                (p) => p && p.source === 'local' && isSafePhotoUrl(p.url)
              );
              if (localPhotos.length === 0) return null;
              return (
                <div className="photo-thumb-grid">
                  {localPhotos.map((photo) => (
                    <div key={photo.id} className="photo-thumb-card">
                      <img src={photo.url} alt="" loading="lazy" />
                      <button
                        type="button"
                        className="photo-thumb-del"
                        aria-label="Delete uploaded photo"
                        onClick={() => setConfirmDeletePhoto(photo)}
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>
        </div>
          </>
        )}
      </div>

      <ConfirmModal
        open={Boolean(confirmDeleteFeed)}
        title="Remove Calendar Feed"
        message={`Remove "${confirmDeleteFeed?.name || ''}" and its synced events?`}
        confirmLabel="Remove Feed"
        onConfirm={handleDeleteFeed}
        onCancel={() => setConfirmDeleteFeed(null)}
      />

      <ConfirmModal
        open={Boolean(confirmDeletePhoto)}
        title="Delete Uploaded Photo"
        message="Remove this photo from the ambient screensaver?"
        confirmLabel="Delete Photo"
        busy={deletingPhoto}
        onConfirm={handleDeleteLocalPhoto}
        onCancel={() => setConfirmDeletePhoto(null)}
      />

      <ConfirmModal
        open={confirmLogout}
        title={authRole === 'kiosk' ? 'Unpair This Tablet' : 'Sign Out'}
        message={
          authRole === 'kiosk'
            ? 'Force-unpair this Fire tablet? You will need a new 6-character code from a Parent device to pair it again.'
            : 'Sign out of Family Hub on this device?'
        }
        confirmLabel={authRole === 'kiosk' ? 'Unpair Tablet' : 'Sign Out'}
        onConfirm={handleLogout}
        onCancel={() => setConfirmLogout(false)}
      />

      <ConfirmModal
        open={confirmDisconnectGoogle}
        title="Disconnect Google Calendar"
        message="Stop syncing Google Calendars and remove synced Google events from the hub? Your events in Google Calendar itself will not be touched."
        confirmLabel="Disconnect"
        busy={googleBusy}
        onConfirm={handleDisconnectGoogle}
        onCancel={() => setConfirmDisconnectGoogle(false)}
      />

      <ConfirmModal
        open={confirmRevokeKiosks}
        title="Force Unpair All Tablets"
        message="Sign out all paired wall tablets? They will require a new 6-character pairing code."
        confirmLabel="Unpair All Tablets"
        busy={revokingKiosks}
        onConfirm={handleRevokeKiosks}
        onCancel={() => setConfirmRevokeKiosks(false)}
      />
    </section>
  );
}
