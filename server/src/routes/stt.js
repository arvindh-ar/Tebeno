/**
 * POST /stt - audio in, transcript out.
 *
 * The clip never touches disk except as a short-lived temp file inside
 * transcribe(), which deletes it immediately (section 8: delete raw audio
 * after transcription).
 */
import { Router } from 'express';
import multer from 'multer';
import { transcribe } from '../gemini/transcribe.js';
import { hasGeminiKey } from '../config.js';
import { ROUTE_VOCABULARY } from '../data/demoScenario.js';

export const sttRouter = Router();

// Memory storage only - 10 MB is far above any push-to-talk clip.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

sttRouter.post('/stt', upload.single('audio'), async (req, res) => {
  if (!hasGeminiKey()) {
    // FR-08: the client falls back to the Web Speech API on this response.
    return res.status(503).json({ error: 'no_gemini_key', fallback: 'webspeech' });
  }
  if (!req.file?.buffer?.length) {
    return res.status(400).json({ error: 'no_audio' });
  }

  // FR-21 second pass sends languageCodes to re-read the SAME stored clip.
  const languageCodes = req.body.languageCodes
    ? String(req.body.languageCodes).split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;

  const customVocabulary = req.body.vocabulary
    ? String(req.body.vocabulary).split(',').map((s) => s.trim()).filter(Boolean)
    : ROUTE_VOCABULARY;

  try {
    const out = await transcribe(req.file.buffer, {
      mimeType: req.file.mimetype,
      customVocabulary,
      languageCodes,
    });
    res.json(out);
  } catch (e) {
    const quota = String(e?.message || '').match(/quota|rate|RESOURCE_EXHAUSTED/i);
    res.status(quota ? 429 : 502).json({
      error: quota ? 'quota_exceeded' : 'stt_failed',
      message: e.message,
      fallback: 'webspeech', // FR-08
    });
  }
});
