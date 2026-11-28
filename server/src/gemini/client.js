/**
 * The single Gemini client. Constructed lazily so the server still boots and
 * serves /route and the local-matcher path when no API key is present.
 */
import { GoogleGenAI } from '@google/genai';
import { config, assertGeminiKey } from '../config.js';

let client = null;

export function gemini() {
  if (!client) {
    client = new GoogleGenAI({
      apiKey: assertGeminiKey(),
      httpOptions: { apiVersion: 'v1beta' },
    });
  }
  return client;
}

export const models = config.gemini;
