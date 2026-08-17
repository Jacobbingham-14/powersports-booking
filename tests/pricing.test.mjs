// ============================================================
// PRICING
//
// Everything here is asserted in integer cents. If a float ever
// creeps into the pricing path, one of these will start failing by
// a cent, which is exactly the failure mode worth catching.
// ============================================================
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  q, one, closeAll, makeTenant, tenantToday, addDays,
  bookingPayload, createBooking, expectFailure,
} from './helpers/db.mjs';

let today;
before(async () => { today = await tenantToday(); });
after(async () => { await closeAll(); });

async function quote(fx, opts) {
  const payload = bookingPayload(fx, opts);
  const row = await one(`select public.quote_booking($1,$2,$3,$4,$5) as q`, [
    fx.slug,
    JSON.stringify(payload.lines),
    payload.rider_count,
    JSON.stringify(payload.addons),
    payload.damage_waiver,
  ]);
  return row.q;
}

test('a one-day rental is one day rate, with no tax when the tenant charges none', async () => {
  const fx = await makeTenant({ tax_rate_bps: 0 });
  const start = addDays(today, 5);
  const p = await quote(fx, { start, end: start });

  assert.equal(p.trip_days, 1);
  assert.equal(p.rental_cents, 50000);
  assert.equal(p.discount_cents, 0);
  assert.equal(p.tax_cents, 0);
  assert.equal(p.total_cents, 50000);
  assert.equal(p.deposit_cents, 150000);
});

test('an inclusive date range counts both end days', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 5);
  // Aug 14 → Aug 16 is three rental days, not two. Duration is never
  // an instant subtraction.
  const p = await quote(fx, { start, end: addDays(start, 2) });
  assert.equal(p.trip_days, 3);
  assert.equal(p.rental_cents, 150000);
});

test('the multi-day discount is tenant config, applied in basis points', async () => {
  const fx = await makeTenant({ multiday_threshold_days: 3, multiday_discount_bps: 1000 });
  const start = addDays(today, 5);

  const two = await quote(fx, { start, end: addDays(start, 1) });
  assert.equal(two.discount_cents, 0, 'below the threshold, nothing comes off');

  const three = await quote(fx, { start, end: addDays(start, 2) });
  assert.equal(three.rental_cents, 150000);
  assert.equal(three.discount_cents, 15000, '10% of 150000 cents');
  assert.equal(three.total_cents, 135000);
});

test('a discount that does not divide evenly truncates, never rounds up', async () => {
  const fx = await makeTenant({
    multiday_threshold_days: 2,
    multiday_discount_bps: 3333,
    machines: [{ code: 'ODD-01', category: 'atv', seats: 1, day_rate_cents: 10001, deposit_cents: 0 }],
  });
  const start = addDays(today, 5);
  const p = await quote(fx, { start, end: addDays(start, 1) });

  // 20002 * 3333 / 10000 = 6666.6…  → 6666, in the operator's favour.
  assert.equal(p.rental_cents, 20002);
  assert.equal(p.discount_cents, 6666);
  assert.equal(p.total_cents, 20002 - 6666);
});

test('tax is basis points of the discounted subtotal', async () => {
  const fx = await makeTenant({ tax_rate_bps: 725, multiday_discount_bps: 0 });
  const start = addDays(today, 5);
  const p = await quote(fx, { start, end: start });

  assert.equal(p.subtotal_cents, 50000);
  assert.equal(p.tax_cents, 3625);
  assert.equal(p.total_cents, 53625);
});

test('add-on bases each multiply by the right thing', async () => {
  const fx = await makeTenant({ tax_rate_bps: 0 });
  const start = addDays(today, 5);
  const p = await quote(fx, {
    start, end: addDays(start, 2), riders: 4,
    addons: [
      { key: 'delivery', quantity: 1 },  // per_trip      12500 × 1
      { key: 'fuel', quantity: 1 },      // per_day        6500 × 3
      { key: 'helmets', quantity: 4 },   // per_rider_day  1500 × 3 × 4 riders × qty 4
    ],
  });

  const byKey = Object.fromEntries(p.addons.map((a) => [a.key, a.amount_cents]));
  assert.equal(byKey.delivery, 12500);
  assert.equal(byKey.fuel, 19500);
  assert.equal(byKey.helmets, 1500 * 4 * 3 * 4);
  assert.equal(p.addons_cents, 12500 + 19500 + 72000);
});

test('three machines for two days is a two-day trip, not a six-day one', async () => {
  const fx = await makeTenant({ tax_rate_bps: 0, multiday_threshold_days: 3, multiday_discount_bps: 1000 });
  const start = addDays(today, 5);
  const p = await quote(fx, {
    start, end: addDays(start, 1), machines: fx.machines,
    addons: [{ key: 'delivery', quantity: 1 }],
  });

  assert.equal(p.trip_days, 2, 'trip length is calendar days, not machine-days');
  assert.equal(p.discount_cents, 0, 'and the discount threshold reads the trip, not the total lines');
  assert.equal(p.rental_cents, (50000 + 50000 + 25000) * 2);
  assert.equal(p.addons.find((a) => a.key === 'delivery').amount_cents, 12500,
    'a per-trip add-on is charged once for the whole booking');
});

test('the damage waiver is off unless the tenant has enabled the product', async () => {
  const off = await makeTenant({ damage_waiver_enabled: false });
  const start = addDays(today, 5);
  const p1 = await quote(off, { start, end: start, damage_waiver: true });
  assert.equal(p1.damage_waiver_cents, 0, 'asking for it does not sell it');

  const on = await makeTenant({ damage_waiver_enabled: true });
  const p2 = await quote(on, { start, end: addDays(start, 1), damage_waiver: true });
  assert.equal(p2.damage_waiver_cents, 4000 * 2);
});

test('a tenant selling whole days refuses a half-day request', async () => {
  const fx = await makeTenant({ sells_half_days: false });
  const start = addDays(today, 5);
  await expectFailure(quote(fx, { start, end: start, start_slot: 'am', end_slot: 'am' }),
    'whole days only');
});

test('a tenant selling half days prices am at the half-day rate', async () => {
  const fx = await makeTenant({
    sells_half_days: true, tax_rate_bps: 0,
    machines: [{ code: 'H-01', category: 'utv', seats: 2, day_rate_cents: 40000, half_day_rate_cents: 24000, deposit_cents: 0 }],
  });
  const start = addDays(today, 5);

  const am = await quote(fx, { start, end: start, start_slot: 'am', end_slot: 'am' });
  assert.equal(am.rental_cents, 24000);

  // A day and a half: one whole day plus a morning.
  const dayAndAHalf = await quote(fx, { start, end: addDays(start, 1), start_slot: 'full_day', end_slot: 'am' });
  assert.equal(dayAndAHalf.rental_cents, 40000 + 24000);
});

test('an unset half-day rate rounds up, so half a day is never a bargain', async () => {
  const fx = await makeTenant({
    sells_half_days: true, tax_rate_bps: 0,
    machines: [{ code: 'H-02', category: 'atv', seats: 1, day_rate_cents: 19999, half_day_rate_cents: null, deposit_cents: 0 }],
  });
  const start = addDays(today, 5);
  const am = await quote(fx, { start, end: start, start_slot: 'am', end_slot: 'am' });
  assert.equal(am.rental_cents, 10000, 'ceil(19999 / 2)');
});

test('the server rejects a client total that disagrees by one cent', async () => {
  const fx = await makeTenant({ tax_rate_bps: 725 });
  const start = addDays(today, 5);
  const payload = bookingPayload(fx, { start, end: start });
  const correct = (await quote(fx, { start, end: start })).total_cents;

  payload.client_total_cents = correct - 1;
  const err = await expectFailure(
    one(`select app.create_booking($1) as r`, [JSON.stringify(payload)]),
    'price_changed',
  );
  const detail = JSON.parse(err.detail);
  assert.equal(detail.server_total_cents, correct);
  assert.equal(detail.client_total_cents, correct - 1);

  payload.client_total_cents = correct;
  const ok = await one(`select app.create_booking($1) as r`, [JSON.stringify(payload)]);
  assert.equal(ok.r.total_cents, correct);
});

test('a rate change after booking does not re-price the booking', async () => {
  const fx = await makeTenant({ tax_rate_bps: 0 });
  const start = addDays(today, 40);
  const booking = await createBooking(fx, { start, end: start });

  await q(`select app.update_machine($1, $2, $3)`, [
    fx.machines[0].id, JSON.stringify({ day_rate_cents: 99000 }), fx.staff.manager.id,
  ]);

  const after = await one(`select total_cents from bookings where id = $1`, [booking.booking_id]);
  const item = await one(`select day_rate_cents, line_rental_cents from booking_items where booking_id = $1`,
    [booking.booking_id]);

  assert.equal(after.total_cents, booking.total_cents);
  assert.equal(item.day_rate_cents, 50000, 'the line froze the rate at the moment of sale');
});

test('a machine from another tenant cannot be priced or booked', async () => {
  const a = await makeTenant();
  const b = await makeTenant();
  const start = addDays(today, 5);

  await expectFailure(
    one(`select public.quote_booking($1,$2,1,'[]'::jsonb,false) as q`, [
      a.slug,
      JSON.stringify([{ machine_id: b.machines[0].id, start_date: start, end_date: start }]),
    ]),
    'not in this fleet',
  );
});

test('an add-on the operator does not offer is refused', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 5);
  await expectFailure(
    quote(fx, { start, end: start, addons: [{ key: 'helicopter', quantity: 1 }] }),
    'is not offered',
  );
});

test('an add-on quantity above the operator maximum is refused', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 5);
  await expectFailure(
    quote(fx, { start, end: start, addons: [{ key: 'delivery', quantity: 4 }] }),
    'at most',
  );
});

test('platform fee defaults to zero for every tenant', async () => {
  const fx = await makeTenant();
  const row = await one(
    `select app.platform_fee_cents(t, 100000) as fee from tenants t where t.id = $1`,
    [fx.tenant.id],
  );
  assert.equal(row.fee, 0,
    'the business model is undecided; nothing may assume a fee exists');
});
