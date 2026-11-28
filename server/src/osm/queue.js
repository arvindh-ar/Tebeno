/**
 * One global request queue for ALL OpenStreetMap services.
 *
 * Nominatim's usage policy caps the entire application at 1 request/second,
 * and the public OSRM demo server is "for light use only". So every outbound
 * OSM call - OSRM, Nominatim and Overpass alike - is serialised through this
 * single queue, and every result is cached on disk (FR-15, section 7).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

const CACHE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../.cache'
);

let chain = Promise.resolve();
let lastCallAt = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keyToFile = (key) =>
  path.join(CACHE_DIR, `${key.replace(/[^a-z0-9._-]/gi, '_').slice(0, 180)}.json`);

async function readCache(key) {
  try {
    const raw = await fs.readFile(keyToFile(key), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeCache(key, value) {
  try {
    await fs.mkdir(CACHE_DIR, { recursive: true });
    await fs.writeFile(keyToFile(key), JSON.stringify(value), 'utf8');
  } catch {
    /* cache is best-effort; never fail a request over it */
  }
}

/**
 * Fetch a URL through the shared 1-req/s queue, with a permanent disk cache.
 *
 * @param {string} key   cache key - identical keys never hit the network twice
 * @param {string} url   absolute URL to fetch
 * @param {object} opts  { timeoutMs, headers, method, body, cacheOnly }
 */
export async function osmFetch(key, url, opts = {}) {
  const cached = await readCache(key);
  if (cached) return { ...cached, fromCache: true };

  // NFR-09: when the network is gone, a cache miss must not throw a raw
  // network error at the rider. Callers decide the fallback; we flag it.
  if (opts.cacheOnly) {
    const err = new Error(`cache miss for ${key} and cacheOnly was set`);
    err.code = 'CACHE_MISS';
    throw err;
  }

  const run = async () => {
    const wait = config.osm.rateLimitMs - (Date.now() - lastCallAt);
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 8000);
    try {
      const res = await fetch(url, {
        method: opts.method || 'GET',
        body: opts.body,
        signal: ctrl.signal,
        headers: {
          // Nominatim requires an identifying User-Agent.
          'User-Agent': config.osm.userAgent,
          Accept: 'application/json',
          ...(opts.headers || {}),
        },
      });
      if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
      const json = await res.json();
      await writeCache(key, json);
      return { ...json, fromCache: false };
    } finally {
      clearTimeout(timer);
    }
  };

  // Serialise: each call waits for the previous one to clear the rate gate.
  const result = chain.then(run, run);
  chain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

export const OSM_ATTRIBUTION = '© OpenStreetMap contributors';
