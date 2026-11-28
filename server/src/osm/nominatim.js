/**
 * Nominatim geocoding. Free, but capped at 1 request/second for the WHOLE app
 * and requires a custom User-Agent - both enforced by osm/queue.js. Every
 * result is cached permanently (FR-15).
 */
import { osmFetch } from './queue.js';
import { config } from '../config.js';

/** Place name -> { lat, lon, displayName } */
export async function geocode(placeName, { viewbox = '80.15,13.12,80.30,12.95' } = {}) {
  const q = placeName.trim();
  const url =
    `${config.osm.nominatimBase}/search?` +
    new URLSearchParams({
      q,
      format: 'jsonv2',
      limit: '1',
      // Bias to Chennai so "T. Nagar" doesn't resolve to another state.
      viewbox,
      bounded: '0',
      countrycodes: 'in',
    });

  const res = await osmFetch(`geocode_${q.toLowerCase()}`, url);
  const hit = Array.isArray(res) ? res[0] : res['0'];
  if (!hit) throw Object.assign(new Error(`no geocode result for "${q}"`), { code: 'NO_GEOCODE' });

  return {
    lat: Number(hit.lat),
    lon: Number(hit.lon),
    displayName: hit.display_name,
  };
}

/** Coordinates -> a short, speakable place name. */
export async function reverseGeocode(lat, lon) {
  const url =
    `${config.osm.nominatimBase}/reverse?` +
    new URLSearchParams({ lat: String(lat), lon: String(lon), format: 'jsonv2', zoom: '16' });

  const res = await osmFetch(`reverse_${lat.toFixed(4)}_${lon.toFixed(4)}`, url);
  const a = res.address || {};
  // Prefer the smallest meaningful unit - that's what a rider actually says.
  const short = a.suburb || a.neighbourhood || a.road || a.city_district || a.city || res.name;
  return { shortName: short || 'current location', displayName: res.display_name };
}
