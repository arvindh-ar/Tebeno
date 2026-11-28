/**
 * The map, for the demo.
 *
 * The product's whole argument is that the rider should NOT look at this. So
 * the map is not a rider feature - it is the thing that lets an audience see
 * what the rider is hearing, and check that the voice answer matches reality.
 * That is why the next turn is marked and pulses while the app is speaking
 * about it: the sync between voice and map is the claim being demonstrated.
 *
 * Leaflet is driven imperatively rather than through react-leaflet: the map
 * updates twice a second from playback, and rebuilding a React tree at that
 * rate to move one marker is wasted work.
 */
import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

/** Dark, low-contrast tiles: the route and the markers should dominate. */
const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

export default function RouteMap({
  route,
  position,
  progressM,
  nextStep,
  speaking,
  follow = true,
  flip = false,
  height = '38vh',
}) {
  const elRef = useRef(null);
  const mapRef = useRef(null);
  const layersRef = useRef({});

  // --- create the map once
  useEffect(() => {
    if (mapRef.current || !elRef.current) return undefined;
    const map = L.map(elRef.current, {
      zoomControl: true,
      attributionControl: true,
      // A rider never touches this; a presenter might. Keep it calm.
      scrollWheelZoom: false,
    }).setView([13.05, 80.24], 13);

    L.tileLayer(TILES, {
      maxZoom: 19,
      // OpenStreetMap requires visible attribution. Do not remove.
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);

    mapRef.current = map;
    return () => {
      map.remove();
      mapRef.current = null;
      layersRef.current = {};
    };
  }, []);

  // --- draw the route whenever it changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !route?.geometry?.length) return;

    const l = layersRef.current;
    [l.line, l.done, l.start, l.end].forEach((x) => x && map.removeLayer(x));

    const latlngs = route.geometry.map((p) => [p.lat, p.lon]);
    l.line = L.polyline(latlngs, { color: '#52525b', weight: 5, opacity: 0.9 }).addTo(map);
    // The travelled part, drawn over the top so progress is visible at a glance.
    l.done = L.polyline([], { color: '#22c55e', weight: 5, opacity: 0.95 }).addTo(map);

    l.start = L.circleMarker(latlngs[0], {
      radius: 6, color: '#a1a1aa', fillColor: '#27272a', fillOpacity: 1, weight: 2,
    }).addTo(map).bindTooltip('Start');
    l.end = L.circleMarker(latlngs[latlngs.length - 1], {
      radius: 7, color: '#f59e0b', fillColor: '#78350f', fillOpacity: 1, weight: 3,
    }).addTo(map).bindTooltip('Drop');

    map.fitBounds(l.line.getBounds(), { padding: [28, 28] });
  }, [route]);

  // --- move the rider marker, and redraw the travelled portion
  useEffect(() => {
    const map = mapRef.current;
    const l = layersRef.current;
    if (!map || !position || !route?.geometry?.length) return;

    if (!l.rider) {
      l.rider = L.circleMarker([position.lat, position.lon], {
        radius: 9, color: '#ffffff', weight: 3,
        fillColor: '#22c55e', fillOpacity: 1,
      }).addTo(map).bindTooltip('You', { permanent: false });
    } else {
      l.rider.setLatLng([position.lat, position.lon]);
    }
    l.rider.bringToFront();

    // Travelled portion: every geometry point up to progressM, plus the exact
    // current position so the green line always meets the marker.
    if (l.done) {
      const done = [];
      let acc = 0;
      const g = route.geometry;
      for (let i = 1; i < g.length && acc <= progressM; i++) {
        done.push([g[i - 1].lat, g[i - 1].lon]);
        acc += metres(g[i - 1], g[i]);
      }
      done.push([position.lat, position.lon]);
      l.done.setLatLngs(done);
    }

    if (follow) map.panTo([position.lat, position.lon], { animate: true, duration: 0.4 });
  }, [position, progressM, route, follow]);

  // --- the next turn: marked always, pulsing while the app speaks about it
  useEffect(() => {
    const map = mapRef.current;
    const l = layersRef.current;
    if (!map) return;

    if (!nextStep?.location) {
      if (l.turn) { map.removeLayer(l.turn); l.turn = null; }
      return;
    }
    const at = [nextStep.location.lat, nextStep.location.lon];
    if (!l.turn) {
      l.turn = L.circleMarker(at, {
        radius: 8, color: '#38bdf8', weight: 3,
        fillColor: '#0c4a6e', fillOpacity: 1, className: 'turn-marker',
      }).addTo(map);
    } else {
      l.turn.setLatLng(at);
    }
    l.turn.bindTooltip(nextStep.instruction || 'Next turn', { direction: 'top' });
    // The pulse is the sync cue: it fires exactly while the answer is spoken.
    const el = l.turn.getElement();
    if (el) el.classList.toggle('turn-pulse', Boolean(speaking));
  }, [nextStep, speaking]);

  return (
    <div className="relative">
      {/* The Chennai routes all run north to south, so a north-up map puts the
          start at the top and the drop at the bottom. `flip` turns the map 180
          degrees so the destination is ahead of the rider, the way a car
          navigator orients itself. Controls and tooltips are counter-rotated
          in CSS so they stay readable; the street names baked into the tile
          images cannot be, and will read upside down. */}
      <div
        className={flip ? 'map-flipped' : undefined}
        style={flip ? { transform: 'rotate(180deg)' } : undefined}
      >
        <div ref={elRef} style={{ height }} className="w-full rounded-2xl border border-zinc-800" />
      </div>
      {!route ? (
        <div className="absolute inset-0 flex items-center justify-center rounded-2xl bg-zinc-950/70 text-sm text-zinc-400">
          Loading route…
        </div>
      ) : null}
    </div>
  );
}

function metres(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
