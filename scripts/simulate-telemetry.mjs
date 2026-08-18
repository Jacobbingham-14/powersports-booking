// ============================================================
// TELEMETRY SIMULATOR — development and demonstration only.
//
// The prototype's map wandered imaginary machines around under
// Math.random(). This does something narrower and more useful: it
// moves the machines that are ACTUALLY checked out on actually
// existing bookings, so the map agrees with the rest of the system.
// A dot on it is Alan Whitfield's Defender, out since Tuesday, and
// clicking it opens his booking.
//
// It writes through app.ingest_telemetry — the same function a real
// device's Edge Function calls — with source='simulator'. That
// label is set here, recorded verbatim, and carried to the screen,
// which says so in a banner. Simulated data may look realistic; it
// must never look real.
//
// Machines wander inside their category's allowed fence and
// occasionally stray out of it, so geofence handling can be
// demonstrated rather than described.
//
//   node scripts/simulate-telemetry.mjs                 # run until Ctrl-C
//   node scripts/simulate-telemetry.mjs --once          # a single frame each
//   node scripts/simulate-telemetry.mjs --interval 2000 # ms between frames
//   node scripts/simulate-telemetry.mjs --stray 0.15    # chance of straying
// ============================================================
import pg from 'pg';

pg.types.setTypeParser(1082, (value) => value);

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};

const ONCE = args.includes('--once');
const INTERVAL = Number(flag('interval', 3000));
const STRAY_CHANCE = Number(flag('stray', 0.08));
const TENANT = flag('tenant', 'adventourage');

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ??
    'postgresql://postgres@127.0.0.1:55432/powersports',
  max: 4,
});

// Roughly metres per degree at 40°N. Good enough to make speeds and
// distances look right on a map of one valley.
const M_PER_DEG_LAT = 111_320;
const M_PER_DEG_LON = 85_300;

const state = new Map();   // machine_id → { lat, lon, heading, speed, straying }

function centroid(ring) {
  const lons = ring.map((p) => p[0]);
  const lats = ring.map((p) => p[1]);
  return {
    lon: (Math.min(...lons) + Math.max(...lons)) / 2,
    lat: (Math.min(...lats) + Math.max(...lats)) / 2,
    halfWidth: (Math.max(...lons) - Math.min(...lons)) / 2,
    halfHeight: (Math.max(...lats) - Math.min(...lats)) / 2,
  };
}

/** Nudge the heading back toward home when it drifts near the edge. */
function steer(current, here, home, straying) {
  const dLon = here.lon - home.lon;
  const dLat = here.lat - home.lat;
  const outX = Math.abs(dLon) / home.halfWidth;
  const outY = Math.abs(dLat) / home.halfHeight;

  // Straying machines are allowed to keep going; the point is to
  // trip the fence so the breach handling can be seen working.
  if (!straying && Math.max(outX, outY) > 0.78) {
    const back = (Math.atan2(-dLon, -dLat) * 180) / Math.PI;
    return (back + 360 + (Math.random() * 40 - 20)) % 360;
  }
  return (current + (Math.random() * 30 - 15) + 360) % 360;
}

async function tick() {
  const client = await pool.connect();
  try {
    // Only machines genuinely out on a rental. Nothing sitting in the
    // yard ever appears to be moving.
    const { rows: out } = await client.query(
      `select distinct bi.machine_id, m.code, m.category, m.tenant_id
       from booking_items bi
       join bookings b on b.id = bi.booking_id
       join machines m on m.id = bi.machine_id
       join tenants t on t.id = b.tenant_id
       where b.status = 'checked_out' and t.slug = $1 and t.telemetry_enabled
       order by m.code`,
      [TENANT],
    );

    if (out.length === 0) {
      console.log('nothing is checked out — check a booking out and this will find it');
      return 0;
    }

    const { rows: fences } = await client.query(
      `select label, kind, applies_to, ring from geofences g
       join tenants t on t.id = g.tenant_id
       where t.slug = $1 and g.active and g.kind = 'allowed'`,
      [TENANT],
    );

    const frames = out.map((machine) => {
      const fence = fences.find(
        (f) => f.applies_to.length === 0 || f.applies_to.includes(machine.category),
      );
      const home = centroid(fence ? fence.ring : [[-111.52, 40.48], [-111.44, 40.55]]);

      let s = state.get(machine.machine_id);
      if (!s) {
        s = {
          lat: home.lat + (Math.random() - 0.5) * home.halfHeight,
          lon: home.lon + (Math.random() - 0.5) * home.halfWidth,
          heading: Math.random() * 360,
          speed: 8 + Math.random() * 14,
          straying: false,
        };
        state.set(machine.machine_id, s);
      }

      if (!s.straying && Math.random() < STRAY_CHANCE) {
        s.straying = true;
        console.log(`  ${machine.code} is wandering off the permit area`);
      } else if (s.straying && Math.random() < 0.25) {
        s.straying = false;
        console.log(`  ${machine.code} is heading back`);
      }

      s.heading = steer(s.heading, s, home, s.straying);
      s.speed = Math.max(0, Math.min(48, s.speed + (Math.random() * 8 - 3.6)));

      const metres = (s.speed * 0.44704) * (INTERVAL / 1000);
      const rad = (s.heading * Math.PI) / 180;
      s.lat += (Math.cos(rad) * metres) / M_PER_DEG_LAT;
      s.lon += (Math.sin(rad) * metres) / M_PER_DEG_LON;

      return {
        machine_id: machine.machine_id,
        lat: Number(s.lat.toFixed(6)),
        lon: Number(s.lon.toFixed(6)),
        heading_deg: Math.round(s.heading),
        speed_mph: Number(s.speed.toFixed(1)),
        recorded_at: new Date().toISOString(),
        // Whatever a real device sends beyond position lands here
        // until there is a vendor to map it onto.
        raw: { simulator: true, straying: s.straying },
      };
    });

    const { rows } = await client.query(
      `select app.ingest_telemetry($1::uuid, 'simulator', $2::jsonb) as result`,
      [out[0].tenant_id, JSON.stringify(frames)],
    );
    const result = rows[0].result;

    const { rows: open } = await client.query(
      `select count(*)::int as n from geofence_breaches
       where resolved_at is null and tenant_id = $1`, [out[0].tenant_id],
    );

    console.log(
      `${new Date().toLocaleTimeString()}  ${result.accepted} machines  ` +
      `${open[0].n} open breach${open[0].n === 1 ? '' : 'es'}`,
    );
    return result.accepted;
  } finally {
    client.release();
  }
}

console.log('╭──────────────────────────────────────────────────────────╮');
console.log('│  TELEMETRY SIMULATOR — every frame is marked simulated    │');
console.log('╰──────────────────────────────────────────────────────────╯');
console.log(`  tenant    ${TENANT}`);
console.log(`  interval  ${INTERVAL}ms`);
console.log('  Only machines actually checked out are moved.');
console.log('');

await tick();

if (!ONCE) {
  const timer = setInterval(() => {
    tick().catch((error) => console.error('tick failed:', error.message));
  }, INTERVAL);

  const stop = async () => {
    clearInterval(timer);
    await pool.end();
    console.log('\nstopped. Positions stay where they were left.');
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} else {
  await pool.end();
}
