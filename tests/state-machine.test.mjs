// ============================================================
// THE BOOKING LIFECYCLE
//
// draft → pending_payment → confirmed → checked_out → returned → closed
// plus cancelled and no_show.
//
// Two things are being asserted: that the legal path works, and that
// every illegal shortcut is refused by the DATABASE rather than by a
// screen that happens not to offer the button.
// ============================================================
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  q, one, closeAll, makeTenant, tenantToday, addDays,
  createBooking, bookingPayload, serverTotal, expectFailure,
} from './helpers/db.mjs';

let today;
before(async () => { today = await tenantToday(); });
after(async () => { await closeAll(); });

// Stripe refs are globally unique in reality, and the ledger's
// idempotency index reflects that. Tests must not reuse literals, or
// a second run against the same database silently no-ops.
const ref = (fx, tag) => `pi_${fx.slug}_${tag}`;

const statusOf = async (id) =>
  (await one(`select status from bookings where id = $1`, [id])).status;

async function inspectAll(fx, bookingId, phase) {
  const items = await q(`select id from booking_items where booking_id = $1`, [bookingId]);
  for (const it of items) {
    await q(`select app.record_inspection($1,$2,$3,$4)`, [
      it.id, phase, JSON.stringify(['inspection-photos/test/1.jpg']), fx.staff.staff.id,
    ]);
  }
}

test('the full happy path, end to end', async () => {
  const fx = await makeTenant({ turnaround_slots: 2 });
  const start = addDays(today, 4);
  const b = await createBooking(fx, { start, end: addDays(start, 1) });

  assert.equal(b.status, 'pending_payment');
  assert.ok(b.hold_expires_at, 'an unpaid booking carries an expiry');

  await q(`select app.confirm_booking_payment($1,$2,$3)`, [b.booking_id, b.total_cents, ref(fx, 'pi_1')]);
  assert.equal(await statusOf(b.booking_id), 'confirmed');
  assert.equal(
    (await one(`select hold_expires_at from bookings where id=$1`, [b.booking_id])).hold_expires_at,
    null,
    'a confirmed booking has no hold to expire',
  );

  await inspectAll(fx, b.booking_id, 'checkout');
  await q(`select app.record_deposit_authorization($1,$2,$3,$4)`, [
    b.booking_id, b.deposit_cents, ref(fx, 'pi_dep_1'), fx.staff.staff.id,
  ]);
  await q(`select app.check_in_booking($1,$2)`, [b.booking_id, fx.staff.staff.id]);
  assert.equal(await statusOf(b.booking_id), 'checked_out');

  await inspectAll(fx, b.booking_id, 'return');
  await q(`select app.return_booking($1,$2,false)`, [b.booking_id, fx.staff.staff.id]);
  assert.equal(await statusOf(b.booking_id), 'returned');

  await q(`select app.settle_deposit($1,'release',$2,$3,$4)`, [
    b.booking_id, b.deposit_cents, ref(fx, 'pi_dep_1'), fx.staff.manager.id,
  ]);
  await q(`select app.close_booking($1,$2)`, [b.booking_id, fx.staff.staff.id]);
  assert.equal(await statusOf(b.booking_id), 'closed');

  // Every step left an audit row naming who did it.
  const events = await q(
    `select kind, actor_kind from booking_events where booking_id = $1 order by id`,
    [b.booking_id],
  );
  assert.deepEqual(
    events.map((e) => e.kind),
    ['created', 'payment_captured', 'deposit_authorized', 'checked_out',
     'returned', 'deposit_release', 'closed'],
  );
});

test('illegal transitions are refused by the database, not by the UI', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 6);
  const b = await createBooking(fx, { start, end: start });

  // pending_payment → checked_out skips payment entirely.
  await assert.rejects(
    () => q(`update bookings set status = 'checked_out' where id = $1`, [b.booking_id]),
    /illegal booking transition/,
  );

  // confirmed → returned skips the handover.
  await q(`select app.confirm_booking_payment($1,$2,$3)`, [b.booking_id, b.total_cents, ref(fx, 'pi_2')]);
  await assert.rejects(
    () => q(`update bookings set status = 'returned' where id = $1`, [b.booking_id]),
    /illegal booking transition/,
  );

  // Nothing may be resurrected from cancelled.
  await q(`select app.cancel_booking($1)`, [b.booking_id]);
  await assert.rejects(
    () => q(`update bookings set status = 'confirmed' where id = $1`, [b.booking_id]),
    /illegal booking transition/,
  );
});

test('a booking cannot be born already checked out', async () => {
  const fx = await makeTenant();
  const customer = await one(
    `insert into customers (tenant_id, full_name, email) values ($1,'X','x@example.test') returning id`,
    [fx.tenant.id],
  );
  await assert.rejects(
    () => q(
      `insert into bookings (tenant_id, code, customer_id, status)
       values ($1, 'ZZZ-1', $2, 'checked_out')`,
      [fx.tenant.id, customer.id],
    ),
    /cannot be created in status/,
  );
});

test('no waiver, no machine', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 8);

  // A counter booking may defer the waiver…
  const b = await createBooking(fx, {
    start, end: start,
    actor: { kind: 'staff', staff_id: fx.staff.staff.id },
    initial_status: 'confirmed',
    waiver: null,
  });
  assert.equal(b.status, 'confirmed');

  await inspectAll(fx, b.booking_id, 'checkout');

  // …but check-in refuses to hand the machine over without one.
  await expectFailure(
    one(`select app.check_in_booking($1,$2) as r`, [b.booking_id, fx.staff.staff.id]),
    'waiver_missing',
  );

  await q(
    `insert into waiver_signatures (tenant_id, booking_id, document_id, document_version,
                                    document_sha256, signer_name, signature_path)
     values ($1,$2,$3,'','','Counter Signer','waiver-signatures/test/late.png')`,
    [fx.tenant.id, b.booking_id, fx.waiver.id],
  );
  await q(`select app.check_in_booking($1,$2)`, [b.booking_id, fx.staff.staff.id]);
  assert.equal(await statusOf(b.booking_id), 'checked_out');
});

test('a web booking cannot be created without a signed waiver at all', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 9);
  const payload = bookingPayload(fx, { start, end: start, waiver: null });
  payload.client_total_cents = await serverTotal(fx, payload);

  await expectFailure(
    one(`select app.create_booking($1) as r`, [JSON.stringify(payload)]),
    'waiver_signature_missing',
  );
});

test('check-in refuses until every machine has a walkaround', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 11);
  const b = await createBooking(fx, { start, end: start, machines: fx.machines });
  await q(`select app.confirm_booking_payment($1,$2,$3)`, [b.booking_id, b.total_cents, ref(fx, 'pi_3')]);

  const items = await q(`select id from booking_items where booking_id = $1`, [b.booking_id]);
  await q(`select app.record_inspection($1,'checkout',$2,$3)`, [
    items[0].id, JSON.stringify(['a.jpg']), fx.staff.staff.id,
  ]);

  const err = await expectFailure(
    one(`select app.check_in_booking($1,$2) as r`, [b.booking_id, fx.staff.staff.id]),
    'checkout_inspection_missing',
  );
  assert.equal(JSON.parse(err.detail).items, 2);
});

test('a booking cannot be closed while a deposit is still held', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 13);
  const b = await createBooking(fx, { start, end: start });
  await q(`select app.confirm_booking_payment($1,$2,$3)`, [b.booking_id, b.total_cents, ref(fx, 'pi_4')]);
  await inspectAll(fx, b.booking_id, 'checkout');
  await q(`select app.record_deposit_authorization($1,$2,$3,$4)`, [
    b.booking_id, b.deposit_cents, ref(fx, 'pi_dep_4'), fx.staff.staff.id,
  ]);
  await q(`select app.check_in_booking($1,$2)`, [b.booking_id, fx.staff.staff.id]);
  await q(`select app.return_booking($1,$2,false)`, [b.booking_id, fx.staff.staff.id]);

  await expectFailure(
    one(`select app.close_booking($1,$2) as r`, [b.booking_id, fx.staff.staff.id]),
    'deposit_still_held',
  );
});

test('cancelling frees the machine immediately; a no-show does too', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 15);
  const machine = fx.machines[0];

  const b1 = await createBooking(fx, { start, end: start, machines: [machine] });
  const occupied = async () =>
    (await one(`select count(*)::int as n from machine_occupancy where machine_id=$1`, [machine.id])).n;

  assert.equal(await occupied(), 1);
  await q(`select app.cancel_booking($1)`, [b1.booking_id]);
  assert.equal(await occupied(), 0, 'a cancellation releases the slot');

  const b2 = await createBooking(fx, { start, end: start, machines: [machine] });
  await q(`select app.confirm_booking_payment($1,$2,$3)`, [b2.booking_id, b2.total_cents, ref(fx, 'pi_5')]);
  assert.equal(await occupied(), 1);

  await q(`select app.mark_no_show($1,$2,$3)`, [b2.booking_id, fx.staff.staff.id, 'never arrived']);
  assert.equal(await occupied(), 0,
    'a no-show at 10am should be rentable to the walk-in at 10:05');
});

test('a booking that has left the counter cannot be cancelled', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 17);
  const b = await createBooking(fx, { start, end: start });
  await q(`select app.confirm_booking_payment($1,$2,$3)`, [b.booking_id, b.total_cents, ref(fx, 'pi_6')]);
  await inspectAll(fx, b.booking_id, 'checkout');
  await q(`select app.check_in_booking($1,$2)`, [b.booking_id, fx.staff.staff.id]);

  await expectFailure(
    one(`select app.cancel_booking($1) as r`, [b.booking_id]),
    'cannot_cancel_after_checkout',
  );
});

test('turnaround blocks the machine after a rental and is released with it', async () => {
  const fx = await makeTenant({ turnaround_slots: 2 });
  const start = addDays(today, 19);
  const machine = fx.machines[0];
  const b = await createBooking(fx, { start, end: start, machines: [machine] });

  const kinds = await q(
    `select kind from machine_occupancy where machine_id = $1 order by lower(span)`,
    [machine.id],
  );
  assert.deepEqual(kinds.map((k) => k.kind), ['booking', 'turnaround']);

  // The very next day is not sellable.
  await expectFailure(
    createBooking(fx, { start: addDays(start, 1), end: addDays(start, 1), machines: [machine] }),
    'dates_taken',
  );

  // Cancelling gives back both the rental and its buffer.
  await q(`select app.cancel_booking($1)`, [b.booking_id]);
  const after = await one(
    `select count(*)::int as n from machine_occupancy where machine_id = $1`, [machine.id]);
  assert.equal(after.n, 0);
});

test('swapping the machine on a line moves the hold atomically', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 21);
  const b = await createBooking(fx, { start, end: start, machines: [fx.machines[0]] });
  const item = await one(`select id from booking_items where booking_id=$1`, [b.booking_id]);

  await q(`select app.swap_item_machine($1,$2,$3,$4)`, [
    item.id, fx.machines[1].id, fx.staff.staff.id, 'would not start',
  ]);

  const held = await q(
    `select machine_id from machine_occupancy where kind='booking' and booking_item_id=$1`,
    [item.id],
  );
  assert.equal(held.length, 1);
  assert.equal(held[0].machine_id, fx.machines[1].id);

  const old = await one(
    `select count(*)::int as n from machine_occupancy where machine_id=$1`, [fx.machines[0].id]);
  assert.equal(old.n, 0, 'the original machine was released in the same statement');
});

test('a swap onto an already-booked machine is refused and changes nothing', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 23);
  const b1 = await createBooking(fx, { start, end: start, machines: [fx.machines[0]] });
  await createBooking(fx, { start, end: start, machines: [fx.machines[1]] });
  const item = await one(`select id from booking_items where booking_id=$1`, [b1.booking_id]);

  await expectFailure(
    one(`select app.swap_item_machine($1,$2,$3,null) as r`,
      [item.id, fx.machines[1].id, fx.staff.staff.id]),
    'dates_taken',
  );

  const still = await one(`select machine_id from booking_items where id=$1`, [item.id]);
  assert.equal(still.machine_id, fx.machines[0].id);
});

test('taking a machine out of service names the bookings it affects and cancels none', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 25);
  const b = await createBooking(fx, { start, end: start, machines: [fx.machines[0]] });
  await q(`select app.confirm_booking_payment($1,$2,$3)`, [b.booking_id, b.total_cents, ref(fx, 'pi_7')]);

  const res = await one(`select app.set_machine_state($1,'maintenance',$2,$3) as r`, [
    fx.machines[0].id, fx.staff.manager.id, 'clutch',
  ]);
  assert.equal(res.r.affected_bookings.length, 1);
  assert.equal(res.r.affected_bookings[0].code, b.code);
  assert.equal(await statusOf(b.booking_id), 'confirmed',
    'a paid reservation is never silently evicted by a fleet status change');
});

test('rescheduling moves the dates atomically and refuses a length change', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 30);
  const b = await createBooking(fx, { start, end: addDays(start, 1) });
  await q(`select app.confirm_booking_payment($1,$2,$3)`, [b.booking_id, b.total_cents, ref(fx, 'pi_8')]);
  const item = await one(`select id from booking_items where booking_id=$1`, [b.booking_id]);

  await expectFailure(
    one(`select app.reschedule_booking($1,$2) as r`, [
      b.booking_id,
      JSON.stringify([{ booking_item_id: item.id, start_date: addDays(start, 3), end_date: addDays(start, 6) }]),
    ]),
    'reschedule_changes_length',
  );

  await q(`select app.reschedule_booking($1,$2)`, [
    b.booking_id,
    JSON.stringify([{ booking_item_id: item.id, start_date: addDays(start, 3), end_date: addDays(start, 4) }]),
  ]);

  const moved = await one(`select start_date, end_date from booking_items where id=$1`, [item.id]);
  assert.equal(moved.start_date.toISOString().slice(0, 10), addDays(start, 3));
  assert.equal(await statusOf(b.booking_id), 'confirmed', 'never cancel-and-hope-they-rebook');
});

test('a reschedule onto taken dates leaves the original dates held', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 40);
  const machine = fx.machines[0];
  const b = await createBooking(fx, { start, end: start, machines: [machine] });
  await createBooking(fx, { start: addDays(start, 5), end: addDays(start, 5), machines: [machine] });
  const item = await one(`select id from booking_items where booking_id=$1`, [b.booking_id]);

  await expectFailure(
    one(`select app.reschedule_booking($1,$2) as r`, [
      b.booking_id,
      JSON.stringify([{ booking_item_id: item.id, start_date: addDays(start, 5), end_date: addDays(start, 5) }]),
    ]),
    'dates_taken',
  );

  const unchanged = await one(`select start_date from booking_items where id=$1`, [item.id]);
  assert.equal(unchanged.start_date.toISOString().slice(0, 10), start);
});

test('a rider below the category minimum is refused', async () => {
  const fx = await makeTenant({ min_operator_age: { utv: 18 } });
  const start = addDays(today, 45);
  const teenBirthday = addDays(start, -365 * 15);

  await expectFailure(
    createBooking(fx, {
      start, end: start,
      riders_list: [{ full_name: 'Young Rider', date_of_birth: teenBirthday, is_primary: true }],
    }),
    'rider_too_young',
  );
});

test('a published waiver is immutable; a new text needs a new version', async () => {
  const fx = await makeTenant();
  await assert.rejects(
    () => q(`update waiver_documents set body = '[{"heading":"New","body":"Different."}]'::jsonb where id = $1`,
      [fx.waiver.id]),
    /published and immutable/,
  );

  const v2 = await one(
    `insert into waiver_documents (tenant_id, version, title, body, body_sha256, published_at)
     values ($1,'v2','Rental agreement','[{"heading":"New","body":"Different."}]'::jsonb,'',now())
     returning id, body_sha256`,
    [fx.tenant.id],
  );
  assert.notEqual(v2.body_sha256, fx.waiver.body_sha256,
    'two versions, two hashes — the prototype shipped two texts under one string');
});

test('a signature records the exact document hash, not whatever the caller claims', async () => {
  const fx = await makeTenant();
  const start = addDays(today, 50);
  const b = await createBooking(fx, { start, end: start });

  const sig = await one(
    `select document_version, document_sha256 from waiver_signatures where booking_id = $1`,
    [b.booking_id],
  );
  const doc = await one(`select version, body_sha256 from waiver_documents where id = $1`, [fx.waiver.id]);
  assert.equal(sig.document_version, doc.version);
  assert.equal(sig.document_sha256, doc.body_sha256);

  await assert.rejects(
    () => q(`update waiver_signatures set signer_name = 'Someone Else' where booking_id = $1`,
      [b.booking_id]),
    /append-only/,
  );
});
