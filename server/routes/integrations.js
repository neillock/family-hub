import express from 'express';
import { IntegrationConfigError } from '../integrationsConfig.js';

export function createIntegrationsRouter({
  integrationsConfig,
  sonosService,
  spotifyService,
  tapoService,
  googleCalendarService,
  geminiService,
  getDefaultRoom,
  setDefaultRoom,
}) {
  const router = express.Router();

  function buildFullStatus() {
    const base = integrationsConfig.getPublicStatus();
    const sonosRooms = Array.isArray(sonosService?.rooms) ? sonosService.rooms : [];
    const spotifyStatus = spotifyService?.getStatus ? spotifyService.getStatus() : {};
    const tapoSnapshot = tapoService?.getDevices ? tapoService.getDevices() : { devices: [] };
    const allLightDevices = Array.isArray(tapoSnapshot?.devices) ? tapoSnapshot.devices : [];
    const tapoDevices = allLightDevices.filter((d) => d.brand !== 'govee');
    const goveeDevices = allLightDevices.filter((d) => d.brand === 'govee');
    const googleStatus = googleCalendarService?.getStatus ? googleCalendarService.getStatus() : {};
    const geminiStatus = geminiService?.getStatus ? geminiService.getStatus() : {};

    return {
      sonos: {
        ...base.sonos,
        roomCount: sonosRooms.length,
        rooms: sonosRooms.map((r) => ({ id: r.id, name: r.name, ip: r.ip })),
        defaultRoom: typeof getDefaultRoom === 'function' ? getDefaultRoom() : '',
      },
      spotify: {
        ...base.spotify,
        authenticated: Boolean(spotifyStatus.authenticated),
        displayName: spotifyStatus.displayName || '',
        product: spotifyStatus.product || '',
      },
      tapo: {
        ...base.tapo,
        deviceCount: tapoDevices.length,
        devices: tapoDevices.map((d) => ({
          host: d.host,
          alias: d.alias || d.model || d.host,
          model: d.model || '',
          deviceType: d.deviceType || '',
        })),
      },
      govee: {
        deviceCount: goveeDevices.length,
        devices: goveeDevices.map((d) => ({
          host: d.host,
          alias: d.alias || d.model || d.host,
          model: d.model || '',
        })),
      },
      google: {
        ...base.google,
        connected: Boolean(googleStatus.connected),
        email: googleStatus.email || '',
        calendarCount: Array.isArray(googleStatus.calendars) ? googleStatus.calendars.length : 0,
      },
      gemini: {
        ...base.gemini,
        model: geminiStatus.model || '',
        dailyRequestLimit: geminiStatus.limits?.dailyRequestLimit || 100,
        todayRequests: geminiStatus.usage?.today?.requests || 0,
      },
    };
  }

  function handleError(res, err) {
    if (err instanceof IntegrationConfigError) {
      return res.status(err.statusCode || 400).json({ error: err.message });
    }
    const statusCode =
      Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : 500;
    const message =
      statusCode < 500 && err?.message ? err.message : 'Failed to update integration settings';
    return res.status(statusCode).json({ error: message });
  }

  // GET /api/integrations/status
  router.get('/status', (_req, res) => {
    try {
      return res.json(buildFullStatus());
    } catch (err) {
      return handleError(res, err);
    }
  });

  // POST /api/integrations/sonos
  router.post('/sonos', async (req, res) => {
    try {
      const { seedIps, defaultRoom, scan = true } = req.body || {};
      if (seedIps !== undefined) {
        integrationsConfig.updateSonos({ seedIps });
      }
      if (typeof defaultRoom === 'string' && defaultRoom.trim() && typeof setDefaultRoom === 'function') {
        setDefaultRoom(defaultRoom.trim().slice(0, 80));
      }

      let rooms = [];
      let scanError = null;
      if (scan && sonosService?.discover) {
        try {
          rooms = await sonosService.discover({ force: true });
        } catch (err) {
          scanError = err?.message || 'Sonos scan failed';
        }
      }

      return res.json({
        ok: true,
        discoveredCount: rooms.length,
        rooms: rooms.map((r) => ({ id: r.id, name: r.name, ip: r.ip })),
        scanError,
        status: buildFullStatus(),
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  // POST /api/integrations/spotify
  router.post('/spotify', (req, res) => {
    try {
      const { clientId, clientSecret, redirectUri } = req.body || {};
      integrationsConfig.updateSpotify({ clientId, clientSecret, redirectUri });
      return res.json({
        ok: true,
        status: buildFullStatus(),
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  // POST /api/integrations/tapo
  router.post('/tapo', async (req, res) => {
    try {
      const { username, password, extraHosts, discover = true } = req.body || {};
      integrationsConfig.updateTapo({ username, password, extraHosts });

      let discoveredDevices = [];
      let unsupported = [];
      let discoverError = null;

      if (discover && tapoService?.discover) {
        try {
          const result = await tapoService.discover({ timeout: 5 });
          discoveredDevices = (result?.devices || []).filter((d) => d.brand !== 'govee');
          unsupported = result?.unsupported || [];
        } catch (err) {
          discoverError = err?.message || 'Tapo discovery failed — check your Tapo email, password, and Third-Party Compatibility setting.';
        }
      }

      return res.json({
        ok: true,
        discoveredCount: discoveredDevices.length,
        unsupportedCount: unsupported.length,
        discoverError,
        status: buildFullStatus(),
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  // POST /api/integrations/govee/scan
  router.post('/govee/scan', async (_req, res) => {
    try {
      let goveeDevices = [];
      let scanError = null;
      if (tapoService?.discoverGovee) {
        try {
          goveeDevices = await tapoService.discoverGovee({ timeoutMs: 2500 });
        } catch (err) {
          scanError = err?.message || 'Govee LAN scan failed';
        }
      } else if (tapoService?.discover) {
        try {
          const result = await tapoService.discover({ timeout: 3 });
          goveeDevices = (result?.devices || []).filter((d) => d.brand === 'govee');
        } catch (err) {
          scanError = err?.message || 'Govee LAN scan failed';
        }
      }
      return res.json({
        ok: true,
        discoveredCount: goveeDevices.length,
        scanError,
        status: buildFullStatus(),
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  // POST /api/integrations/google
  router.post('/google', (req, res) => {
    try {
      const { clientId, clientSecret, redirectUri } = req.body || {};
      integrationsConfig.updateGoogle({ clientId, clientSecret, redirectUri });
      return res.json({
        ok: true,
        status: buildFullStatus(),
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  // POST /api/integrations/gemini
  router.post('/gemini', (req, res) => {
    try {
      const { apiKey, dailyRequestLimit } = req.body || {};
      if (apiKey !== undefined && String(apiKey).trim() !== '') {
        integrationsConfig.updateGemini({ apiKey });
      }
      if (dailyRequestLimit !== undefined && geminiService?.updateLimits) {
        geminiService.updateLimits({ dailyRequestLimit: Number(dailyRequestLimit) });
      }
      return res.json({
        ok: true,
        status: buildFullStatus(),
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  // DELETE /api/integrations/:service
  router.delete('/:service', (req, res) => {
    try {
      const service = String(req.params.service || '').trim().toLowerCase();
      integrationsConfig.clearService(service);
      if (service === 'spotify' && spotifyService?.disconnect) {
        try {
          spotifyService.disconnect();
        } catch {
          // Best effort
        }
      }
      if (service === 'google' && googleCalendarService?.disconnect) {
        try {
          googleCalendarService.disconnect();
        } catch {
          // Best effort
        }
      }
      return res.json({
        ok: true,
        status: buildFullStatus(),
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  return router;
}

export default createIntegrationsRouter;
