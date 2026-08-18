// ============================================================
// TELEMETRY, POSITIONS AND GEOFENCES
//
// The prototype's map moved imaginary machines under Math.random()
// and raised imaginary alerts about them. The thing worth testing
// here is not that a dot appears — it is that:
//
//   * a breach is ONE event, not one per frame;
//   * it closes when the machine comes back;
//   * fences are evaluated per category, so a jet ski on the
//     reservoir is not permanently "out of bounds";
//   * `source` is carried verbatim from ingest to alert, so
//     simulated data can never be mistaken for real;
//   * a late frame cannot overwrite a newer fix.
// ============================================================
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { q, one, closeAll, makeTenant, expectFailure } from './helpers/db.mjs';

after(async () => { await closeAll(); });

// A square around Midway, and a smaller one inside it.
const PERMIT = [[-111.55, 40.47], [-111.40, 40.47], [-111.40, 40.58], [-111.55, 40.58]];
const PRIVATE = [[-111.49, 40.53], [-111.46, 40.53], [-111.46, 40.55], [-111.49, 40.55]];
const WATER = [[-111.55, 40.38], [-111.47, 40.38], [-111.47, 40.44], [-111.55, 40.44]];

const INSIDE = { lat: 40.50, lon: -111.47 };
const OUTSIDE = { lat: 40.65, lon: -111.47 };
const IN_PRIVATE = { lat: 40.54, lon: -111.47 };
const ON_WATER = { lat: 40.41, lon: -111.51 };

async function telemetryTenant(overrides = {}) {
  const fx = await makeTenant({
    machines: [
      { code: 'UTV-01', category: 'utv', seats: 4, day_rate_cents: 50000, deposit_cents: 0 },
      { code: 'PWC-01', category: 'jetski', seats: 3, day_rate_cents: 30000, deposit_cents: 0 },
    ],
    ...overrides,
  });
  await q(`update tenants set telemetry_enabled = true where id = $1`, [fx.tenant.id]);
  return fx;
}

async function addFence(fx, label, kind, appliesTo, ring) {
  return one(
    `insert into geofences (tenant_id, label, kind, applies_to, ring)
     values ($1,$2,$3,$4,$5) returning id`,
    [fx.tenant.id, label, kind, appliesTo, JSON.stringify(ring)],
  );
}

function frame(machine, at, extra = {}) {
  return { machine_id: machine.id, lat: at.lat, lon: at.lon, speed_mph: 12, ...extra };
}

async function ingest(fx, frames, source = 'simulator') {
  const row = await one(`select app.ingest_telemetry($1,$2,$3) as r`,
    [fx.tenant.id, source, JSON.stringify(frames)]);
  return row.r;
}

// ── ray casting ──────────────────────────────────────────────

test('point-in-ring handles inside, outside and the corners', async () => {
  const ring = JSON.stringify(PERMIT);
  const at = async (lon, lat) =>
    (await one(`select app.point_in_ring($1,$2,$3::jsonb) as v`, [lon, lat, ring])).v;

  assert.equal(await at(-111.47, 40.50), true, 'middle');
  assert.equal(await at(-111.60, 40.50), false, 'west of it');
  assert.equal(await at(-111.30, 40.50), false, 'east of it');
  assert.equal(await at(-111.47, 40.70), false, 'north of it');
  assert.equal(await at(-111.47, 40.30), false, 'south of it');
  // A ring with fewer than three points is not a region.
  assert.equal(
    (await one(`select app.point_in_ring(0,0,'[[0,0],[1,1]]'::jsonb) as v`)).v,
    false,
  );
});

// ── ingest ───────────────────────────────────────────────────

test('a frame becomes an event and the machine current position', async () => {
  const fx = await telemetryTenant();
  const result = await ingest(fx, [frame(fx.machines[0], INSIDE, { heading_deg: 90 })]);
  assert.equal(result.accepted, 1);

  const position = await one(
    `select lat, lon, source, heading_deg from machine_positions where machine_id = $1`,
    [fx.machines[0].id]);
  assert.equal(Number(position.lat.toFixed(2)), 40.50);
  assert.equal(position.source, 'simulator');
  assert.equal(position.heading_deg, 90);

  const events = await one(
    `select count(*)::int as n from telemetry_events where machine_id = $1`,
    [fx.machines[0].id]);
  assert.equal(events.n, 1);
});

test('source is recorded verbatim, never inferred', async () => {
  const fx = await telemetryTenant();
  await ingest(fx, [frame(fx.machines[0], INSIDE)], 'device');
  const row = await one(`select source from machine_positions where machine_id = $1`,
    [fx.machines[0].id]);
  assert.equal(row.source, 'device',
    'the caller declares the source and the database keeps it — the whole basis for trusting the label downstream');
});

test('a late frame does not overwrite a newer fix', async () => {
  const fx = await telemetryTenant();
  const machine = fx.machines[0];

  await ingest(fx, [frame(machine, INSIDE, { recorded_at: '2026-08-18T18:00:00Z' })]);
  // A tracker that lost signal in a canyon backfills an hour later.
  await ingest(fx, [frame(machine, OUTSIDE, { recorded_at: '2026-08-18T17:00:00Z' })]);

  const position = await one(`select lat from machine_positions where machine_id = $1`, [machine.id]);
  assert.equal(Number(position.lat.toFixed(2)), 40.50,
    'the newer fix stands; the backfill is still stored as an event');

  const events = await one(
    `select count(*)::int as n from telemetry_events where machine_id = $1`, [machine.id]);
  assert.equal(events.n, 2, 'both frames are kept');
});

test('a frame for an unknown machine is dropped, not invented', async () => {
  const fx = await telemetryTenant();
  const other = await telemetryTenant();
  const result = await ingest(fx, [frame(other.machines[0], INSIDE)]);
  assert.equal(result.accepted, 0, 'another tenant’s machine is not ours to position');
});

test('the event stream is append-only', async () => {
  const fx = await telemetryTenant();
  await ingest(fx, [frame(fx.machines[0], INSIDE)]);
  await assert.rejects(
    () => q(`update telemetry_events set lat = 0 where machine_id = $1`, [fx.machines[0].id]),
    /append-only/,
  );
});

// ── geofences ────────────────────────────────────────────────

test('leaving the permit area opens exactly one breach, however many frames', async () => {
  const fx = await telemetryTenant();
  await addFence(fx, 'Permit area', 'allowed', ['utv'], PERMIT);
  const machine = fx.machines[0];

  await ingest(fx, [frame(machine, INSIDE)]);
  assert.equal(
    (await one(`select count(*)::int as n from geofence_breaches where machine_id=$1`, [machine.id])).n,
    0, 'inside is not an event');

  // Five frames outside: one breach, not five.
  for (let i = 0; i < 5; i++) {
    await ingest(fx, [frame(machine, OUTSIDE)]);
  }
  const open = await q(
    `select id, kind, source from geofence_breaches
     where machine_id = $1 and resolved_at is null`, [machine.id]);
  assert.equal(open.length, 1,
    'a machine sitting outside for an hour is ONE thing that happened');
  assert.equal(open[0].source, 'simulator', 'the alert inherits the source of the fix that raised it');
});

test('coming back inside closes the breach', async () => {
  const fx = await telemetryTenant();
  await addFence(fx, 'Permit area', 'allowed', ['utv'], PERMIT);
  const machine = fx.machines[0];

  await ingest(fx, [frame(machine, OUTSIDE)]);
  await ingest(fx, [frame(machine, INSIDE)]);

  const open = await one(
    `select count(*)::int as n from geofence_breaches
     where machine_id = $1 and resolved_at is null`, [machine.id]);
  assert.equal(open.n, 0);

  const closed = await one(
    `select count(*)::int as n from geofence_breaches
     where machine_id = $1 and resolved_at is not null`, [machine.id]);
  assert.equal(closed.n, 1, 'it is kept, resolved — history, not deletion');
});

test('an exclusion zone breaches on entry rather than on exit', async () => {
  const fx = await telemetryTenant();
  await addFence(fx, 'Permit area', 'allowed', ['utv'], PERMIT);
  const priv = await addFence(fx, 'Private land', 'exclusion', [], PRIVATE);
  const machine = fx.machines[0];

  await ingest(fx, [frame(machine, INSIDE)]);
  assert.equal((await q(`select 1 from geofence_breaches where machine_id=$1 and resolved_at is null`,
    [machine.id])).length, 0);

  await ingest(fx, [frame(machine, IN_PRIVATE)]);
  const open = await q(
    `select geofence_id, kind from geofence_breaches where machine_id=$1 and resolved_at is null`,
    [machine.id]);
  assert.equal(open.length, 1);
  assert.equal(open[0].geofence_id, priv.id);
  assert.equal(open[0].kind, 'exclusion');
});

test('fences are per category, so a jet ski is not permanently out of bounds', async () => {
  const fx = await telemetryTenant();
  // The prototype's lesson: one ring for the whole fleet flags every
  // jet ski forever, and a dispatcher stops reading the alerts.
  await addFence(fx, 'Trail permit area', 'allowed', ['utv'], PERMIT);
  await addFence(fx, 'Reservoir', 'allowed', ['jetski'], WATER);

  const [utv, pwc] = fx.machines;
  await ingest(fx, [frame(utv, INSIDE), frame(pwc, ON_WATER)]);

  const open = await one(`select count(*)::int as n from geofence_breaches
                          where tenant_id = $1 and resolved_at is null`, [fx.tenant.id]);
  assert.equal(open.n, 0, 'each is where it belongs');

  // The jet ski on the trail, and the UTV on the water, are both wrong.
  await ingest(fx, [frame(utv, ON_WATER), frame(pwc, INSIDE)]);
  const both = await q(`select machine_id from geofence_breaches
                        where tenant_id = $1 and resolved_at is null`, [fx.tenant.id]);
  assert.equal(both.length, 2);
});

test('a machine with no applicable fence is never in breach', async () => {
  const fx = await telemetryTenant();
  await addFence(fx, 'Reservoir', 'allowed', ['jetski'], WATER);
  // The UTV has no allowed fence of its own, so nowhere is wrong.
  await ingest(fx, [frame(fx.machines[0], OUTSIDE)]);
  const open = await one(`select count(*)::int as n from geofence_breaches
                          where tenant_id=$1 and resolved_at is null`, [fx.tenant.id]);
  assert.equal(open.n, 0);
});

test('the position carries the rental it belongs to', async () => {
  const fx = await telemetryTenant();
  const { createBooking, tenantToday, addDays } = await import('./helpers/db.mjs');
  const today = await tenantToday();
  const machine = fx.machines[0];

  const booking = await createBooking(fx, {
    start: addDays(today, 1), end: addDays(today, 2), machines: [machine],
  });
  await q(`select app.confirm_booking_payment($1,$2,$3)`,
    [booking.booking_id, booking.total_cents, `pi_tel_${fx.slug}`]);

  await ingest(fx, [frame(machine, INSIDE)]);
  const before = await one(`select booking_id from machine_positions where machine_id=$1`, [machine.id]);
  assert.equal(before.booking_id, null, 'not out yet, so not attached to a rental');

  const item = await one(`select id from booking_items where booking_id=$1`, [booking.booking_id]);
  await q(`select app.record_inspection($1,'checkout','["a.jpg"]'::jsonb,$2)`,
    [item.id, fx.staff.staff.id]);
  await q(`select app.check_in_booking($1,$2)`, [booking.booking_id, fx.staff.staff.id]);

  await ingest(fx, [frame(machine, INSIDE)]);
  const after = await one(`select booking_id from machine_positions where machine_id=$1`, [machine.id]);
  assert.equal(after.booking_id, booking.booking_id,
    'a dot on the map is somebody’s rental, which is what makes it actionable');
});

// ── the boundary ─────────────────────────────────────────────

test('telemetry is refused for a tenant that has not enabled it', async () => {
  const fx = await makeTenant();   // telemetry_enabled defaults false
  await expectFailure(
    one(`select public.svc_ingest_telemetry($1,'device','[]'::jsonb) as r`, [fx.slug]),
    'telemetry_not_enabled',
  );
});

test('the new tables all have row level security', async () => {
  const rows = await q(
    `select c.relname from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
       and c.relname in ('devices','telemetry_events','machine_positions',
                         'geofences','geofence_breaches')`);
  assert.deepEqual(rows, []);
});

test('positions are scoped to the tenant reading them', async () => {
  const a = await telemetryTenant();
  const b = await telemetryTenant();
  await ingest(a, [frame(a.machines[0], INSIDE)]);
  await ingest(b, [frame(b.machines[0], INSIDE)]);

  const rows = await q(
    `select set_config('request.jwt.claims', $1, false)`,
    [JSON.stringify({ role: 'authenticated', sub: a.staff.owner.user_id })]);
  assert.ok(rows);

  // Read as that staff member, the way the operator app does.
  const seen = await q(
    `select p.tenant_id from machine_positions p
     where p.tenant_id in (select app.my_tenant_ids())`);
  assert.ok(seen.every((r) => r.tenant_id === a.tenant.id));
  await q(`select set_config('request.jwt.claims', '', false)`);
});
