/**
 * POST /intent - transcript + trip context in, spoken reply out.
 *
 * Reached only when the client-side local matcher could not resolve the
 * transcript (FR-10), or when the client explicitly names a tool (Highway
 * Mode buttons, which skip the model entirely).
 */
import { Router } from 'express';
import { routeIntent } from '../gemini/toolRouter.js';
import { executeTool } from '../tools/execute.js';
import { hasGeminiKey } from '../config.js';

export const intentRouter = Router();

/**
 * Section 8: Home coordinates are never sent to Gemini, and trip context is
 * never logged. Only the transcript and the prior exchanges reach the model.
 */
function sanitiseContext(tripContext = []) {
  return tripContext.slice(-6).map((x) => ({
    transcript: String(x.transcript || '').slice(0, 200),
    tool: String(x.tool || ''),
    answer: String(x.answer || '').slice(0, 200),
  }));
}

intentRouter.post('/intent', async (req, res) => {
  const { transcript = '', tripContext = [], context = {}, tool: forcedTool, args: forcedArgs } = req.body || {};
  const started = Date.now();

  try {
    // Highway Mode buttons and the local matcher both name the tool directly:
    // no model call, no round trip (FR-04, FR-10).
    if (forcedTool) {
      const out = await executeTool(forcedTool, forcedArgs || {}, context);
      return res.json({ ...out, matchMethod: 'direct', totalLatencyMs: Date.now() - started });
    }

    if (!transcript.trim()) return res.status(400).json({ error: 'empty_transcript' });

    if (!hasGeminiKey()) {
      return res.status(503).json({ error: 'no_gemini_key', lowConfidence: true });
    }

    const picked = await routeIntent(transcript, sanitiseContext(tripContext));

    if (!picked) {
      // No tool chosen - the low-confidence signal FR-18 acts on, since the
      // transcriber gives us no confidence score of its own.
      return res.json({ lowConfidence: true, matchMethod: 'gemini', totalLatencyMs: Date.now() - started });
    }

    const out = await executeTool(picked.tool, picked.args, context);
    res.json({
      ...out,
      matchedTool: picked.tool,
      matchMethod: 'gemini',
      modelLatencyMs: picked.latencyMs,
      thoughtTokens: picked.thoughtTokens,
      totalLatencyMs: Date.now() - started,
    });
  } catch (e) {
    const quota = String(e?.message || '').match(/quota|rate|RESOURCE_EXHAUSTED/i);
    res.status(quota ? 429 : 502).json({
      error: quota ? 'quota_exceeded' : 'intent_failed',
      message: e.message,
      lowConfidence: true,
    });
  }
});
