/* ============================================================
   MOCK DATA LAYER
   Everything in this file stands in for the central API described
   in the PRD. Each export is annotated with the endpoint it will
   become so the swap to live data is a one-file change.
   ============================================================ */

/* ============================================================
   LIVE DATA — machines and availability now come from Supabase
   via TalusCore. MACHINES is filled before the app renders; the
   shape is kept identical to the old mock so the views did not
   need rewriting.

   Still local (not yet in the database): WEATHER, WAIVER,
   CANCEL_POLICY and the generated artwork.
   ============================================================ */
const TENANT_SLUG = 'adventourage';

let MACHINES = [];        // filled by loadLive()
let TENANT = null;
let PRICING_RULES = [];
let AVAILABILITY = {};    // uuid -> { 'YYYY-MM-DD': { available, reason } }

const CAT_LABEL = {
  utv: 'UTV · Side-by-side', atv: 'ATV', snowmobile: 'Snowmobile', jetski: 'Jet Ski'
};
const CAT_ART = { utv: 'utv', atv: 'atv', snowmobile: 'snow', jetski: 'ski' };

/** DB row -> the shape the views already expect. Dollars here, because
    the views format dollars; cents remain canonical in TalusCore. */
function mapMachine(row) {
  return {
    id: row.code,                 // readable in URLs: #/m/VEH-01
    uuid: row.id,                 // key for availability lookups
    brand: row.brand,
    name: row.display_name,
    cat: row.category,
    catLabel: CAT_LABEL[row.category] || row.category,
    seats: row.seats,
    flag: row.flag,
    blurb: row.blurb || '',
    specs: row.specs || {},
    dayRate: row.day_rate_cents / 100,
    halfRate: (row.half_rate_cents || 0) / 100,
    deposit: row.deposit_cents / 100,
    insurance: (row.insurance_cents_per_day || 0) / 100,
    art: CAT_ART[row.category] || 'utv',
    status: 'available'
  };
}

/* Availability window fetched up front: the machine page renders two
   months, so a per-view fetch would mean a request per navigation. */
const AVAIL_DAYS = 120;

function loadLive() {
  const T = window.TalusCore;
  T.init(window.TALUS_CONFIG);
  const from = isoOffset(0), to = isoOffset(AVAIL_DAYS);

  return T.getTenant(TENANT_SLUG)
    .then(t => {
      TENANT = t;
      return Promise.all([
        T.getMachines(t.id),
        T.getPricingRules(t.id),
        fetch(window.TALUS_CONFIG.url + '/rest/v1/rpc/get_availability', {
          method: 'POST',
          headers: {
            apikey: window.TALUS_CONFIG.key,
            Authorization: 'Bearer ' + window.TALUS_CONFIG.key,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ p_tenant_slug: TENANT_SLUG, p_from: from, p_to: to })
        }).then(r => r.json())
      ]);
    })
    .then(([machines, rules, avail]) => {
      MACHINES = machines.map(mapMachine);
      PRICING_RULES = rules;
      AVAILABILITY = {};
      avail.forEach(r => {
        (AVAILABILITY[r.machine_id] = AVAILABILITY[r.machine_id] || {})[r.day] =
          { available: r.available, reason: r.reason };
      });
      return true;
    });
}

/** Kicked off immediately; app.js waits on this before first render. */
const TALUS_READY = (typeof window !== 'undefined' && window.TalusCore)
  ? loadLive()
  : Promise.reject(new Error('TalusCore not loaded'));

const CATEGORIES = [
  { id: 'all',        label: 'All machines' },
  { id: 'utv',        label: 'UTVs' },
  { id: 'atv',        label: 'ATVs' },
  { id: 'snowmobile', label: 'Snowmobiles' },
  { id: 'jetski',     label: 'Jet Skis' }
];

const ADDONS_UNUSED_LEGACY = [
  { id: 'delivery', label: 'Trailhead delivery',   note: 'We tow it out and meet you. Within 30 mi of Midway.', price: 125, per: 'trip' },
  { id: 'helmets',  label: 'Helmets & goggles',    note: 'Sized on arrival. One set per seat.',                  price: 15,  per: 'rider/day' },
  { id: 'fuel',     label: 'Prepaid fuel',         note: 'Return it however you like, no refueling stop.',       price: 65,  per: 'day' },
  { id: 'guide',    label: 'Lead guide (2 hrs)',   note: 'Rides ahead, picks the route, then hands it to you.',  price: 180, per: 'trip' }
];

/* Add-on catalogue and tax now come from TalusCore / the tenant row.
   Kept as a derived view so the existing markup keeps working. */
const ADDONS = window.TalusCore.ADDONS.map(a => ({
  id: a.key, label: a.label, note: a.note, price: a.cents / 100, per: a.per
}));

/* ============================================================
   AVAILABILITY
   GET /api/availability?machine=&from=&to=
   Real-time per machine. 'hold' rows come from the fleet app's
   maintenance blocks (PRD §2.2) and are honored here, never sold.
   ============================================================ */

/* FNV-1a plus a finalizing mix. The naive *31 hash puts consecutive
   dates in adjacent buckets, which made a whole month sweep from
   "held" to "open" instead of scattering. */
/** 'open' | 'booked' | 'hold' for one machine on one date.
    Reads the map fetched from the database — the old version generated
    this from a hash, which is why it needed a hash function at all. */
function dayStatus(machineId, iso) {
  const m = MACHINES.find(x => x.id === machineId);
  if (!m) return 'booked';
  const row = (AVAILABILITY[m.uuid] || {})[iso];
  if (!row) return 'open';               // outside the fetched window
  if (row.available) return 'open';
  return row.reason === 'hold' ? 'hold' : 'booked';
}

/** True only if every day in the range is open. The authoritative check
    is the exclusion constraint in Postgres; this is the UI's fast path. */
function isRangeOpen(machineId, startISO, endISO) {
  const days = eachDay(startISO, endISO);
  return days.length > 0 && days.every(d => dayStatus(machineId, d) === 'open');
}

/** Re-fetch after a booking is written so the calendar reflects it. */
function refreshAvailability() {
  return fetch(window.TALUS_CONFIG.url + '/rest/v1/rpc/get_availability', {
    method: 'POST',
    headers: {
      apikey: window.TALUS_CONFIG.key,
      Authorization: 'Bearer ' + window.TALUS_CONFIG.key,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ p_tenant_slug: TENANT_SLUG, p_from: isoOffset(0), p_to: isoOffset(AVAIL_DAYS) })
  }).then(r => r.json()).then(rows => {
    AVAILABILITY = {};
    rows.forEach(r => {
      (AVAILABILITY[r.machine_id] = AVAILABILITY[r.machine_id] || {})[r.day] =
        { available: r.available, reason: r.reason };
    });
  });
}

/* ============================================================
   WEATHER — PRD §5
   Live version: GET api.openweathermap.org/data/2.5/forecast
   ?lat=40.512&lon=-111.474 (Midway, UT). Free tier covers MVP.

   The free tier forecasts 5 days out. Most rentals are booked further
   ahead than that, so the forecast is keyed to real dates and simply
   isn't shown when the trip falls past the horizon — better than
   implying we know the weather three weeks from now.
   ============================================================ */
const WEATHER = {
  place: 'Midway, UT',
  tempF: 71,
  cond: 'Partly cloudy',
  icon: '⛅',
  windMph: 8,
  detail: 'Trails dry above 7,000 ft · dust moderate',
  horizonDays: 5,
  forecast: [
    { date: isoOffset(0), icon: '⛅',  hi: 74, lo: 52, cond: 'Partly cloudy',   precipPct: 10 },
    { date: isoOffset(1), icon: '☀️', hi: 79, lo: 55, cond: 'Clear',           precipPct: 0  },
    { date: isoOffset(2), icon: '☀️', hi: 81, lo: 57, cond: 'Clear',           precipPct: 5  },
    { date: isoOffset(3), icon: '🌦️', hi: 68, lo: 51, cond: 'PM thunderstorms', precipPct: 55 },
    { date: isoOffset(4), icon: '⛅',  hi: 72, lo: 50, cond: 'Partly cloudy',   precipPct: 20 }
  ]
};

/** Forecast rows covering a rental range, plus how much of it we can see. */
function forecastFor(startISO, endISO) {
  const days = eachDay(startISO, endISO);
  const covered = days
    .map(d => WEATHER.forecast.find(f => f.date === d))
    .filter(Boolean);
  return {
    days: covered,
    total: days.length,
    beyond: days.length - covered.length,
    lastDate: WEATHER.forecast[WEATHER.forecast.length - 1].date
  };
}

/* Deliberately no advisory/recommendation copy here. The widget reports
   conditions and the customer decides — we don't talk anyone out of a
   rental they already wanted. */

/* ============================================================
   WAIVER — signed before payment (PRD §3)
   ============================================================ */
const WAIVER = [
  ['Assumption of risk',
   'Operating an off-highway vehicle or personal watercraft is a hazardous activity. Risks include collision, rollover, ejection, drowning, terrain and weather hazards, mechanical failure, and the conduct of other participants. I understand these risks cannot be eliminated and I accept them knowingly and voluntarily.'],
  ['Release of liability',
   'I release Adventourage LLC, its owners, employees, and agents from all claims arising out of my use of the equipment, including claims based on ordinary negligence. This release binds my heirs and personal representatives.'],
  ['Operator requirements',
   'I certify that every operator holds a valid driver license, meets the posted minimum age for the machine reserved, and is not under the influence of alcohol, cannabis, or any impairing substance during the rental period. Helmets are required on all ATVs, UTVs, and snowmobiles.'],
  ['Damage responsibility',
   'I am responsible for damage to the equipment during my rental period up to the full replacement value, less any amount covered by the optional damage waiver purchased at checkout. A refundable deposit hold is placed on my card and released within 5 business days of an undamaged return.'],
  ['Route and conduct',
   'I will stay on designated routes, respect all closures and private property, pack out what I pack in, and return the equipment by the agreed time. Late returns are billed at the hourly rate.'],
  ['Electronic signature',
   'By signing below I confirm I have read this agreement in full, that I am at least 18 years old, and that I am signing on behalf of every rider in my party. My electronic signature has the same legal effect as ink.']
];

const CANCEL_POLICY = [
  ['More than 48 hours out', 'Full refund, no questions. Cancel by text or in My Bookings.'],
  ['24 – 48 hours out',      'Full credit toward a future rental, valid 12 months.'],
  ['Less than 24 hours',     '50% refund. Weather closures are always refunded in full.'],
  ['Reschedule',             'Free any time up to 24 hours before pickup, subject to availability.']
];

/* ============================================================
   LOCAL BOOKING HISTORY — still browser-only. Writing bookings to
   the database is the next step; until then these use machine
   CODES so they resolve against the live fleet.
   SEED BOOKINGS — GET /api/bookings?phone=
   ============================================================ */
const SEED_BOOKINGS = [
  {
    code: 'ADV-4417',
    machineId: 'VEH-01',
    start: isoOffset(9), end: isoOffset(11),
    riders: 4, addons: ['helmets', 'delivery'], insurance: true,
    total: 1893.42, status: 'confirmed', paid: true
  },
  {
    code: 'ADV-3120',
    machineId: 'VEH-09',
    start: isoOffset(-34), end: isoOffset(-33),
    riders: 2, addons: ['fuel'], insurance: false,
    total: 412.06, status: 'completed', paid: true
  },
  {
    code: 'ADV-2884',
    machineId: 'VEH-07',
    start: isoOffset(-121), end: isoOffset(-119),
    riders: 2, addons: ['helmets'], insurance: true,
    total: 1204.88, status: 'completed', paid: true
  }
];

/* ── date helpers ──────────────────────────────────────────── */
function isoOffset(days) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + days);
  return toISO(d);
}
function toISO(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function fromISO(iso) { return new Date(iso + 'T12:00:00'); }
function eachDay(startISO, endISO) {
  const out = [];
  const a = fromISO(startISO), b = fromISO(endISO);
  if (b < a) return out;
  for (let d = new Date(a); d <= b; d.setDate(d.getDate() + 1)) out.push(toISO(d));
  return out;
}
function nights(startISO, endISO) {
  return Math.max(1, Math.round((fromISO(endISO) - fromISO(startISO)) / 86400000));
}
function fmtDate(iso, opts) {
  return fromISO(iso).toLocaleDateString('en-US', opts || { weekday: 'short', month: 'short', day: 'numeric' });
}
function fmtRange(a, b) {
  if (a === b) return fmtDate(a);
  const A = fromISO(a), B = fromISO(b);
  const sameMonth = A.getMonth() === B.getMonth();
  return fmtDate(a) + ' – ' + fmtDate(b, sameMonth ? { day: 'numeric' } : { month: 'short', day: 'numeric' });
}
function money(n) {
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function money0(n) { return '$' + Math.round(n).toLocaleString('en-US'); }

/* Deterministic hash — the availability engine that needed this is gone;
   the artwork generator still uses it for per-machine ridge lines. */
function hashCode(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  h ^= h >>> 15; h = Math.imul(h, 2246822507);
  h ^= h >>> 13; h = Math.imul(h, 3266489909);
  return Math.abs(h ^ (h >>> 16));
}

/* ============================================================
   ART — retro sunburst + ridge line, the logo motif.
   Rotates palette by category so each class of machine reads
   differently at a glance without needing photography.
   ============================================================ */
const ART_THEMES = {
  utv:  { bands: ['#5C847C', '#C0553C', '#FFB033', '#CCC399'], skies: ['#FFF4D8', '#F6EBD3', '#FDEFCB'], ridge: '#3F5F58' },
  atv:  { bands: ['#C0553C', '#FFB033', '#CCC399', '#5C847C'], skies: ['#FFEFC2', '#FBE7CF'],            ridge: '#8E3A25' },
  snow: { bands: ['#8FB3AC', '#5C847C', '#CCC399', '#FFB033'], skies: ['#EFF6F4', '#E7F0EE'],            ridge: '#2C4741' },
  ski:  { bands: ['#FFB033', '#5C847C', '#C0553C', '#CCC399'], skies: ['#E4EDEA', '#DFEAE9'],            ridge: '#3F5F58' }
};

let artUid = 0;

function artSVG(kind, seed) {
  const t = ART_THEMES[kind] || ART_THEMES.utv;
  const s = hashCode(String(seed || kind));
  const uid = 'a' + (artUid++);
  const sky = t.skies[s % t.skies.length];
  const rot = s % t.bands.length;   // rotate band order so same-category cards differ

  // sunburst: stacked bars clipped to a circle — the logo motif
  let bands = '';
  for (let i = 0; i < 9; i++) {
    bands += `<rect x="0" y="${26 + i * 7.2}" width="200" height="5.4" fill="${t.bands[(i + rot) % t.bands.length]}"/>`;
  }

  // foreground differs by category so a grid of cards doesn't read as one shape
  let fg;
  if (kind === 'ski') {
    // water: three stacked wave crests
    const w = (y, amp, op) =>
      `<path d="M0,${y} q25,${-amp} 50,0 t50,0 t50,0 t50,0 L200,125 L0,125 Z" fill="${t.ridge}" opacity="${op}"/>`;
    fg = w(96, 12, '.35') + w(106, 9, '.6') + w(116, 7, '1');
  } else {
    const p1 = 22 + (s % 32), p2 = 84 + ((s >> 5) % 38), p3 = 142 + ((s >> 11) % 30);
    const back = `M0,125 L34,98 L72,118 L116,94 L162,120 L200,102 L200,125 Z`;
    const front = `M0,120 L${p1},68 L${p1 + 21},95 L${p2},50 L${p2 + 25},91 L${p3},72 L200,116 L200,125 L0,125 Z`;
    fg = `<path d="${back}" fill="${t.ridge}" opacity=".45"/><path d="${front}" fill="${t.ridge}"/>`;

    if (kind === 'snow') {
      // falling snow
      let flakes = '';
      for (let i = 0; i < 16; i++) {
        const x = ((s >> i) % 197) + 2, y = 8 + (((s * (i + 3)) >> 4) % 74);
        flakes += `<circle cx="${x}" cy="${y}" r="${i % 3 === 0 ? 1.9 : 1.2}" fill="#fff" opacity=".75"/>`;
      }
      fg = flakes + fg;
    } else {
      // dust trail carving across the foreground
      fg += `<path d="M-4,122 C40,112 58,120 96,110 S166,104 204,96"
                   fill="none" stroke="${sky}" stroke-width="4.5" stroke-linecap="round"
                   ${kind === 'atv' ? 'stroke-dasharray="9 7"' : ''} opacity=".85"/>`;
    }
  }

  return `
<svg viewBox="0 0 200 125" preserveAspectRatio="xMidYMid slice" role="img" aria-label="${kind} illustration" xmlns="http://www.w3.org/2000/svg">
  <defs><clipPath id="${uid}"><circle cx="100" cy="90" r="64"/></clipPath></defs>
  <rect width="200" height="125" fill="${sky}"/>
  <g clip-path="url(#${uid})">${bands}</g>
  ${fg}
</svg>`;
}
