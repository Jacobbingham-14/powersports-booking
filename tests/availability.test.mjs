// ============================================================
// DERIVED AVAILABILITY
//
// There is no availability table and there never will be. These
// tests assert that what the browser is told is a faithful function
// of bookings, blocks, machine state and season — and that the edges
// of the window are honest rather than optimistic.
//
// Alphabet, one character per day per machine:
//   O both slots open   A am only   P pm only   X closed
// ============================================================
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  q, one, closeAll, makeTenant, tenantToday, addDays, createBooking,
} from './helpers/db.mjs';

let today;
before(async () => { today = await tenantToday(); });
after(async () => { await closeAll(); });

async function availability(fx, from, to) {
  const row = await one(`select public.get_availability($1,$2,$3) as a`, [fx.slug, from, to]);
  return row.a;
}

/** The character for one machine on one day, or null if outside the window. */
function dayCode(avail, machineId, iso) {
  const code = avail.days[machineId];
  if (!code) return null;
  const from = new Date(`${avail.from}T00:00:00Z`);
  const day = new Date(`${iso}T00:00:00Z`);
  const idx = Math.round((day - from) / 86400000);
  if (idx < 0 || idx >= code.length) return null;
  return code[idx];
}

test('an empty fleet day is open for every machine', async () => {
  const fx = await makeTenant();
  const a = await availability(fx, today, addDays(today, 6));

  assert.equal(a.from, today);
  assert.equal(a.to, addDays(today, 6));
  assert.equal(Object.keys(a.days).length, fx.machines.length);
  for (const m of fx.machines) {
    assert.equal(a.days[m.id], 'O'.repeat(7));
  }
});

test('a booking closes exactly its own days and no more', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 3);
  const machine = fx.machines[0];
  await createBooking(fx, { start, end: addDays(start, 2), machines: [machine] });

  const a = await availability(fx, today, addDays(today, 10));
  assert.equal(dayCode(a, machine.id, addDays(start, -1)), 'O', 'the day before is still open');
  assert.equal(dayCode(a, machine.id, start), 'X');
  assert.equal(dayCode(a, machine.id, addDays(start, 1)), 'X');
  assert.equal(dayCode(a, machine.id, addDays(start, 2)), 'X');
  assert.equal(dayCode(a, machine.id, addDays(start, 3)), 'O', 'the day after is open again');

  assert.equal(dayCode(a, fx.machines[1].id, start), 'O', 'other machines are unaffected');
});

test('a turnaround buffer closes the following day too', async () => {
  const fx = await makeTenant({ turnaround_slots: 2 });
  const start = addDays(today, 3);
  const machine = fx.machines[0];
  await createBooking(fx, { start, end: start, machines: [machine] });

  const a = await availability(fx, today, addDays(today, 8));
  assert.equal(dayCode(a, machine.id, start), 'X');
  assert.equal(dayCode(a, machine.id, addDays(start, 1)), 'X', 'clean, fuel, inspect');
  assert.equal(dayCode(a, machine.id, addDays(start, 2)), 'O');
});

test('a maintenance block closes days exactly like a booking does', async () => {
  const fx = await makeTenant();
  const machine = fx.machines[0];
  const from = addDays(today, 2);
  await q(`select app.create_block($1,$2,$3,$4,'maintenance',$5,'parts')`, [
    fx.tenant.id, machine.id, from, addDays(from, 1), fx.staff.manager.id,
  ]);

  const a = await availability(fx, today, addDays(today, 8));
  assert.equal(dayCode(a, machine.id, from), 'X');
  assert.equal(dayCode(a, machine.id, addDays(from, 1)), 'X');
  assert.equal(dayCode(a, machine.id, addDays(from, 2)), 'O');
});

test('a machine out of service leaves the catalogue entirely', async () => {
  const fx = await makeTenant();
  const machine = fx.machines[0];
  await q(`select app.set_machine_state($1,'maintenance',$2,null)`,
    [machine.id, fx.staff.manager.id]);

  const a = await availability(fx, today, addDays(today, 3));
  assert.equal(a.days[machine.id], undefined,
    'not "unavailable" — absent, so no screen can offer it');

  const cat = await q(`select id from catalog_machines where id = $1`, [machine.id]);
  assert.equal(cat.length, 0);
});

test('a season window closes a category outside its months', async () => {
  const fx = await makeTenant({
    machines: [{ code: 'SNO-01', category: 'snowmobile', seats: 1, day_rate_cents: 30000, deposit_cents: 0 }],
  });
  const sled = fx.machines[0];

  // December through March, wrapping the year end.
  await q(`select app.set_season_window($1,$2,'snowmobile',null,12::smallint,1::smallint,3::smallint,31::smallint,'Winter')`,
    [fx.tenant.id, fx.staff.manager.id]);

  const july = await one(
    `select app.in_season($1,$2,'snowmobile', (date_trunc('year', current_date)::date + interval '6 months')::date)::boolean as v`,
    [fx.tenant.id, sled.id]);
  assert.equal(july.v, false, 'no snowmobiles in July');

  const january = await one(
    `select app.in_season($1,$2,'snowmobile', (date_trunc('year', current_date)::date + interval '15 days')::date)::boolean as v`,
    [fx.tenant.id, sled.id]);
  assert.equal(january.v, true, 'the window wraps the year end correctly');

  const december = await one(
    `select app.in_season($1,$2,'snowmobile', (date_trunc('year', current_date)::date + interval '11 months' + interval '20 days')::date)::boolean as v`,
    [fx.tenant.id, sled.id]);
  assert.equal(december.v, true);
});

test('a machine-level season window overrides the category window', async () => {
  const fx = await makeTenant({
    machines: [
      { code: 'PWC-01', category: 'jetski', seats: 3, day_rate_cents: 30000, deposit_cents: 0 },
      { code: 'PWC-02', category: 'jetski', seats: 3, day_rate_cents: 30000, deposit_cents: 0 },
    ],
  });
  const [normal, allYear] = fx.machines;

  await q(`select app.set_season_window($1,$2,'jetski',null,5::smallint,1::smallint,10::smallint,15::smallint,'Reservoir')`,
    [fx.tenant.id, fx.staff.manager.id]);
  await q(`select app.set_season_window($1,$2,null,$3,1::smallint,1::smallint,12::smallint,31::smallint,'Indoor tank')`,
    [fx.tenant.id, fx.staff.manager.id, allYear.id]);

  const jan = `select app.in_season($1,$2,'jetski', (date_trunc('year', current_date)::date + interval '15 days')::date)::boolean as v`;
  assert.equal((await one(jan, [fx.tenant.id, normal.id])).v, false);
  assert.equal((await one(jan, [fx.tenant.id, allYear.id])).v, true);
});

test('the window is clamped server-side and reports what it clamped to', async () => {
  const fx = await makeTenant({ availability_window_days: 30 });

  const wide = await availability(fx, today, addDays(today, 365));
  assert.equal(wide.from, today);
  assert.equal(wide.to, addDays(today, 30), 'a year-long request is cut to the tenant window');
  assert.equal(wide.days[fx.machines[0].id].length, 31);

  // Beyond the returned window the client knows nothing — and the
  // contract is that it must say so rather than guess.
  assert.equal(dayCode(wide, fx.machines[0].id, addDays(today, 31)), null);
});

test('the past is never returned as bookable', async () => {
  const fx = await makeTenant();
  const a = await availability(fx, addDays(today, -30), addDays(today, 5));
  assert.equal(a.from, today, 'the window starts at today in the tenant timezone, not before');
  assert.equal(a.today, today);
});

test('an inverted range collapses to a single day rather than erroring', async () => {
  const fx = await makeTenant();
  const a = await availability(fx, addDays(today, 10), addDays(today, 2));
  assert.equal(a.from, addDays(today, 10));
  assert.equal(a.to, addDays(today, 10));
});

test('availability never leaks a booking row', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 4);
  const b = await createBooking(fx, { start, end: start });
  const a = await availability(fx, today, addDays(today, 8));

  const serialised = JSON.stringify(a);
  assert.ok(!serialised.includes(b.code), 'no booking code');
  assert.ok(!serialised.includes(b.booking_id), 'no booking id');
  assert.ok(!serialised.toLowerCase().includes('customer'));
});

test('half-day occupancy is reported per slot', async () => {
  const fx = await makeTenant({ sells_half_days: true });
  const start = addDays(today, 5);
  const machine = fx.machines[0];

  await createBooking(fx, {
    start, end: start, machines: [machine], start_slot: 'am', end_slot: 'am',
  });

  const a = await availability(fx, today, addDays(today, 8));
  assert.equal(a.sells_half_days, true);
  assert.equal(dayCode(a, machine.id, start), 'P', 'the morning is gone, the afternoon is not');

  await createBooking(fx, {
    start, end: start, machines: [machine], start_slot: 'pm', end_slot: 'pm',
  });
  const b = await availability(fx, today, addDays(today, 8));
  assert.equal(dayCode(b, machine.id, start), 'X');
});

test('an unknown tenant is refused, not silently emptied', async () => {
  await assert.rejects(
    () => one(`select public.get_availability('no-such-operator') as a`),
    /unknown tenant/,
  );
});

test('one tenant’s bookings never appear in another tenant’s availability', async () => {
  const a = await makeTenant();
  const b = await makeTenant();
  const start = addDays(today, 6);
  await createBooking(a, { start, end: start, machines: [a.machines[0]] });

  const avail = await availability(b, today, addDays(today, 8));
  assert.equal(Object.keys(avail.days).length, b.machines.length);
  assert.ok(!(a.machines[0].id in avail.days));
});

test('utilisation counts booked days against genuinely available ones', async () => {
  const fx = await makeTenant();
  const machine = fx.machines[0];
  const start = addDays(today, 1);

  await createBooking(fx, { start, end: addDays(start, 4), machines: [machine] });
  await q(`select app.create_block($1,$2,$3,$4,'maintenance',$5,null)`, [
    fx.tenant.id, machine.id, addDays(start, 10), addDays(start, 14), fx.staff.manager.id,
  ]);

  const rows = await q(`select * from app.utilization($1,$2,$3)`,
    [fx.tenant.id, today, addDays(today, 19)]);
  const row = rows.find((r) => r.code === machine.code);

  assert.equal(row.window_days, 20);
  assert.equal(row.booked_days, 5);
  assert.equal(row.blocked_days, 5);
  assert.equal(row.available_days, 15,
    'days in the shop are not counted against the machine');
  assert.equal(row.utilization_bps, Math.trunc((5 * 10000) / 15));
});
