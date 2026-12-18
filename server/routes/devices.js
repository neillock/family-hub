import express from 'express';

export function createDevicesRouter(deviceService) {
  const router = express.Router();

  router.get('/', (req, res) => {
    try {
      const devices = deviceService.listDevices(req.session?.id || null);
      return res.json({ devices, serverTime: new Date().toISOString() });
    } catch (err) {
      return res.status(err?.status || 500).json({ error: err?.message || 'Unable to list devices' });
    }
  });

  router.post('/action-all', (req, res) => {
    try {
      const action = typeof req.body?.action === 'string' ? req.body.action : '';
      const result = deviceService.runBulkAction(action, {
        currentSessionId: req.session?.id || null,
      });
      return res.json(result);
    } catch (err) {
      return res.status(err?.status || 500).json({ error: err?.message || 'Bulk device action failed' });
    }
  });

  router.patch('/:id', (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      if (!id || id.length > 128) {
        return res.status(400).json({ error: 'Invalid device id' });
      }
      const updated = deviceService.updateDevice(id, req.body || {}, req.session?.id || null);
      return res.json({ ok: true, device: updated });
    } catch (err) {
      return res.status(err?.status || 500).json({ error: err?.message || 'Unable to update device' });
    }
  });

  router.post('/:id/action', (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      if (!id || id.length > 128) {
        return res.status(400).json({ error: 'Invalid device id' });
      }
      const action = typeof req.body?.action === 'string' ? req.body.action : '';
      const result = deviceService.runDeviceAction(id, action, {
        currentSessionId: req.session?.id || null,
      });
      return res.json(result);
    } catch (err) {
      return res.status(err?.status || 500).json({ error: err?.message || 'Device action failed' });
    }
  });

  return router;
}

export default createDevicesRouter;
