import express from 'express';
import { getSettingsMap } from '../db.js';

const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const FETCH_TIMEOUT_MS = 6000;

const WMO_CONDITIONS = {
  0: 'Clear sky',
  1: 'Mainly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Fog',
  48: 'Rime fog',
  51: 'Light drizzle',
  53: 'Drizzle',
  55: 'Heavy drizzle',
  56: 'Freezing drizzle',
  57: 'Heavy freezing drizzle',
  61: 'Light rain',
  63: 'Rain',
  65: 'Heavy rain',
  66: 'Freezing rain',
  67: 'Heavy freezing rain',
  71: 'Light snow',
  73: 'Snow',
  75: 'Heavy snow',
  77: 'Snow grains',
  80: 'Light showers',
  81: 'Showers',
  82: 'Heavy showers',
  85: 'Snow showers',
  86: 'Heavy snow showers',
  95: 'Thunderstorm',
  96: 'Thunderstorm & hail',
  99: 'Heavy thunderstorm'
};

export function createWeatherRouter(db) {
  const router = express.Router();
  let cache = {
    key: null,
    fetchedAt: 0,
    data: null
  };

  function invalidateCache() {
    cache = { key: null, fetchedAt: 0, data: null };
  }

  router.get('/', async (_req, res) => {
    const settings = getSettingsMap(db);
    const lat = Number.isFinite(settings.weatherLat) ? settings.weatherLat : 51.5072;
    const lon = Number.isFinite(settings.weatherLon) ? settings.weatherLon : -0.1276;
    const unit = settings.tempUnit === 'F' ? 'F' : 'C';
    const label = settings.weatherLabel || 'Home';
    const cacheKey = `${lat.toFixed(4)},${lon.toFixed(4)},${unit}`;

    const now = Date.now();
    if (cache.data && cache.key === cacheKey && now - cache.fetchedAt < CACHE_TTL_MS) {
      return res.json({ ...cache.data, label });
    }

    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.searchParams.set('latitude', lat.toFixed(4));
    url.searchParams.set('longitude', lon.toFixed(4));
    url.searchParams.set(
      'current',
      'temperature_2m,apparent_temperature,is_day,weather_code,wind_speed_10m'
    );
    url.searchParams.set('daily', 'temperature_2m_max,temperature_2m_min');
    url.searchParams.set('forecast_days', '1');
    url.searchParams.set('timezone', 'auto');
    if (unit === 'F') {
      url.searchParams.set('temperature_unit', 'fahrenheit');
    }

    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { 'User-Agent': 'FamilyHub/1.0' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });

      if (!response.ok) {
        throw new Error(`Open-Meteo HTTP ${response.status}`);
      }

      const payload = await response.json();
      const current = payload?.current || {};
      const daily = payload?.daily || {};
      const code = Number.isInteger(current.weather_code) ? current.weather_code : 0;

      const data = {
        unavailable: false,
        label,
        temperature:
          typeof current.temperature_2m === 'number' ? Math.round(current.temperature_2m) : null,
        apparentTemperature:
          typeof current.apparent_temperature === 'number'
            ? Math.round(current.apparent_temperature)
            : null,
        weatherCode: code,
        condition: WMO_CONDITIONS[code] || 'Fair',
        isDay: current.is_day !== 0,
        high:
          Array.isArray(daily.temperature_2m_max) &&
          typeof daily.temperature_2m_max[0] === 'number'
            ? Math.round(daily.temperature_2m_max[0])
            : null,
        low:
          Array.isArray(daily.temperature_2m_min) &&
          typeof daily.temperature_2m_min[0] === 'number'
            ? Math.round(daily.temperature_2m_min[0])
            : null,
        windSpeed:
          typeof current.wind_speed_10m === 'number' ? Math.round(current.wind_speed_10m) : null,
        unit,
        updatedAt: new Date(now).toISOString()
      };

      cache = { key: cacheKey, fetchedAt: now, data };
      return res.json(data);
    } catch {
      if (cache.data && cache.key === cacheKey) {
        return res.json({ ...cache.data, label, stale: true });
      }
      return res.json({
        unavailable: true,
        label,
        temperature: null,
        apparentTemperature: null,
        weatherCode: null,
        condition: 'Weather offline',
        isDay: true,
        high: null,
        low: null,
        windSpeed: null,
        unit,
        updatedAt: null
      });
    }
  });

  return { router, invalidateCache };
}
