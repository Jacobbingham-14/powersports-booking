'use server';

// ============================================================
// EVERY WRITE THE OPERATOR APP CAN PERFORM.
//
// The shape is the same in all of them, deliberately:
//
//   1. requireStaff(role)  — who is asking, and may they
//   2. a svc_* RPC         — the database checks the staff id again
//   3. revalidatePath      — the screen reflects what happened
//
// No table is written directly anywhere in this app. If a
// capability is not a `svc_` function in migration 0013, this app
// cannot do it, and that list is short enough to read.
//
// Where money is involved, the processor moves first and the ledger
// records what actually happened — never the other way round, and
// never both in a state where one succeeded silently.
// ============================================================

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { requireStaff } from '@/lib/staff';
import { serviceClient, TENANT_SLUG, userClient } from '@/lib/supabase';
import {
  cancelIntent, captureIntent, createDepositHold, createRefund,
  retrieveIntent, StripeNotConfigured,
} from '@/lib/stripe';

export interface ActionResult {
  ok: boolean;
  message: string;
  detail?: unknown;
}

/** Machine-readable database codes → counter English. */
const COPY: Record<string, string> = {
  dates_taken: 'Those dates are already taken on that machine.',
  block_conflicts: 'A live booking sits on those dates. Move or cancel it first.',
  waiver_missing: 'No signed waiver on this booking. Get it signed before handing over keys.',
  checkout_inspection_missing: 'Photograph every machine before check-out.',
  not_ready_for_checkout: 'This booking is not confirmed yet.',
  not_checked_out: 'This booking has not been checked out.',
  not_returned: 'Mark the machines returned first.',
  deposit_still_held: 'Release or capture the deposit before closing.',
  deposit_exceeds_hold: 'That is more than is being held.',
  cannot_cancel_after_checkout: 'The machines are already out. Take a return instead.',
  refund_override_requires_manager: 'Only a manager can override the refund policy.',
  insufficient_role: 'Your role does not allow that.',
  machine_not_in_service: 'That machine is not in service.',
  machine_out_of_season: 'That machine is out of season for these dates.',
  reschedule_changes_length: 'A different trip length is a new booking, not a reschedule.',
  reschedule_window_closed: 'The reschedule window for this booking has closed.',
  price_changed: 'Prices changed while you were working. Reload and try again.',
};

function explain(error: { message?: string } | null): string {
  const code = error?.message ?? 'unknown_error';
  return COPY[code] ?? `That didn't work (${code}).`;
}

async function callRpc(fn: string, args: Record<string, unknown>): Promise<ActionResult> {
  const { data, error } = await serviceClient().rpc(fn, args);
  if (error) return { ok: false, message: explain(error) };
  return { ok: true, message: 'Done.', detail: data };
}

function refreshBooking(code?: string) {
  revalidatePath('/');
  revalidatePath('/bookings');
  if (code) revalidatePath(`/bookings/${code}`);
}

// ── check-in ─────────────────────────────────────────────────

export async function recordInspection(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('staff');
  const photos = String(formData.get('photos') ?? '')
    .split(/[\n,]/).map((s) => s.trim()).filter(Boolean);

  const result = await callRpc('svc_record_inspection', {
    booking_item_id: String(formData.get('booking_item_id')),
    phase: String(formData.get('phase')),
    photos,
    staff_id: staff.staff_id,
    damage_note: String(formData.get('damage_note') ?? '') || null,
    engine_hours: formData.get('engine_hours') ? Number(formData.get('engine_hours')) : null,
    fuel_level: formData.get('fuel_level') ? Number(formData.get('fuel_level')) : null,
  });
  refreshBooking(String(formData.get('code') ?? ''));
  return result;
}

export async function checkIn(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('staff');
  const result = await callRpc('svc_check_in', {
    booking_id: String(formData.get('booking_id')),
    staff_id: staff.staff_id,
  });
  refreshBooking(String(formData.get('code') ?? ''));
  return result;
}

// ── the deposit ──────────────────────────────────────────────

export async function authorizeDeposit(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('staff');
  const bookingId = String(formData.get('booking_id'));
  const code = String(formData.get('code') ?? '');
  const service = serviceClient();

  const { data: tenant } = await service.rpc('svc_tenant_config', { tenant_slug: TENANT_SLUG });
  const { data: rows } = await service
    .from('bookings')
    .select('id, code, currency, deposit_cents, deposit_held_cents, stripe_payment_intent_id')
    .eq('id', bookingId)
    .limit(1);
  const booking = rows?.[0];

  if (!booking) return { ok: false, message: 'Booking not found.' };
  if (booking.deposit_held_cents > 0) {
    return { ok: true, message: 'A deposit is already held on this booking.' };
  }
  if (!tenant?.stripe_account_id) {
    return {
      ok: false,
      message: 'Stripe is not connected for this operator, so no hold can be placed. ' +
        'Take the deposit another way and note it on the booking.',
    };
  }

  try {
    // Reuse the card the rental was paid with. The counter should
    // not be re-keying card numbers, and this app must never see one.
    let paymentMethod: string | null = null;
    let customer: string | null = null;
    if (booking.stripe_payment_intent_id) {
      const rental = await retrieveIntent(booking.stripe_payment_intent_id, tenant.stripe_account_id);
      paymentMethod = rental.payment_method ?? null;
      customer = rental.customer ?? null;
    }

    const intent = await createDepositHold({
      amountCents: booking.deposit_cents,
      currency: booking.currency,
      account: tenant.stripe_account_id,
      bookingId: booking.id,
      bookingCode: booking.code,
      paymentMethod,
      customer,
    });

    if (intent.status !== 'requires_capture') {
      // Most often: the card needs the cardholder present (3DS).
      // Say so rather than recording a hold that does not exist.
      return {
        ok: false,
        message: `The bank did not approve the hold on its own (${intent.status}). ` +
          'Ask the customer to present the card.',
      };
    }

    const recorded = await callRpc('svc_deposit_authorize', {
      booking_id: booking.id,
      amount_cents: intent.amount,
      processor_ref: intent.id,
      staff_id: staff.staff_id,
    });
    refreshBooking(code);
    return recorded.ok
      ? { ok: true, message: 'Deposit hold placed.' }
      : recorded;
  } catch (error) {
    if (error instanceof StripeNotConfigured) {
      return { ok: false, message: error.message };
    }
    return { ok: false, message: `Stripe refused the hold: ${(error as Error).message}` };
  }
}

export async function settleDeposit(formData: FormData): Promise<ActionResult> {
  const action = String(formData.get('action'));       // 'release' | 'capture'
  const staff = await requireStaff(action === 'capture' ? 'manager' : 'staff');
  const bookingId = String(formData.get('booking_id'));
  const code = String(formData.get('code') ?? '');
  const service = serviceClient();

  const { data: tenant } = await service.rpc('svc_tenant_config', { tenant_slug: TENANT_SLUG });
  const { data: rows } = await service
    .from('bookings')
    .select('id, deposit_held_cents, stripe_deposit_intent_id')
    .eq('id', bookingId).limit(1);
  const booking = rows?.[0];
  if (!booking) return { ok: false, message: 'Booking not found.' };

  const requested = action === 'capture'
    ? Number(formData.get('amount_cents') ?? 0)
    : booking.deposit_held_cents;

  if (requested <= 0) return { ok: false, message: 'Enter an amount above zero.' };
  if (requested > booking.deposit_held_cents) {
    return { ok: false, message: 'That is more than is being held.' };
  }

  try {
    if (booking.stripe_deposit_intent_id && tenant?.stripe_account_id) {
      if (action === 'capture') {
        await captureIntent(booking.stripe_deposit_intent_id, tenant.stripe_account_id, requested);
      } else {
        await cancelIntent(booking.stripe_deposit_intent_id, tenant.stripe_account_id);
      }
    }
  } catch (error) {
    return { ok: false, message: `Stripe: ${(error as Error).message}` };
  }

  const result = await callRpc('svc_settle_deposit', {
    booking_id: bookingId,
    action,
    amount_cents: requested,
    processor_ref: booking.stripe_deposit_intent_id,
    staff_id: staff.staff_id,
    note: String(formData.get('note') ?? '') || null,
  });
  refreshBooking(code);
  return result.ok
    ? { ok: true, message: action === 'capture' ? 'Deposit captured.' : 'Deposit released.' }
    : result;
}

// ── return and close ─────────────────────────────────────────

export async function returnBooking(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('staff');
  const result = await callRpc('svc_return', {
    booking_id: String(formData.get('booking_id')),
    staff_id: staff.staff_id,
    damage_reported: formData.get('damage_reported') === 'on',
  });
  refreshBooking(String(formData.get('code') ?? ''));
  return result.ok ? { ok: true, message: 'Machines marked returned.' } : result;
}

export async function closeBooking(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('staff');
  const result = await callRpc('svc_close', {
    booking_id: String(formData.get('booking_id')),
    staff_id: staff.staff_id,
  });
  refreshBooking(String(formData.get('code') ?? ''));
  return result.ok ? { ok: true, message: 'Booking closed.' } : result;
}

export async function markNoShow(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('staff');
  const result = await callRpc('svc_no_show', {
    booking_id: String(formData.get('booking_id')),
    staff_id: staff.staff_id,
    note: String(formData.get('note') ?? '') || null,
  });
  refreshBooking(String(formData.get('code') ?? ''));
  return result.ok
    ? { ok: true, message: 'Marked no-show. The machines are back on sale.' }
    : result;
}

// ── cancellation, with the refund ────────────────────────────

export async function cancelBooking(formData: FormData): Promise<ActionResult> {
  const override = formData.get('override_refund_cents');
  const staff = await requireStaff(override ? 'manager' : 'staff');
  const bookingId = String(formData.get('booking_id'));
  const code = String(formData.get('code') ?? '');
  const service = serviceClient();

  const { data: rows } = await service
    .from('bookings')
    .select('id, stripe_payment_intent_id')
    .eq('id', bookingId).limit(1);
  const booking = rows?.[0];
  if (!booking) return { ok: false, message: 'Booking not found.' };

  // The machines go back on sale FIRST. A payment-processor outage
  // must never be able to keep a machine off the board.
  const { data: cancelled, error } = await service.rpc('svc_cancel_booking', {
    booking_id: bookingId,
    actor_kind: 'staff',
    staff_id: staff.staff_id,
    reason: String(formData.get('reason') ?? '') || null,
    override_refund_cents: override ? Number(override) : null,
  });
  if (error) return { ok: false, message: explain(error) };

  const refundCents = Number((cancelled as { refund_cents: number }).refund_cents ?? 0);
  refreshBooking(code);

  if (refundCents <= 0) {
    return { ok: true, message: 'Cancelled. No refund due under the policy.' };
  }

  const { data: tenant } = await service.rpc('svc_tenant_config', { tenant_slug: TENANT_SLUG });
  if (!booking.stripe_payment_intent_id || !tenant?.stripe_account_id) {
    await service.rpc('svc_record_refund_failure', {
      booking_id: bookingId, amount_cents: refundCents,
      error: 'no Stripe payment on file; refund owed manually',
    });
    return {
      ok: true,
      message: `Cancelled. ${(refundCents / 100).toFixed(2)} is owed back but there is no ` +
        'Stripe payment to refund against — settle it by hand.',
    };
  }

  try {
    const refund = await createRefund({
      paymentIntentId: booking.stripe_payment_intent_id,
      amountCents: refundCents,
      account: tenant.stripe_account_id,
      reason: 'operator cancellation',
    });
    await service.rpc('svc_record_refund', {
      booking_id: bookingId,
      amount_cents: refundCents,
      processor_ref: refund.id,
      staff_id: staff.staff_id,
    });
    refreshBooking(code);
    return { ok: true, message: `Cancelled and refunded ${(refundCents / 100).toFixed(2)}.` };
  } catch (err) {
    // The cancellation stands. The failure is on the booking's
    // timeline where somebody will see it.
    await service.rpc('svc_record_refund_failure', {
      booking_id: bookingId, amount_cents: refundCents,
      error: String((err as Error).message),
    });
    refreshBooking(code);
    return {
      ok: true,
      message: 'Cancelled, but the refund failed. It is flagged on the booking — chase it.',
    };
  }
}

// ── booking edits ────────────────────────────────────────────

export async function swapMachine(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('staff');
  const result = await callRpc('svc_swap_machine', {
    booking_item_id: String(formData.get('booking_item_id')),
    new_machine_id: String(formData.get('machine_id')),
    staff_id: staff.staff_id,
    reason: String(formData.get('reason') ?? '') || null,
  });
  refreshBooking(String(formData.get('code') ?? ''));
  return result.ok ? { ok: true, message: 'Machine swapped.' } : result;
}

export async function rescheduleBooking(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('staff');
  const result = await callRpc('svc_reschedule_booking', {
    booking_id: String(formData.get('booking_id')),
    lines: [{
      booking_item_id: String(formData.get('booking_item_id')),
      start_date: String(formData.get('start_date')),
      end_date: String(formData.get('end_date')),
    }],
    actor_kind: 'staff',
    staff_id: staff.staff_id,
  });
  refreshBooking(String(formData.get('code') ?? ''));
  return result.ok ? { ok: true, message: 'Dates moved.' } : result;
}

export async function createManualBooking(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('staff');
  const machineIds = formData.getAll('machine_id').map(String).filter(Boolean);
  if (!machineIds.length) return { ok: false, message: 'Pick at least one machine.' };

  const start = String(formData.get('start_date'));
  const end = String(formData.get('end_date') || start);

  const { data, error } = await serviceClient().rpc('svc_create_booking', {
    payload: {
      tenant_slug: TENANT_SLUG,
      source: 'operator',
      actor: { kind: 'staff', staff_id: staff.staff_id },
      // Taken at the counter: money is settled here, so it starts
      // confirmed rather than holding a slot for a card that will
      // never arrive.
      initial_status: 'confirmed',
      rider_count: Number(formData.get('rider_count') ?? 1),
      customer: {
        full_name: String(formData.get('customer_name')),
        email: String(formData.get('customer_email')),
        phone: String(formData.get('customer_phone') ?? '') || null,
      },
      customer_note: String(formData.get('note') ?? '') || null,
      lines: machineIds.map((id) => ({ machine_id: id, start_date: start, end_date: end })),
      addons: [],
      damage_waiver: false,
      riders: [{
        full_name: String(formData.get('customer_name')),
        date_of_birth: String(formData.get('rider_dob') || '1990-01-01'),
        is_primary: true,
      }],
      // No signature yet: check-in refuses to release a machine
      // until one exists, so the gate holds either way.
      waiver: {},
    },
  });

  if (error) return { ok: false, message: explain(error) };
  const created = data as { code: string };
  revalidatePath('/bookings');
  redirect(`/bookings/${created.code}`);
}

// ── fleet ────────────────────────────────────────────────────

export async function setMachineState(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('manager');
  const { data, error } = await serviceClient().rpc('svc_set_machine_state', {
    machine_id: String(formData.get('machine_id')),
    state: String(formData.get('state')),
    staff_id: staff.staff_id,
    note: String(formData.get('note') ?? '') || null,
  });
  if (error) return { ok: false, message: explain(error) };

  revalidatePath('/fleet');
  revalidatePath('/');
  const affected = (data as { affected_bookings: unknown[] }).affected_bookings ?? [];
  return {
    ok: true,
    // Never silently evict a paid reservation. Say what is on it.
    message: affected.length
      ? `State changed. ${affected.length} live booking${affected.length === 1 ? '' : 's'} ` +
        'still sit on this machine — swap or call them.'
      : 'State changed.',
    detail: affected,
  };
}

export async function updateMachine(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('manager');
  const patch: Record<string, unknown> = {};
  for (const field of [
    'display_name', 'blurb', 'flag', 'day_rate_cents', 'half_day_rate_cents',
    'deposit_cents', 'damage_waiver_cents_per_day', 'engine_hours',
    'hours_at_last_service', 'service_interval_hours',
  ]) {
    const value = formData.get(field);
    if (value === null || value === '') continue;
    patch[field] = field.endsWith('_cents') || field.endsWith('_hours')
      ? Number(value)
      : String(value);
  }

  const result = await callRpc('svc_update_machine', {
    machine_id: String(formData.get('machine_id')),
    patch,
    staff_id: staff.staff_id,
  });
  revalidatePath('/fleet');
  return result.ok ? { ok: true, message: 'Saved.' } : result;
}

export async function setSeasonWindow(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('manager');
  const result = await callRpc('svc_set_season_window', {
    tenant_id: staff.tenant_id,
    staff_id: staff.staff_id,
    category: String(formData.get('category') ?? '') || null,
    machine_id: String(formData.get('machine_id') ?? '') || null,
    start_month: Number(formData.get('start_month')),
    start_day: Number(formData.get('start_day')),
    end_month: Number(formData.get('end_month')),
    end_day: Number(formData.get('end_day')),
    label: String(formData.get('label') ?? '') || null,
  });
  revalidatePath('/fleet');
  revalidatePath('/calendar');
  return result.ok ? { ok: true, message: 'Season window saved.' } : result;
}

// ── blocks ───────────────────────────────────────────────────

export async function createBlock(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('staff');
  const { data, error } = await serviceClient().rpc('svc_create_block', {
    tenant_id: staff.tenant_id,
    machine_id: String(formData.get('machine_id')),
    start_date: String(formData.get('start_date')),
    end_date: String(formData.get('end_date')),
    kind: String(formData.get('kind')),
    staff_id: staff.staff_id,
    note: String(formData.get('note') ?? '') || null,
  });

  revalidatePath('/calendar');
  revalidatePath('/fleet');

  if (error) {
    // The database refused because a live booking is in the way.
    // Name it rather than saying "failed".
    return { ok: false, message: explain(error) };
  }
  return { ok: true, message: 'Machine blocked.', detail: data };
}

export async function deleteBlock(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('staff');
  const result = await callRpc('svc_delete_block', {
    block_id: String(formData.get('block_id')),
    staff_id: staff.staff_id,
  });
  revalidatePath('/calendar');
  return result.ok ? { ok: true, message: 'Block removed.' } : result;
}

// ── telemetry ────────────────────────────────────────────────

export async function acknowledgeBreach(formData: FormData): Promise<ActionResult> {
  const staff = await requireStaff('staff');
  const result = await callRpc('svc_acknowledge_breach', {
    p_breach_id: String(formData.get('breach_id')),
    p_staff_id: staff.staff_id,
  });
  revalidatePath('/');
  return result.ok ? { ok: true, message: 'Acknowledged.' } : result;
}

// ── session ──────────────────────────────────────────────────

export async function signOut(): Promise<void> {
  const supabase = await userClient();
  await supabase.auth.signOut();
  redirect('/login');
}
