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
import { ROUTE_VOCABULARY } from '../data/demoScenario.js';

/**
 * Is this transcript nothing but a place name?
 *
 * Found by the routing eval, and confirmed with --repeat=3: "anna salai" made
 * the model call get_next_maneuver_details on two runs out of three. Prompt
 * wording did not fix it reliably - the refusal is probabilistic at this model
 * tier, so the same input genuinely answers differently run to run.
 *
 * A bare place name is never a request. A rider muttering a street name, or a
 * transcriber picking one out of road noise, has not asked for anything, and
 * navigating them somewhere on that basis is the kind of confident wrong
 * answer FR-18 exists to prevent. This decides it deterministically, before
 * the model is consulted - which also saves the round trip.
 *
 * Deliberately narrow: EVERY token must be part of a known route place name
 * or a connecting word. "how far is anna salai" has "how" and "far" in it and
 * is a real question, so it goes to the model as usual.
 */
const PLACE_TOKENS = new Set(
  ROUTE_VOCABULARY.flatMap((v) => v.toLowerCase().replace(/[.]/g, '').split(/\s+/)).filter(Boolean)
);
const CONNECTORS = new Set(['the', 'to', 'at', 'in', 'on', 'near', 'and', 'or', 'a']);

export function isJustPlaceName(transcript) {
  const toks = String(transcript || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  // A long utterance containing place names is a sentence, not a fragment.
  if (!toks.length || toks.length > 4) return false;
  return toks.every((t) => PLACE_TOKENS.has(t) || CONNECTORS.has(t));
}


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

    // A bare place name is not a question. Decided here rather than by the
    // model, which answers it inconsistently - see isJustPlaceName above.
    if (isJustPlaceName(transcript)) {
      return res.json({
        lowConfidence: true,
        matchMethod: 'place_name_only',
        totalLatencyMs: Date.now() - started,
      });
    }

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
