/**
 * Saved places (FR-29).
 *
 * Home plus up to 3 more, set only while stationary. Coordinates are stored
 * ON THE PHONE ONLY (localStorage) - they are never logged, never sent to
 * Gemini, and never leave the device except as a /intent request body the
 * server uses to compute a distance and then discards (section 8).
 */

const KEY = 'rider-copilot.places.v1';
export const MAX_EXTRA_PLACES = 3;

let listeners = new Set();

function read() {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? JSON.parse(raw) : { home: null, extra: [] };
  } catch {
    return { home: null, extra: [] };
  }
}

function write(v) {
  try { localStorage.setItem(KEY, JSON.stringify(v)); } catch { /* private mode */ }
  listeners.forEach((fn) => fn(v));
}

export const getPlaces = () => read();
export const getHome = () => read().home;

/** @param {{lat:number, lon:number, label?:string}} place */
export function setHome(place) {
  if (!place?.lat || !place?.lon) throw new Error('home needs lat and lon');
  const v = read();
  v.home = { lat: Number(place.lat), lon: Number(place.lon), label: place.label || 'Home' };
  write(v);
  return v.home;
}

export function addPlace(place) {
  const v = read();
  if (v.extra.length >= MAX_EXTRA_PLACES) {
    throw new Error(`at most ${MAX_EXTRA_PLACES} extra places`);
  }
  v.extra = [...v.extra, { lat: Number(place.lat), lon: Number(place.lon), label: place.label || 'Place' }];
  write(v);
  return v.extra;
}

export function removePlace(index) {
  const v = read();
  v.extra = v.extra.filter((_, i) => i !== index);
  write(v);
}

export function clearAll() {
  write({ home: null, extra: [] });
}

export function subscribe(fn) {
  listeners.add(fn);
  fn(read());
  return () => listeners.delete(fn);
}

/** Current GPS position, for the "use my location" button on the setup screen. */
export function currentPosition({ timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('geolocation unavailable'));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, accuracyM: p.coords.accuracy }),
      (e) => reject(new Error(e.message || 'geolocation failed')),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 }
    );
  });
}
