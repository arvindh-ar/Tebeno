/**
 * Central environment config. The Gemini API key is read HERE and nowhere else.
 * NFR-11: no API key may appear in the front-end bundle, so web/ has no Gemini
 * dependency at all and every model call is proxied through this server.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Load a .env if there is one, and carry on quietly if there is not.
 *
 * TWO locations are searched, nearest first: server/.env, then the repo root
 * .env. The root one matters because `docker compose` only ever reads a .env
 * sitting next to docker-compose.yml - server/.env is invisible to it, and is
 * excluded by .dockerignore on top of that, so a key put there was silently
 * ignored in Docker while working fine under `npm run dev`. Supporting both
 * means one file in one place works however the app is started.
 *
 * This used to be `node --env-file=.env`, which HARD FAILS when the file is
 * missing - and .env is gitignored, so a fresh clone has none. The app would
 * not start at all for anyone who had not created one first. `--env-file-if-
 * exists` is not available on Node 20.16, so the loading lives here instead,
 * which also keeps NFR-11 true: the key is read in this file and nowhere else.
 *
 * Real environment variables WIN over the file, so `docker compose` and CI can
 * inject values without editing anything on disk.
 */
function loadEnvFile() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Nearest first. The first file to define a key wins, and a real
  // environment variable beats both.
  loadOneEnvFile(path.resolve(here, '..', '.env'));          // server/.env
  loadOneEnvFile(path.resolve(here, '..', '..', '.env'));    // repo root .env
}

function loadOneEnvFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return; // no .env is a normal, supported way to run
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line || /^\s*#/.test(line)) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (val.length > 1 && ((val[0] === '"' && val.endsWith('"')) || (val[0] === "'" && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadEnvFile();

const required = (name) => {
  const v = process.env[name];
  if (!v || !v.trim()) return null;
  return v.trim();
};

export const config = {
  port: Number(process.env.PORT) || 8787,
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:5173',

  gemini: {
    apiKey: required('GEMINI_API_KEY'),
    sttModel: process.env.GEMINI_STT_MODEL || 'gemini-3.5-transcribe',
    toolModel: process.env.GEMINI_TOOL_MODEL || 'gemini-3.5-flash-lite',
  },

  osm: {
    osrmBase: process.env.OSRM_BASE || 'https://router.project-osrm.org',
    nominatimBase: process.env.NOMINATIM_BASE || 'https://nominatim.openstreetmap.org',
    overpassBase: process.env.OVERPASS_BASE || 'https://overpass.openstreetmap.fr/api/interpreter',
    // Mirrors tried in order. Measured 2026-11-28, querying real Chennai
    // coordinates - NOT guessed from mirror lists:
    //   overpass.openstreetmap.fr  200, ~0.9s, full global data. WORKS.
    //   overpass-api.de            502 (POST) / 406 (GET). The canonical
    //                              server, kept because it should recover.
    //   overpass.kumi.systems      no response at all.
    //   overpass.private.coffee    no response at all.
    //   overpass.osm.ch            200 but ZERO elements - it is the SWISS
    //                              regional instance. Deliberately NOT used:
    //                              an empty 200 reads as "no flyover here",
    //                              which is a wrong answer, not a failure.
    overpassBases: (
      process.env.OVERPASS_BASES ||
      [
        process.env.OVERPASS_BASE || 'https://overpass.openstreetmap.fr/api/interpreter',
        'https://overpass-api.de/api/interpreter',
      ].join(',')
    ).split(',').map((s) => s.trim()).filter(Boolean),
    userAgent: process.env.OSM_USER_AGENT || 'rider-copilot-hackathon/0.1',
    rateLimitMs: Number(process.env.OSM_RATE_LIMIT_MS) || 1100,
  },
};

/**
 * The app must still boot without a Gemini key: the OSM layer, the local
 * matcher and the Web Speech fallback all work without it (FR-08). We warn
 * loudly instead of exiting so the demo degrades rather than dies.
 */
export function assertGeminiKey() {
  if (!config.gemini.apiKey) {
    const err = new Error(
      'GEMINI_API_KEY is not set in .env (repo root or server/) - Gemini STT and tool routing are disabled. ' +
      'Get a free key at https://aistudio.google.com/apikey'
    );
    err.code = 'NO_GEMINI_KEY';
    err.status = 503;
    throw err;
  }
  return config.gemini.apiKey;
}

export const hasGeminiKey = () => Boolean(config.gemini.apiKey);
