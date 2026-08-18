'use client';

// ============================================================
// The fleet map, on the Today board.
//
// It answers one question the rest of that page cannot: where is
// everything right now. Only machines that are actually checked out
// appear, so a dot is always somebody's rental, and clicking it
// opens their booking.
//
// THE BANNER IS NOT DECORATION. Every position carries the `source`
// it was ingested with, and if any of them is 'simulator' this says
// so, unmissably, and the markers are drawn differently. The
// prototype's map showed invented machines that looked exactly like
// real ones; an operations screen that cries wolf teaches people to
// ignore it. Simulated data may look realistic. It must never look
// real.
//
// Esri World Imagery needs no API key, so this runs with nothing to
// provision. Swap BASEMAPS if that ever changes commercially.
// ============================================================

import { useEffect, useMemo, useRef, useState } from 'react';
// Pinned to v5. v6 loads its worker as an ES module, which Next's
// dev server serves with the wrong MIME type — raster tiles still
// draw, but GeoJSON sources never tile, so geofences silently vanish.
// Namespace import works for both.
import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';

export interface Position {
  machine_id: string;
  code: string;
  display_name: string;
  category: string;
  lat: number;
  lon: number;
  heading_deg: number | null;
  speed_mph: number | null;
  source: 'device' | 'simulator';
  stale: boolean;
  age_seconds: number;
  open_breaches: number;
  booking_code: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  due_back: string | null;
}

export interface Fence {
  id: string;
  label: string;
  kind: 'allowed' | 'exclusion' | 'no_wake';
  ring: [number, number][];
  colour: string | null;
}

const BASEMAPS = [
  {
    id: 'satellite',
    label: 'Satellite',
    tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
    attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
    maxzoom: 19,
  },
  {
    id: 'topo',
    label: 'Topo',
    tiles: ['https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}'],
    attribution: 'USGS The National Map',
    maxzoom: 16,
  },
];

const FENCE_COLOUR: Record<Fence['kind'], string> = {
  allowed: '#5C847C',
  exclusion: '#C0553C',
  no_wake: '#FFB033',
};

export function FleetMap({ positions, fences }: { positions: Position[]; fences: Fence[] }) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const markers = useRef<Map<string, maplibregl.Marker>>(new Map());
  const [basemap, setBasemap] = useState('satellite');
  const [selected, setSelected] = useState<Position | null>(null);
  // Set from the map's own load handler. Effects that touch sources
  // and layers wait on THIS rather than on once('load'), which never
  // fires if the style finished before the effect ran — the reason
  // the fences were invisible the first time round.
  const [ready, setReady] = useState(false);

  const simulated = useMemo(
    () => positions.some((p) => p.source === 'simulator'),
    [positions],
  );

  const style = useMemo<maplibregl.StyleSpecification>(() => ({
    version: 8 as const,
    sources: Object.fromEntries(BASEMAPS.map((b) => [
      b.id,
      { type: 'raster' as const, tiles: b.tiles, tileSize: 256, maxzoom: b.maxzoom, attribution: b.attribution },
    ])),
    layers: BASEMAPS.map((b) => ({
      id: `base-${b.id}`,
      type: 'raster' as const,
      source: b.id,
      layout: { visibility: (b.id === 'satellite' ? 'visible' : 'none') as 'visible' | 'none' },
    })),
  }), []);

  // ── build the map once ─────────────────────────────────────
  useEffect(() => {
    if (!container.current || map.current) return;

    const instance = new maplibregl.Map({
      container: container.current,
      style,
      center: [-111.474, 40.5],
      zoom: 11,
      attributionControl: { compact: true },
    });
    instance.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    instance.addControl(new maplibregl.ScaleControl({ unit: 'imperial' }), 'bottom-left');

    instance.on('load', () => {
      instance.addSource('fences', { type: 'geojson', data: emptyCollection() });
      instance.addLayer({
        id: 'fence-fill', type: 'fill', source: 'fences',
        paint: { 'fill-color': ['get', 'colour'], 'fill-opacity': 0.18 },
      });
      // Two line layers rather than one with a data-driven dash:
      // line-dasharray is NOT a data-driven paint property in
      // MapLibre, so a `case` expression there is silently useless.
      // Solid for the boundary you must stay inside, dashed for the
      // ones you must stay out of.
      instance.addLayer({
        id: 'fence-line-allowed', type: 'line', source: 'fences',
        filter: ['==', ['get', 'kind'], 'allowed'],
        paint: { 'line-color': ['get', 'colour'], 'line-width': 2.5, 'line-opacity': 0.95 },
      });
      instance.addLayer({
        id: 'fence-line-keepout', type: 'line', source: 'fences',
        filter: ['!=', ['get', 'kind'], 'allowed'],
        paint: {
          'line-color': ['get', 'colour'], 'line-width': 2.5,
          'line-opacity': 0.95, 'line-dasharray': [2, 1.6],
        },
      });
      // Fit only after the container has actually settled.
      instance.resize();
      setReady(true);
    });

    map.current = instance;

    const observer = new ResizeObserver(() => instance.resize());
    observer.observe(container.current);

    return () => {
      observer.disconnect();
      instance.remove();
      map.current = null;
      markers.current.clear();
      setReady(false);
    };
  }, [style]);

  // ── basemap switching, without tearing down the layers ─────
  useEffect(() => {
    const instance = map.current;
    if (!instance || !ready) return;
    BASEMAPS.forEach((b) => {
      instance.setLayoutProperty(`base-${b.id}`, 'visibility', b.id === basemap ? 'visible' : 'none');
    });
  }, [basemap, ready]);

  // ── fences ─────────────────────────────────────────────────
  useEffect(() => {
    const instance = map.current;
    if (!instance || !ready) return;
    const source = instance.getSource('fences') as maplibregl.GeoJSONSource | undefined;
    if (source) {
      source.setData({
        type: 'FeatureCollection',
        features: fences.map((fence) => ({
          type: 'Feature' as const,
          properties: {
            label: fence.label,
            kind: fence.kind,
            colour: fence.colour ?? FENCE_COLOUR[fence.kind],
          },
          geometry: {
            type: 'Polygon' as const,
            coordinates: [closeRing(fence.ring)],
          },
        })),
      });
    }
  }, [fences, ready]);

  // ── markers ────────────────────────────────────────────────
  useEffect(() => {
    const instance = map.current;
    if (!instance || !ready) return;

    const seen = new Set<string>();

    positions.forEach((position) => {
      seen.add(position.machine_id);
      let marker = markers.current.get(position.machine_id);

      if (!marker) {
        const element = document.createElement('button');
        element.className = 'mk';
        element.type = 'button';
        element.addEventListener('click', () => setSelected(position));
        marker = new maplibregl.Marker({ element, anchor: 'center' })
          .setLngLat([position.lon, position.lat])
          .addTo(instance);
        markers.current.set(position.machine_id, marker);
      } else {
        marker.setLngLat([position.lon, position.lat]);
      }

      const element = marker.getElement();
      element.className = [
        'mk',
        position.stale ? 'mk--stale' : '',
        position.open_breaches > 0 ? 'mk--breach' : '',
        position.source === 'simulator' ? 'mk--sim' : '',
      ].filter(Boolean).join(' ');
      element.title = `${position.code} · ${position.display_name}` +
        (position.customer_name ? ` · ${position.customer_name}` : '') +
        (position.stale ? ` · last heard ${Math.round(position.age_seconds / 60)} min ago` : '');
      element.innerHTML =
        `<span class="mk__dot" style="transform:rotate(${position.heading_deg ?? 0}deg)"></span>` +
        `<span class="mk__label">${escapeHtml(position.code)}</span>`;
    });

    // Anything that stopped reporting — a returned machine — leaves.
    markers.current.forEach((marker, id) => {
      if (!seen.has(id)) {
        marker.remove();
        markers.current.delete(id);
      }
    });

    if (positions.length > 0) {
      const bounds = new maplibregl.LngLatBounds();
      positions.forEach((p) => bounds.extend([p.lon, p.lat]));
      // Include the fences: a machine sitting in the middle of the
      // permit area with the boundary off-screen tells you nothing.
      fences.forEach((f) => f.ring.forEach((point) => bounds.extend(point)));
      instance.fitBounds(bounds, { padding: 50, maxZoom: 13, duration: 600 });
    }
  }, [positions, fences, ready]);

  if (positions.length === 0) {
    return (
      <div className="card card--pad empty">
        <p>Nothing is out on a rental, so there is nothing to track.</p>
        <p className="small mt-s">
          Check a booking out and it appears here.
        </p>
      </div>
    );
  }

  return (
    <div className="fleetmap">
      {simulated && (
        <div className="fleetmap__warn">
          <strong>Simulated positions.</strong> No trackers are fitted — these machines
          are where <code>scripts/simulate-telemetry.mjs</code> put them, not where they are.
          Every fix and every geofence alert on this map is marked <code>simulator</code> in
          the database.
        </div>
      )}

      <div className="fleetmap__frame">
        <div ref={container} className="fleetmap__canvas" />

        <div className="fleetmap__basemaps">
          {BASEMAPS.map((b) => (
            <button
              key={b.id}
              type="button"
              className={b.id === basemap ? 'on' : ''}
              onClick={() => setBasemap(b.id)}
            >
              {b.label}
            </button>
          ))}
        </div>

        {selected && (
          <div className="fleetmap__card">
            <button
              type="button"
              className="fleetmap__close"
              onClick={() => setSelected(null)}
              aria-label="Close"
            >
              ✕
            </button>
            <strong>{selected.code} · {selected.display_name}</strong>
            <div className="small">
              {selected.customer_name ?? 'No rental'}
              {selected.speed_mph !== null && ` · ${Math.round(selected.speed_mph)} mph`}
              {selected.stale
                ? ` · last heard ${Math.round(selected.age_seconds / 60)} min ago`
                : ''}
            </div>
            {selected.customer_phone && (
              <a className="btn btn--ghost btn--sm mt-s" href={`tel:${selected.customer_phone}`}>
                Call {selected.customer_phone}
              </a>
            )}
            {selected.booking_code && (
              <a className="btn btn--ghost btn--sm mt-s" href={`/bookings/${selected.booking_code}`}>
                Open {selected.booking_code}
              </a>
            )}
          </div>
        )}
      </div>

      <div className="legend mt-s">
        <span><i style={{ background: FENCE_COLOUR.allowed }} />Permit area</span>
        <span><i style={{ background: FENCE_COLOUR.exclusion }} />Private / out of bounds</span>
        <span><i style={{ background: FENCE_COLOUR.no_wake }} />No-wake</span>
        <span><i style={{ background: '#7A828C' }} />Stale fix</span>
      </div>
    </div>
  );
}

function closeRing(ring: [number, number][]): [number, number][] {
  if (ring.length === 0) return ring;
  const [first] = ring;
  const last = ring[ring.length - 1];
  return first[0] === last[0] && first[1] === last[1] ? ring : [...ring, first];
}

function emptyCollection(): GeoJSON.FeatureCollection {
  return { type: 'FeatureCollection', features: [] };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
