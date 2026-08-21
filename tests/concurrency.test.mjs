// ============================================================
// CONCURRENCY
//
// The three races the design is required to make impossible:
//
//   1. two customers booking the same machine-slot at once
//   2. a maintenance block racing a booking for that slot
//   3. the expiry job racing an incoming payment
//
// Each is driven with two real connections and real transactions,
// with the interleaving forced rather than hoped for. A test that
// merely fires two requests and sees one fail proves very little;
// these hold the first transaction open until the second is
// provably blocked on it.
// ============================================================
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  q, one, connected, closeAll, makeTenant, tenantToday, addDays,
  bookingPayload, serverTotal, createBooking,
} from './helpers/db.mjs';

let today;
before(async () => { today = await tenantToday(); });
after(async () => { await closeAll(); });

// Processor refs are globally unique in reality, and the ledger's
// idempotency index enforces that. Tests must not reuse literals, or
// a second run against the same database collides with the first.
const ref = (fx, tag) => `pi_${fx.slug}_${tag}`;

/**
 * Did the expiry job act on THIS booking?
 *
 * Deliberately not the job's total count: expire_stale_pending() is
 * tenant-wide, so any other test's lapsed hold would move that
 * number. What each of these tests actually cares about is its own
 * booking, and asking that directly makes them independent of what
 * else is in the database.
 */
function expiredThis(result, bookingId) {
  return (result.booking_ids ?? []).includes(bookingId);
}

/** Wait until `pid` is blocked waiting on a lock, or time out. */
async function waitUntilBlocked(pid, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const row = await one(
      `select count(*)::int as n from pg_stat_activity
       where pid = $1 and wait_event_type = 'Lock'`,
      [pid],
    );
    if (row.n > 0) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

test('two customers booking the same machine-slot: exactly one wins', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 10);
  const machine = fx.machines[0];

  const a = await connected();
  const b = await connected();
  try {
    const payloadA = bookingPayload(fx, { start, end: addDays(start, 1), machines: [machine] });
    payloadA.client_total_cents = await serverTotal(fx, payloadA);
    const payloadB = bookingPayload(fx, { start, end: addDays(start, 1), machines: [machine] });
    payloadB.client_total_cents = payloadA.client_total_cents;

    await a.query('begin');
    await b.query('begin');

    // A takes the slot but does not commit.
    await a.query('select app.create_booking($1)', [JSON.stringify(payloadA)]);

    // B tries the same slot. The GiST exclusion constraint makes it
    // WAIT on A rather than racing past.
    const bPid = (await b.query('select pg_backend_pid() as pid')).rows[0].pid;
    const bPromise = b
      .query('select app.create_booking($1) as r', [JSON.stringify(payloadB)])
      .then(() => 'ok')
      .catch((e) => e.message);

    assert.ok(
      await waitUntilBlocked(bPid),
      'second booking should block on the exclusion constraint, not proceed',
    );

    await a.query('commit');
    const bResult = await bPromise;

    assert.equal(bResult, 'dates_taken',
      'the loser is told the dates went, not handed a 500');
    await b.query('rollback');

    const held = await q(
      `select count(*)::int as n from machine_occupancy
       where machine_id = $1 and kind = 'booking'`,
      [machine.id],
    );
    assert.equal(held[0].n, 1, 'exactly one booking holds the machine');
  } finally {
    await a.end();
    await b.end();
  }
});

test('a booking and a maintenance block cannot both take the same slot', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 12);
  const machine = fx.machines[0];

  const a = await connected();
  const b = await connected();
  try {
    const payload = bookingPayload(fx, { start, end: addDays(start, 2), machines: [machine] });
    payload.client_total_cents = await serverTotal(fx, payload);

    await a.query('begin');
    await b.query('begin');

    // The booking goes in first, uncommitted.
    await a.query('select app.create_booking($1)', [JSON.stringify(payload)]);

    // The operator blocks the same machine for maintenance, from a
    // different session. This must not slip through.
    const bPid = (await b.query('select pg_backend_pid() as pid')).rows[0].pid;
    const blockPromise = b
      .query('select app.create_block($1,$2,$3,$4,$5,$6,$7) as r', [
        fx.tenant.id, machine.id, addDays(start, 1), addDays(start, 3),
        'maintenance', fx.staff.manager.id, 'rear differential',
      ])
      .then(() => 'ok')
      .catch((e) => e.message);

    assert.ok(await waitUntilBlocked(bPid), 'the block should wait on the booking');

    await a.query('commit');
    const blockResult = await blockPromise;

    assert.equal(blockResult, 'block_conflicts',
      'a block that would land on a live booking is refused, never silently applied');
    await b.query('rollback');

    const rows = await q(
      `select kind from machine_occupancy where machine_id = $1 order by kind`,
      [machine.id],
    );
    assert.deepEqual(rows.map((r) => r.kind), ['booking'],
      'the maintenance block left nothing behind');
  } finally {
    await a.end();
    await b.end();
  }
});

test('the reverse order also holds: a block beats a later booking', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 14);
  const machine = fx.machines[0];

  const a = await connected();
  const b = await connected();
  try {
    await a.query('begin');
    await b.query('begin');

    await a.query('select app.create_block($1,$2,$3,$4,$5,$6,$7)', [
      fx.tenant.id, machine.id, start, addDays(start, 2),
      'weather', fx.staff.manager.id, 'road closed',
    ]);

    const payload = bookingPayload(fx, { start: addDays(start, 1), end: addDays(start, 1), machines: [machine] });
    payload.client_total_cents = await serverTotal(fx, payload);

    const bPid = (await b.query('select pg_backend_pid() as pid')).rows[0].pid;
    const bookingPromise = b
      .query('select app.create_booking($1)', [JSON.stringify(payload)])
      .then(() => 'ok')
      .catch((e) => e.message);

    assert.ok(await waitUntilBlocked(bPid));
    await a.query('commit');
    assert.equal(await bookingPromise, 'dates_taken');
    await b.query('rollback');
  } finally {
    await a.end();
    await b.end();
  }
});

test('a whole-booking retry after losing the race leaves no orphan rows', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 16);

  // Take machine 0.
  await createBooking(fx, { start, end: start, machines: [fx.machines[0]] });

  const customersBefore = await one(`select count(*)::int as n from customers where tenant_id=$1`, [fx.tenant.id]);
  const bookingsBefore = await one(`select count(*)::int as n from bookings where tenant_id=$1`, [fx.tenant.id]);

  // A two-machine booking where the SECOND machine is already gone.
  const payload = bookingPayload(fx, {
    start, end: start, machines: [fx.machines[1], fx.machines[0]],
  });
  payload.client_total_cents = await serverTotal(fx, payload);

  await assert.rejects(
    () => one(`select app.create_booking($1) as r`, [JSON.stringify(payload)]),
    /dates_taken/,
  );

  const customersAfter = await one(`select count(*)::int as n from customers where tenant_id=$1`, [fx.tenant.id]);
  const bookingsAfter = await one(`select count(*)::int as n from bookings where tenant_id=$1`, [fx.tenant.id]);
  const occ = await one(
    `select count(*)::int as n from machine_occupancy where machine_id = $1`,
    [fx.machines[1].id],
  );

  assert.equal(bookingsAfter.n, bookingsBefore.n, 'the failed booking left no header behind');
  assert.equal(customersAfter.n, customersBefore.n, 'nor a customer row');
  assert.equal(occ.n, 0, 'nor a hold on the machine that WAS free');
});

test('expiry versus payment: the payment wins if it gets the lock first', async () => {
  const fx = await makeTenant({ hold_minutes: 5 });
  const start = addDays(today, 20);
  const booking = await createBooking(fx, { start, end: start });

  // Age the hold so the expiry job considers it stale.
  await q(`update bookings set hold_expires_at = now() - interval '1 minute' where id = $1`,
    [booking.booking_id]);

  const a = await connected();
  const b = await connected();
  try {
    await a.query('begin');
    // Payment lands first and holds the row lock.
    await a.query('select app.confirm_booking_payment($1,$2,$3)', [
      booking.booking_id, booking.total_cents, ref(fx, 'pi_race_1'),
    ]);

    await b.query('begin');
    const expired = await b.query('select app.expire_stale_pending() as r');
    // FOR UPDATE SKIP LOCKED: the job steps over the locked row
    // rather than waiting behind a payment.
    assert.equal(
      expiredThis(expired.rows[0].r, booking.booking_id), false,
      'expiry must not cancel a booking whose payment is mid-flight');

    await a.query('commit');
    await b.query('commit');

    const after = await one(`select status, paid_cents from bookings where id = $1`,
      [booking.booking_id]);
    assert.equal(after.status, 'confirmed');
    assert.equal(after.paid_cents, booking.total_cents);
  } finally {
    await a.end();
    await b.end();
  }
});

test('expiry versus payment: expiry wins and the late payment is refused', async () => {
  const fx = await makeTenant({ hold_minutes: 5 });
  const start = addDays(today, 22);
  const booking = await createBooking(fx, { start, end: start });

  await q(`update bookings set hold_expires_at = now() - interval '1 minute' where id = $1`,
    [booking.booking_id]);

  const result = await one(`select app.expire_stale_pending() as r`);
  assert.equal(expiredThis(result.r, booking.booking_id), true);

  const after = await one(`select status from bookings where id = $1`, [booking.booking_id]);
  assert.equal(after.status, 'cancelled');

  // The machine is free again the instant the hold lapses.
  const occ = await one(
    `select count(*)::int as n from machine_occupancy where machine_id = $1`,
    [fx.machines[0].id],
  );
  assert.equal(occ.n, 0, 'an expired hold releases the machine');

  // A webhook arriving after expiry must be told, so it can refund —
  // never quietly resurrect a booking somebody else may now hold.
  await assert.rejects(
    () => one(`select app.confirm_booking_payment($1,$2,$3) as r`,
      [booking.booking_id, booking.total_cents, ref(fx, 'pi_race_late')]),
    /booking_not_payable/,
  );
});

test('an expired hold does not release a booking that was actually paid', async () => {
  const fx = await makeTenant({ hold_minutes: 5 });
  const start = addDays(today, 24);
  const booking = await createBooking(fx, { start, end: start });

  // Money arrived, but something failed before the status flipped.
  await q(
    `insert into payment_events (tenant_id, booking_id, kind, purpose, amount_cents, processor_ref)
     values ($1, $2, 'capture', 'rental', $3, $4)`,
    [fx.tenant.id, booking.booking_id, booking.total_cents, ref(fx, 'stuck')],
  );
  await q(`update bookings set hold_expires_at = now() - interval '1 minute' where id = $1`,
    [booking.booking_id]);

  const result = await one(`select app.expire_stale_pending() as r`);
  assert.equal(expiredThis(result.r, booking.booking_id), false,
    'a paid booking is never expired, whatever its status says');

  const after = await one(`select status from bookings where id = $1`, [booking.booking_id]);
  assert.equal(after.status, 'pending_payment');
});

test('the same idempotency key never produces two bookings', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 26);
  const key = `idem-${Date.now()}`;

  const first = await createBooking(fx, { start, end: start, idempotency_key: key });
  const second = await createBooking(fx, { start, end: start, idempotency_key: key });

  assert.equal(second.booking_id, first.booking_id);
  assert.equal(second.replayed, true);

  const n = await one(`select count(*)::int as n from bookings where tenant_id = $1`, [fx.tenant.id]);
  assert.equal(n.n, 1);
});

test('ten simultaneous bookings for one machine produce exactly one winner', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 30);
  const machine = fx.machines[0];

  const payload = bookingPayload(fx, { start, end: addDays(start, 1), machines: [machine] });
  payload.client_total_cents = await serverTotal(fx, payload);

  const attempts = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      one(`select app.create_booking($1) as r`, [
        JSON.stringify({
          ...payload,
          customer: { ...payload.customer, email: `racer${i}-${fx.slug}@example.test` },
        }),
      ])
        .then(() => 'ok')
        .catch((e) => e.message),
    ),
  );

  const winners = attempts.filter((a) => a === 'ok');
  const losers = attempts.filter((a) => a === 'dates_taken');

  assert.equal(winners.length, 1, `expected one winner, got ${winners.length}`);
  assert.equal(losers.length, 9, `every loser gets dates_taken: ${JSON.stringify(attempts)}`);
});
