/* ============================================================
   MOCK DATA LAYER
   Everything in this file stands in for the central API described
   in the PRD. Each export is annotated with the endpoint it will
   become so the swap to live data is a one-file change.
   ============================================================ */

/* GET /api/machines  — owner/fleet app is the writer, we read.
   Shape mirrors PRD §2.2: id, type, name, photo ref, status. */
const MACHINES = [
  {
    id: 'utv-maverick-x3',
    brand: 'Can-Am',
    name: 'Maverick X3 MAX',
    cat: 'utv',
    catLabel: 'UTV · Side-by-side',
    seats: 4,
    flag: 'Most booked',
    blurb: 'The one everybody asks for. 172 hp turbo, 4 seats, and enough suspension travel to make Mineral Basin feel flat.',
    specs: { Engine: '900cc Turbo RR', Power: '172 hp', Seats: '4 riders', Drive: 'Selectable 4x4', Trailer: 'Included', Age: '25+ to drive' },
    dayRate: 549, halfRate: 379, deposit: 1500, insurance: 79,
    art: 'utv',
    // status pushed by fleet app: available | rented | maintenance | offline
    status: 'available'
  },
  {
    id: 'utv-rzr-pro',
    brand: 'Polaris',
    name: 'RZR Pro XP',
    cat: 'utv',
    catLabel: 'UTV · Side-by-side',
    seats: 2,
    flag: null,
    blurb: 'Two-seat trail weapon. Lighter and quicker through the tight stuff above Midway.',
    specs: { Engine: '925cc Turbo', Power: '181 hp', Seats: '2 riders', Drive: 'On-demand AWD', Trailer: 'Included', Age: '25+ to drive' },
    dayRate: 469, halfRate: 319, deposit: 1500, insurance: 79,
    art: 'utv',
    status: 'available'
  },
  {
    id: 'utv-defender-max',
    brand: 'Can-Am',
    name: 'Defender MAX',
    cat: 'utv',
    catLabel: 'UTV · 6 seat',
    seats: 6,
    flag: 'Big groups',
    blurb: 'Six belts, a bed, and a cooler rack. The family rig — slower on purpose, comfortable all day.',
    specs: { Engine: '976cc HD10', Power: '82 hp', Seats: '6 riders', Drive: 'Selectable 4x4', Trailer: 'Included', Age: '25+ to drive' },
    dayRate: 599, halfRate: 415, deposit: 1500, insurance: 89,
    art: 'utv',
    status: 'available'
  },
  {
    id: 'atv-outlander-850',
    brand: 'Can-Am',
    name: 'Outlander 850',
    cat: 'atv',
    catLabel: 'ATV · Single rider',
    seats: 1,
    flag: null,
    blurb: 'Classic quad. Best pick if your group wants to spread out instead of share a cab.',
    specs: { Engine: '854cc V-Twin', Power: '78 hp', Seats: '1 rider', Drive: 'Visco-4Lok 4x4', Trailer: 'Included', Age: '18+ to ride' },
    dayRate: 289, halfRate: 199, deposit: 1000, insurance: 49,
    art: 'atv',
    status: 'available'
  },
  {
    id: 'atv-outlander-max',
    brand: 'Can-Am',
    name: 'Outlander MAX 2-Up',
    cat: 'atv',
    catLabel: 'ATV · Two-up',
    seats: 2,
    flag: null,
    blurb: 'Same quad with a passenger seat and grab rails. Good for a kid old enough to hold on.',
    specs: { Engine: '650cc V-Twin', Power: '62 hp', Seats: '2 riders', Drive: 'Selectable 4x4', Trailer: 'Included', Age: '18+ to ride' },
    dayRate: 319, halfRate: 219, deposit: 1000, insurance: 49,
    art: 'atv',
    // maintenance hold pushed in by the fleet app — respected, never sold
    status: 'maintenance',
    maintenanceUntil: isoOffset(6)   // clutch replacement, back in the yard after that
  },
  {
    id: 'snow-summit-850',
    brand: 'Ski-Doo',
    name: 'Summit X 850',
    cat: 'snowmobile',
    catLabel: 'Snowmobile · Deep snow',
    seats: 1,
    flag: 'Winter',
    blurb: '165" track built for the powder off Guardsman Pass. Experienced riders only.',
    specs: { Engine: '850 E-TEC', Track: '165" x 3"', Seats: '1 rider', Start: 'Electric', Trailer: 'Included', Age: '21+ to ride' },
    dayRate: 389, halfRate: 269, deposit: 1500, insurance: 69,
    art: 'snow',
    season: 'winter',
    status: 'available'
  },
  {
    id: 'snow-renegade',
    brand: 'Ski-Doo',
    name: 'Renegade Adrenaline',
    cat: 'snowmobile',
    catLabel: 'Snowmobile · Trail',
    seats: 2,
    flag: null,
    blurb: 'Groomed-trail cruiser with heated grips and a two-up seat. Our first-timer sled.',
    specs: { Engine: '600R E-TEC', Track: '137" x 1.25"', Seats: '2 riders', Start: 'Electric', Trailer: 'Included', Age: '21+ to ride' },
    dayRate: 329, halfRate: 229, deposit: 1200, insurance: 69,
    art: 'snow',
    season: 'winter',
    status: 'available'
  },
  {
    id: 'ski-gti-130',
    brand: 'Sea-Doo',
    name: 'GTI SE 130',
    cat: 'jetski',
    catLabel: 'Jet Ski · 3 seat',
    seats: 3,
    flag: 'Deer Creek',
    blurb: 'Three-up runabout with brakes and a beginner key. Launches at Deer Creek or Jordanelle.',
    specs: { Engine: '1630 ACE 130', Seats: '3 riders', Fuel: '15.9 gal', Extras: 'iBR + brakes', Trailer: 'Included', Age: '18+ to drive' },
    dayRate: 379, halfRate: 259, deposit: 1000, insurance: 59,
    art: 'ski',
    season: 'summer',
    status: 'available'
  },
  {
    id: 'ski-spark-trixx',
    brand: 'Sea-Doo',
    name: 'Spark TRIXX',
    cat: 'jetski',
    catLabel: 'Jet Ski · 2 seat',
    seats: 2,
    flag: 'Best value',
    blurb: 'Light, playful, and forgiving. The one teenagers beg for and parents actually approve.',
    specs: { Engine: '900 ACE 90', Seats: '2 riders', Fuel: '7.9 gal', Extras: 'Step wedges', Trailer: 'Included', Age: '18+ to drive' },
    dayRate: 279, halfRate: 189, deposit: 750, insurance: 49,
    art: 'ski',
    season: 'summer',
    status: 'available'
  }
];

const CATEGORIES = [
  { id: 'all',        label: 'All machines' },
  { id: 'utv',        label: 'UTVs' },
  { id: 'atv',        label: 'ATVs' },
  { id: 'snowmobile', label: 'Snowmobiles' },
  { id: 'jetski',     label: 'Jet Skis' }
];

const ADDONS = [
  { id: 'delivery', label: 'Trailhead delivery',   note: 'We tow it out and meet you. Within 30 mi of Midway.', price: 125, per: 'trip' },
  { id: 'helmets',  label: 'Helmets & goggles',    note: 'Sized on arrival. One set per seat.',                  price: 15,  per: 'rider/day' },
  { id: 'fuel',     label: 'Prepaid fuel',         note: 'Return it however you like, no refueling stop.',       price: 65,  per: 'day' },
  { id: 'guide',    label: 'Lead guide (2 hrs)',   note: 'Rides ahead, picks the route, then hands it to you.',  price: 180, per: 'trip' }
];

const TAX_RATE = 0.0745;      // Wasatch County combined
const MULTIDAY_DISCOUNT = 0.10; // 3+ days

/* ============================================================
   AVAILABILITY
   GET /api/availability?machine=&from=&to=
   Real-time per machine. 'hold' rows come from the fleet app's
   maintenance blocks (PRD §2.2) and are honored here, never sold.
   ============================================================ */

/* FNV-1a plus a finalizing mix. The naive *31 hash puts consecutive
   dates in adjacent buckets, which made a whole month sweep from
   "held" to "open" instead of scattering. */
function hashCode(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 15; h = Math.imul(h, 2246822507);
  h ^= h >>> 13; h = Math.imul(h, 3266489909);
  return Math.abs(h ^ (h >>> 16));
}

const availabilityCache = {};

/** 'open' | 'booked' | 'hold' for one machine on one ISO date.
    Statuses are drawn in multi-day blocks, not per-day, because real
    rentals and real shop holds span consecutive days. */
function dayStatus(machineId, iso) {
  const key = machineId + iso;
  if (availabilityCache[key]) return availabilityCache[key];

  const m = MACHINES.find(x => x.id === machineId);
  const dayNum = Math.floor(fromISO(iso).getTime() / 86400000);
  let out = 'open';

  if (m && m.status === 'maintenance' && iso <= m.maintenanceUntil) {
    out = 'hold';                                     // fleet-app block
  } else if (hashCode(machineId + 'h' + Math.floor(dayNum / 3)) % 100 < 3) {
    out = 'hold';                                     // 3-day service window
  } else if (hashCode(machineId + 'b' + Math.floor(dayNum / 2)) % 100 < 26) {
    out = 'booked';                                   // 2-day rental block
  } else {
    const dow = fromISO(iso).getDay();                // weekends fill first
    if ((dow === 5 || dow === 6) &&
        hashCode(machineId + 'w' + Math.floor(dayNum / 2)) % 100 < 22) out = 'booked';
  }

  availabilityCache[key] = out;
  return out;
}

/** True only if every night in the range is open. No double-booking. */
function isRangeOpen(machineId, startISO, endISO) {
  const days = eachDay(startISO, endISO);
  return days.length > 0 && days.every(d => dayStatus(machineId, d) === 'open');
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

/** Advisory derived from the actual rows shown, so it can't contradict them. */
function forecastCall(rows) {
  if (!rows.length) return '';
  const wet = rows.filter(r => r.precipPct >= 40);
  if (wet.length) {
    return wet.length === rows.length
      ? 'Storms across your whole window. Rides go out rain or shine, but a free reschedule is one text away.'
      : 'Storms build in the afternoon on ' + fmtDate(wet[0].date, { weekday: 'long' }) +
        ' — morning slots are the safer pick.';
  }
  if (rows.every(r => r.hi >= 75)) return 'Hot and dry across your dates. Bring twice the water you think you need.';
  return 'Good riding window across your dates.';
}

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
   SEED BOOKINGS — GET /api/bookings?phone=
   ============================================================ */
const SEED_BOOKINGS = [
  {
    code: 'ADV-4417',
    machineId: 'utv-maverick-x3',
    start: isoOffset(9), end: isoOffset(11),
    riders: 4, addons: ['helmets', 'delivery'], insurance: true,
    total: 1893.42, status: 'confirmed', paid: true
  },
  {
    code: 'ADV-3120',
    machineId: 'ski-spark-trixx',
    start: isoOffset(-34), end: isoOffset(-33),
    riders: 2, addons: ['fuel'], insurance: false,
    total: 412.06, status: 'completed', paid: true
  },
  {
    code: 'ADV-2884',
    machineId: 'snow-renegade',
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
