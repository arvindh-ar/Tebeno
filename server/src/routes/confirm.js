/**
 * POST /confirm - "did the rider say yes or no?", decided by the model.
 *
 * Reached only when the client's own word list could not decide (FR-10's
 * hybrid rule applied to confirmation: local first, model on a miss). See
 * ../gemini/yesNo.js for why a list alone is not good enough.
 *
 * With no API key this returns `unclear` rather than an error. That is the
 * correct degraded behaviour: the caller then re-prompts or declines to act,
 * which is exactly what FR-26 requires when consent is not clear. Refusing to
 * answer at all would strand a rider mid-confirmation.
 */
import { Router } from 'express';
import { classifyYesNo } from '../gemini/yesNo.js';
import { hasGeminiKey } from '../config.js';

export const confirmRouter = Router();

confirmRouter.post('/confirm', async (req, res) => {
  const { transcript = '' } = req.body || {};
  const started = Date.now();

  if (!String(transcript).trim()) {
    return res.json({ answer: 'unclear', method: 'empty', totalLatencyMs: 0 });
  }

  if (!hasGeminiKey()) {
    return res.json({
      answer: 'unclear',
      method: 'no_key',
      reason: 'no_gemini_key',
      totalLatencyMs: Date.now() - started,
    });
  }

  try {
    const r = await classifyYesNo(transcript);
    res.json({
      answer: r.answer,
      method: 'gemini',
      modelLatencyMs: r.latencyMs,
      totalLatencyMs: Date.now() - started,
    });
  } catch (e) {
    // A failed classification must not become a false "yes". Degrade to
    // unclear and let the caller re-prompt.
    res.json({
      answer: 'unclear',
      method: 'error',
      reason: String(e?.message || 'classify_failed').slice(0, 120),
      totalLatencyMs: Date.now() - started,
    });
  }
});
