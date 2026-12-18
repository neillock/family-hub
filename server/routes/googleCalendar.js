import { Router } from 'express';
import { GoogleCalendarError } from '../googleCalendar.js';

function sendError(res, err, fallback = 'Google Calendar request failed') {
  if (err instanceof GoogleCalendarError && err.statusCode >= 400 && err.statusCode < 500) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  if (err instanceof GoogleCalendarError && err.statusCode >= 500) {
    return res.status(err.statusCode).json({ error: err.message || fallback, code: err.code });
  }
  return res.status(502).json({ error: fallback });
}

export function createGoogleCalendarRouter(googleCalendarService, options = {}) {
  const router = Router();
  const requireParent =
    typeof options.requireParent === 'function'
      ? options.requireParent
      : (req, res, next) => {
          if (!req.session) return res.status(401).json({ error: 'Authentication required' });
          if (req.session.role !== 'parent') return res.status(403).json({ error: 'Parent role required' });
          return next();
        };

  // Both parent & kiosk can inspect available calendars for the + Event picker
  router.get('/status', (_req, res) => {
    try {
      return res.json(googleCalendarService.getStatus());
    } catch (err) {
      return sendError(res, err, 'Unable to read Google Calendar status');
    }
  });

  router.get('/auth-url', requireParent, (_req, res) => {
    try {
      const authInfo = googleCalendarService.createAuthUrl();
      return res.json(authInfo);
    } catch (err) {
      return sendError(res, err, 'Unable to generate Google authorization URL');
    }
  });

  router.get('/callback', requireParent, async (req, res) => {
    try {
      if (typeof req.query.error === 'string' && req.query.error) {
        return res.status(400).json({ error: 'Google Calendar authorization was cancelled' });
      }
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      const result = await googleCalendarService.handleCallback({ code, state });

      const accept = String(req.get('accept') || '').toLowerCase();
      if (accept.includes('text/html') && !accept.includes('application/json')) {
        return res.redirect(302, '/?google=connected');
      }
      return res.json(result);
    } catch (err) {
      return sendError(res, err, 'Google Calendar authorization failed');
    }
  });

  // Fallback for connecting from phone/LAN without an SSH tunnel: paste the localhost callback URL
  router.post('/complete', requireParent, async (req, res) => {
    try {
      const callbackUrl = typeof req.body?.callbackUrl === 'string' ? req.body.callbackUrl : '';
      const status = await googleCalendarService.completeFromCallbackUrl(callbackUrl);
      return res.json(status);
    } catch (err) {
      return sendError(res, err, 'Could not complete Google Calendar sign-in');
    }
  });

  router.post('/disconnect', requireParent, (_req, res) => {
    try {
      const status = googleCalendarService.disconnect();
      return res.json(status);
    } catch (err) {
      return sendError(res, err, 'Could not disconnect Google Calendar');
    }
  });

  router.post('/calendars/refresh', requireParent, async (_req, res) => {
    try {
      await googleCalendarService.refreshCalendarList();
      return res.json(googleCalendarService.getStatus());
    } catch (err) {
      return sendError(res, err, 'Could not load Google Calendars');
    }
  });

  router.patch('/calendars/:id', requireParent, async (req, res) => {
    try {
      const calendarId = typeof req.params?.id === 'string' ? req.params.id : '';
      if (!calendarId) {
        return res.status(400).json({ error: 'Calendar ID is required' });
      }
      const updated = await googleCalendarService.updateCalendarConfig(calendarId, {
        enabled: req.body?.enabled,
        memberId: req.body?.memberId,
      });
      return res.json({ calendar: updated, status: googleCalendarService.getStatus() });
    } catch (err) {
      return sendError(res, err, 'Could not update Google Calendar mapping');
    }
  });

  router.post('/sync', requireParent, async (_req, res) => {
    try {
      const syncResult = await googleCalendarService.syncAllEnabledCalendars();
      return res.json({
        ...syncResult,
        status: googleCalendarService.getStatus(),
      });
    } catch (err) {
      return sendError(res, err, 'Google Calendar sync failed');
    }
  });

  return router;
}

export default createGoogleCalendarRouter;
