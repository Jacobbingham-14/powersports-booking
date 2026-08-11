/* ============================================================
   OPERATOR COMMAND CENTER — mock telemetry layer
   Loaded after ../data.js, so MACHINES, money(), fmtDate(),
   isoOffset(), eachDay() and toISO() are all available and reused.

   Every field below is annotated with where the real value comes
   from. Two upstream sources, neither of which exists yet:
     [CAN]  vehicle CAN bus via the telematics dongle
     [GPS]  the same dongle's GPS module
     [API]  the booking API in ../data.js (contracts, customers)
   ============================================================ */

/* ── map projection ────────────────────────────────────────────
   Real build swaps this for a tile provider (Mapbox GL / MapLibre).
   The SVG canvas is 1000x620 and covers this lat/lon window around
   Midway, UT. Keeping the projection isolated in one place means the
   markers are already lat/lon driven when tiles land. */
const MAP_BOUNDS = { west: -111.560, east: -111.380, south: 40.455, north: 40.575 };
const MAP_W = 1000, MAP_H = 620;

function project(lon, lat) {
  const x = ((lon - MAP_BOUNDS.west) / (MAP_BOUNDS.east - MAP_BOUNDS.west)) * MAP_W;
  const y = ((MAP_BOUNDS.north - lat) / (MAP_BOUNDS.north - MAP_BOUNDS.south)) * MAP_H;
  return [x, y];
}

/* ── geofences ─────────────────────────────────────────────────
   [FLEET] Operator-drawn in the real product; polygons stored as
   lat/lon rings and evaluated server-side on every GPS ping. */
const GEOFENCES = [
  {
    id: 'gf-wasatch', kind: 'allowed', label: 'Approved trail system',
    // land units only — judging a jet ski against the trail ring would
    // alarm permanently and train the dispatcher to ignore geofences
    applies: ['utv', 'atv', 'snowmobile'],
    ring: [[-111.545,40.548],[-111.470,40.560],[-111.412,40.534],[-111.406,40.494],[-111.455,40.470],[-111.522,40.482],[-111.548,40.516]]
  },
  {
    id: 'gf-lake', kind: 'allowed', label: 'Open water · watercraft',
    applies: ['jetski'],
    ring: [[-111.541,40.484],[-111.492,40.472],[-111.478,40.450],[-111.518,40.443],[-111.546,40.457]]
  },
  {
    id: 'gf-deercreek', kind: 'nowake', label: 'No-wake · marina',
    ring: [[-111.532,40.478],[-111.500,40.472],[-111.494,40.462],[-111.526,40.462]]
  },
  {
    id: 'gf-private', kind: 'oob', label: 'Out of bounds · private land',
    ring: [[-111.404,40.556],[-111.384,40.560],[-111.382,40.532],[-111.402,40.530]]
  }
];

/** The allowed zone that governs a given unit. Land units answer to the
    trail ring, watercraft to the open-water ring. */
function allowedFenceFor(v) {
  return GEOFENCES.find(g => g.kind === 'allowed' && g.applies.indexOf(v.cat) > -1);
}

/* Ray-cast point-in-polygon. Same test the server would run per ping. */
function inFence(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) &&
        lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/* ── decorative terrain ────────────────────────────────────────
   Placeholder for real tiles. Drawn once, never simulated. */
const TRAILS = [
  { main: true,  pts: [[-111.540,40.512],[-111.505,40.526],[-111.468,40.522],[-111.436,40.536],[-111.410,40.528]] },
  { main: true,  pts: [[-111.538,40.500],[-111.500,40.492],[-111.462,40.498],[-111.428,40.486],[-111.408,40.494]] },
  { main: false, pts: [[-111.505,40.526],[-111.498,40.505],[-111.500,40.492]] },
  { main: false, pts: [[-111.468,40.522],[-111.474,40.508],[-111.462,40.498]] },
  { main: false, pts: [[-111.436,40.536],[-111.444,40.514],[-111.428,40.486]] },
  { main: false, pts: [[-111.520,40.540],[-111.505,40.526]] }
];
const LAKE = [[-111.536,40.480],[-111.496,40.470],[-111.482,40.452],[-111.516,40.446],[-111.540,40.458]];

/* ── the fleet ─────────────────────────────────────────────────
   id/model/engineHours are [FLEET]-owned per the API contract.
   Everything under `t` is live [CAN]/[GPS] telemetry. */
function veh(id, model, cat, opts) {
  return Object.assign({
    id, model, cat,
    engineHours: 0, serviceEvery: 100,
    state: 'active',            // active | idle | maintenance | offline
    contract: null,
    t: null
  }, opts || {});
}

const FLEET = [
  veh('VEH-01', '2017 Polaris RZR R', 'utv', {
    engineHours: 412, state: 'active',
    contract: { id: 'R-2214', customer: 'M. Alvarez', phone: '+14355550142',
                deposit: 'held', waiver: 'signed', photos: 4, start: '08:12a' },
    t: { lon: -111.468, lat: 40.522, heading: 74, speed: 24.6, rpm: 4200, fuel: 62, oil: 88,
         wheel: -9, distance: 18.4, movingSec: 6120, topSpeed: 46.2, avgSpeed: 21.8,
         elevGain: 1180, peakLat: 1.34, coldStartRpmFlag: false,
         history: [0,4,12,19,26,31,28,22,17,24,33,38,44,46,41,35,29,24,27,31,25,22,26,24] }
  }),
  veh('VEH-02', 'Can-Am Maverick X3 MAX', 'utv', {
    engineHours: 388, state: 'active',
    contract: { id: 'R-2219', customer: 'T. Whitfield', phone: '+14355550188',
                deposit: 'held', waiver: 'signed', photos: 4, start: '09:00a' },
    t: { lon: -111.436, lat: 40.536, heading: 128, speed: 38.2, rpm: 7300, fuel: 41, oil: 72,
         wheel: 14, distance: 26.1, movingSec: 7440, topSpeed: 58.9, avgSpeed: 24.4,
         elevGain: 1620, peakLat: 1.61, coldStartRpmFlag: true,
         history: [0,8,18,29,37,44,51,58,49,41,36,42,47,53,44,38,33,39,45,40,36,38,40,38] }
  }),
  veh('VEH-03', 'Can-Am Defender MAX', 'utv', {
    engineHours: 96, state: 'active',
    contract: { id: 'R-2221', customer: 'K. Osei', phone: '+14355550110',
                deposit: 'held', waiver: 'signed', photos: 4, start: '10:30a' },
    t: { lon: -111.446, lat: 40.528, heading: 22, speed: 12.1, rpm: 2600, fuel: 78, oil: 91,
         wheel: -3, distance: 7.2, movingSec: 2760, topSpeed: 31.4, avgSpeed: 14.8,
         elevGain: 420, peakLat: 0.71, coldStartRpmFlag: false,
         history: [0,3,9,14,18,22,19,15,11,16,21,25,29,31,24,19,14,12,15,13,11,12,13,12] }
  }),
  veh('VEH-04', 'Can-Am Outlander 850', 'atv', {
    engineHours: 233, state: 'active',
    contract: { id: 'R-2223', customer: 'D. Reyes', phone: '+14355550164',
                deposit: 'pending', waiver: 'signed', photos: 2, start: '11:05a' },
    t: { lon: -111.500, lat: 40.492, heading: 250, speed: 19.4, rpm: 3900, fuel: 15, oil: 84,
         wheel: 6, distance: 22.8, movingSec: 5280, topSpeed: 41.0, avgSpeed: 19.9,
         elevGain: 890, peakLat: 0.94, coldStartRpmFlag: false,
         history: [0,6,14,20,25,30,27,21,18,23,28,34,38,41,33,27,22,19,21,24,20,18,20,19] }
  }),
  veh('VEH-05', 'Sea-Doo GTI SE 130', 'jetski', {
    engineHours: 147, state: 'active',
    contract: { id: 'R-2225', customer: 'J. Pak', phone: '+14355550131',
                deposit: 'held', waiver: 'signed', photos: 4, start: '11:40a' },
    t: { lon: -111.505, lat: 40.456, heading: 310, speed: 31.8, rpm: 6100, fuel: 54, oil: 90,
         wheel: -18, distance: 14.6, movingSec: 3600, topSpeed: 49.7, avgSpeed: 26.2,
         elevGain: 0, peakLat: 1.12, coldStartRpmFlag: false,
         history: [0,10,22,31,38,44,49,42,35,29,34,40,46,43,37,32,28,33,36,34,30,32,33,32] }
  }),
  veh('VEH-06', 'Sea-Doo Spark TRIXX', 'jetski', {
    engineHours: 205, state: 'idle',
    contract: null,
    t: { lon: -111.528, lat: 40.474, heading: 0, speed: 0, rpm: 0, fuel: 88, oil: 93,
         wheel: 0, distance: 0, movingSec: 0, topSpeed: 0, avgSpeed: 0,
         elevGain: 0, peakLat: 0, coldStartRpmFlag: false, history: new Array(24).fill(0) }
  }),
  veh('VEH-07', 'Ski-Doo Summit X 850', 'snowmobile', { engineHours: 512, state: 'maintenance' }),
  veh('VEH-08', 'Ski-Doo Renegade', 'snowmobile', { engineHours: 341, state: 'maintenance' }),
  veh('VEH-09', 'Polaris RZR Pro XP', 'utv', { engineHours: 178, state: 'idle',
    t: { lon: -111.534, lat: 40.508, heading: 0, speed: 0, rpm: 0, fuel: 95, oil: 96,
         wheel: 0, distance: 0, movingSec: 0, topSpeed: 0, avgSpeed: 0, elevGain: 0,
         peakLat: 0, coldStartRpmFlag: false, history: new Array(24).fill(0) } }),
  veh('VEH-10', 'Can-Am Outlander MAX', 'atv', { engineHours: 88, state: 'offline' })
];

const KANBAN_COLS = [
  { id: 'active',      label: 'Active fleet' },
  { id: 'idle',        label: 'Ready / staged' },
  { id: 'maintenance', label: 'Maintenance' },
  { id: 'offline',     label: 'Out of service' }
];
const STATE_TO_COL = { active: 'active', idle: 'idle', maintenance: 'maintenance', offline: 'offline' };

/* ── alerts ────────────────────────────────────────────────────
   Real build: rules evaluated server-side on the CAN/GPS stream and
   pushed over websocket. Thresholds are the operator's to tune. */
const ALERT_RULES = {
  coldRpm:    { sev: 'crit', label: 'Cold-engine over-rev' },
  redline:    { sev: 'crit', label: 'Sustained redline' },
  rollover:   { sev: 'crit', label: 'Rollover risk' },
  geofence:   { sev: 'crit', label: 'Geofence breach' },
  nowake:     { sev: 'warn', label: 'No-wake zone speed' },
  lowfuel:    { sev: 'warn', label: 'Low fuel' },
  returning:  { sev: 'info', label: 'Approaching dock' },
  deposit:    { sev: 'warn', label: 'Deposit not captured' }
};

let ALERTS = [
  { id: 'a1', veh: 'VEH-02', rule: 'coldRpm', at: minsAgo(3),
    msg: '7,300 RPM logged 90s after cold start. Engine temp 41°F below operating range.' },
  { id: 'a2', veh: 'VEH-04', rule: 'lowfuel', at: minsAgo(8),
    msg: 'Fuel at 15%. Roughly 9 mi of range left at current consumption.' },
  { id: 'a3', veh: 'VEH-02', rule: 'rollover', at: minsAgo(14),
    msg: 'Peak lateral 1.61 g on a side slope. Above the 1.5 g rollover threshold.' },
  { id: 'a4', veh: 'VEH-04', rule: 'deposit', at: minsAgo(22),
    msg: '$1,000 pre-auth never captured — unit left the yard on a pending hold.' },
  { id: 'a5', veh: 'VEH-05', rule: 'returning', at: minsAgo(31),
    msg: 'Heading toward the dock at 31.8 mph. ETA 12 min, fuel 54%.' }
];

function minsAgo(m) { return Date.now() - m * 60000; }

function relTime(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return s + 's';
  if (s < 3600) return Math.round(s / 60) + 'm';
  return Math.round(s / 3600) + 'h';
}

/* ── reservations (Gantt) ──────────────────────────────────────
   [API] GET /api/v1/bookings. `pay` mirrors the payment.state field
   in the API contract's booking payload. */
const RES_DAYS = 14;
const RESERVATIONS = [
  { id: 'R-2214', veh: 'VEH-01', customer: 'M. Alvarez',  start: 0,  days: 2, pay: 'paid',    total: 109800 },
  { id: 'R-2219', veh: 'VEH-02', customer: 'T. Whitfield', start: 0, days: 3, pay: 'deposit', total: 164700 },
  { id: 'R-2221', veh: 'VEH-03', customer: 'K. Osei',      start: 0,  days: 1, pay: 'paid',    total: 59900 },
  { id: 'R-2223', veh: 'VEH-04', customer: 'D. Reyes',     start: 0,  days: 2, pay: 'pending', total: 57800 },
  { id: 'R-2225', veh: 'VEH-05', customer: 'J. Pak',       start: 0,  days: 1, pay: 'paid',    total: 37900 },
  { id: 'R-2231', veh: 'VEH-01', customer: 'L. Fontaine',  start: 3,  days: 3, pay: 'deposit', total: 164700 },
  { id: 'R-2233', veh: 'VEH-09', customer: 'B. Okafor',    start: 2,  days: 2, pay: 'paid',    total: 93800 },
  { id: 'R-2240', veh: 'VEH-03', customer: 'S. Ellery',    start: 4,  days: 4, pay: 'pending', total: 239600 },
  { id: 'R-2244', veh: 'VEH-06', customer: 'R. Mendes',    start: 5,  days: 2, pay: 'paid',    total: 55800 },
  { id: 'R-2251', veh: 'VEH-02', customer: 'A. Duarte',    start: 6,  days: 3, pay: 'deposit', total: 164700 },
  { id: 'R-2258', veh: 'VEH-05', customer: 'C. Iwu',       start: 8,  days: 2, pay: 'paid',    total: 75800 },
  { id: 'R-2262', veh: 'VEH-04', customer: 'N. Halvorsen', start: 9,  days: 3, pay: 'deposit', total: 86700 },
  { id: 'BLK-07', veh: 'VEH-07', customer: 'Clutch service', start: 0, days: 6, pay: 'block',  total: 0 },
  { id: 'BLK-08', veh: 'VEH-08', customer: 'Track + suspension', start: 1, days: 4, pay: 'block', total: 0 }
];

const PAY_LABEL = { paid: 'Paid in full', deposit: 'Deposit held', pending: 'Pending e-signature', block: 'Maintenance block' };

/* [API] customer history — powers the CRM panel */
const CUSTOMERS = {
  'M. Alvarez':   { rentals: 3, damage: 0, since: '2024', spend: 284400, note: 'Requests the RZR every time.' },
  'T. Whitfield': { rentals: 1, damage: 0, since: '2026', spend: 164700, note: 'First rental.' },
  'K. Osei':      { rentals: 6, damage: 1, since: '2023', spend: 512300, note: 'Windshield cracked Jul 2025, paid in full.' },
  'D. Reyes':     { rentals: 2, damage: 0, since: '2025', spend: 98600,  note: '' },
  'J. Pak':       { rentals: 4, damage: 0, since: '2024', spend: 187200, note: 'Books Deer Creek weekends.' },
  'L. Fontaine':  { rentals: 1, damage: 0, since: '2026', spend: 164700, note: '' },
  'B. Okafor':    { rentals: 9, damage: 0, since: '2022', spend: 771000, note: 'Corporate group organizer.' },
  'S. Ellery':    { rentals: 1, damage: 0, since: '2026', spend: 239600, note: '' },
  'R. Mendes':    { rentals: 2, damage: 0, since: '2025', spend: 88400,  note: '' },
  'A. Duarte':    { rentals: 5, damage: 0, since: '2023', spend: 402100, note: '' },
  'C. Iwu':       { rentals: 1, damage: 0, since: '2026', spend: 75800,  note: '' },
  'N. Halvorsen': { rentals: 3, damage: 0, since: '2024', spend: 214500, note: '' }
};

/* ── pricing config (module 8) ─────────────────────────────── */
const PRICING = {
  weekendSurge: { on: true,  pct: 20, label: 'Weekend surge',      note: 'Fri–Sun pickups.' },
  holiday:      { on: true,  pct: 35, label: 'Holiday rate',       note: 'Applied on 11 dates you set below.' },
  earlyBird:    { on: true,  pct: -10, label: 'Early-bird discount', note: 'Booked 21+ days ahead.' },
  lastMinute:   { on: false, pct: -15, label: 'Last-minute fill',  note: 'Unbooked units inside 24 hours.' },
  multiDay:     { on: true,  pct: -10, label: 'Multi-day discount', note: '3+ consecutive days. Live on the customer site.' }
};
const BUFFERS = {
  clean:   { mins: 30, label: 'Cleaning', note: 'Wash, blow-out, interior wipe.' },
  fuel:    { mins: 15, label: 'Refuel',   note: 'Top off before the next handoff.' },
  inspect: { mins: 15, label: 'Inspection', note: '4-photo walkaround and damage check.' }
};

/* ============================================================
   SIMULATION
   Stands in for the websocket that will carry live CAN/GPS frames.
   Moves each active unit along its heading, drifts the CAN values,
   and re-evaluates the geofence + alert rules every tick.
   ============================================================ */
let simHandlers = [];
function onTick(fn) { simHandlers.push(fn); }

let alertSeq = 100;
const alertCooldown = {};

function pushAlert(vehId, rule, msg) {
  const key = vehId + rule;
  if (Date.now() - (alertCooldown[key] || 0) < 45000) return null;
  alertCooldown[key] = Date.now();
  const a = { id: 'a' + (++alertSeq), veh: vehId, rule, at: Date.now(), msg, fresh: true };
  ALERTS.unshift(a);
  if (ALERTS.length > 40) ALERTS.pop();
  return a;
}

function vehStatus(v) {
  if (v.state !== 'active' || !v.t) return 'idle';
  if (v.t.breach || v.t.rpm > 8200 || v.t.peakLat > 1.5) return 'crit';
  if (v.t.fuel <= 20 || v.t.oil < 60) return 'warn';
  return 'ok';
}

function simTick() {
  FLEET.forEach(v => {
    if (v.state !== 'active' || !v.t) return;
    const t = v.t;

    // wander the heading a little, then step along it
    t.heading = (t.heading + (Math.random() * 26 - 13) + 360) % 360;
    t.speed = Math.max(0, Math.min(62, t.speed + (Math.random() * 9 - 4.5)));
    const rad = (t.heading * Math.PI) / 180;
    const step = (t.speed / 3600) * 0.02;           // crude deg-per-tick
    t.lon += Math.sin(rad) * step;
    t.lat += Math.cos(rad) * step;

    t.rpm = Math.round(900 + t.speed * 155 + Math.random() * 500);
    t.wheel = Math.max(-40, Math.min(40, t.wheel + (Math.random() * 14 - 7)));
    t.fuel = Math.max(0, t.fuel - Math.random() * 0.09);
    t.distance += t.speed / 3600 * 3;
    t.movingSec += 3;
    t.topSpeed = Math.max(t.topSpeed, t.speed);
    t.avgSpeed = t.distance / (t.movingSec / 3600);
    const lat = Math.abs(t.speed * Math.abs(t.wheel)) / 900;
    t.peakLat = Math.max(t.peakLat, +lat.toFixed(2));

    t.history.push(+t.speed.toFixed(1));
    if (t.history.length > 24) t.history.shift();

    // geofence evaluation — against the zone that governs THIS category
    const allowed = allowedFenceFor(v);
    const oob = GEOFENCES.find(g => g.kind === 'oob');
    const nowake = GEOFENCES.find(g => g.kind === 'nowake');
    const wasBreach = t.breach;
    t.breach = (!!allowed && !inFence(t.lon, t.lat, allowed.ring)) || inFence(t.lon, t.lat, oob.ring);

    if (t.breach && !wasBreach) {
      pushAlert(v.id, 'geofence',
        'Left the approved trail system at ' + t.lat.toFixed(4) + ', ' + t.lon.toFixed(4) + '. Still moving at ' + t.speed.toFixed(0) + ' mph.');
    }
    if (inFence(t.lon, t.lat, nowake.ring) && t.speed > 8) {
      pushAlert(v.id, 'nowake', 'Doing ' + t.speed.toFixed(0) + ' mph inside the no-wake marina zone.');
    }
    if (t.rpm > 8200) {
      pushAlert(v.id, 'redline', 'Sustained ' + t.rpm.toLocaleString() + ' RPM. Above the 8,200 redline.');
    }
    if (lat > 1.5) {
      pushAlert(v.id, 'rollover', 'Peak lateral ' + lat.toFixed(2) + ' g. Above the 1.5 g rollover threshold.');
    }
    if (t.fuel <= 15 && t.fuel > 14.7) {
      pushAlert(v.id, 'lowfuel', 'Fuel at ' + t.fuel.toFixed(0) + '%. Roughly ' + Math.round(t.fuel * 0.6) + ' mi of range left.');
    }
  });

  simHandlers.forEach(fn => { try { fn(); } catch (e) {} });
}
