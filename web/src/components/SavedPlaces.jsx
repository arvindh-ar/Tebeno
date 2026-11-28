/**
 * Saved places setup (FR-29).
 *
 * Home plus up to 3 more, editable ONLY while stationary - setting a pin at
 * 40 km/h is exactly the behaviour this product exists to remove. Coordinates
 * stay on the phone; only the computed distance is ever spoken (section 8).
 */
import { useEffect, useState } from 'react';
import * as places from '../state/savedPlaces.js';
import { isStationary } from '../sim/speedMode.js';

export default function SavedPlaces({ speedKmh, onGeocode }) {
  const [saved, setSaved] = useState({ home: null, extra: [] });
  const [label, setLabel] = useState('');
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  useEffect(() => places.subscribe(setSaved), []);

  const stationary = isStationary(speedKmh);

  const useGps = async (asHome) => {
    setBusy(true); setMsg(null);
    try {
      const p = await places.currentPosition();
      if (asHome) places.setHome({ ...p, label: 'Home' });
      else places.addPlace({ ...p, label: label || 'Place' });
      setMsg(`Saved from GPS (±${Math.round(p.accuracyM)}m)`);
      setLabel('');
    } catch (e) {
      setMsg(e.message);
    } finally {
      setBusy(false);
    }
  };

  const useAddress = async (asHome) => {
    if (!address.trim()) return;
    setBusy(true); setMsg(null);
    try {
      // Geocoded ONCE with Nominatim, then cached - the usage policy caps the
      // whole app at 1 request/second.
      const p = await onGeocode(address.trim());
      if (asHome) places.setHome({ ...p, label: 'Home' });
      else places.addPlace({ ...p, label: label || address.trim().slice(0, 20) });
      setMsg(`Saved: ${p.displayName?.slice(0, 48) || 'located'}`);
      setAddress(''); setLabel('');
    } catch (e) {
      setMsg(e.message || 'could not find that address');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 text-sm">
      {!stationary && (
        <p className="rounded-lg border border-amber-700 bg-amber-950/60 px-3 py-2 text-amber-200">
          Saved places can only be changed while stopped. Set speed to 0 in the panel.
        </p>
      )}

      <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="font-semibold">Home</span>
          {saved.home ? (
            <span className="text-xs text-zinc-500 tabular-nums">
              {saved.home.lat.toFixed(4)}, {saved.home.lon.toFixed(4)}
            </span>
          ) : (
            <span className="text-xs text-amber-400">not set</span>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button" disabled={!stationary || busy} onClick={() => useGps(true)}
            className="rounded-lg bg-zinc-800 px-3 py-2 disabled:opacity-40 active:bg-zinc-700"
          >
            Use my GPS
          </button>
          <input
            value={address} onChange={(e) => setAddress(e.target.value)}
            placeholder="or type an address" disabled={!stationary || busy}
            className="min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 disabled:opacity-40"
          />
          <button
            type="button" disabled={!stationary || busy || !address.trim()} onClick={() => useAddress(true)}
            className="rounded-lg bg-green-700 px-3 py-2 disabled:opacity-40 active:bg-green-600"
          >
            Set Home
          </button>
        </div>
      </div>

      <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="font-semibold">Other places</span>
          <span className="text-xs text-zinc-500">
            {saved.extra.length}/{places.MAX_EXTRA_PLACES}
          </span>
        </div>

        {saved.extra.length > 0 && (
          <ul className="mb-2 space-y-1">
            {saved.extra.map((p, i) => (
              <li key={`${p.label}-${i}`} className="flex items-center justify-between rounded bg-zinc-950 px-2 py-1.5">
                <span>{p.label}</span>
                <button
                  type="button" onClick={() => places.removePlace(i)} disabled={!stationary}
                  className="text-xs text-red-400 disabled:opacity-40"
                >
                  remove
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="flex flex-wrap gap-2">
          <input
            value={label} onChange={(e) => setLabel(e.target.value)}
            placeholder="label, e.g. my stand"
            disabled={!stationary || busy || saved.extra.length >= places.MAX_EXTRA_PLACES}
            className="min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 disabled:opacity-40"
          />
          <button
            type="button"
            disabled={!stationary || busy || saved.extra.length >= places.MAX_EXTRA_PLACES}
            onClick={() => useGps(false)}
            className="rounded-lg bg-zinc-800 px-3 py-2 disabled:opacity-40 active:bg-zinc-700"
          >
            Add here
          </button>
        </div>
      </div>

      {msg && <p className="text-xs text-zinc-400">{msg}</p>}
      <p className="text-xs text-zinc-600">
        Coordinates stay on this phone. They are never logged and never sent to Gemini &mdash;
        only the computed distance is spoken.
      </p>
    </div>
  );
}
