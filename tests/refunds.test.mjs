// ============================================================
// REFUNDS AND THE LEDGER
//
// Two claims are being tested:
//
//   1. refund maths is integer-cents correct against what was
//      actually captured, never against the quote;
//   2. bookings.paid_cents / refunded_cents / deposit_held_cents are
//      a faithful materialisation of payment_events — replaying the
//      ledger from zero reproduces them exactly.
// ============================================================
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  q, one, closeAll, makeTenant, tenantToday, addDays, createBooking, expectFailure,
} from './helpers/db.mjs';

let today;
before(async () => { today = await tenantToday(); });
after(async () => { await closeAll(); });

const ref = (fx, tag) => `pi_${fx.slug}_${tag}`;

/** Independently replay the ledger and compare with the cached columns. */
async function assertLedgerAgrees(bookingId) {
  const replay = await one(
    `select
       coalesce(sum(d.d_paid), 0)::int      as paid,
       coalesce(sum(d.d_refunded), 0)::int  as refunded,
       greatest(coalesce(sum(d.d_deposit), 0), 0)::int as deposit
     from payment_events e
     cross join lateral app.ledger_delta(e.kind, e.purpose, e.amount_cents) d
     where e.booking_id = $1`,
    [bookingId],
  );
  const cached = await one(
    `select paid_cents, refunded_cents, deposit_held_cents from bookings where id = $1`,
    [bookingId],
  );
  assert.equal(cached.paid_cents, replay.paid, 'paid_cents drifted from the ledger');
  assert.equal(cached.refunded_cents, replay.refunded, 'refunded_cents drifted from the ledger');
  assert.equal(cached.deposit_held_cents, replay.deposit, 'deposit_held_cents drifted from the ledger');
}

async function paidBooking(fx, opts) {
  const b = await createBooking(fx, opts);
  await q(`select app.confirm_booking_payment($1,$2,$3)`, [
    b.booking_id, b.total_cents, ref(fx, `cap-${b.code}`),
  ]);
  return b;
}

test('cancelling well ahead of pickup refunds in full', async () => {
  const fx = await makeTenant({
    cancellation_tiers: [
      { hours_before: 168, refund_bps: 10000 },
      { hours_before: 48, refund_bps: 5000 },
      { hours_before: 0, refund_bps: 0 },
    ],
  });
  const b = await paidBooking(fx, { start: addDays(today, 30), end: addDays(today, 31) });

  const result = await one(`select app.cancel_booking($1) as r`, [b.booking_id]);
  assert.equal(result.r.refund_cents, b.total_cents);
  assert.equal(result.r.policy.refund_bps, 10000);

  await q(`select app.record_refund($1,$2,$3)`, [
    b.booking_id, result.r.refund_cents, ref(fx, `re-${b.code}`),
  ]);

  const after = await one(`select paid_cents, refunded_cents from bookings where id=$1`, [b.booking_id]);
  assert.equal(after.refunded_cents, b.total_cents);
  await assertLedgerAgrees(b.booking_id);
});

test('the middle tier refunds exactly half, truncating', async () => {
  const fx = await makeTenant({
    tax_rate_bps: 725,
    cancellation_tiers: [
      { hours_before: 168, refund_bps: 10000 },
      { hours_before: 48, refund_bps: 5000 },
      { hours_before: 0, refund_bps: 0 },
    ],
    machines: [{ code: 'ODD-1', category: 'utv', seats: 2, day_rate_cents: 33333, deposit_cents: 0 }],
  });
  // Three days out: inside 168h, outside 48h.
  const b = await paidBooking(fx, { start: addDays(today, 3), end: addDays(today, 3) });

  const preview = await one(`select app.cancellation_preview($1) as p`, [b.booking_id]);
  assert.equal(preview.p.refund_bps, 5000);
  assert.equal(preview.p.refund_cents, Math.trunc(b.total_cents / 2));
  assert.equal(preview.p.forfeit_cents, b.total_cents - Math.trunc(b.total_cents / 2));
  assert.equal(preview.p.policy_is_placeholder, true,
    'the numbers are config placeholders and say so');
});

test('cancelling inside the final window refunds nothing', async () => {
  const fx = await makeTenant();
  const b = await paidBooking(fx, { start: addDays(today, 1), end: addDays(today, 1) });

  const result = await one(`select app.cancel_booking($1) as r`, [b.booking_id]);
  assert.equal(result.r.refund_cents, 0);
  assert.equal(result.r.status, 'cancelled');
});

test('a refund can never exceed what was actually captured', async () => {
  const fx = await makeTenant();
  const b = await paidBooking(fx, { start: addDays(today, 30), end: addDays(today, 30) });

  await q(`select app.record_refund($1,$2,$3)`, [b.booking_id, b.total_cents, ref(fx, 'r1')]);
  await expectFailure(
    one(`select app.record_refund($1,$2,$3) as r`, [b.booking_id, 1, ref(fx, 'r2')]),
    'refund_exceeds_captured',
  );
  await assertLedgerAgrees(b.booking_id);
});

test('a partially refunded booking cancels against the remaining balance', async () => {
  const fx = await makeTenant();
  const b = await paidBooking(fx, { start: addDays(today, 30), end: addDays(today, 30) });

  // A goodwill refund of a quarter, before any cancellation.
  const partial = Math.trunc(b.total_cents / 4);
  await q(`select app.record_refund($1,$2,$3)`, [b.booking_id, partial, ref(fx, 'goodwill')]);

  const result = await one(`select app.cancel_booking($1) as r`, [b.booking_id]);
  assert.equal(result.r.refund_cents, b.total_cents - partial,
    'the policy applies to what is still held, not to the original quote');
});

test('an unpaid booking cancels cleanly with a zero refund', async () => {
  const fx = await makeTenant();
  const b = await createBooking(fx, { start: addDays(today, 30), end: addDays(today, 30) });

  const result = await one(`select app.cancel_booking($1) as r`, [b.booking_id]);
  assert.equal(result.r.refund_cents, 0);
  await assertLedgerAgrees(b.booking_id);
});

test('cancelling twice is a no-op, not a second refund', async () => {
  const fx = await makeTenant();
  const b = await paidBooking(fx, { start: addDays(today, 30), end: addDays(today, 30) });

  const first = await one(`select app.cancel_booking($1) as r`, [b.booking_id]);
  await q(`select app.record_refund($1,$2,$3)`, [b.booking_id, first.r.refund_cents, ref(fx, 'x1')]);

  const second = await one(`select app.cancel_booking($1) as r`, [b.booking_id]);
  assert.equal(second.r.already, true);
  assert.equal(second.r.refund_cents, 0);
  await assertLedgerAgrees(b.booking_id);
});

test('a replayed Stripe webhook does not double the money', async () => {
  const fx = await makeTenant();
  const b = await createBooking(fx, { start: addDays(today, 30), end: addDays(today, 30) });
  const stripeRef = ref(fx, 'replay');

  const first = await one(`select app.confirm_booking_payment($1,$2,$3) as r`,
    [b.booking_id, b.total_cents, stripeRef]);
  assert.equal(first.r.already, false);

  // Stripe retries. Twice.
  await q(`select app.confirm_booking_payment($1,$2,$3)`, [b.booking_id, b.total_cents, stripeRef]);
  const third = await one(`select app.confirm_booking_payment($1,$2,$3) as r`,
    [b.booking_id, b.total_cents, stripeRef]);
  assert.equal(third.r.already, true);

  const after = await one(`select paid_cents from bookings where id=$1`, [b.booking_id]);
  assert.equal(after.paid_cents, b.total_cents, 'charged once, not three times');

  const events = await one(
    `select count(*)::int as n from payment_events where booking_id=$1 and kind='capture'`,
    [b.booking_id]);
  assert.equal(events.n, 1);
  await assertLedgerAgrees(b.booking_id);
});

test('deposits move separately from the rental', async () => {
  const fx = await makeTenant();
  const b = await paidBooking(fx, { start: addDays(today, 2), end: addDays(today, 2) });

  await q(`select app.record_deposit_authorization($1,$2,$3,$4)`, [
    b.booking_id, b.deposit_cents, ref(fx, 'dep'), fx.staff.staff.id,
  ]);
  let row = await one(`select paid_cents, deposit_held_cents from bookings where id=$1`, [b.booking_id]);
  assert.equal(row.deposit_held_cents, b.deposit_cents);
  assert.equal(row.paid_cents, b.total_cents, 'authorising a hold is not revenue');
  await assertLedgerAgrees(b.booking_id);

  // Release most of it, capture a bit for damage.
  const damage = 25000;
  await q(`select app.settle_deposit($1,'capture',$2,$3,$4,$5)`, [
    b.booking_id, damage, ref(fx, 'dep'), fx.staff.manager.id, 'cracked A-arm',
  ]);
  await q(`select app.settle_deposit($1,'release',$2,$3,$4,null)`, [
    b.booking_id, b.deposit_cents - damage, ref(fx, 'dep'), fx.staff.manager.id,
  ]);

  row = await one(`select paid_cents, deposit_held_cents from bookings where id=$1`, [b.booking_id]);
  assert.equal(row.deposit_held_cents, 0);
  assert.equal(row.paid_cents, b.total_cents + damage, 'captured damage is revenue');
  await assertLedgerAgrees(b.booking_id);
});

test('a deposit cannot be settled for more than is held', async () => {
  const fx = await makeTenant();
  const b = await paidBooking(fx, { start: addDays(today, 2), end: addDays(today, 2) });
  await q(`select app.record_deposit_authorization($1,$2,$3,$4)`, [
    b.booking_id, 50000, ref(fx, 'dep2'), fx.staff.staff.id,
  ]);
  await expectFailure(
    one(`select app.settle_deposit($1,'release',$2,$3,$4,null) as r`,
      [b.booking_id, 60000, ref(fx, 'dep2'), fx.staff.manager.id]),
    'deposit_exceeds_hold',
  );
});

test('capturing a deposit for damage needs a manager', async () => {
  const fx = await makeTenant();
  const b = await paidBooking(fx, { start: addDays(today, 2), end: addDays(today, 2) });
  await q(`select app.record_deposit_authorization($1,$2,$3,$4)`, [
    b.booking_id, 50000, ref(fx, 'dep3'), fx.staff.staff.id,
  ]);

  await expectFailure(
    one(`select app.settle_deposit($1,'capture',$2,$3,$4,'damage') as r`,
      [b.booking_id, 10000, ref(fx, 'dep3'), fx.staff.staff.id]),
    'insufficient_role',
  );

  // Releasing it is fine for counter staff.
  await q(`select app.settle_deposit($1,'release',$2,$3,$4,null)`, [
    b.booking_id, 50000, ref(fx, 'dep3'), fx.staff.staff.id,
  ]);
});

test('overriding the refund policy requires a manager and is recorded', async () => {
  const fx = await makeTenant();
  const b = await paidBooking(fx, { start: addDays(today, 1), end: addDays(today, 1) });

  // Policy says zero this close to pickup.
  await expectFailure(
    one(`select app.cancel_booking($1,'staff',$2,'weather',$3) as r`,
      [b.booking_id, fx.staff.staff.id, b.total_cents]),
    'refund_override_requires_manager',
  );

  const result = await one(`select app.cancel_booking($1,'staff',$2,'weather',$3) as r`,
    [b.booking_id, fx.staff.manager.id, b.total_cents]);
  assert.equal(result.r.refund_cents, b.total_cents);

  const event = await one(
    `select detail from booking_events where booking_id=$1 and kind='cancelled'`,
    [b.booking_id]);
  assert.equal(event.detail.overridden, true);
  assert.equal(event.detail.policy.refund_bps, 0,
    'the event records both what the policy said and what was actually given');
});

test('an override still cannot refund more than was captured', async () => {
  const fx = await makeTenant();
  const b = await paidBooking(fx, { start: addDays(today, 1), end: addDays(today, 1) });

  const result = await one(`select app.cancel_booking($1,'staff',$2,'goodwill',$3) as r`,
    [b.booking_id, fx.staff.manager.id, b.total_cents * 10]);
  assert.equal(result.r.refund_cents, b.total_cents);
});

test('the payment ledger cannot be edited or deleted', async () => {
  const fx = await makeTenant();
  const b = await paidBooking(fx, { start: addDays(today, 30), end: addDays(today, 30) });

  await assert.rejects(
    () => q(`update payment_events set amount_cents = 1 where booking_id = $1`, [b.booking_id]),
    /append-only/,
  );
  await assert.rejects(
    () => q(`delete from payment_events where booking_id = $1`, [b.booking_id]),
    /append-only/,
  );
});

test('cancelling queues a cancellation mail and stops the trip reminder', async () => {
  const fx = await makeTenant();
  const b = await paidBooking(fx, { start: addDays(today, 30), end: addDays(today, 30) });

  const before = await q(
    `select template, state from notifications where booking_id=$1 order by template`, [b.booking_id]);
  assert.deepEqual(before.map((n) => n.template), ['booking_confirmed', 'pre_trip_reminder']);

  await q(`select app.cancel_booking($1)`, [b.booking_id]);

  const after = await q(
    `select template, state from notifications where booking_id=$1 order by template`, [b.booking_id]);
  const byTemplate = Object.fromEntries(after.map((n) => [n.template, n.state]));
  assert.equal(byTemplate.booking_cancelled, 'queued');
  assert.equal(byTemplate.pre_trip_reminder, 'cancelled',
    'a reminder for a trip that is not happening must not go out');
});

test('nothing claims a message was sent until the outbox says so', async () => {
  const fx = await makeTenant();
  const b = await paidBooking(fx, { start: addDays(today, 30), end: addDays(today, 30) });

  const queued = await one(
    `select state, sent_at from notifications where booking_id=$1 and template='booking_confirmed'`,
    [b.booking_id]);
  assert.equal(queued.state, 'queued');
  assert.equal(queued.sent_at, null);

  const claimed = await q(`select * from app.claim_notifications(1000)`);
  assert.ok(claimed.some((n) => n.booking_id === b.booking_id));

  const mine = claimed.find((n) => n.booking_id === b.booking_id);
  await q(`select app.mark_notification_sent($1,'resend','msg_123')`, [mine.id]);

  const sent = await one(`select state, sent_at, provider_ref from notifications where id=$1`, [mine.id]);
  assert.equal(sent.state, 'sent');
  assert.ok(sent.sent_at);
  assert.equal(sent.provider_ref, 'msg_123');
});

test('a failed send backs off and eventually gives up rather than looping', async () => {
  const fx = await makeTenant();
  const b = await paidBooking(fx, { start: addDays(today, 30), end: addDays(today, 30) });
  const note = await one(
    `select id from notifications where booking_id=$1 and template='booking_confirmed'`, [b.booking_id]);

  for (let i = 0; i < 5; i++) {
    await q(`update notifications set scheduled_for = now() - interval '1 hour' where id=$1`, [note.id]);
    const claimed = await q(`select * from app.claim_notifications(1000)`);
    if (!claimed.some((n) => n.id === note.id)) break;
    await q(`select app.mark_notification_failed($1,'smtp timeout')`, [note.id]);
  }

  const final = await one(`select state, attempts, last_error from notifications where id=$1`, [note.id]);
  assert.equal(final.state, 'failed');
  assert.equal(final.attempts, 5);
  assert.equal(final.last_error, 'smtp timeout');
});
