/**
 * Centralized API client for Family Hub.
 * Security rules:
 * - Uses credentials: 'same-origin' (HttpOnly session cookie).
 * - NEVER stores auth tokens in localStorage or sessionStorage.
 * - Keeps CSRF token strictly in module memory and sends X-CSRF-Token on all mutations.
 */

let csrfToken = '';

export function setCsrfToken(token) {
  if (typeof token === 'string' && token.length > 0) {
    csrfToken = token;
  }
}

export function clearCsrfToken() {
  csrfToken = '';
}

export class ApiError extends Error {
  constructor(message, status, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

async function request(method, url, body = undefined, { retryCsrf = true, signal } = {}) {
  const headers = {
    Accept: 'application/json',
  };

  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  if (method !== 'GET' && method !== 'HEAD' && csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }

  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }

  if (data && typeof data.csrfToken === 'string') {
    setCsrfToken(data.csrfToken);
  }

  if (!res.ok) {
    // If CSRF token became stale, refresh /api/auth/status once and retry mutation
    if (res.status === 403 && retryCsrf && method !== 'GET') {
      try {
        const statusRes = await fetch('/api/auth/status', {
          method: 'GET',
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
        });
        if (statusRes.ok) {
          const statusData = await statusRes.json();
          if (statusData?.csrfToken && statusData.csrfToken !== csrfToken) {
            setCsrfToken(statusData.csrfToken);
            return request(method, url, body, { retryCsrf: false });
          }
        }
      } catch {
        // Fall through to throwing original error
      }
    }

    const msg =
      (data && (data.error || data.message)) ||
      (res.status === 401
        ? 'Please sign in again.'
        : res.status === 429
          ? 'Too many requests — please wait a moment.'
          : 'Something went wrong. Please try again.');
    throw new ApiError(msg, res.status, data);
  }

  return data;
}

export const api = {
  // Auth
  getAuthStatus: (screenState) =>
    request(
      'GET',
      screenState
        ? `/api/auth/status?state=${encodeURIComponent(screenState)}`
        : '/api/auth/status'
    ),
  setupPassword: (password) => request('POST', '/api/auth/setup', { password }),
  login: (password) => request('POST', '/api/auth/login', { password }),
  generateKioskCode: () => request('POST', '/api/auth/kiosk-code', {}),
  pairKiosk: (code) => request('POST', '/api/auth/pair', { code }),
  logout: () => request('POST', '/api/auth/logout', {}),
  revokeKiosks: () => request('POST', '/api/auth/revoke-kiosks', {}),
  sendKioskCommand: (action) => request('POST', '/api/auth/kiosk-command', { action }),

  // Connected Devices Admin (Fire tablets, Phones, AMOLED)
  getDevices: () => request('GET', '/api/devices'),
  updateDevice: (id, payload) =>
    request('PATCH', `/api/devices/${encodeURIComponent(id)}`, payload),
  deviceAction: (id, action) =>
    request('POST', `/api/devices/${encodeURIComponent(id)}/action`, { action }),
  deviceBulkAction: (action) => request('POST', '/api/devices/action-all', { action }),

  // Family Bootstrap & Members
  getBootstrap: () => request('GET', '/api/family/bootstrap'),
  updateMember: (id, payload) => request('PATCH', `/api/family/members/${encodeURIComponent(id)}`, payload),

  // Events
  createEvent: (payload) => request('POST', '/api/family/events', payload),
  updateEvent: (id, payload) => request('PATCH', `/api/family/events/${encodeURIComponent(id)}`, payload),
  deleteEvent: (id) => request('DELETE', `/api/family/events/${encodeURIComponent(id)}`),

  // Calendar Feeds
  createFeed: (payload) => request('POST', '/api/family/feeds', payload),
  deleteFeed: (id) => request('DELETE', `/api/family/feeds/${encodeURIComponent(id)}`),
  syncFeeds: () => request('POST', '/api/family/feeds/sync', {}),

  // Chores & Rewards
  createChore: (payload) => request('POST', '/api/family/chores', payload),
  deleteChore: (id) => request('DELETE', `/api/family/chores/${encodeURIComponent(id)}`),
  toggleChore: (id, date) =>
    request('POST', `/api/family/chores/${encodeURIComponent(id)}/toggle`, date ? { date } : {}),
  createReward: (payload) => request('POST', '/api/family/rewards', payload),
  deleteReward: (id) => request('DELETE', `/api/family/rewards/${encodeURIComponent(id)}`),
  redeemReward: (id, memberId) =>
    request('POST', `/api/family/rewards/${encodeURIComponent(id)}/redeem`, { memberId }),

  // Meals & Lists
  saveMeal: (payload) => request('POST', '/api/family/meals', payload),
  sendMealToGrocery: (dayOfWeek) =>
    request('POST', `/api/family/meals/${encodeURIComponent(dayOfWeek)}/to-grocery`, {}),
  createListItem: (payload) => request('POST', '/api/family/lists', payload),
  toggleListItem: (id) => request('POST', `/api/family/lists/${encodeURIComponent(id)}/toggle`, {}),
  deleteListItem: (id) => request('DELETE', `/api/family/lists/${encodeURIComponent(id)}`),
  clearCompletedListItems: (listType) =>
    request('POST', '/api/family/lists/clear-completed', { listType }),

  // Notes & Settings
  createNote: (payload) => request('POST', '/api/family/notes', payload),
  deleteNote: (id) => request('DELETE', `/api/family/notes/${encodeURIComponent(id)}`),
  updateSettings: (payload) => request('PATCH', '/api/family/settings', payload),

  // Weather
  getWeather: () => request('GET', '/api/weather'),

  // Sonos
  getSonosState: () => request('GET', '/api/sonos/state'),
  refreshSonos: () => request('POST', '/api/sonos/refresh', {}),
  setDefaultSonosRoom: (roomName) => request('POST', '/api/sonos/default-room', { roomName }),
  sonosTransport: (roomId, action) =>
    request('POST', `/api/sonos/rooms/${encodeURIComponent(roomId)}/transport`, { action }),
  sonosSeek: (roomId, positionSeconds) =>
    request('POST', `/api/sonos/rooms/${encodeURIComponent(roomId)}/seek`, { positionSeconds }),
  sonosPlayMode: (roomId, payload) =>
    request('POST', `/api/sonos/rooms/${encodeURIComponent(roomId)}/play-mode`, payload),
  getSonosQueue: (roomId) =>
    request('GET', `/api/sonos/rooms/${encodeURIComponent(roomId)}/queue`),
  sonosPlayQueueTrack: (roomId, trackNumber) =>
    request('POST', `/api/sonos/rooms/${encodeURIComponent(roomId)}/queue/play`, { trackNumber }),
  sonosVolume: (roomId, payload) =>
    request('POST', `/api/sonos/rooms/${encodeURIComponent(roomId)}/volume`, payload),
  sonosMute: (roomId, muted) =>
    request('POST', `/api/sonos/rooms/${encodeURIComponent(roomId)}/mute`, { muted }),
  sonosFavorite: (roomId, favoriteId) =>
    request('POST', `/api/sonos/rooms/${encodeURIComponent(roomId)}/favorite`, { favoriteId }),
  sonosRemoveFavorite: (favoriteId) =>
    request('POST', '/api/sonos/favorites/remove', { favoriteId }),
  sonosGroup: (roomId, action, targetRoomId) =>
    request('POST', `/api/sonos/rooms/${encodeURIComponent(roomId)}/group`, {
      action,
      ...(targetRoomId ? { targetRoomId } : {}),
    }),

  // Tapo / Kasa Smart Home
  getTapoDevices: () => request('GET', '/api/tapo/devices'),
  refreshTapoStatus: () => request('POST', '/api/tapo/refresh', {}),
  discoverTapo: () => request('POST', '/api/tapo/discover', {}),
  tapoToggle: (host) =>
    request('POST', `/api/tapo/devices/${encodeURIComponent(host)}/toggle`, {}),
  tapoOn: (host) =>
    request('POST', `/api/tapo/devices/${encodeURIComponent(host)}/on`, {}),
  tapoOff: (host) =>
    request('POST', `/api/tapo/devices/${encodeURIComponent(host)}/off`, {}),
  tapoLight: (host, payload) =>
    request('POST', `/api/tapo/devices/${encodeURIComponent(host)}/light`, payload),
  tapoAllOff: (hosts) =>
    request('POST', '/api/tapo/all-off', Array.isArray(hosts) ? { hosts } : {}),
  tapoRoomPower: (hosts, on) =>
    request('POST', '/api/tapo/room-power', { hosts, on: Boolean(on) }),
  updateTapoRooms: (payload) =>
    request('PATCH', '/api/tapo/rooms', payload),
  saveTapoGroup: (payload) =>
    request('POST', '/api/tapo/groups', payload),
  deleteTapoGroup: (id) =>
    request('DELETE', `/api/tapo/groups/${encodeURIComponent(id)}`),

  // Spotify -> Sonos
  getSpotifyStatus: () => request('GET', '/api/spotify/status'),
  getSpotifyLibrary: (forceRefresh = false) =>
    request('GET', `/api/spotify/library${forceRefresh ? '?refresh=1' : ''}`),
  getSpotifyAuthUrl: () => request('GET', '/api/spotify/auth-url'),
  completeSpotifyAuth: (callbackUrl) =>
    request('POST', '/api/spotify/complete', { callbackUrl }),
  searchSpotify: (q, limit = 10, opts = {}) =>
    request(
      'GET',
      `/api/spotify/search?q=${encodeURIComponent(q)}&limit=${encodeURIComponent(limit)}`,
      undefined,
      { signal: opts.signal }
    ),
  playSpotifyOnSonos: (roomId, uri, title, artist) =>
    request('POST', '/api/spotify/play-on-sonos', { roomId, uri, title, artist }),

  // Photos & Ambient Screensaver
  getPhotos: () => request('GET', '/api/photos/list'),
  setPhotosAlbum: (albumUrl) => request('POST', '/api/photos/album', { albumUrl }),
  syncPhotos: () => request('POST', '/api/photos/sync', {}),
  uploadPhoto: (dataUrl, filename) =>
    request('POST', '/api/photos/upload', { dataUrl, filename }),
  deleteLocalPhoto: (id) =>
    request('DELETE', `/api/photos/local/${encodeURIComponent(id)}`),

  // Jukebox CD Shelf
  getJukeboxItems: () => request('GET', '/api/jukebox'),
  addJukeboxItem: (payload) => request('POST', '/api/jukebox', payload),
  updateJukeboxItem: (id, payload) =>
    request('PATCH', `/api/jukebox/${encodeURIComponent(id)}`, payload),
  reorderJukeboxItems: (orderedIds) =>
    request('POST', '/api/jukebox/reorder', { orderedIds }),
  deleteJukeboxItem: (id) => request('DELETE', `/api/jukebox/${encodeURIComponent(id)}`),
  playJukeboxItem: (id, roomId) =>
    request('POST', `/api/jukebox/${encodeURIComponent(id)}/play`, {
      ...(roomId ? { roomId } : {}),
    }),
  setJukeboxSkin: (skin) => request('POST', '/api/jukebox/skin', { skin }),

  // Google Calendar (Two-Way OAuth + Invites)
  getGoogleStatus: () => request('GET', '/api/google/status'),
  getGoogleAuthUrl: () => request('GET', '/api/google/auth-url'),
  completeGoogleAuth: (callbackUrl) => request('POST', '/api/google/complete', { callbackUrl }),
  disconnectGoogle: () => request('POST', '/api/google/disconnect', {}),
  refreshGoogleCalendars: () => request('POST', '/api/google/calendars/refresh', {}),
  updateGoogleCalendar: (id, payload) =>
    request('PATCH', `/api/google/calendars/${encodeURIComponent(id)}`, payload),
  syncGoogleCalendars: () => request('POST', '/api/google/sync', {}),

  // Gemini Home Assistant
  getGeminiStatus: () => request('GET', '/api/gemini/status'),
  geminiChat: (message, mode = 'auto') => request('POST', '/api/gemini/chat', { message, mode }),
  geminiVoice: (audioBase64, mimeType, mode = 'auto') =>
    request('POST', '/api/gemini/voice', { audioBase64, mimeType, mode }),
  geminiReset: () => request('POST', '/api/gemini/reset', {}),
  updateGeminiLimits: (payload) => request('PATCH', '/api/gemini/limits', payload),

  // Guided Integrations Setup (Parent-only, write-only credentials)
  getIntegrationsStatus: () => request('GET', '/api/integrations/status'),
  configureSonosIntegration: (payload) => request('POST', '/api/integrations/sonos', payload),
  configureSpotifyIntegration: (payload) => request('POST', '/api/integrations/spotify', payload),
  configureTapoIntegration: (payload) => request('POST', '/api/integrations/tapo', payload),
  scanGoveeIntegration: () => request('POST', '/api/integrations/govee/scan', {}),
  configureGoogleIntegration: (payload) => request('POST', '/api/integrations/google', payload),
  configureGeminiIntegration: (payload) => request('POST', '/api/integrations/gemini', payload),
  removeIntegration: (service) =>
    request('DELETE', `/api/integrations/${encodeURIComponent(service)}`),

  // Tap-to-Share / NFC Quick Drop
  sendQuickDrop: (payload) => request('POST', '/api/drop', payload),
  getDropTargets: () => request('GET', '/api/drop/targets'),
  getDropConfig: () => request('GET', '/api/drop/config'),
  rotateDropToken: () => request('POST', '/api/drop/rotate-token', {}),

  // Roberts Radio / Sonos Radio
  getRadioStations: () => request('GET', '/api/radio/stations'),
  searchRadioStations: (q) => request('GET', `/api/radio/search?q=${encodeURIComponent(q || '')}`),
  playRadioStation: (payload) => request('POST', '/api/radio/play', payload),
  addRadioPreset: (payload) => request('POST', '/api/radio/presets', payload),
  deleteRadioPreset: (id) => request('DELETE', `/api/radio/presets/${encodeURIComponent(id)}`),
};
