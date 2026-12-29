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
    url.searchParams.set('hourly', 'temperature_2m,weather_code');
    url.searchParams.set('daily', 'weather_code,temperature_2m_max,temperature_2m_min');
    url.searchParams.set('forecast_days', '4');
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
      const hourlyRaw = payload?.hourly || {};
      const code = Number.isInteger(current.weather_code) ? current.weather_code : 0;

      // Build next 12 hours of temperature + condition for the ambient temperature wave
      const hourly = [];
      const hTimes = Array.isArray(hourlyRaw.time) ? hourlyRaw.time : [];
      const hTemps = Array.isArray(hourlyRaw.temperature_2m) ? hourlyRaw.temperature_2m : [];
      const hCodes = Array.isArray(hourlyRaw.weather_code) ? hourlyRaw.weather_code : [];
      const curTimePrefix = typeof current.time === 'string' ? current.time.slice(0, 13) : '';
      let startIdx = curTimePrefix ? hTimes.findIndex((t) => String(t).startsWith(curTimePrefix)) : 0;
      if (startIdx < 0) startIdx = 0;
      for (let i = startIdx; i < Math.min(hTimes.length, startIdx + 14); i += 1) {
        if (typeof hTemps[i] !== 'number') continue;
        const iso = String(hTimes[i] || '');
        const hhmm = iso.includes('T') ? iso.slice(11, 16) : '';
        const hCode = Number.isInteger(hCodes[i]) ? hCodes[i] : code;
        hourly.push({
          time: iso,
          hourLabel: hhmm,
          temp: Math.round(hTemps[i] * 10) / 10,
          weatherCode: hCode,
          condition: WMO_CONDITIONS[hCode] || 'Fair'
        });
      }

      // Build 4-day daily forecast tiles
      const dailyForecast = [];
      const dTimes = Array.isArray(daily.time) ? daily.time : [];
      const dMax = Array.isArray(daily.temperature_2m_max) ? daily.temperature_2m_max : [];
      const dMin = Array.isArray(daily.temperature_2m_min) ? daily.temperature_2m_min : [];
      const dCodes = Array.isArray(daily.weather_code) ? daily.weather_code : [];
      for (let i = 0; i < Math.min(4, dTimes.length); i += 1) {
        const dCode = Number.isInteger(dCodes[i]) ? dCodes[i] : code;
        const dateStr = String(dTimes[i] || '');
        let dayLabel = i === 0 ? 'Today' : '';
        if (!dayLabel && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
          const [y, m, d] = dateStr.split('-').map(Number);
          dayLabel = new Date(y, m - 1, d).toLocaleDateString('en-GB', { weekday: 'short' });
        }
        dailyForecast.push({
          date: dateStr,
          dayLabel: dayLabel || `Day ${i + 1}`,
          high: typeof dMax[i] === 'number' ? Math.round(dMax[i]) : null,
          low: typeof dMin[i] === 'number' ? Math.round(dMin[i]) : null,
          weatherCode: dCode,
          condition: WMO_CONDITIONS[dCode] || 'Fair'
        });
      }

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
        hourly,
        daily: dailyForecast,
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
