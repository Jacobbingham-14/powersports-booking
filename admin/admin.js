/* ============================================================
   OPERATOR COMMAND CENTER — views
   Same architecture as the customer app: hash router, view
   functions that render into a root, no framework, no build.
   Components come from ../styles.css wherever one already exists.
   ============================================================ */

const $  = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
const root = () => $('#view');

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtHMS(sec) {
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return h ? h + 'h ' + m + 'm' : m + 'm';
}
let toastT;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('toast--on');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('toast--on'), 2600);
}

/* selection state shared by the map and the telemetry drawer */
let selectedVeh = null;
let openRes = null;

/* ============================================================
   ROUTER
   ============================================================ */
const ROUTES = [
  { id: '',            title: 'Live Dispatch',        icon: '📡', view: viewDispatch, flush: true },
  { id: 'fleet',       title: 'Fleet & Maintenance',  icon: '🔧', view: viewFleet },
  { id: 'calendar',    title: 'Reservation Grid',     icon: '🗓',  view: viewCalendar },
  { id: 'reservation', title: 'Reservation & CRM',    icon: '👤', view: viewReservation },
  { id: 'pricing',     title: 'Pricing & Rules',      icon: '⚙️', view: viewPricing }
];

function router() {
  const head = (location.hash.replace(/^#\/?/, '').split('/')[0]) || '';
  const r = ROUTES.find(x => x.id === head) || ROUTES[0];
  $('#viewTitle').textContent = r.title;
  const body = $('#view');
  // the map holds a WebGL context and its own listeners — clearing innerHTML
  // alone would leak it, so tear it down before the container disappears
  destroyMap();
  body.className = 'acbody' + (r.flush ? ' acbody--flush' : '');
  body.innerHTML = '';
  r.view();
  $$('.acnav__list a').forEach(a =>
    a.toggleAttribute('aria-current', a.dataset.route === r.id));
  $$('.acnav__list a').forEach(a => {
    if (a.dataset.route === r.id) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}
window.addEventListener('hashchange', router);

/* ============================================================
   MODULE 1 — LIVE DISPATCH MAP
   ============================================================ */
function viewDispatch() {
  root().innerHTML = `
    <div class="dispatch">
      <div class="maprail">
        <div class="map" id="map"></div>
        <div class="maphud">
          <div class="panel">
            <span class="eyebrow">Status</span>
            <!-- swatches use the map palette, not the themed ramp, so the
                 legend matches the pins it is explaining -->
            <div class="maplegend mt-s">
              <span><i style="background:var(--map-ok)"></i> Nominal</span>
              <span><i style="background:var(--map-warn)"></i> Low fuel / warning</span>
              <span><i style="background:var(--map-crit)"></i> Breach / mechanical</span>
              <span><i style="background:var(--map-idle)"></i> Idle in yard</span>
            </div>
          </div>
        </div>
        <div class="mapstats" id="mapStats"></div>
        <div class="maptoggle">
          <div class="maptoggle__grp" role="group" aria-label="Map type">
            <span class="maptoggle__lbl" aria-hidden="true">Map type</span>
            ${BASEMAPS.map(b => `<button type="button" data-base="${b.id}" aria-pressed="${b.id === activeBase}">${b.label}</button>`).join('')}
          </div>
          <div class="maptoggle__grp" role="group" aria-label="Map tools">
            <button type="button" id="mapDim" aria-pressed="true">Glare guard</button>
            <button type="button" id="mapFit">Fit fleet</button>
          </div>
        </div>
        <aside class="tel" id="tel" aria-label="Vehicle telemetry"></aside>
      </div>
      <section class="feed" aria-label="Alerts">
        <div class="feed__hd">
          <h2>Alerts &amp; actions</h2>
          <span class="livedot" style="margin-left:auto">Live</span>
        </div>
        <div class="feed__list" id="feedList"></div>
      </section>
    </div>`;

  drawMap(); drawStats(); drawFeed();
  if (selectedVeh) openTelemetry(selectedVeh, true);

  // #map is rebuilt on every route change, so re-sync it to the active theme
  const dark = currentTheme() === 'dark';
  $('#map').classList.toggle('map--plain', !dark);
  $('#mapDim').setAttribute('aria-pressed', String(dark));

  $$('[data-base]').forEach(b => b.addEventListener('click', () => setBasemap(b.dataset.base)));
  setBasemap(activeBase);

  $('#mapDim').addEventListener('click', e => {
    const on = e.target.getAttribute('aria-pressed') === 'true';
    e.target.setAttribute('aria-pressed', String(!on));
    $('#map').classList.toggle('map--plain', on);
  });
  $('#mapFit').addEventListener('click', () => {
    if (!map || !mapReady) return;
    const live = FLEET.filter(v => v.t);
    if (!live.length) return;
    const b = new maplibregl.LngLatBounds();
    live.forEach(v => b.extend([v.t.lon, v.t.lat]));
    map.fitBounds(b, { padding: 90, maxZoom: 14, duration: 600 });
  });
}

/* ============================================================
   BASEMAP
   Esri World Imagery needs no API key, so this runs today with
   nothing to provision. Swap SAT_STYLE.sources.sat.tiles for
   Mapbox or MapTiler when you have a token — everything else here
   is provider-agnostic because it is all lat/lon + GeoJSON.
   ============================================================ */
const BASEMAPS = [
  { id: 'sat', label: 'Satellite', maxzoom: 19,
    tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
    attribution: 'Imagery © Esri, Maxar, Earthstar Geographics' },

  // USGS is public domain and US-wide — actual topo quads with contours and
  // named trails, which is what matters for routing a machine off-pavement.
  { id: 'topo', label: 'Topo', maxzoom: 16,
    tiles: ['https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}'],
    attribution: 'USGS The National Map' },

  { id: 'hybrid', label: 'Hybrid', maxzoom: 16,
    tiles: ['https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer/tile/{z}/{y}/{x}'],
    attribution: 'USGS The National Map' }
];
let activeBase = 'sat';

/* All three basemaps ship in the style and we toggle visibility. Swapping the
   whole style instead would tear down the geofence layers and every marker. */
const SAT_STYLE = {
  version: 8,
  sources: BASEMAPS.reduce((acc, b) => {
    acc[b.id] = { type: 'raster', tileSize: 256, maxzoom: b.maxzoom, tiles: b.tiles, attribution: b.attribution };
    return acc;
  }, {}),
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#0C1211' } }].concat(
    BASEMAPS.map(b => ({
      id: 'base-' + b.id, type: 'raster', source: b.id,
      layout: { visibility: b.id === 'sat' ? 'visible' : 'none' }
    })))
};

function setBasemap(id) {
  activeBase = id;
  if (map && mapReady) {
    BASEMAPS.forEach(b =>
      map.setLayoutProperty('base-' + b.id, 'visibility', b.id === id ? 'visible' : 'none'));
  }
  $$('[data-base]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.base === id)));
  // topo is already flat and pale; the glare scrim is tuned for imagery
  const m = $('#map');
  if (m) m.classList.toggle('map--topo', id === 'topo');
}

/* Zone colors are the map-overlay palette from admin.css, hardcoded here
   because MapLibre paint properties cannot read CSS custom properties.
   Keep these in sync with --map-ok / --map-warn / --map-crit. */
const FENCE_PAINT = {
  allowed: { fill: '#5CE0A0', line: '#5CE0A0', fillOpacity: 0.10 },
  nowake:  { fill: '#FFC24D', line: '#FFC24D', fillOpacity: 0.12 },
  // out of bounds is the one a dispatcher must never miss — weight it heaviest
  oob:     { fill: '#FF6B45', line: '#FF6B45', fillOpacity: 0.18 }
};

let map = null, mapReady = false, pins = {};

/** GeoJSON rings must repeat the first coordinate to close. */
function fenceGeoJSON() {
  return {
    type: 'FeatureCollection',
    features: GEOFENCES.map(g => ({
      type: 'Feature',
      properties: { id: g.id, kind: g.kind, label: g.label },
      geometry: { type: 'Polygon', coordinates: [g.ring.concat([g.ring[0]])] }
    }))
  };
}

function drawMap() {
  const host = $('#map');
  if (!host) return;
  if (map) { updatePins(); return; }

  mapReady = false; pins = {};
  map = new maplibregl.Map({
    container: host,
    style: SAT_STYLE,
    center: [(MAP_BOUNDS.west + MAP_BOUNDS.east) / 2, (MAP_BOUNDS.south + MAP_BOUNDS.north) / 2],
    zoom: 11.4,
    attributionControl: { compact: true },
    preserveDrawingBuffer: true   // lets the canvas be read back (imagery sampling, exports)
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'imperial' }), 'bottom-right');

  map.on('load', () => {
    map.addSource('fences', { type: 'geojson', data: fenceGeoJSON() });

    Object.entries(FENCE_PAINT).forEach(([kind, c]) => {
      map.addLayer({
        id: 'fence-fill-' + kind, type: 'fill', source: 'fences',
        filter: ['==', ['get', 'kind'], kind],
        paint: { 'fill-color': c.fill, 'fill-opacity': c.fillOpacity }
      });
      map.addLayer({
        id: 'fence-line-' + kind, type: 'line', source: 'fences',
        filter: ['==', ['get', 'kind'], kind],
        paint: { 'line-color': c.line, 'line-width': 2.6, 'line-dasharray': [3, 2], 'line-opacity': 1 }
      });
    });

    // Fence labels as HTML markers, not a symbol layer: symbol layers need a
    // glyph/font endpoint, and a keyless raster style has none. This keeps the
    // basemap swappable without dragging in a font server.
    GEOFENCES.forEach(g => {
      const el = document.createElement('div');
      el.className = 'geolabel geolabel--' + g.kind;
      el.textContent = g.label;
      new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat(ringCentroid(g.ring)).addTo(map);
    });

    mapReady = true;
    setBasemap(activeBase);
    map.resize();          // container may not have settled when the map was built
    updatePins();
  });

  // keep the canvas matched to the pane as the drawer and window change size
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => { if (map) map.resize(); });
    ro.observe(host);
  }
}

/** Area-weighted polygon centroid, so labels sit inside concave rings. */
function ringCentroid(ring) {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x0, y0] = ring[j], [x1, y1] = ring[i];
    const f = x0 * y1 - x1 * y0;
    a += f; cx += (x0 + x1) * f; cy += (y0 + y1) * f;
  }
  if (!a) return ring[0];
  return [cx / (3 * a), cy / (3 * a)];
}

/** Markers are created once and moved thereafter — never rebuilt per tick. */
function updatePins() {
  if (!map || !mapReady) return;
  FLEET.filter(v => v.t).forEach(v => {
    const st = v.state === 'active' ? vehStatus(v) : 'idle';
    let pin = pins[v.id];

    if (!pin) {
      const el = document.createElement('div');
      el.className = 'vpin';
      el.innerHTML = '<span class="vpin__dot"><span class="vpin__head"></span></span>' +
                     '<span class="vpin__id">' + esc(v.id) + '</span>';
      el.addEventListener('click', ev => { ev.stopPropagation(); openTelemetry(v.id); });
      pin = pins[v.id] = { el, marker: new maplibregl.Marker({ element: el, anchor: 'left' }).setLngLat([v.t.lon, v.t.lat]).addTo(map) };
    }

    pin.marker.setLngLat([v.t.lon, v.t.lat]);
    // classList, never `className =` — MapLibre puts its own .maplibregl-marker
    // class on this element and that class is what positions it. Replacing the
    // whole string drops it and the pin falls out of the map's coordinate space.
    pin.el.classList.remove('vpin--ok', 'vpin--warn', 'vpin--crit', 'vpin--idle');
    pin.el.classList.add('vpin--' + st);
    pin.el.classList.toggle('vpin--sel', selectedVeh === v.id);
    const head = pin.el.querySelector('.vpin__head');
    if (head) {
      head.style.display = v.state === 'active' ? '' : 'none';
      head.style.transform = 'rotate(' + v.t.heading.toFixed(0) + 'deg)';
    }
  });
}

function destroyMap() {
  if (map) { map.remove(); map = null; mapReady = false; pins = {}; }
}

function drawStats() {
  const host = $('#mapStats');
  if (!host) return;
  const act = FLEET.filter(v => v.state === 'active');
  const n = k => act.filter(v => vehStatus(v) === k).length;
  host.innerHTML = `
    <div class="mapstat"><b>${act.length}</b><span>On trail</span></div>
    <div class="mapstat mapstat--warn"><b>${n('warn')}</b><span>Warning</span></div>
    <div class="mapstat mapstat--crit"><b>${n('crit')}</b><span>Critical</span></div>`;
}

/* ============================================================
   MODULE 3 — ALERT FEED
   ============================================================ */
let feedSig = '';
function drawFeed(force) {
  const host = $('#feedList');
  if (!host) return;
  // only rebuild when the list actually changed — otherwise an operator
  // mid-click on "Acknowledge" loses the button out from under them
  const sig = ALERTS.map(a => a.id).join(',');
  if (!force && sig === feedSig && host.children.length) {
    $$('.alert__time', host).forEach((el, i) => { if (ALERTS[i]) el.textContent = relTime(ALERTS[i].at); });
    return;
  }
  feedSig = sig;
  if (!ALERTS.length) {
    host.innerHTML = '<p class="small" style="padding:14px">Nothing flagged. All units nominal.</p>';
    return;
  }
  host.innerHTML = ALERTS.map(a => {
    const rule = ALERT_RULES[a.rule] || { sev: 'info', label: a.rule };
    return `
    <article class="alert alert--${rule.sev}${a.fresh ? ' alert--new' : ''}" data-veh="${a.veh}" data-alert="${a.id}">
      <div class="alert__top">
        <span class="alert__veh">${esc(a.veh)}</span>
        <span class="chip chip--${rule.sev === 'crit' ? 'rust' : rule.sev === 'warn' ? 'amber' : 'ghost'}">${esc(rule.label)}</span>
        <span class="alert__time">${relTime(a.at)}</span>
      </div>
      <p class="alert__msg">${esc(a.msg)}</p>
      <div class="alert__acts">
        <button class="btn btn--ghost btn--sm" data-act="locate">Locate</button>
        <button class="btn btn--quiet btn--sm" data-act="ack">Acknowledge</button>
      </div>
    </article>`;
  }).join('');
  ALERTS.forEach(a => delete a.fresh);

  $$('.alert', host).forEach(el => {
    el.addEventListener('click', e => {
      const act = e.target.dataset && e.target.dataset.act;
      if (act === 'ack') {
        e.stopPropagation();
        ALERTS = ALERTS.filter(x => x.id !== el.dataset.alert);
        drawFeed(true); toast('Alert acknowledged');
        return;
      }
      openTelemetry(el.dataset.veh);
    });
  });
}

/* ============================================================
   MODULE 2 — TELEMETRY DRAWER  (+ MODULE 4 unit ops)
   ============================================================ */
function openTelemetry(vehId, silent) {
  const v = FLEET.find(x => x.id === vehId);
  const tel = $('#tel');
  if (!v || !tel) return;
  selectedVeh = vehId;
  tel.classList.add('tel--open');   // before render: patchTelemetry() skips closed drawers,
  renderTelemetry();                // so opening first is what fills the initial values
  if (!silent) drawMap();
}

function closeTelemetry() {
  selectedVeh = null;
  const tel = $('#tel');
  if (tel) tel.classList.remove('tel--open');
  updatePins();
}

function renderTelemetry() {
  const tel = $('#tel');
  const v = FLEET.find(x => x.id === selectedVeh);
  if (!tel || !v) return;
  const t = v.t;

  if (!t) {
    tel.innerHTML = `
      <div class="tel__hd">
        <div><div class="tel__id">${esc(v.id)}</div><p class="tel__model">${esc(v.model)}</p></div>
        <button class="tel__x" id="telX" aria-label="Close">✕</button>
      </div>
      <div class="tel__body"><p class="lede">No telemetry. This unit is <b>${esc(v.state)}</b> — the dongle reports only when the ignition is live.</p></div>`;
    $('#telX').addEventListener('click', closeTelemetry);
    return;
  }

  const st = vehStatus(v);
  const c = v.contract;
  const fuelCls = t.fuel <= 15 ? 'can__fill--crit' : t.fuel <= 25 ? 'can__fill--warn' : '';
  const oilCls  = t.oil  <= 40 ? 'can__fill--crit' : t.oil  <= 60 ? 'can__fill--warn' : '';
  const rpmPct  = Math.min(100, (t.rpm / 9000) * 100);
  const rpmCls  = t.rpm > 8200 ? 'can__fill--crit' : t.rpm > 7000 ? 'can__fill--warn' : '';

  tel.innerHTML = `
    <div class="tel__hd">
      <div>
        <div class="tel__id">${esc(v.id)}</div>
        <p class="tel__model">${esc(v.model)}</p>
      </div>
      <button class="tel__x" id="telX" aria-label="Close telemetry">✕</button>
    </div>

    <div class="tel__body">
      <div class="flexrow" data-live="chips"></div>

      <section class="tel__sec">
        <span class="eyebrow">Trip record</span>
        <dl class="trip">
          <div><dt>Distance</dt><dd><span data-live="distance"></span><small>mi</small></dd></div>
          <div><dt>Moving time</dt><dd data-live="moving"></dd></div>
          <div><dt>Top speed</dt><dd><span data-live="top"></span><small>mph</small></dd></div>
          <div><dt>Avg speed</dt><dd><span data-live="avg"></span><small>mph</small></dd></div>
          <div><dt>Elev gain</dt><dd>${t.elevGain.toLocaleString()}<small>ft</small></dd></div>
          <div data-live="latbox"><dt>Peak lateral</dt>
            <dd><span data-live="lat"></span><small>g</small></dd></div>
        </dl>
      </section>

      <section class="tel__sec">
        <span class="eyebrow">Live CAN bus</span>
        <div class="can">
          <div class="can__row">
            <div class="can__lbl">Fuel level <span class="can__val" data-live="fuelv"></span></div>
            <div class="can__bar"><div class="can__fill" data-live="fuelb"></div></div>
          </div>
          <div class="can__row">
            <div class="can__lbl">Oil level <span class="can__val" data-live="oilv"></span></div>
            <div class="can__bar"><div class="can__fill" data-live="oilb"></div></div>
          </div>
          <div class="can__row">
            <div class="can__lbl">Engine RPM <span class="can__val" data-live="rpmv"></span></div>
            <div class="can__bar">
              <div class="can__fill" data-live="rpmb"></div>
              <div class="can__redline" style="left:91%"></div>
            </div>
          </div>
          <div class="can__grid">
            <div class="can__row">
              <div class="can__lbl">Wheel angle <span class="can__val" data-live="wheelv"></span></div>
              <p class="small" style="margin:0" data-live="wheeln"></p>
            </div>
            <div data-live="wheelg"></div>
          </div>
        </div>
      </section>

      <section class="tel__sec">
        <span class="eyebrow">Speed over the trip</span>
        <div data-live="spark"></div>
      </section>

      <section class="tel__sec">
        <span class="eyebrow">Unit operations</span>
        ${unitOps(v)}
      </section>

      <section class="tel__sec">
        <span class="eyebrow">Contract linkage</span>
        ${c ? `
        <div class="link-row"><span>Contract</span><span>${esc(c.id)}</span></div>
        <div class="link-row"><span>Customer</span><span>${esc(c.customer)}</span></div>
        <div class="link-row"><span>Out since</span><span>${esc(c.start)}</span></div>
        <div class="link-row"><span>GPS</span><span class="gps" data-live="gps"></span></div>
        <a class="btn btn--ghost btn--sm btn--block mt-s" href="#/reservation/${esc(c.id)}">Open reservation →</a>
        ` : `<p class="small">No active contract — unit is staged in the yard.</p>
             <div class="link-row"><span>GPS</span><span class="gps" data-live="gps"></span></div>`}
      </section>
    </div>`;

  $('#telX').addEventListener('click', closeTelemetry);
  wireOps(v);
  patchTelemetry();
}

/* Values tick every 3s. Re-rendering the whole drawer on each tick would
   destroy the buttons an operator is reaching for mid-click, so only the
   volatile nodes are patched — structure and event handlers survive. */
function patchTelemetry() {
  const tel = $('#tel');
  const v = FLEET.find(x => x.id === selectedVeh);
  if (!tel || !v || !v.t || !tel.classList.contains('tel--open')) return;
  const t = v.t;
  const set = (k, val) => { const el = tel.querySelector('[data-live="' + k + '"]'); if (el) el.textContent = val; };
  const st = vehStatus(v);

  const chips = tel.querySelector('[data-live="chips"]');
  if (chips) chips.innerHTML =
    `<span class="chip chip--${st === 'crit' ? 'rust' : st === 'warn' ? 'amber' : ''}">${
      st === 'crit' ? 'Critical' : st === 'warn' ? 'Warning' : 'Nominal'}</span>` +
    (t.breach ? '<span class="chip chip--rust">Outside geofence</span>' : '') +
    `<span class="chip chip--ghost">${t.speed.toFixed(1)} mph now</span>`;

  set('distance', t.distance.toFixed(1));
  set('moving', fmtHMS(t.movingSec));
  set('top', t.topSpeed.toFixed(1));
  set('avg', t.avgSpeed.toFixed(1));
  set('lat', t.peakLat.toFixed(2));
  const latbox = tel.querySelector('[data-live="latbox"]');
  if (latbox) latbox.classList.toggle('trip__hot', t.peakLat > 1.5);

  const bar = (k, pct, cls) => {
    const el = tel.querySelector('[data-live="' + k + '"]');
    if (!el) return;
    el.style.width = Math.max(0, Math.min(100, pct)) + '%';
    el.className = 'can__fill' + (cls ? ' ' + cls : '');
  };
  set('fuelv', t.fuel.toFixed(0) + '%');
  bar('fuelb', t.fuel, t.fuel <= 15 ? 'can__fill--crit' : t.fuel <= 25 ? 'can__fill--warn' : '');
  set('oilv', t.oil.toFixed(0) + '%');
  bar('oilb', t.oil, t.oil <= 40 ? 'can__fill--crit' : t.oil <= 60 ? 'can__fill--warn' : '');
  set('rpmv', t.rpm.toLocaleString());
  bar('rpmb', (t.rpm / 9000) * 100, t.rpm > 8200 ? 'can__fill--crit' : t.rpm > 7000 ? 'can__fill--warn' : '');

  set('wheelv', (t.wheel > 0 ? '+' : '') + t.wheel.toFixed(0) + '°');
  set('wheeln', Math.abs(t.wheel) > 25 ? 'Hard steering input' : 'Within normal range');
  const wg = tel.querySelector('[data-live="wheelg"]');
  if (wg) wg.innerHTML = wheelGauge(t.wheel);
  const sp = tel.querySelector('[data-live="spark"]');
  if (sp) sp.innerHTML = sparkline(t.history, t.topSpeed);
  set('gps', t.lat.toFixed(5) + ', ' + t.lon.toFixed(5));
}

function wheelGauge(deg) {
  const a = Math.max(-40, Math.min(40, deg));
  const rad = ((a - 90) * Math.PI) / 180;
  const x = 48 + Math.cos(rad) * 30, y = 46 + Math.sin(rad) * 30;
  return `
  <div class="wheel">
    <svg viewBox="0 0 96 62" aria-label="Wheel angle ${a.toFixed(0)} degrees">
      <path class="wheel__arc" d="M14,46 A34,34 0 0 1 82,46"/>
      <line class="wheel__needle" x1="48" y1="46" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}"/>
      <circle cx="48" cy="46" r="3" fill="var(--amber)"/>
      <text class="wheel__deg" x="48" y="60">${a > 0 ? '+' : ''}${a.toFixed(0)}°</text>
    </svg>
  </div>`;
}

function sparkline(hist, peak) {
  const w = 340, h = 72, pad = 4;
  const max = Math.max(10, ...hist);
  const pts = hist.map((v, i) => {
    const x = pad + (i / Math.max(1, hist.length - 1)) * (w - pad * 2);
    const y = h - pad - (v / max) * (h - pad * 2);
    return [x, y];
  });
  const line = pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
  const area = `${pad},${h - pad} ${line} ${(w - pad)},${h - pad}`;
  const peakY = h - pad - (peak / max) * (h - pad * 2);
  return `
  <div class="spark">
    <svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Speed over the trip">
      <polygon class="spark__area" points="${area}"/>
      <line class="spark__peak" x1="${pad}" y1="${peakY.toFixed(1)}" x2="${w - pad}" y2="${peakY.toFixed(1)}"/>
      <polyline class="spark__line" points="${line}"/>
    </svg>
    <div class="spread" style="margin-top:4px">
      <span class="small">Trip start</span>
      <span class="small">Peak ${peak.toFixed(1)} mph</span>
      <span class="small">Now</span>
    </div>
  </div>`;
}

/* ── MODULE 4 — check-in/out, deposit, waiver ────────────────── */
function unitOps(v) {
  const c = v.contract;
  if (!c) return '<p class="small">Staged. Ops checklist starts at check-out.</p>';

  const dep = c.deposit === 'held';
  const wav = c.waiver === 'signed';
  const photos = c.photos || 0;

  return `
  <div class="ops">
    <div class="opsrow">
      <span class="opsrow__ico opsrow__ico--${dep ? 'ok' : 'crit'}">${dep ? '✓' : '!'}</span>
      <span class="opsrow__txt">
        <b>${dep ? '$1,000 hold active' : '$1,000 hold NOT captured'}</b>
        <span>${dep ? 'Stripe pre-auth · expires in 5 days' : 'Unit left on a pending authorization'}</span>
      </span>
      ${dep ? '<button class="btn btn--ghost btn--sm" data-op="capture">Capture</button>'
            : '<button class="btn btn--rust btn--sm" data-op="retry">Retry hold</button>'}
    </div>

    <div class="opsrow">
      <span class="opsrow__ico opsrow__ico--${wav ? 'ok' : 'crit'}">${wav ? '✓' : '!'}</span>
      <span class="opsrow__txt">
        <b>${wav ? 'Waiver signed' : 'Waiver missing'}</b>
        <span>${wav ? 'Linked to ' + esc(c.customer) + ' · e-signature on file' : 'Do not release this unit'}</span>
      </span>
      ${wav ? '<button class="btn btn--quiet btn--sm" data-op="waiver">View</button>' : ''}
    </div>

    <div class="opsrow" style="display:grid;gap:9px">
      <div class="flexrow" style="width:100%">
        <span class="opsrow__ico opsrow__ico--${photos >= 4 ? 'ok' : 'warn'}">${photos >= 4 ? '✓' : photos}</span>
        <span class="opsrow__txt">
          <b>Digital inspection — ${photos}/4 photos</b>
          <span>${photos >= 4 ? 'Walkaround complete at check-out' : 'Incomplete. Staff must finish before release.'}</span>
        </span>
        <button class="btn ${photos >= 4 ? 'btn--ghost' : 'btn--amber'} btn--sm" style="margin-left:auto" data-op="inspect">
          ${photos >= 4 ? 'Re-run' : 'Send to phone'}
        </button>
      </div>
      <div class="photos" style="width:100%">
        ${['Front','Driver','Rear','Passenger'].map((s, i) =>
          `<div class="photo ${i < photos ? 'photo--done' : ''}">${i < photos ? '✓ ' + s.toUpperCase() : s.toUpperCase()}</div>`).join('')}
      </div>
    </div>
  </div>`;
}

function wireOps(v) {
  $$('[data-op]').forEach(b => b.addEventListener('click', () => {
    const op = b.dataset.op;
    if (op === 'capture') toast('Capture flow opens in Reservation & CRM');
    if (op === 'retry')   { v.contract.deposit = 'held'; toast('Pre-auth retried — $1,000 hold active'); renderTelemetry(); }
    if (op === 'inspect') { toast('Inspection link texted to the yard phone'); }
    if (op === 'waiver')  toast('Opening signed waiver PDF');
  }));
}

/* ============================================================
   MODULE 5 — FLEET & MAINTENANCE BOARD
   ============================================================ */
function viewFleet() {
  root().innerHTML = `
    <div class="pagepad" style="padding-bottom:0">
      <div class="spread">
        <p class="lede" style="margin:0">Drag a unit between columns to change its physical state. Moving one into
        <b>Maintenance</b> blocks it on the reservation grid immediately.</p>
        <span class="chip chip--ghost">${FLEET.length} units</span>
      </div>
    </div>
    <div class="board" id="board"></div>`;
  drawBoard();
}

function drawBoard() {
  const host = $('#board');
  if (!host) return;
  host.innerHTML = KANBAN_COLS.map(col => {
    const units = FLEET.filter(v => STATE_TO_COL[v.state] === col.id);
    return `
    <section class="kcol" data-col="${col.id}">
      <div class="kcol__hd"><h3>${esc(col.label)}</h3><span class="kcol__n">${units.length}</span></div>
      <div class="kcol__body">
        ${units.map(kcard).join('') || '<p class="small" style="padding:8px">Empty</p>'}
      </div>
    </section>`;
  }).join('');

  $$('.kcard', host).forEach(card => {
    card.addEventListener('dragstart', e => {
      e.dataTransfer.setData('text/plain', card.dataset.veh);
      e.dataTransfer.effectAllowed = 'move';
      card.classList.add('kcard--drag');
    });
    card.addEventListener('dragend', () => card.classList.remove('kcard--drag'));
  });

  $$('.kcol', host).forEach(col => {
    col.addEventListener('dragover', e => { e.preventDefault(); col.classList.add('kcol--over'); });
    col.addEventListener('dragleave', () => col.classList.remove('kcol--over'));
    col.addEventListener('drop', e => {
      e.preventDefault(); col.classList.remove('kcol--over');
      const id = e.dataTransfer.getData('text/plain');
      const v = FLEET.find(x => x.id === id);
      if (!v) return;
      const to = col.dataset.col;
      if (v.state === to) return;

      // an active rental can't be pulled out from under the customer
      if (v.contract && to !== 'active') {
        toast(v.id + ' is on rental ' + v.contract.id + ' — reassign it on the grid first');
        return;
      }
      v.state = to;
      if (to !== 'active' && v.t) { v.t.speed = 0; v.t.rpm = 0; }
      drawBoard();
      toast(v.id + ' → ' + KANBAN_COLS.find(c => c.id === to).label);
    });
  });
}

function kcard(v) {
  const pct = Math.min(100, (v.engineHours % v.serviceEvery) / v.serviceEvery * 100);
  const due = v.serviceEvery - (v.engineHours % v.serviceEvery);
  const cls = due <= 10 ? 'crit' : due <= 25 ? 'warn' : '';
  return `
  <article class="kcard ${cls ? 'kcard--' + cls : ''}" draggable="true" data-veh="${v.id}">
    <div class="kcard__top">
      <span class="kcard__id">${esc(v.id)}</span>
      <span class="kcard__model">${esc(v.model)}</span>
    </div>
    <div class="hours">
      <div class="hours__lbl"><span>${v.engineHours} engine hrs</span><span>${due} to service</span></div>
      <div class="hours__bar"><div class="hours__fill ${cls ? 'hours__fill--' + cls : ''}" style="width:${pct}%"></div></div>
    </div>
    ${v.contract ? `<span class="chip chip--amber">On rental ${esc(v.contract.id)}</span>` : ''}
  </article>`;
}

/* ============================================================
   MODULE 6 — MASTER RESERVATION GANTT
   ============================================================ */
let dragRes = null, resizeRes = null;

function viewCalendar() {
  const days = Array.from({ length: RES_DAYS }, (_, i) => isoOffset(i));
  root().innerHTML = `
    <div class="gantt">
      <div class="spread">
        <p class="lede" style="margin:0">Drag a block to another unit to reassign it. Drag its right edge to extend the rental.</p>
        <div class="flexrow">
          <span class="chip" style="background:var(--ok-dim);color:var(--ok)">Paid in full</span>
          <span class="chip chip--amber">Deposit held</span>
          <span class="chip chip--rust">Pending e-signature</span>
          <span class="chip chip--sand">Maintenance block</span>
        </div>
      </div>
      <div class="gantt__scroll">
        <div class="gantt__inner">
          <div class="gantt__head">
            <div class="gantt__veh" style="border-bottom:0"><b>Unit</b></div>
            <div class="gantt__days" style="grid-template-columns:repeat(${RES_DAYS},1fr)">
              ${days.map((d, i) => {
                const dow = fromISO(d).getDay();
                return `<div class="gantt__day ${i === 0 ? 'gantt__day--today' : ''}">
                  ${i === 0 ? 'TODAY' : fmtDate(d, { weekday: 'short' }).toUpperCase()}<br>
                  <span style="font-size:13px">${fromISO(d).getDate()}</span></div>`;
              }).join('')}
            </div>
          </div>
          <div id="ganttRows"></div>
        </div>
      </div>
    </div>`;
  drawGantt();
}

function drawGantt() {
  const host = $('#ganttRows');
  if (!host) return;
  const units = FLEET.filter(v => v.state !== 'offline');

  host.innerHTML = units.map(v => {
    const bars = RESERVATIONS.filter(r => r.veh === v.id).map(r => {
      const left = (r.start / RES_DAYS) * 100;
      const width = (r.days / RES_DAYS) * 100;
      const isBlock = r.pay === 'block';
      return `
      <div class="gbar gbar--${r.pay}" data-res="${r.id}"
           draggable="${!isBlock}"
           style="left:${left}%;width:calc(${width}% - 4px)"
           title="${esc(r.customer)} · ${esc(PAY_LABEL[r.pay])}">
        <span style="overflow:hidden;text-overflow:ellipsis">${esc(r.id)} · ${esc(r.customer)}</span>
        ${!isBlock ? '<span class="gbar__grip" data-grip="' + r.id + '"></span>' : ''}
      </div>`;
    }).join('');

    return `
    <div class="gantt__row">
      <div class="gantt__veh"><b>${esc(v.id)}</b><span>${esc(v.model)}</span></div>
      <div class="gantt__lane" data-lane="${v.id}">
        <div style="position:absolute;inset:0;display:grid;grid-template-columns:repeat(${RES_DAYS},1fr)">
          ${Array.from({ length: RES_DAYS }, (_, i) => {
            const dow = fromISO(isoOffset(i)).getDay();
            return `<div class="gantt__cell ${dow === 0 || dow === 6 ? 'gantt__cell--we' : ''}"></div>`;
          }).join('')}
        </div>
        ${bars}
      </div>
    </div>`;
  }).join('');

  wireGantt();
}

function wireGantt() {
  $$('.gbar[draggable="true"]').forEach(bar => {
    bar.addEventListener('dragstart', e => {
      if (resizeRes) { e.preventDefault(); return; }
      dragRes = bar.dataset.res;
      e.dataTransfer.setData('text/plain', dragRes);
      bar.classList.add('gbar--drag');
    });
    bar.addEventListener('dragend', () => { bar.classList.remove('gbar--drag'); dragRes = null; });
    bar.addEventListener('click', e => {
      if (e.target.dataset.grip) return;
      location.hash = '#/reservation/' + bar.dataset.res;
    });
  });

  $$('.gantt__lane').forEach(lane => {
    lane.addEventListener('dragover', e => { e.preventDefault(); lane.classList.add('gantt__lane--over'); });
    lane.addEventListener('dragleave', () => lane.classList.remove('gantt__lane--over'));
    lane.addEventListener('drop', e => {
      e.preventDefault(); lane.classList.remove('gantt__lane--over');
      const id = e.dataTransfer.getData('text/plain');
      const r = RESERVATIONS.find(x => x.id === id);
      const target = lane.dataset.lane;
      if (!r || r.veh === target) return;

      const clash = RESERVATIONS.find(x =>
        x.veh === target && x.id !== r.id &&
        x.start < r.start + r.days && r.start < x.start + x.days);
      if (clash) { toast('Conflicts with ' + clash.id + ' on ' + target); return; }

      const from = r.veh;
      r.veh = target;
      drawGantt();
      toast(r.id + ' reassigned ' + from + ' → ' + target);
    });
  });

  /* resize: drag the right grip to extend the rental */
  $$('.gbar__grip').forEach(grip => {
    grip.addEventListener('pointerdown', e => {
      e.preventDefault(); e.stopPropagation();
      const r = RESERVATIONS.find(x => x.id === grip.dataset.grip);
      const lane = grip.closest('.gantt__lane');
      const laneW = lane.getBoundingClientRect().width;
      resizeRes = { r, laneW, startX: e.clientX, startDays: r.days };
      grip.setPointerCapture(e.pointerId);
    });
    grip.addEventListener('pointermove', e => {
      if (!resizeRes) return;
      const perDay = resizeRes.laneW / RES_DAYS;
      const delta = Math.round((e.clientX - resizeRes.startX) / perDay);
      const next = Math.max(1, Math.min(RES_DAYS - resizeRes.r.start, resizeRes.startDays + delta));
      if (next === resizeRes.r.days) return;
      const r = resizeRes.r;
      const clash = RESERVATIONS.find(x =>
        x.veh === r.veh && x.id !== r.id && x.start < r.start + next && r.start < x.start + x.days);
      if (clash) return;
      r.days = next;
      const bar = $('.gbar[data-res="' + r.id + '"]');
      if (bar) bar.style.width = 'calc(' + (r.days / RES_DAYS) * 100 + '% - 4px)';
    });
    const end = () => {
      if (!resizeRes) return;
      const r = resizeRes.r; resizeRes = null;
      drawGantt();
      toast(r.id + ' now ' + r.days + ' day' + (r.days === 1 ? '' : 's'));
    };
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
  });
}

/* ============================================================
   MODULE 7 — RESERVATION & CRM
   ============================================================ */
function viewReservation() {
  const id = location.hash.split('/')[2] || openRes || RESERVATIONS[0].id;
  openRes = id;
  const r = RESERVATIONS.find(x => x.id === id);
  if (!r) { root().innerHTML = '<div class="pagepad"><p class="lede">Reservation not found.</p></div>'; return; }
  const cust = CUSTOMERS[r.customer] || { rentals: 1, damage: 0, since: '2026', spend: r.total, note: '' };
  const unit = FLEET.find(v => v.id === r.veh);
  const startISO = isoOffset(r.start);
  const endISO = isoOffset(r.start + r.days - 1);

  root().innerHTML = `
  <div class="two">
    <div class="stack">
      <div class="panel">
        <div class="panel__hd">
          <div>
            <span class="eyebrow">${esc(PAY_LABEL[r.pay])}</span>
            <h2 class="d2" style="margin-top:4px">${esc(r.id)}</h2>
          </div>
          <span class="chip chip--${r.pay === 'paid' ? '' : r.pay === 'deposit' ? 'amber' : 'rust'}">${esc(PAY_LABEL[r.pay])}</span>
        </div>
        <dl class="kv">
          <dt>Customer</dt><dd>${esc(r.customer)}</dd>
          <dt>Unit</dt><dd>${esc(r.veh)} · ${esc(unit ? unit.model : '—')}</dd>
          <dt>Dates</dt><dd>${esc(fmtRange(startISO, endISO))}</dd>
          <dt>Duration</dt><dd>${r.days} day${r.days === 1 ? '' : 's'}</dd>
          <dt>Total</dt><dd>${money(r.total / 100)}</dd>
        </dl>
      </div>

      <div class="panel">
        <span class="eyebrow">Financial controls</span>
        <div class="money-acts mt-m">
          <button class="btn btn--ghost" data-fin="refund">Refund</button>
          <button class="btn btn--ghost" data-fin="capture">Capture damage deposit</button>
          <button class="btn btn--ghost" data-fin="fuel">Add fuel charge</button>
          <button class="btn btn--amber" data-fin="link">Send payment link</button>
        </div>
        <p class="field__hint mt-s">Prototype — no processor is wired. Live build routes these through Stripe.</p>
      </div>

      <div class="panel">
        <span class="eyebrow">Modify without breaking the contract</span>
        <div class="row2 mt-m">
          <div class="field"><label for="m-start">Pickup</label>
            <input class="input" type="date" id="m-start" value="${startISO}"></div>
          <div class="field"><label for="m-end">Return</label>
            <input class="input" type="date" id="m-end" value="${endISO}"></div>
        </div>
        <div class="field">
          <label for="m-veh">Assigned unit</label>
          <select class="select" id="m-veh">
            ${FLEET.filter(v => v.state !== 'offline').map(v =>
              `<option value="${v.id}" ${v.id === r.veh ? 'selected' : ''}>${v.id} — ${esc(v.model)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="m-disc">Manual discount</label>
          <input class="input" id="m-disc" placeholder="e.g. 10% repeat-customer courtesy" style="max-width:340px">
        </div>
        <button class="btn btn--amber" id="mSave">Apply changes</button>
      </div>
    </div>

    <div class="stack">
      <div class="panel">
        <span class="eyebrow">Customer profile</span>
        <h3 class="d3 mt-s">${esc(r.customer)}</h3>
        <p class="lede" style="font-size:16px">
          ${cust.rentals > 1 ? 'Repeat customer' : 'First-time renter'} ·
          ${cust.rentals} previous rental${cust.rentals === 1 ? '' : 's'} ·
          ${cust.damage} damage incident${cust.damage === 1 ? '' : 's'}
        </p>
        <hr class="hr">
        <dl class="kv">
          <dt>Customer since</dt><dd>${esc(cust.since)}</dd>
          <dt>Lifetime spend</dt><dd>${money(cust.spend / 100)}</dd>
          <dt>Damage rate</dt><dd>${cust.rentals ? Math.round((cust.damage / cust.rentals) * 100) : 0}%</dd>
        </dl>
        ${cust.note ? `<p class="small mt-m">${esc(cust.note)}</p>` : ''}
        ${cust.damage === 0 && cust.rentals >= 3
          ? '<p class="chip mt-m">Trusted — clean record</p>' : ''}
      </div>

      <div class="panel">
        <span class="eyebrow">Contract state</span>
        <div class="ops mt-s">
          <div class="opsrow">
            <span class="opsrow__ico opsrow__ico--${r.pay === 'pending' ? 'crit' : 'ok'}">${r.pay === 'pending' ? '!' : '✓'}</span>
            <span class="opsrow__txt"><b>${r.pay === 'pending' ? 'Awaiting e-signature' : 'Waiver signed'}</b>
            <span>${r.pay === 'pending' ? 'Do not release the unit' : 'Linked to ' + esc(r.customer)}</span></span>
          </div>
          <div class="opsrow">
            <span class="opsrow__ico opsrow__ico--${r.pay === 'paid' || r.pay === 'deposit' ? 'ok' : 'warn'}">$</span>
            <span class="opsrow__txt"><b>${r.pay === 'paid' ? 'Paid in full' : r.pay === 'deposit' ? '$1,000 hold active' : 'No payment captured'}</b>
            <span>${money(r.total / 100)} contract value</span></span>
          </div>
        </div>
        ${unit ? `<a class="btn btn--ghost btn--sm btn--block mt-m" href="#/">View ${esc(unit.id)} on the map</a>` : ''}
      </div>
    </div>
  </div>`;

  $$('[data-fin]').forEach(b => b.addEventListener('click', () => {
    const map = {
      refund:  'Refund flow — would call Stripe refunds API',
      capture: 'Capturing $1,000 damage deposit',
      fuel:    'Fuel charge added to the contract',
      link:    'Payment link texted to ' + r.customer
    };
    toast(map[b.dataset.fin]);
  }));
  $('#mSave').addEventListener('click', () => {
    const newVeh = $('#m-veh').value;
    if (newVeh !== r.veh) {
      const clash = RESERVATIONS.find(x => x.veh === newVeh && x.id !== r.id &&
        x.start < r.start + r.days && r.start < x.start + x.days);
      if (clash) return toast('Conflicts with ' + clash.id + ' on ' + newVeh);
      r.veh = newVeh;
    }
    toast('Changes applied to ' + r.id);
    viewReservation();
  });
}

/* ============================================================
   MODULE 8 — PRICING & CONFIGURATION
   ============================================================ */
function viewPricing() {
  root().innerHTML = `
  <div class="pagepad pagepad--narrow">
    <div class="panel">
      <div class="panel__hd">
        <div><span class="eyebrow">Dynamic pricing</span><h2 class="d3 mt-s">RATE RULES</h2></div>
        <span class="chip chip--ghost">Applied in order</span>
      </div>
      <div id="rules"></div>
      <p class="field__hint mt-m">Rules stack multiplicatively on the machine's base day rate. The multi-day
      discount is already live on the customer site.</p>
    </div>

    <div class="panel">
      <span class="eyebrow">Base rates</span>
      <h2 class="d3 mt-s">PER UNIT, PER DAY</h2>
      <div class="rate-grid mt-m">
        ${MACHINES.slice(0, 6).map(m => `
          <div class="field" style="margin:0">
            <label for="rate-${m.id}">${esc(m.name)}</label>
            <input class="input" id="rate-${m.id}" value="$${m.dayRate}" style="font-family:var(--font-display);font-size:20px">
          </div>`).join('')}
      </div>
    </div>

    <div class="panel">
      <span class="eyebrow">Turnaround buffers</span>
      <h2 class="d3 mt-s">TIME BLOCKED BETWEEN RENTALS</h2>
      <p class="lede mt-s" style="font-size:16px">Held off the booking calendar automatically so a unit is never
      sold before it is back and ready.</p>
      <div class="mt-m" id="buffers"></div>
      <div class="spread mt-m" style="background:var(--surface-2);padding:12px 14px;border-radius:var(--r)">
        <span>Total turnaround per rental</span>
        <b id="bufTotal" style="font-family:var(--font-display);font-size:26px"></b>
      </div>
    </div>
  </div>`;

  drawRules(); drawBuffers();
}

function drawRules() {
  const host = $('#rules');
  host.innerHTML = Object.entries(PRICING).map(([k, r]) => `
    <div class="toggle-row">
      <div class="toggle-row__txt">
        <b>${esc(r.label)} <span style="color:${r.pct > 0 ? 'var(--warn)' : 'var(--ok)'}">${r.pct > 0 ? '+' : ''}${r.pct}%</span></b>
        <span>${esc(r.note)}</span>
      </div>
      <input class="input" style="width:88px;text-align:right" value="${r.pct}%" data-pct="${k}">
      <input type="checkbox" class="sw" data-rule="${k}" ${r.on ? 'checked' : ''} aria-label="${esc(r.label)}">
    </div>`).join('');

  $$('[data-rule]').forEach(sw => sw.addEventListener('change', () => {
    PRICING[sw.dataset.rule].on = sw.checked;
    toast(PRICING[sw.dataset.rule].label + (sw.checked ? ' enabled' : ' disabled'));
  }));
  $$('[data-pct]').forEach(inp => inp.addEventListener('change', () => {
    const n = parseInt(inp.value, 10);
    if (isNaN(n)) { inp.value = PRICING[inp.dataset.pct].pct + '%'; return; }
    PRICING[inp.dataset.pct].pct = n;
    drawRules(); toast('Rate rule updated');
  }));
}

function drawBuffers() {
  const host = $('#buffers');
  host.innerHTML = Object.entries(BUFFERS).map(([k, b]) => `
    <div class="toggle-row">
      <div class="toggle-row__txt"><b>${esc(b.label)}</b><span>${esc(b.note)}</span></div>
      <select class="select" style="width:110px" data-buf="${k}">
        ${[0, 15, 30, 45, 60].map(n => `<option value="${n}" ${n === b.mins ? 'selected' : ''}>${n} min</option>`).join('')}
      </select>
    </div>`).join('');

  const total = () => Object.values(BUFFERS).reduce((s, b) => s + b.mins, 0);
  $('#bufTotal').textContent = total() + ' min';
  $$('[data-buf]').forEach(sel => sel.addEventListener('change', () => {
    BUFFERS[sel.dataset.buf].mins = +sel.value;
    $('#bufTotal').textContent = total() + ' min';
    toast('Buffer updated — reservation grid re-blocked');
  }));
}

/* ============================================================
   BOOT
   ============================================================ */
function buildNav() {
  $('#navList').innerHTML = ROUTES.map(r => `
    <a href="#/${r.id}" data-route="${r.id}">
      <span class="acnav__ico">${r.icon}</span>${r.title}
      ${r.id === '' ? '<span class="acnav__count" id="navAlerts"></span>' : ''}
    </a>`).join('');
}

function refreshLive() {
  const crit = ALERTS.filter(a => (ALERT_RULES[a.rule] || {}).sev === 'crit').length;
  const badge = $('#navAlerts');
  if (badge) { badge.textContent = crit || ''; badge.style.display = crit ? '' : 'none'; }
  $('#clock').textContent = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

  const onDispatch = !location.hash.replace(/^#\/?/, '').split('/')[0];
  if (onDispatch) { updatePins(); drawStats(); drawFeed(); patchTelemetry(); }
}

/* ── theme ────────────────────────────────────────────────────
   Dark is only a set of token overrides, so light mode is the
   customer design system with nothing added. */
function currentTheme() {
  return document.documentElement.getAttribute('data-theme') || 'dark';
}
function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('adv.admin.theme', t); } catch (e) {}
  const btn = $('#themeBtn');
  if (btn) {
    btn.textContent = t === 'dark' ? '☾ Dark' : '☀ Light';
    btn.setAttribute('aria-pressed', String(t === 'dark'));
    btn.setAttribute('aria-label', 'Switch to ' + (t === 'dark' ? 'light' : 'dark') + ' mode');
  }
  // satellite imagery is bright in either theme; only auto-lift the scrim
  // when the operator is already choosing a bright UI
  const m = $('#map');
  if (m) m.classList.toggle('map--plain', t === 'light');
  const dim = $('#mapDim');
  if (dim) dim.setAttribute('aria-pressed', String(t === 'dark'));
}
$('#themeBtn').addEventListener('click', () =>
  applyTheme(currentTheme() === 'dark' ? 'light' : 'dark'));

buildNav();
applyTheme(currentTheme());
router();
onTick(refreshLive);
setInterval(simTick, 3000);
refreshLive();
