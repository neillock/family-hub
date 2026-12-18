import express, { Router } from 'express';
import { GeminiError } from '../gemini.js';

const voiceJsonParser = express.json({ limit: '4500kb', strict: true });

function sendError(res, err, fallback = 'Gemini request failed') {
  if (err instanceof GeminiError && err.statusCode >= 400 && err.statusCode < 500) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  if (err instanceof GeminiError && err.statusCode >= 500) {
    return res.status(err.statusCode).json({ error: err.message || fallback, code: err.code });
  }
  return res.status(502).json({ error: fallback });
}

export function createGeminiRouter(geminiService, options = {}) {
  const router = Router();
  const requireParent =
    typeof options.requireParent === 'function'
      ? options.requireParent
      : (req, res, next) => {
          if (!req.session) return res.status(401).json({ error: 'Authentication required' });
          if (req.session.role !== 'parent') return res.status(403).json({ error: 'Parent role required' });
          return next();
        };

  router.get('/status', (_req, res) => {
    try {
      return res.json(geminiService.getStatus());
    } catch (err) {
      return sendError(res, err, 'Unable to load Gemini status');
    }
  });

  router.post('/chat', async (req, res) => {
    try {
      const message = typeof req.body?.message === 'string' ? req.body.message : '';
      const rawMode = typeof req.body?.mode === 'string' ? req.body.mode.trim().toLowerCase() : 'auto';
      const mode = rawMode === 'fast' || rawMode === 'smart' ? rawMode : 'auto';
      const result = await geminiService.chat({
        sessionId: req.session?.id || 'default',
        message,
        mode,
      });
      return res.json(result);
    } catch (err) {
      return sendError(res, err, 'Gemini could not answer right now');
    }
  });

  router.post('/voice', voiceJsonParser, async (req, res) => {
    try {
      const audioBase64 = typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64 : '';
      const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType : 'audio/webm';
      const rawMode = typeof req.body?.mode === 'string' ? req.body.mode.trim().toLowerCase() : 'auto';
      const mode = rawMode === 'fast' || rawMode === 'smart' ? rawMode : 'auto';

      const transcript = await geminiService.transcribeAudio({ audioBase64, mimeType });
      if (!transcript) {
        return res.json({
          empty: true,
          transcript: '',
          usage: geminiService.getStatus().usage,
          limits: geminiService.getStatus().limits,
        });
      }

      const chatResult = await geminiService.chat({
        sessionId: req.session?.id || 'default',
        message: transcript,
        mode,
      });
      return res.json({
        empty: false,
        transcript,
        ...chatResult,
      });
    } catch (err) {
      return sendError(res, err, 'Could not process voice command');
    }
  });

  router.post('/reset', (req, res) => {
    try {
      return res.json(geminiService.resetConversation(req.session?.id || 'default'));
    } catch (err) {
      return sendError(res, err, 'Unable to reset conversation');
    }
  });

  router.patch('/limits', requireParent, (req, res) => {
    try {
      const status = geminiService.updateLimits({
        dailyRequestLimit: req.body?.dailyRequestLimit,
        dailyTokenLimit: req.body?.dailyTokenLimit,
      });
      return res.json(status);
    } catch (err) {
      return sendError(res, err, 'Unable to update Gemini budget limits');
    }
  });

  return router;
}

export default createGeminiRouter;
