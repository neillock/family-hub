import { useCallback, useEffect, useRef, useState } from 'react';

const STORAGE_KEY = 'familyHub.jukeboxKeepAwake';
const PING_INTERVAL_MS = 8000;
const PING_TIMEOUT_MS = 3000;
const MISS_THRESHOLD = 2;

function readInitialEnabled() {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function hasNativeWakeLock() {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.wakeLock) &&
    typeof navigator.wakeLock.request === 'function'
  );
}

function buildHttpsUpgradeUrl() {
  if (typeof window === 'undefined') return '';
  if (window.location.protocol === 'https:') return window.location.href;
  const host = window.location.hostname;
  if (!host) return '';
  return `https://${host}:3443/${window.location.hash || '#deck=1'}`;
}

async function pingHomeHub() {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
  try {
    const res = await fetch('/api/auth/status?state=jukebox', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Keeps the screen awake on iPhone (Safari & Home Screen PWA) using the real
 * native Screen Wake Lock API (requires HTTPS :3443 on iOS 16.4+) while
 * Jukebox mode is open AND the device is on the house Wi-Fi (verified via
 * the LAN-only Raspberry Pi hub).
 *
 * The instant the phone leaves home Wi-Fi (offline event or 2 missed pings),
 * the Wake Lock sentinel is immediately released so iOS Auto-Lock locks the phone.
 */
export function useHomeWifiWakeLock({ active = false } = {}) {
  const [enabled, setEnabled] = useState(readInitialEnabled);
  // 'off' | 'home' | 'away' | 'needs-https' | 'needs-tap'
  const [status, setStatus] = useState('off');
  const [httpsUrl] = useState(buildHttpsUpgradeUrl);

  const sentinelRef = useRef(null);
  const missCountRef = useRef(0);
  const mountedRef = useRef(true);
  const enabledRef = useRef(enabled);
  const activeRef = useRef(active);

  enabledRef.current = enabled;
  activeRef.current = active;

  const releaseLock = useCallback(() => {
    const sentinel = sentinelRef.current;
    sentinelRef.current = null;
    if (sentinel) {
      sentinel.release().catch(() => {});
    }
  }, []);

  const engageLock = useCallback(async () => {
    if (!mountedRef.current || !enabledRef.current || !activeRef.current) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;

    if (!hasNativeWakeLock()) {
      if (mountedRef.current) {
        setStatus('needs-https');
      }
      return false;
    }

    if (sentinelRef.current && !sentinelRef.current.released) {
      setStatus('home');
      return true;
    }

    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (!mountedRef.current || !enabledRef.current || !activeRef.current) {
        sentinel.release().catch(() => {});
        return false;
      }
      sentinelRef.current = sentinel;
      sentinel.addEventListener('release', () => {
        if (sentinelRef.current === sentinel) {
          sentinelRef.current = null;
        }
      });
      setStatus('home');
      return true;
    } catch {
      if (mountedRef.current) {
        setStatus('needs-tap');
      }
      return false;
    }
  }, []);

  const toggle = useCallback(async () => {
    // If on plain HTTP, show the 1-tap HTTPS prompt rather than faking an active lock
    if (!hasNativeWakeLock()) {
      const next = status !== 'needs-https';
      enabledRef.current = next;
      setEnabled(next);
      try {
        localStorage.setItem(STORAGE_KEY, next ? '1' : '0');
      } catch {
        // Ignore storage errors
      }
      setStatus(next ? 'needs-https' : 'off');
      return next;
    }

    // If enabled but waiting on a tap to re-acquire, acquire without toggling off
    if (enabledRef.current && status === 'needs-tap') {
      const ok = await engageLock();
      if (ok) missCountRef.current = 0;
      return true;
    }

    const next = !enabledRef.current;
    enabledRef.current = next;
    setEnabled(next);
    try {
      localStorage.setItem(STORAGE_KEY, next ? '1' : '0');
    } catch {
      // Ignore storage errors
    }

    if (!next) {
      missCountRef.current = 0;
      releaseLock();
      setStatus('off');
      return false;
    }

    missCountRef.current = 0;
    const locked = await engageLock();
    if (!locked) return next;

    const reachable = await pingHomeHub();
    if (!mountedRef.current || !enabledRef.current) return next;
    if (!reachable) {
      missCountRef.current = MISS_THRESHOLD;
      releaseLock();
      setStatus('away');
    }
    return next;
  }, [engageLock, releaseLock, status]);

  const resumeFromTap = useCallback(() => {
    if (enabledRef.current && activeRef.current && status === 'needs-tap') {
      engageLock();
    }
  }, [engageLock, status]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      releaseLock();
    };
  }, [releaseLock]);

  useEffect(() => {
    if (!active || !enabled) {
      missCountRef.current = 0;
      releaseLock();
      setStatus('off');
      return undefined;
    }

    if (!hasNativeWakeLock()) {
      setStatus('needs-https');
      return undefined;
    }

    let cancelled = false;

    async function verifyAndMaintain() {
      if (cancelled || !enabledRef.current || !activeRef.current) return;
      if (typeof document !== 'undefined' && document.hidden) {
        releaseLock();
        return;
      }

      const reachable = await pingHomeHub();
      if (cancelled || !mountedRef.current || !enabledRef.current) return;

      if (reachable) {
        missCountRef.current = 0;
        const hasNative = sentinelRef.current && !sentinelRef.current.released;
        if (!hasNative) {
          await engageLock();
        } else {
          setStatus('home');
        }
      } else {
        missCountRef.current += 1;
        if (missCountRef.current >= MISS_THRESHOLD) {
          releaseLock();
          setStatus('away');
        }
      }
    }

    function handleOffline() {
      missCountRef.current = MISS_THRESHOLD;
      releaseLock();
      if (mountedRef.current && enabledRef.current) {
        setStatus('away');
      }
    }

    function handleOnline() {
      missCountRef.current = 0;
      verifyAndMaintain();
    }

    function handleVisibility() {
      if (document.hidden) {
        releaseLock();
      } else {
        verifyAndMaintain();
      }
    }

    verifyAndMaintain();
    const interval = setInterval(verifyAndMaintain, PING_INTERVAL_MS);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      cancelled = true;
      clearInterval(interval);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibility);
      releaseLock();
    };
  }, [active, enabled, engageLock, releaseLock]);

  return {
    enabled,
    status,
    httpsUrl,
    toggle,
    resumeFromTap,
  };
}
