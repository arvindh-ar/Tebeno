/**
 * Speech-to-text via gemini-3.5-transcribe.
 *
 * Two things the docs do not settle, so the code settles them at runtime and
 * remembers the answer (see docs/api-notes.md):
 *
 *  1. camelCase vs snake_case for generationConfig.transcriptionConfig.
 *  2. Whether audio can be sent as INLINE BYTES instead of a Files API upload.
 *     Inline removes a whole network round trip from the NFR-01 budget
 *     (<=2.5s median), so we try it first and fall back to upload.
 *
 * NOTE: gemini-3.5-transcribe returns NO confidence score and NO detected
 * language code. FR-18 and FR-21 therefore derive those signals elsewhere -
 * from the local matcher score and from Unicode script detection.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gemini, models } from './client.js';

// Remembered across requests once proven.
let audioStrategy = process.env.GEMINI_AUDIO_STRATEGY || 'auto'; // auto | inline | upload
let configCasing = process.env.GEMINI_CONFIG_CASING || 'auto';   // auto | camel | snake

function buildConfig(casing, { customVocabulary, languageCodes }) {
  const inner = {};
  if (customVocabulary?.length) {
    inner[casing === 'camel' ? 'customVocabulary' : 'custom_vocabulary'] =
      customVocabulary.slice(0, 100); // docs: up to 1000, best results <=100
  }
  if (languageCodes?.length) {
    inner[casing === 'camel' ? 'languageCodes' : 'language_codes'] = languageCodes;
  }
  if (!Object.keys(inner).length) return undefined;

  return casing === 'camel'
    ? { generationConfig: { transcriptionConfig: inner } }
    : { generation_config: { transcription_config: inner } };
}

async function callInline(ai, buffer, mimeType, cfg) {
  return ai.interactions.create({
    model: models.sttModel,
    input: [{ type: 'audio', data: buffer.toString('base64'), mime_type: mimeType }],
    ...(cfg || {}),
  });
}

async function callUpload(ai, buffer, mimeType, cfg) {
  // The documented path takes a file path, so spool the clip to a temp file.
  const tmp = path.join(os.tmpdir(), `rider-${Date.now()}-${Math.random().toString(36).slice(2)}.webm`);
  await fs.writeFile(tmp, buffer);
  try {
    const file = await ai.files.upload({ file: tmp, config: { mimeType } });
    return await ai.interactions.create({
      model: models.sttModel,
      input: [{ type: 'audio', uri: file.uri, mime_type: file.mimeType || mimeType }],
      ...(cfg || {}),
    });
  } finally {
    // Section 8: raw audio is deleted after transcription.
    fs.unlink(tmp).catch(() => {});
  }
}

/**
 * @param {Buffer} buffer      the recorded clip
 * @param {object} opts        { mimeType, customVocabulary, languageCodes }
 * @returns {{transcript:string, engine:string, strategy:string, latencyMs:number}}
 */
export async function transcribe(buffer, opts = {}) {
  const ai = gemini();
  // The parameterised form (audio/webm;codecs=opus) is not documented as
  // accepted, so normalise to the bare type Gemini lists as supported.
  const mimeType = (opts.mimeType || 'audio/webm').split(';')[0].trim();
  const started = Date.now();

  const casings = configCasing === 'auto' ? ['camel', 'snake'] : [configCasing];
  const strategies = audioStrategy === 'auto' ? ['inline', 'upload'] : [audioStrategy];

  let lastErr;
  for (const strategy of strategies) {
    for (const casing of casings) {
      try {
        const cfg = buildConfig(casing, opts);
        const res =
          strategy === 'inline'
            ? await callInline(ai, buffer, mimeType, cfg)
            : await callUpload(ai, buffer, mimeType, cfg);

        const transcript = (res.output_text ?? res.outputText ?? '').trim();
        // Lock in whatever worked so later requests pay no retry cost.
        audioStrategy = strategy;
        if (cfg) configCasing = casing;

        return {
          transcript,
          engine: 'gemini',
          strategy,
          casing,
          latencyMs: Date.now() - started,
        };
      } catch (e) {
        lastErr = e;
        // A 4xx means this shape was rejected - try the next one. Anything
        // else (network, 5xx, quota) will not be fixed by reshaping.
        const status = e?.status ?? e?.code;
        if (typeof status === 'number' && status >= 500) throw e;
        if (String(e?.message || '').match(/quota|rate|RESOURCE_EXHAUSTED/i)) throw e;
      }
    }
  }
  throw lastErr || new Error('transcription failed');
}

export const audioInfo = () => ({ audioStrategy, configCasing });
